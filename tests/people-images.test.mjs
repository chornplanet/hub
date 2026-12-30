import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { test } from "node:test";
import { openJobs } from "../src/jobs.mjs";
import { processPeopleJob } from "../src/people-images.mjs";

test("cleans PNGs after upload verification and WebPs after People linking", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hub-people-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "people"));
  const stem = "test-person and other-person (2)";
  const png = join(root, "people", `${stem}.png`);
  const webp = join(root, "people", `${stem}.webp`);
  const changedWebp = "a local edit during registration";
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
  let verifyFails = true;
  let linkFails = true;
  let changeDuringLink = false;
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
    const { filename, etag, verify_only } = JSON.parse(request.body);
    assert.equal(filename, `${stem}.webp`);
    assert.equal(etag, '"webp"');
    if (verify_only) return new Response(null, { status: verifyFails ? 409 : 204 });
    if (linkFails) return new Response(null, { status: 404 });
    if (changeDuringLink) await writeFile(webp, changedWebp);
    return new Response(null, { status: 204 });
  });
  const run = async () => {
    const id = jobs.acceptPeople();
    assert.equal(jobs.acceptPeople(), id);
    await processPeopleJob(jobs, config, storage, new AbortController().signal);
    return jobs.peopleResult(id).result;
  };
  assert.equal((await run()).failures[0].code, "UPLOAD_FAILED");
  assert.ok(await readFile(png));
  assert.ok(await readFile(webp));
  uploadFails = false;
  assert.equal((await run()).failures[0].code, "UPLOAD_VERIFICATION_FAILED");
  assert.ok(await readFile(png));
  verifyFails = false;
  assert.deepEqual(await run(), {
    processed: 0,
    removed_pngs: 1,
    removed_webps: 0,
    failures: [{ filename: `${stem}.webp`, code: "CONNECT_UPDATE_FAILED" }],
  });
  await assert.rejects(readFile(png), { code: "ENOENT" });
  assert.deepEqual(await readFile(webp), remote);
  linkFails = false;
  changeDuringLink = true;
  assert.deepEqual(await run(), {
    processed: 1,
    removed_pngs: 0,
    removed_webps: 0,
    failures: [{ filename: `${stem}.webp`, code: "WEBP_CLEANUP_FAILED" }],
  });
  assert.equal(await readFile(webp, "utf8"), changedWebp);
  await writeFile(webp, remote);
  changeDuringLink = false;
  assert.deepEqual(await run(), { processed: 1, removed_pngs: 0, removed_webps: 1, failures: [] });
  await assert.rejects(readFile(webp), { code: "ENOENT" });
  assert.deepEqual(await run(), { processed: 0, removed_pngs: 0, removed_webps: 0, failures: [] });
});
