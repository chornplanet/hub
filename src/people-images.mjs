import { constants, createReadStream } from "node:fs";
import { lstat, readdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { digest, encode, mediaRoot, upload } from "./media.mjs";

const imageName = /^([a-z0-9-]+(?: and [a-z0-9-]+)*(?: \([a-z0-9-]+\))*)\.(?:png|webp)$/;

async function connect(config, payload, signal) {
  const response = await fetch(new URL("/internal/people/images", config.CONNECT_URL), {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.HUB_CALLBACK_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(payload),
    redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
  });
  await response.body?.cancel();
  if (response.status !== 204) throw new Error(`CONNECT_${response.status}`);
}

export async function processPeopleJob(jobs, config, storage, signal) {
  const job = jobs.peopleNext();
  if (!job) return;
  const result = { processed: 0, removed_pngs: 0, failures: [] };
  const root = await mediaRoot(config, "people").catch(() => null);
  const entries = root && await readdir(join(root, "people"), { withFileTypes: true }).catch(() => null);
  if (!entries) {
    jobs.peopleDone(job.job_id, { ...result, error: "PEOPLE_DIRECTORY_UNAVAILABLE" });
    return;
  }

  const stems = new Set();
  for (const entry of entries) {
    if (!/\.(?:png|webp)$/.test(entry.name)) continue;
    const match = entry.name.match(imageName);
    if (!entry.isFile() || !match) {
      result.failures.push({ filename: entry.name, code: "INVALID_PEOPLE_IMAGE" });
      continue;
    }
    stems.add(match[1]);
  }
  for (const stem of [...stems].sort()) {
    if (signal.aborted) return;
    const filename = `${stem}.webp`;
    let stage = "ENCODE_FAILED";
    try {
      const { source_hash: sourceHash } = await encode(config.HUB_PYTHON, root, { people: stem });
      stage = "UPLOAD_FAILED";
      const object = await upload(storage, root, { key: `people/${filename}`, contentType: "image/webp" });
      if (sourceHash) {
        stage = "UPLOAD_VERIFICATION_FAILED";
        await connect(config, { filename, etag: object.ETag, verify_only: true }, signal);
        stage = "PNG_CLEANUP_FAILED";
        const png = join(root, "people", `${stem}.png`);
        const original = await lstat(png, { bigint: true });
        if (!original.isFile() || original.size > 12n * 1024n * 1024n ||
            await digest(createReadStream(png, { flags: constants.O_RDONLY | constants.O_NOFOLLOW })) !== sourceHash) {
          throw new Error("Source PNG changed");
        }
        const current = await lstat(png, { bigint: true });
        if (original.ino !== current.ino || original.dev !== current.dev ||
            original.ctimeNs !== current.ctimeNs || signal.aborted) throw new Error("Source PNG changed");
        await unlink(png);
        result.removed_pngs++;
      }
      stage = "CONNECT_UPDATE_FAILED";
      await connect(config, { filename, etag: object.ETag }, signal);
      result.processed++;
    } catch {
      result.failures.push({ filename, code: stage });
    }
  }
  if (!signal.aborted) jobs.peopleDone(job.job_id, result);
}
