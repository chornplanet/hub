import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openJobs, processJob, sendResult } from "../src/jobs.mjs";
import { createHubServer } from "../src/server.mjs";

test("authenticates dispatches and preserves jobs and unsent callbacks across restarts", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hub-jobs-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const filename = join(root, "hub.sqlite");
  const config = {
    LOCAL_DIRECTORY_PARENT: root,
    HUB_JOB_TOKEN: "test-job-token",
    HUB_CALLBACK_TOKEN: "test-callback-token",
    CONNECT_URL: "http://127.0.0.1:8788",
  };
  let jobs = openJobs(filename);
  const server = createHubServer(config, jobs);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}`;
  const job = { job_id: crypto.randomUUID(), phase: "build", drama_trailer_id: "test-trailer", year: 2026 };
  const submit = (body, token = config.HUB_JOB_TOKEN, action = "local_start") =>
    fetch(`${url}/v1/build_webp/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    });
  try {
    assert.equal((await fetch(`${url}/health`)).status, 503);
    assert.equal((await submit(job, config.HUB_CALLBACK_TOKEN)).status, 401);
    assert.equal((await submit(job, config.HUB_JOB_TOKEN, "local_clean_images")).status, 400);
    assert.deepEqual(await Promise.all([submit(job), submit(job)]).then((items) => items.map((item) => item.status)), [202, 202]);
    assert.equal((await submit({ ...job, year: 2027 })).status, 409);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    jobs.close();
  }

  jobs = openJobs(filename);
  assert.equal(jobs.next().job_id, job.job_id);
  await processJob(jobs, config, {});
  assert.equal(jobs.next(), undefined);
  await sendResult(jobs, config, async () => new Response(null, { status: 503 }));
  assert.equal(jobs.nextCallback(), undefined);
  jobs.close();

  t.mock.method(Date, "now", () => Number.MAX_SAFE_INTEGER);
  jobs = openJobs(filename);
  try {
    const { year: _year, ...result } = job;
    await sendResult(jobs, config, async (url, request) => {
      assert.equal(url.href, `${config.CONNECT_URL}/internal/build_webp/result`);
      assert.equal(request.headers.Authorization, `Bearer ${config.HUB_CALLBACK_TOKEN}`);
      assert.deepEqual(JSON.parse(request.body), { ...result, error: "LOCAL_MOUNT_UNAVAILABLE" });
      return new Response(null, { status: 204 });
    });
    assert.equal(jobs.nextCallback(), undefined);
    assert.equal(jobs.accept(job), true);
    assert.equal(jobs.next(), undefined);
  } finally {
    jobs.close();
  }
});

test("keeps a build queued if Hub restarts during drive recovery", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "hub-recovery-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "drama"));
  const jobs = openJobs(":memory:");
  t.after(() => jobs.close());
  const job = { job_id: crypto.randomUUID(), phase: "build", drama_trailer_id: "test-trailer", year: 2026 };
  jobs.accept(job);
  const config = { LOCAL_DIRECTORY_PARENT: root, HUB_HOST_MEDIA_PARENT: "/mnt/g/media" };
  const manifest = t.mock.fn();
  await processJob(jobs, config, { manifest }, AbortSignal.timeout(30));
  assert.equal(manifest.mock.callCount(), 0);
  assert.equal(jobs.next().job_id, job.job_id);
  assert.equal(jobs.nextCallback(), undefined);
});
