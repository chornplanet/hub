import { GetObjectCommand, HeadObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { createReadStream } from "node:fs";
import { addAbortSignal } from "node:stream";

export const maxManifestBytes = 512 * 1024;

export function createStorage(env) {
  const endpoint = env.HUB_LOCAL_R2
    ? new URL("/cdn-cgi/local/r2/s3", env.CONNECT_URL).href
    : `https://${env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`;
  const clients = ["DATA", "ASSET"].map((kind) => new S3Client({
    endpoint,
    forcePathStyle: Boolean(env.HUB_LOCAL_R2),
    region: "auto",
    requestChecksumCalculation: "WHEN_REQUIRED",
    credentials: {
      accessKeyId: env[`R2_${kind}_ACCESS_KEY_ID`],
      secretAccessKey: env[`R2_${kind}_SECRET_ACCESS_KEY`],
    },
  }));
  const [data, assets] = clients;
  const send = (client, command, timeout = 30_000) => client.send(command, { abortSignal: AbortSignal.timeout(timeout) });
  return {
    async manifest(key) {
      const signal = AbortSignal.timeout(30_000);
      const { Body, ContentLength, Metadata } = await data.send(
        new GetObjectCommand({ Bucket: env.R2_DATA_BUCKET, Key: key }), { abortSignal: signal });
      if (!Body || !ContentLength || ContentLength > maxManifestBytes || Metadata?.deleted_at) {
        Body?.destroy();
        throw new Error("Invalid R2 manifest object");
      }
      return JSON.parse(await addAbortSignal(signal, Body).transformToString());
    },
    async head(key) {
      try {
        return await send(assets, new HeadObjectCommand({ Bucket: env.R2_ASSET_BUCKET, Key: key }));
      } catch (error) {
        if (error.$metadata?.httpStatusCode === 404) return null;
        throw error;
      }
    },
    async upload(key, contentType, file, size) {
      const body = createReadStream(file);
      try {
        return await send(assets, new PutObjectCommand({
          Bucket: env.R2_ASSET_BUCKET, Key: key, Body: body,
          ContentLength: size, ContentType: contentType, IfNoneMatch: "*",
        }), 10 * 60_000);
      } catch (error) {
        if (error.$metadata?.httpStatusCode === 412) return null;
        throw error;
      } finally {
        body.destroy();
      }
    },
    async readAsset(key, etag, size, contentType) {
      const signal = AbortSignal.timeout(10 * 60_000);
      const remote = await assets.send(new GetObjectCommand({
        Bucket: env.R2_ASSET_BUCKET, Key: key, IfMatch: etag,
      }), { abortSignal: signal });
      if (remote.ContentLength !== size || remote.ContentType !== contentType || remote.Metadata?.deleted_at) {
        remote.Body?.destroy();
        throw new Error("Asset changed during verification");
      }
      return addAbortSignal(signal, remote.Body);
    },
  };
}
