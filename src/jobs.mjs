import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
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
    CREATE TABLE IF NOT EXISTS people_image_jobs (
      job_id TEXT PRIMARY KEY,
      result TEXT
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS one_pending_people_image_job
      ON people_image_jobs ((1)) WHERE result IS NULL;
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
  const peopleNext = db.prepare("SELECT job_id FROM people_image_jobs WHERE result IS NULL");
  const peopleInsert = db.prepare("INSERT OR IGNORE INTO people_image_jobs (job_id) VALUES (?)");
  const peopleRead = db.prepare("SELECT result FROM people_image_jobs WHERE job_id = ?");
  const peopleDone = db.prepare("UPDATE people_image_jobs SET result = ? WHERE job_id = ?");
  return {
    acceptPeople() {
      const id = randomUUID();
      if (peopleInsert.run(id).changes) return id;
      return peopleNext.get().job_id;
    },
    peopleNext: () => peopleNext.get(),
    peopleResult(id) {
      const row = peopleRead.get(id);
      return row && { job_id: id, status: row.result ? "completed" : "pending",
        ...(row.result && { result: JSON.parse(row.result) }) };
    },
    peopleDone: (id, result) => peopleDone.run(JSON.stringify(result), id),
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

export async function processJob(jobs, config, storage, signal) {
  const job = jobs.next();
  if (!job) return;
  const localRoot = await mediaRoot(config).catch(() => null);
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
