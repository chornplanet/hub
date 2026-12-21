import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { cleanMedia } from "../src/media.mjs";
import { openJobs, processJob, sendResult } from "../src/jobs.mjs";

function manifests(trailer) {
  const directory = `drama/life-story-2569/${trailer}`;
  const image = Object.fromEntries(Object.entries({ square: 1, desktop: 1, verticals: 10 }).map(([group, count]) => [
    group,
    Array.from({ length: count }, (_, index) => {
      const path = `/assets/${directory}/${group}/${index}`;
      const variant = (name, format) => ({ src: `${path}/${name}.${format}`, width: 10, height: 10, quality: 80 });
      return {
        src: `${path}.png`,
        mobile: variant("mobile", "webp"),
        thumbnail: variant("thumbnail", "webp"),
        desktop: variant("desktop", "webp"),
        open_graph: variant("open_graph", "png"),
      };
    }),
  ]));
  const video = { vdo: { short: [{ src: `/assets/${directory}/video/intro.mp4`, ratio: "9:16", category: "intro" }] } };
  return { directory, image, video, manifest: async (key) => ({
    drama_trailer_id: trailer, ...(key.endsWith("/image.json") ? { image } : video),
  }) };
}

test("cleanup removes verified assets and their empty directories, and preserves unrelated files and directories", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hub-cleanup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const trailer = "test-trailer";
  const { directory, manifest } = manifests(trailer);
  const match = `${directory}/square/0/mobile.webp`;
  const mismatch = `${directory}/square/0/thumbnail.webp`;
  const source = `${directory}/square/0.png`;
  const extra = `${directory}/square/0/extra.webp`;
  const desktop = `${directory}/desktop/0/desktop.webp`;
  const videoDirectory = join(root, directory, "video");
  const unrelatedDirectory = join(root, directory, "unrelated");
  await mkdir(videoDirectory, { recursive: true });
  await mkdir(unrelatedDirectory);
  for (const [key, bytes] of [[match, "webp"], [mismatch, "diff"], [source, "png"], [extra, "webp"], [desktop, "webp"]]) {
    const file = join(root, key);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, bytes);
  }
  const storage = {
    manifest,
    head: async () => ({ ContentType: "image/webp", ContentLength: 4, ETag: '"object"' }),
    readAsset: async () => Readable.from([Buffer.from("webp")]),
  };
  const job = { drama_trailer_id: trailer, year: 2026 };
  await assert.rejects(cleanMedia(storage, root, job), /1 local asset/);
  await assert.rejects(readFile(join(root, match)), { code: "ENOENT" });
  assert.equal(await readFile(join(root, mismatch), "utf8"), "diff");
  assert.equal(await readFile(join(root, source), "utf8"), "png");
  assert.equal(await readFile(join(root, extra), "utf8"), "webp");
  await assert.rejects(stat(join(root, directory, "desktop")), { code: "ENOENT" });
  await assert.rejects(stat(videoDirectory), { code: "ENOENT" });
  assert.ok((await stat(unrelatedDirectory)).isDirectory());
  await writeFile(join(root, mismatch), "webp");
  await cleanMedia(storage, root, job);
  await assert.rejects(readFile(join(root, mismatch)), { code: "ENOENT" });
  assert.equal(await readFile(join(root, extra), "utf8"), "webp");
});

test("persists independent upload outcomes and checks all three base PNG groups", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hub-readiness-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const trailer = "classroom-behind-the-screen";
  const { directory, image, manifest } = manifests(trailer);
  image.square[0].src = `/assets/${directory}/square/s.default.png`;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC", "base64");
  const localSquare = join(root, directory, "square/s.square.png");
  for (const entry of Object.values(image).flat()) {
    const path = entry.src === image.square[0].src ? localSquare : join(root, entry.src.slice("/assets/".length));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, png);
  }
  const config = {
    LOCAL_DIRECTORY_PARENT: root, HUB_PYTHON: "image-processing/.venv/bin/python",
    CONNECT_URL: "http://127.0.0.1:8788", HUB_CALLBACK_TOKEN: "test-callback",
  };
  const storage = {
    manifest,
    head: async (key) => key.endsWith(".mp4") ? null
      : { ContentLength: 1, ContentType: key.endsWith(".webp") ? "image/webp" : "image/png" },
  };
  const filename = join(root, "hub.sqlite");
  for (const is_base_png of [true, false]) {
    const jobs = openJobs(filename);
    const job_id = crypto.randomUUID();
    jobs.accept({ job_id, phase: "build", drama_trailer_id: trailer, year: 2026 });
    await processJob(jobs, config, storage);
    jobs.close();
    const reopened = openJobs(filename);
    try {
      await sendResult(reopened, config, async (_url, request) => {
        assert.deepEqual(JSON.parse(request.body), {
          job_id, drama_trailer_id: trailer, phase: "build", error: "BUILD_LOCAL_FAILED",
          readiness: { is_base_png, is_asset_image: true, is_asset_video: false },
        });
        return new Response(null, { status: 204 });
      });
      assert.equal(reopened.nextCallback(), undefined);
    } finally {
      reopened.close();
    }
    if (is_base_png) await writeFile(join(root, image.verticals[9].src.slice("/assets/".length)), "not a PNG");
  }
});
