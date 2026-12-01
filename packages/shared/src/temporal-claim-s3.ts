import { randomBytes, randomUUID } from "node:crypto";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { resolveObjectStorageConfig, s3ClientConfig, type ObjectStorageConfig } from "./connection-uri.js";
import { TEMPORAL_CLAIM_PREFIX, type TemporalClaimStore } from "./temporal-payload.js";

export function createTemporalClaimStore(
  storage: ObjectStorageConfig | (() => ObjectStorageConfig),
  env: NodeJS.ProcessEnv = process.env,
): (TemporalClaimStore & { probe(): Promise<void> }) | undefined {
  // Separate lifecycle and retention from ingest artifacts and their sweep.
  const bucket = env.TEMPORAL_PAYLOAD_BUCKET;
  if (!bucket) return undefined;
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error("Invalid TEMPORAL_PAYLOAD_BUCKET");
  let client: S3Client | undefined;
  const s3 = () => {
    if (client) return client;
    const config = typeof storage === "function" ? storage() : storage;
    if (bucket === config.bucket) throw new Error("Temporal claim storage requires a separate bucket");
    return client = new S3Client(s3ClientConfig(config, env));
  };
  return {
    async put(key, ciphertext) {
      await s3().send(new PutObjectCommand({
        Bucket: bucket, Key: key, Body: ciphertext, ContentType: "application/octet-stream",
      }), { abortSignal: AbortSignal.timeout(2_500) });
    },
    async probe() {
      const client = s3();
      const key = `${TEMPORAL_CLAIM_PREFIX}system/probe-${randomUUID()}`;
      const bytes = randomBytes(64);
      try {
        await this.put(key, bytes);
        const read = await this.get(key, bytes.length);
        if (!bytes.equals(read)) throw new Error("Temporal claim storage probe mismatch");
      } catch {
        throw new Error("Temporal claim storage put/get probe failed");
      } finally {
        await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), {
          abortSignal: AbortSignal.timeout(2_500),
        }).catch(() => {
          throw new Error("Temporal claim storage probe cleanup failed");
        });
      }
    },
    async get(key, expectedBytes) {
      const signal = AbortSignal.timeout(2_500);
      const response = await s3().send(new GetObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: signal });
      if (!response.Body) throw new Error("Empty Temporal claim object");
      const stream = response.Body as NodeJS.ReadableStream & { destroy(): void };
      if (response.ContentLength !== expectedBytes) {
        stream.destroy();
        throw new Error("Temporal claim object length mismatch");
      }
      // The SDK's abort handler ends at the response headers. Bound the body
      // read by the same deadline, including a stalled or truncated stream.
      const abort = () => stream.destroy();
      signal.addEventListener("abort", abort, { once: true });
      try {
        signal.throwIfAborted();
        const data = Buffer.allocUnsafe(expectedBytes);
        let offset = 0;
        for await (const chunk of stream as AsyncIterable<Buffer>) {
          if (offset + chunk.length > expectedBytes) throw new Error("Temporal claim object length mismatch");
          data.set(chunk, offset);
          offset += chunk.length;
        }
        if (offset !== expectedBytes) throw new Error("Temporal claim object length mismatch");
        return data;
      } finally {
        signal.removeEventListener("abort", abort);
        stream.destroy();
      }
    },
  };
}


/** Exercise the selected bucket with one synthetic, non-customer object. */
export async function probeTemporalClaimStorage(env = process.env): Promise<void> {
  const store = createTemporalClaimStore(() => resolveObjectStorageConfig(env), env);
  if (!store) throw new Error("TEMPORAL_PAYLOAD_BUCKET must be configured before probing");
  await store.probe();
}
