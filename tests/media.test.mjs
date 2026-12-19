import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { cleanMedia } from "../src/media.mjs";

test("cleanup removes verified assets and their empty directories, and preserves unrelated files and directories", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hub-cleanup-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const trailer = "test-trailer";
  const directory = `drama/life-story-2569/${trailer}`;
  const image = Object.fromEntries(Object.entries({ square: 1, desktop: 1, verticals: 10 }).map(([group, count]) => [
    group,
    Array.from({ length: count }, (_, index) => {
      const path = `/assets/${directory}/${group}/${index}`;
      return {
        src: `${path}.png`,
        mobile: { src: `${path}/mobile.webp` },
        thumbnail: { src: `${path}/thumbnail.webp` },
        desktop: { src: `${path}/desktop.webp` },
        open_graph: { src: `${path}/open_graph.png` },
      };
    }),
  ]));
  const video = { vdo: { short: [{ src: `/assets/${directory}/video/intro.mp4`, ratio: "9:16", category: "intro" }] } };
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
    manifest: async (key) => ({ drama_trailer_id: trailer, ...(key.endsWith("/image.json") ? { image } : video) }),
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
