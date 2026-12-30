import { createHash, timingSafeEqual } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { openJobs, processJob, repeat, sendResult } from "./jobs.mjs";
import { mediaRoot } from "./media.mjs";
import { processPeopleJob } from "./people-images.mjs";
import { createStorage } from "./storage.mjs";

const internalJob = z.strictObject({
  job_id: z.uuid(),
  drama_trailer_id: z.string().min(3).max(120).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  year: z.number().int().min(1).max(9999),
  phase: z.enum(["build", "cleanup", "standalone_cleanup"]),
});
const bucket = z.string().regex(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/);
const required = z.string().trim().min(1);
const configSchema = z.object({
  HOST: z.string().default("127.0.0.1"),
  PORT: z.coerce.number().int().min(1).max(65535).default(8787),
  LOCAL_DIRECTORY_PARENT: required.refine(isAbsolute),
  HUB_DB_PATH: required.default(".state/hub.sqlite"),
  HUB_PYTHON: required.default("image-processing/.venv/bin/python"),
  HUB_JOB_TOKEN: required,
  HUB_CALLBACK_TOKEN: required,
  CONNECT_URL: z.string().refine((value) => {
    const url = URL.parse(value);
    return url && url.pathname === "/" && !url.username && !url.password && !url.search && !url.hash &&
      (url.protocol === "https:" || (url.protocol === "http:" && url.hostname === "127.0.0.1"));
  }),
  HUB_LOCAL_R2: z.stringbool().default(false),
  R2_ACCOUNT_ID: z.string().regex(/^[a-f0-9]{32}$/).or(z.literal("")).optional(),
  R2_DATA_BUCKET: bucket,
  R2_ASSET_BUCKET: bucket,
  R2_DATA_ACCESS_KEY_ID: required,
  R2_DATA_SECRET_ACCESS_KEY: required,
  R2_ASSET_ACCESS_KEY_ID: required,
  R2_ASSET_SECRET_ACCESS_KEY: required,
});
const authDigest = (value) => createHash("sha256").update(value).digest();

function respond(response, status, body) {
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

async function readJob(request) {
  if (request.headers["content-type"]?.split(";")[0] !== "application/json") return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > 2048) return null;
    chunks.push(chunk);
  }
  try {
    return internalJob.parse(JSON.parse(Buffer.concat(chunks)));
  } catch {
    return null;
  }
}

export function createHubServer(config, jobs) {
  const expected = authDigest(`Bearer ${config.HUB_JOB_TOKEN}`);
  return createServer({ requestTimeout: 10_000, headersTimeout: 5000 }, async (request, response) => {
    try {
      if (request.method === "GET" && request.url === "/health") {
        const ready = await mediaRoot(config).catch(() => null);
        return respond(response, ready ? 200 : 503, { status: ready ? "ok" : "mount_unavailable" });
      }
      const start = request.url === "/v1/build_webp/local_start";
      const clean = request.url === "/v1/build_webp/local_clean_images";
      const people = request.method === "POST" && request.url === "/v1/people/create";
      const peopleJob = request.method === "GET" && request.url?.match(/^\/v1\/people\/create\/([0-9a-f-]{36})$/);
      if (!(people || peopleJob || (request.method === "POST" && (start || clean)))) {
        return respond(response, 404, { error: "NOT_FOUND" });
      }
      if (!timingSafeEqual(authDigest(request.headers.authorization ?? ""), expected)) {
        return respond(response, 401, { error: "UNAUTHORIZED" });
      }
      if (people) {
        const job_id = jobs.acceptPeople();
        response.setHeader("Location", `/v1/people/create/${job_id}`);
        return respond(response, 202, { job_id });
      }
      if (peopleJob) {
        const found = jobs.peopleResult(peopleJob[1]);
        return found ? respond(response, 200, found) : respond(response, 404, { error: "NOT_FOUND" });
      }
      const job = await readJob(request);
      if (!job || start !== (job.phase === "build")) {
        response.setHeader("Connection", "close");
        return respond(response, 400, { error: "INVALID_JOB" });
      }
      if (!jobs.accept(job)) return respond(response, 409, { error: "JOB_CONFLICT" });
      return respond(response, 202, { job_id: job.job_id, phase: job.phase });
    } catch {
      if (!response.headersSent) respond(response, 500, { error: "HUB_REQUEST_FAILED" });
    }
  });
}

async function main() {
  const parsed = configSchema.safeParse(process.env);
  if (!parsed.success) {
    throw new Error(`Invalid Hub configuration: ${parsed.error.issues.map(({ path }) => path.join(".")).join(", ")}`);
  }
  const config = parsed.data;
  if (config.HUB_LOCAL_R2 ? new URL(config.CONNECT_URL).hostname !== "127.0.0.1" : !config.R2_ACCOUNT_ID) {
    throw new Error("Set R2_ACCOUNT_ID for cloud storage, or use HUB_LOCAL_R2 with loopback Connect");
  }
  if (config.R2_DATA_BUCKET === config.R2_ASSET_BUCKET || config.HUB_JOB_TOKEN === config.HUB_CALLBACK_TOKEN) {
    throw new Error("Configure distinct data and asset buckets and separate inbound and callback tokens");
  }
  await mkdir(dirname(config.HUB_DB_PATH), { recursive: true });
  const jobs = openJobs(config.HUB_DB_PATH);
  const storage = createStorage(config);
  const server = createHubServer(config, jobs);
  const abort = new AbortController();
  const stop = () => {
    abort.abort();
    server.close();
  };
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  server.on("error", () => {
    console.error("Hub could not listen on the configured address");
    process.exitCode = 1;
    stop();
  });
  server.listen(config.PORT, config.HOST);
  const loops = [
    repeat(abort.signal, () => processJob(jobs, config, storage, abort.signal)),
    repeat(abort.signal, () => sendResult(jobs, config)),
    repeat(abort.signal, () => processPeopleJob(jobs, config, storage, abort.signal)),
  ].map((loop) => loop.catch(() => {
    console.error("A Hub job loop stopped unexpectedly");
    process.exitCode = 1;
    stop();
  }));
  await Promise.all(loops);
  jobs.close();
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
