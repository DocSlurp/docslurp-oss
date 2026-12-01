import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { s3ClientConfig, type ObjectStorageConfig } from "./connection-uri.js";
import type { TemporalClaimStore } from "./temporal-payload.js";

export function createTemporalClaimStore(
  storage: ObjectStorageConfig | (() => ObjectStorageConfig),
  env: NodeJS.ProcessEnv = process.env,
): TemporalClaimStore | undefined {
  // Separate lifecycle and retention from ingest artifacts and their sweep.
  const bucket = env.TEMPORAL_PAYLOAD_BUCKET;
  if (!bucket) return undefined;
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error("Invalid TEMPORAL_PAYLOAD_BUCKET");
  let client: S3Client | undefined;
  const s3 = () => client ??= new S3Client(s3ClientConfig(typeof storage === "function" ? storage() : storage, env));
  return {
    async put(key, ciphertext) {
      await s3().send(new PutObjectCommand({
        Bucket: bucket, Key: key, Body: ciphertext, ContentType: "application/octet-stream",
      }), { abortSignal: AbortSignal.timeout(4_000) });
    },
    async get(key, expectedBytes) {
      const signal = AbortSignal.timeout(4_000);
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
