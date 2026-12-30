import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { openJobs } from "../src/jobs.mjs";
import { processPeopleJob } from "../src/people-images.mjs";

test("keeps PNGs until the matching WebP is uploaded and acknowledged", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hub-people-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "people"));
  const stem = "test-person and other-person (2)";
  const png = join(root, "people", `${stem}.png`);
  await writeFile(png, Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC", "base64",
  ));
  const jobs = openJobs(join(root, "hub.sqlite"));
  t.after(() => jobs.close());
  const config = {
    LOCAL_DIRECTORY_PARENT: root, HUB_PYTHON: "image-processing/.venv/bin/python",
    CONNECT_URL: "http://127.0.0.1:8788", HUB_CALLBACK_TOKEN: "test-callback",
  };
  let remote;
  let uploadFails = true;
  let connectFails = true;
  const storage = {
    async upload(key, type, path) {
      assert.equal(key, `people/${stem}.webp`);
      assert.equal(type, "image/webp");
      if (uploadFails) throw new Error("Unavailable");
      if (remote) return null;
      remote = await readFile(path);
      return { ETag: '"webp"' };
    },
    head: async () => ({ ETag: '"webp"', ContentLength: remote.length, ContentType: "image/webp" }),
    readAsset: async () => Readable.from([remote]),
  };
  t.mock.method(globalThis, "fetch", async (url, request) => {
    assert.equal(url.pathname, "/internal/people/images");
    assert.equal(request.headers.Authorization, "Bearer test-callback");
    const { filename, etag } = JSON.parse(request.body);
    assert.equal(filename, `${stem}.webp`);
    return new Response(null, { status: etag && connectFails ? 503 : 204 });
  });
  const run = async () => {
    const id = jobs.acceptPeople();
    assert.equal(jobs.acceptPeople(), id);
    await processPeopleJob(jobs, config, storage, new AbortController().signal);
    return jobs.peopleResult(id).result;
  };
  assert.equal((await run()).failures[0].code, "UPLOAD_FAILED");
  assert.ok(await readFile(png));
  uploadFails = false;
  assert.equal((await run()).failures[0].code, "CONNECT_UPDATE_FAILED");
  assert.ok(await readFile(png));
  connectFails = false;
  assert.deepEqual(await run(), { processed: 1, removed_pngs: 1, failures: [] });
  await assert.rejects(readFile(png), { code: "ENOENT" });
  assert.deepEqual(await run(), { processed: 1, removed_pngs: 0, failures: [] });
});
