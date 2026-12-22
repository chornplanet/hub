import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { open, realpath, rmdir, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verifyDrive } from "./drive.mjs";

const encoder = fileURLToPath(new URL("../image-processing/build_webp.py", import.meta.url));
const groups = { square: 1, desktop: 1, verticals: 10 };
const assetSuffix = /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)+$/;

function assetKey(src, directory, extension) {
  const prefix = `/assets/${directory}/`;
  if (typeof src !== "string" || !src.startsWith(prefix) ||
      !assetSuffix.test(src.slice(prefix.length)) || !src.endsWith(extension)) {
    throw new Error("Invalid asset path in Drama manifest");
  }
  return src.slice("/assets/".length);
}

async function imagePlan(storage, trailer, directory) {
  const manifest = await storage.manifest(`${directory}/image.json`);
  if (manifest.drama_trailer_id !== trailer) {
    throw new Error("Drama manifest identity does not match the job");
  }
  const images = Object.entries(groups).flatMap(([group, count]) => {
    const entries = manifest.image?.[group];
    if (!Array.isArray(entries) || entries.length !== count) throw new Error("Invalid Drama image group");
    return entries.map((image, index) => ({
      group,
      index,
      source: assetKey(image.src, directory, ".png"),
      variants: (group === "desktop" ? ["mobile", "thumbnail", "desktop", "open_graph"] : ["mobile", "thumbnail", "desktop"])
        .map((name) => {
          const format = name === "open_graph" ? "png" : "webp";
          return { key: assetKey(image[name]?.src, directory, `.${format}`), contentType: `image/${format}` };
        }),
    }));
  });
  const targets = images.flatMap(({ variants }) => variants);
  const keys = new Set(targets.map(({ key }) => key));
  const sources = images.map(({ source }) => source);
  if (keys.size !== targets.length || new Set(sources).size !== sources.length ||
      images.some(({ group, source }) => keys.has(source) || dirname(source) !== `${directory}/${group}`)) {
    throw new Error("Conflicting or misplaced image paths in Drama manifest");
  }
  return { manifest, images, targets };
}

async function videoPlan(storage, trailer, directory) {
  const videoManifest = await storage.manifest(`${directory}/video.json`);
  if (videoManifest.drama_trailer_id !== trailer) throw new Error("Drama manifest identity does not match the job");
  const videos = videoManifest.vdo?.short;
  if (!Array.isArray(videos) || videos.length !== 1 || videos[0]?.ratio !== "9:16" || videos[0]?.category !== "intro") {
    throw new Error("Invalid intro video manifest");
  }
  const video = { key: assetKey(videos[0].src, directory, ".mp4"), contentType: "video/mp4" };
  if (!video.key.startsWith(`${directory}/video/`)) throw new Error("Invalid intro video destination");
  return video;
}

export async function mediaRoot(config) {
  const root = await realpath(config.LOCAL_DIRECTORY_PARENT);
  const drama = join(root, "drama");
  if (await realpath(drama) !== drama || !(await stat(drama)).isDirectory()) {
    throw new Error("Drama directory is unavailable");
  }
  await verifyDrive(config, drama);
  return root;
}

