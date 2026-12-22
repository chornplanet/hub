import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { mountLocalDrive, usesWindowsDrive } from "./drive.mjs";
import { buildMedia, cleanMedia, mediaRoot } from "./media.mjs";

export function openJobs(filename) {
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS media_jobs (
      job_id TEXT NOT NULL,
      phase TEXT NOT NULL,
      drama_trailer_id TEXT NOT NULL,
      year INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'queued',
      error TEXT,
      callback_at INTEGER NOT NULL DEFAULT 0,
      callback_attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (job_id, phase)
    ) STRICT;
  `);
  if (!db.prepare("PRAGMA table_info(media_jobs)").all().some(({ name }) => name === "readiness")) {
    db.exec("ALTER TABLE media_jobs ADD COLUMN readiness TEXT");
  }
  const insert = db.prepare(`
    INSERT INTO media_jobs (job_id, phase, drama_trailer_id, year) VALUES (?, ?, ?, ?)
    ON CONFLICT(job_id, phase) DO NOTHING
  `);
  const read = db.prepare("SELECT drama_trailer_id, year FROM media_jobs WHERE job_id = ? AND phase = ?");
  const next = db.prepare("SELECT * FROM media_jobs WHERE status = 'queued' ORDER BY rowid LIMIT 1");
  const done = db.prepare("UPDATE media_jobs SET status = 'reporting', error = ?, readiness = ? WHERE job_id = ? AND phase = ?");
  const nextCallback = db.prepare(`
    SELECT * FROM media_jobs WHERE status = 'reporting' AND callback_at <= ? ORDER BY callback_at, rowid LIMIT 1
  `);
  const retry = db.prepare(`
    UPDATE media_jobs SET callback_at = ?, callback_attempts = callback_attempts + 1 WHERE job_id = ? AND phase = ?
  `);
  const delivered = db.prepare("UPDATE media_jobs SET status = 'reported' WHERE job_id = ? AND phase = ?");
  return {
    accept({ job_id, phase, drama_trailer_id, year }) {
      insert.run(job_id, phase, drama_trailer_id, year);
      const row = read.get(job_id, phase);
      return row.drama_trailer_id === drama_trailer_id && row.year === year;
    },
    next: () => next.get(),
    done: (job, error, readiness) => done.run(error, readiness && JSON.stringify(readiness), job.job_id, job.phase),
    nextCallback: () => nextCallback.get(Date.now()),
    retry(job) {
      const retryIn = Math.min(300, 2 ** Math.min(job.callback_attempts + 1, 9)) * 1000;
      retry.run(Date.now() + retryIn, job.job_id, job.phase);
    },
    delivered: (job) => delivered.run(job.job_id, job.phase),
    close: () => db.close(),
  };
}

async function prepareMedia(config, signal) {
  await mountLocalDrive(config, signal);
  const waitForHost = config.HUB_HOST_MEDIA_PARENT && usesWindowsDrive(config.HUB_HOST_MEDIA_PARENT);
  const deadline = performance.now() + (waitForHost ? 45_000 : 0);
  do {
    const root = await mediaRoot(config).catch(() => null);
    if (root || performance.now() >= deadline) return root;
    await delay(1000, undefined, { signal });
  } while (!signal?.aborted);
  return null;
}

export async function processJob(jobs, config, storage, signal) {
  const job = jobs.next();
  if (!job) return;
  const localRoot = await prepareMedia(config, signal).catch(() => null);
  if (signal?.aborted) return;
  let failure = null;
  let readiness = null;
  if (!localRoot) {
    failure = "LOCAL_MOUNT_UNAVAILABLE";
  } else {
    try {
      if (job.phase === "build") {
        readiness = await buildMedia(storage, localRoot, job, config.HUB_PYTHON);
        if (!readiness.is_asset_image || !readiness.is_asset_video || readiness.is_base_png === null) {
          failure = "BUILD_LOCAL_FAILED";
        }
      } else await cleanMedia(storage, localRoot, job);
    } catch {
      failure = job.phase === "build" ? "BUILD_LOCAL_FAILED" : "CLEAN_LOCAL_FAILED";
    }
  }
  jobs.done(job, failure, readiness);
  console.log(JSON.stringify({ job_id: job.job_id, drama_trailer_id: job.drama_trailer_id, phase: job.phase, error: failure }));
}

export async function sendResult(jobs, config, request = fetch) {
  const job = jobs.nextCallback();
  if (!job) return;
  try {
    const { job_id, drama_trailer_id, phase, error, readiness } = job;
    const result = await request(new URL("/internal/build_webp/result", config.CONNECT_URL), {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.HUB_CALLBACK_TOKEN}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ job_id, drama_trailer_id, phase, error, ...(readiness && { readiness: JSON.parse(readiness) }) }),
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
    });
    await result.body?.cancel();
    if (result.status !== 204) throw new Error("Connect did not acknowledge result");
  } catch {
    jobs.retry(job);
    console.warn(JSON.stringify({ job_id: job.job_id, phase: job.phase, error: "CONNECT_CALLBACK_RETRY" }));
    return;
  }
  jobs.delivered(job);
}

export async function repeat(signal, run) {
  while (!signal.aborted) {
    await run();
    await delay(1000, undefined, { signal }).catch((error) => {
      if (!signal.aborted) throw error;
    });
  }
}