async function localFile(root, key) {
  const file = join(root, key);
  try {
    if (await realpath(file) !== file) throw new Error("Asset resolves to an unexpected local path");
    const info = await stat(file, { bigint: true });
    if (!info.isFile() || !info.size) throw new Error("Invalid or empty local asset");
    return { file, info, size: Number(info.size) };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

function validObject(object, contentType) {
  return object?.ContentLength > 0 && object.ContentType === contentType && !object.Metadata?.deleted_at;
}

function encode(python, root, task) {
  return new Promise((resolve, reject) => {
    const child = execFile(python, [encoder], {
      timeout: 120_000,
      env: { PATH: process.env.PATH, LOCAL_DIRECTORY_PARENT: root, PYTHONDONTWRITEBYTECODE: "1" },
    }, (error, stdout) => {
      if (error) return reject(new Error("The Drama image encoder failed"));
      try {
        resolve(JSON.parse(stdout));
      } catch (error) {
        reject(error);
      }
    });
    child.stdin.on("error", reject);
    child.stdin.end(JSON.stringify(task) + "\n");
  });
}

async function digest(stream) {
  const hash = createHash("sha256");
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest("hex");
}

async function matchesRemote(storage, asset, local, object) {
  if (!validObject(object, asset.contentType) || object.ContentLength !== local.size || !object.ETag) return false;
  const body = await storage.readAsset(asset.key, object.ETag, local.size, asset.contentType);
  const [remoteHash, localHash] = await Promise.all([digest(body), digest(createReadStream(local.file))]);
  return remoteHash === localHash;
}

async function upload(storage, root, asset) {
  const { key, contentType } = asset;
  const local = await localFile(root, key);
  if (!local) throw new Error("The local upload source is missing");
  if (contentType === "video/mp4") {
    const file = await open(local.file, "r");
    try {
      const header = Buffer.alloc(12);
      const { bytesRead } = await file.read(header);
      if (bytesRead !== 12 || header.toString("ascii", 4, 8) !== "ftyp") throw new Error("Invalid local MP4");
    } finally {
      await file.close();
    }
  }
  const saved = await storage.upload(key, contentType, local.file, local.size);
  const verified = await storage.head(key);
  if (saved?.ETag && verified?.ETag === saved.ETag && validObject(verified, contentType) &&
      verified.ContentLength === local.size) return;
  if (!await matchesRemote(storage, asset, local, verified)) throw new Error("The R2 upload could not be verified");
}

export async function buildMedia(storage, root, job, python) {
  const trailer = job.drama_trailer_id;
  const directory = `drama/life-story-${job.year + 543}/${trailer}`;
  const videoReady = verifyOrUploadVideo().catch(() => false);
  const image = await buildImages(storage, root, directory, trailer, python)
    .catch(() => ({ is_base_png: null, is_asset_image: false }));
  return { ...image, is_asset_video: await videoReady };

  async function verifyOrUploadVideo() {
    const video = await videoPlan(storage, trailer, directory);
    const existing = await storage.head(video.key);
    if (existing) return validObject(existing, video.contentType);
    await upload(storage, root, video);
    return true;
  }
}

async function buildImages(storage, root, directory, trailer, python) {
  const { manifest, images } = await imagePlan(storage, trailer, directory);
  const failedSources = await encode(python, root, { manifest, directory, trailer, preflight: true }).catch(() => null);
  const is_base_png = failedSources === null ? null : failedSources.length === 0;
  let is_asset_image = true;
  for (const { group, index, variants } of images) {
    try {
      const missing = [];
      for (const asset of variants) {
        const existing = await storage.head(asset.key);
        if (!existing) missing.push(asset);
        else if (!validObject(existing, asset.contentType)) is_asset_image = false;
      }
      if (!missing.length) continue;
      const work = await encode(python, root, { manifest, directory, trailer, group, index, missing: missing.map(({ key }) => key) });
      const staged = new Set(work.filter(({ status }) => status === "staged" || status === "already_staged").map(({ key }) => key));
      for (const asset of missing) {
        try {
          if (!staged.has(asset.key)) throw new Error("Asset staging failed");
          await upload(storage, root, asset);
        } catch {
          is_asset_image = false;
        }
      }
    } catch {
      is_asset_image = false;
    }
  }
  return { is_base_png, is_asset_image };
}

export async function cleanMedia(storage, root, job) {
  const trailer = job.drama_trailer_id;
  const directory = `drama/life-story-${job.year + 543}/${trailer}`;
  const [{ targets }, video] = await Promise.all([
    imagePlan(storage, trailer, directory), videoPlan(storage, trailer, directory),
  ]);
  const directories = new Set();
  let retained = 0;
  for (const asset of [...targets, video]) {
    for (let parent = dirname(asset.key); parent !== directory; parent = dirname(parent)) {
      directories.add(parent);
    }
    try {
      const local = await localFile(root, asset.key);
      if (!local) continue;
      if (!await matchesRemote(storage, asset, local, await storage.head(asset.key))) {
        retained++;
        continue;
      }
      const current = await localFile(root, asset.key);
      if (!current) continue;
      if (["dev", "ino", "size", "mtimeNs", "ctimeNs"].some((field) => current.info[field] !== local.info[field])) {
        retained++;
        continue;
      }
      await unlink(local.file);
    } catch (error) {
      if (error.code !== "ENOENT") retained++;
    }
  }

  let failedDirectories = 0;
  for (const relative of [...directories].sort((a, b) => b.length - a.length)) {
    const folder = join(root, relative);
    try {
      if (await realpath(folder) !== folder) throw new Error("Directory resolves to an unexpected local path");
      await rmdir(folder);
    } catch (error) {
      if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(error.code)) failedDirectories++;
    }
  }

  if (retained) throw new Error(`${retained} local asset(s) could not be verified or removed`);
  if (failedDirectories) throw new Error(`Could not check or remove local media directories (${failedDirectories})`);
}
