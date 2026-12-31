import { instrumentS3Client } from "@docslurp/shared/observability";
import { assertReadableSourceKey } from "../lib/parse-source.js";
import {
  AbortMultipartUploadCommand,
  ListMultipartUploadsCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
  UploadPartCommand
} from "@aws-sdk/client-s3";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { JSONParser } from "@streamparser/json";
import { s3ClientConfig, artifactUri, keyFromArtifactUri } from "@docslurp/shared";

import type { Config } from "../config.js";

const storageKeyBrand: unique symbol = Symbol("storageKeyBrand");

export type SourceStorageKey = string & { readonly [storageKeyBrand]: "source" };
export type ArtifactStorageKey = string & { readonly [storageKeyBrand]: "artifact" };

export interface StorageReadOptions {
  maxBytes?: number;
  /** Parse a large artifact without constructing a document-sized JSON string. */
  streamJson?: boolean;
}

/** A failed object transfer is infrastructure failure, not invalid document content. */
export class StorageReadError extends Error {
  readonly code = "STORAGE_READ_FAILED";

  constructor(cause: unknown) {
    super("Storage object transfer failed", { cause });
    this.name = "StorageReadError";
  }
}

export class StorageObjectTooLargeError extends Error {
  readonly key: string;
  readonly sizeBytes: number;
  readonly maxBytes: number;

  constructor(key: string, sizeBytes: number, maxBytes: number) {
    super(`storage object ${key} is ${sizeBytes} bytes, exceeding max ${maxBytes} bytes`);
    this.name = "StorageObjectTooLargeError";
    this.key = key;
    this.sizeBytes = sizeBytes;
    this.maxBytes = maxBytes;
  }
}

/** Serialize artifact arrays item by item; avoid a document-sized string and Buffer copy. */
export function* streamJsonObject(value: Record<string, unknown>): Generator<Buffer> {
  yield Buffer.from("{");
  let first = true;
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "undefined" || typeof item === "function" || typeof item === "symbol") continue;
    const encoded = Array.isArray(item) ? undefined : JSON.stringify(item);
    if (!Array.isArray(item) && encoded === undefined) continue;
    yield Buffer.from(`${first ? "" : ","}${JSON.stringify(key)}:`);
    first = false;
    if (Array.isArray(item)) {
      yield Buffer.from("[");
      for (let index = 0; index < item.length; index++) {
        yield Buffer.from(`${index ? "," : ""}${JSON.stringify(item[index]) ?? "null"}`);
      }
      yield Buffer.from("]");
    } else {
      yield Buffer.from(encoded!);
    }
  }
  yield Buffer.from("}\n");
}

/** A PII scan attempt's own folder: `<run root>/pii/<document>/<24 hex>/` (pii-detect.ts scanAttemptKeyId). */
export const SCAN_ROOT_KEY = /(^|\/)pii\/[^/]+\/[0-9a-f]{24}\//;

/** A write under a PII scan attempt's folder from anything but that attempt's own store view ({@link ArtifactStore.forScanRoot}). */
export class ScanRootWriteRefused extends Error {
  constructor(key: string) {
    super(`refused to write ${key}: only the PII scan attempt that owns the folder writes there`);
    this.name = "ScanRootWriteRefused";
  }
}

export class ArtifactStore {
  readonly bucket: string;
  private readonly client: S3Client;
  /** The one scan folder this view may write under (`<root>/`), or none. */
  private scanRoot: string | null = null;

  constructor(cfg: Config) {
    this.bucket = cfg.s3Bucket;
    this.client = instrumentS3Client(new S3Client(s3ClientConfig(cfg.storage)), cfg.storage.endpoint);
  }

  /**
   * A view of this store that may write under one PII scan attempt's folder (`<run root>/pii/<doc>/<attempt id>`). Every
   * other writer is refused there (fail closed): the scan's copies are what its completion vets, so no stage may change
   * their bytes in place (a summary-evidence refresh without a key of its own, a delayed writer).
   */
  forScanRoot(root: string): ArtifactStore {
    const view = Object.create(this) as ArtifactStore;
    view.scanRoot = `${root.replace(/\/+$/, "")}/`;
    return view;
  }

  /** Refuses a write under a scan folder this view does not own. */
  private assertWritable(key: string): void {
    if (SCAN_ROOT_KEY.test(key) && !(this.scanRoot !== null && key.startsWith(this.scanRoot))) throw new ScanRootWriteRefused(key);
  }

  async putJson(key: string, value: unknown): Promise<void> {
    this.assertWritable(key);
    if (value && Object.getPrototypeOf(value) === Object.prototype
      && !Object.prototype.hasOwnProperty.call(value, "toJSON")
      && Object.values(value).some(item => Array.isArray(item) && item.length > 1000)) {
      const upload = this.createMultipartUploadStream(key, "application/json");
      await Promise.all([
        pipeline(Readable.from(streamJsonObject(value as Record<string, unknown>)), upload.writable),
        upload.done,
      ]);
      return;
    }
    const body = Buffer.from(`${JSON.stringify(value, null, 2)}\n`);
    await this.putBytes(key, body, "application/json");
  }

  async putBytes(key: string, data: Uint8Array, contentType: string, options?: { signal?: AbortSignal }): Promise<void> {
    this.assertWritable(key);
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: key,
        Body: data,
        ContentType: contentType
      }),
      // An aborted signal cancels the request in flight (the caller's deadline covers the upload).
      options?.signal ? { abortSignal: options.signal } : undefined,
    );
  }

  /**
   * PutObject needs a known Content-Length: a stream of unknown length makes the
   * AWS SDK send `x-amz-decoded-content-length: undefined` (and storage rejects
   * chunked PUTs without a length), which failed every extract-markdown write.
   * Text is already in memory, so send it as bytes.
   */
  async streamText(key: string, text: string, contentType = "text/plain"): Promise<void> {
    await this.putBytes(key, Buffer.from(text, "utf8"), contentType);
  }

  /**
   * One streaming PUT of exactly `size` bytes (the Doppler images store, extractors/doppler-upload.ts): the body is read
   * as the request sends it, so only the stream's buffer is held. A body that errors fails the request.
   */
  async putStream(key: string, body: Readable, size: number, contentType: string): Promise<void> {
    this.assertWritable(key);
    await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentLength: size, ContentType: contentType }));
  }

  /**
   * Conditional create (`If-None-Match: *`): writes only when the key is free; `exists` when an object is already there
   * (HTTP 412, or 409 for a concurrent conditional write), which is left untouched. Doppler figures use it so a stored
   * figure is never overwritten (extractors/doppler-figures.ts uploadChecked compares the existing object's SHA-256).
   */
  async putBytesIfAbsent(key: string, data: Uint8Array, contentType: string): Promise<"created" | "exists"> {
    this.assertWritable(key);
    try {
      await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: data, ContentType: contentType, IfNoneMatch: "*" }));
      return "created";
    } catch (error) {
      if (isConditionalConflict(error)) return "exists";
      throw error;
    }
  }

  async putStreamIfAbsent(key: string, body: Readable, size: number, contentType: string): Promise<"created" | "exists"> {
    this.assertWritable(key);
    try {
      await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentLength: size, ContentType: contentType, IfNoneMatch: "*" }));
      return "created";
    } catch (error) {
      if (isConditionalConflict(error)) {
        body.destroy();
        return "exists";
      }
      throw error;
    }
  }

  /** Files go up with their real size; any other stream goes through the multipart uploader. */
  async streamToStorage(key: string, stream: Readable, contentType: string): Promise<void> {
    this.assertWritable(key);
    const filePath = (stream as Readable & { path?: string | Buffer }).path;
    if (typeof filePath === "string") {
      const { size } = await stat(filePath);
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: stream,
          ContentLength: size,
          ContentType: contentType
        })
      );
      return;
    }
    const upload = this.createMultipartUploadStream(key, contentType);
    await Promise.all([pipeline(stream, upload.writable), upload.done]);
  }

  createMultipartUploadStream(
    key: string,
    contentType: string,
    options?: { partSizeBytes?: number; object?: StorageObjectOptions }
  ): { writable: Writable; done: Promise<void> } {
    this.assertWritable(key);
    const writer = new MultipartUploadWriter({
      client: this.client,
      bucket: this.bucket,
      key,
      contentType,
      partSizeBytes: options?.partSizeBytes,
      object: options?.object
    });

    return {
      writable: writer,
      done: writer.done
    };
  }

  /** Size and last-modified time of an object, or null when it does not exist (the figure audit). */
  async headObject(key: string): Promise<{ size: number; lastModified: Date | null } | null> {
    validateStorageKey(key);
    try {
      const response = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
      return { size: Number(response.ContentLength ?? 0), lastModified: response.LastModified ?? null };
    } catch (error) {
      const e = error as { name?: string; $metadata?: { httpStatusCode?: number } };
      if (e?.name === "NotFound" || e?.name === "NoSuchKey" || e?.$metadata?.httpStatusCode === 404) return null;
      throw error;
    }
  }

  /** Streams an object without buffering it; `size` is the stored length when known. */
  async openStream(key: string, signal?: AbortSignal): Promise<{ stream: AsyncIterable<Uint8Array>; size: number | null }> {
    validateStorageKey(key);
    const response = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal: signal });
    if (!response.Body) throw new StorageReadError(new Error("empty storage object body"));
    return { stream: response.Body as AsyncIterable<Uint8Array>, size: response.ContentLength ?? null };
  }

  async getBytes(key: string, options?: StorageReadOptions): Promise<Buffer> {
    validateStorageKey(key);
    const response = await this.client.send(
      new GetObjectCommand({
        Bucket: this.bucket,
        Key: key
      })
    );

    if (typeof response.ContentLength === "number") {
      assertObjectWithinReadLimit(key, response.ContentLength, options?.maxBytes);
    }

    // No stated length under a read limit: count the body as it arrives and stop past the limit, never buffering more.
    const streamed = typeof options?.maxBytes === "number" && typeof response.ContentLength !== "number" ? boundedBodyChunks(response.Body) : null;
    if (streamed && typeof options?.maxBytes === "number") {
      assertObjectWithinReadLimit(key, 0, options.maxBytes);
      const chunks: Buffer[] = [];
      let total = 0;
      try {
        for await (const chunk of streamed.chunks) {
          total += chunk.byteLength;
          if (total > options.maxBytes) break;
          chunks.push(Buffer.from(chunk));
        }
      } catch (error) {
        throw new StorageReadError(error);
      } finally {
        if (total > options.maxBytes) streamed.cancel();
      }
      if (total > options.maxBytes) throw new StorageObjectTooLargeError(key, total, options.maxBytes);
      return Buffer.concat(chunks);
    }
    // A bounded read of a body that neither states its length nor streams is refused, never buffered whole.
    if (typeof options?.maxBytes === "number" && typeof response.ContentLength !== "number" && response.Body) {
      throw new StorageReadError(new Error("storage body has no length and cannot be streamed under a read limit"));
    }

    let bytes: Uint8Array | undefined;
    try {
      bytes = await response.Body?.transformToByteArray();
      if (response.ContentLength !== undefined && (bytes?.length ?? 0) !== response.ContentLength) {
        throw new Error("Incomplete storage object body");
      }
    } catch (error) {
      throw new StorageReadError(error);
    }
    const data = Buffer.from(bytes ?? []);
    assertObjectWithinReadLimit(key, data.length, options?.maxBytes);
    return data;
  }

  /** Read an exact bounded range, rejecting endpoints that ignore Range. */
  async getByteRange(key: string, start: number, end: number, signal?: AbortSignal): Promise<Buffer> {
    validateStorageKey(key);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start) {
      throw new RangeError("Invalid storage byte range");
    }
    const maxBytes = end - start + 1;
    const response = await this.client.send(new GetObjectCommand({
      Bucket: this.bucket, Key: key, Range: `bytes=${start}-${end}`,
    }), { abortSignal: signal });
    try {
      if (!response.ContentRange?.startsWith(`bytes ${start}-${end}/`)) {
        throw new Error("Storage endpoint did not honor the requested byte range");
      }
      if (response.ContentLength !== undefined && response.ContentLength !== maxBytes) {
        throw new Error("Unexpected storage range length");
      }
      const chunks: Buffer[] = [];
      let received = 0;
      if (response.Body) {
        const source = Readable.fromWeb(response.Body.transformToWebStream() as import("node:stream/web").ReadableStream<Uint8Array>, { signal });
        for await (const chunk of source) {
          signal?.throwIfAborted();
          received += chunk.length;
          assertObjectWithinReadLimit(key, received, maxBytes);
          chunks.push(chunk);
        }
      }
      if (received !== maxBytes) throw new Error("Incomplete storage range body");
      return Buffer.concat(chunks, received);
    } catch (error) {
      (response.Body as { destroy?: () => void } | undefined)?.destroy?.();
      if (signal?.aborted) throw signal.reason;
      if (error instanceof StorageObjectTooLargeError) throw error;
      throw new StorageReadError(error);
    }
  }

  async getJson<T>(key: string, options?: StorageReadOptions): Promise<T> {
    if (options?.streamJson) {
      validateStorageKey(key);
      const response = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      const parser = new JSONParser({ paths: ["$"], stringBufferSize: 64 * 1024 });
      let value: unknown;
      let received = false;
      let sizeBytes = 0;
      parser.onValue = (entry) => { value = entry.value; received = true; };
      try {
        if (typeof response.ContentLength === "number") {
          assertObjectWithinReadLimit(key, response.ContentLength, options.maxBytes);
        }
        if (response.Body) {
          const source = Readable.fromWeb(response.Body.transformToWebStream() as import("node:stream/web").ReadableStream<Uint8Array>);
          for await (const chunk of source) {
            sizeBytes += chunk.length;
            assertObjectWithinReadLimit(key, sizeBytes, options.maxBytes);
            parser.write(chunk);
          }
        }
        if (response.ContentLength !== undefined && sizeBytes !== response.ContentLength) {
          throw new Error("Incomplete storage object body");
        }
        if (!parser.isEnded) parser.end();
        if (!received) throw new Error("Empty storage JSON body");
        return value as T;
      } catch (error) {
        (response.Body as { destroy?: () => void } | undefined)?.destroy?.();
        if (error instanceof StorageObjectTooLargeError) throw error;
        throw new StorageReadError(error);
      }
    }
    const data = await this.getBytes(key, options);
    return JSON.parse(data.toString("utf8")) as T;
  }

  async objectExists(key: string): Promise<boolean> {
    try {
      await this.client.send(
        new HeadObjectCommand({
          Bucket: this.bucket,
          Key: key
        })
      );
      return true;
    } catch (error) {
      const statusCode = typeof error === "object" && error && "$metadata" in error
        ? Number((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode ?? 0)
        : 0;
      if (statusCode === 404) {
        return false;
      }
      throw error;
    }
  }

  async objectSize(key: string, signal?: AbortSignal): Promise<number | null> {
    try {
      const response = await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }), { abortSignal: signal },
      );
      return typeof response.ContentLength === "number" ? response.ContentLength : 0;
    } catch (error) {
      const statusCode = typeof error === "object" && error && "$metadata" in error
        ? Number((error as { $metadata?: { httpStatusCode?: number } }).$metadata?.httpStatusCode ?? 0)
        : 0;
      if (statusCode === 404) return null;
      throw error;
    }
  }

  async listKeys(options?: { prefix?: string; maxKeys?: number }): Promise<{
    keys: string[];
    truncated: boolean;
    nextContinuationToken: string | null;
  }> {
    const collected: string[] = [];
    const maxKeys = Math.max(1, options?.maxKeys ?? 10_000);
    let continuationToken: string | undefined;
    let truncated = false;

    while (collected.length < maxKeys) {
      const remaining = maxKeys - collected.length;
      const response = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: options?.prefix,
          ContinuationToken: continuationToken,
          MaxKeys: Math.max(1, Math.min(1000, remaining))
        })
      );

      for (const entry of response.Contents ?? []) {
        if (entry.Key) {
          collected.push(entry.Key);
        }
      }

      if (!response.IsTruncated || !response.NextContinuationToken) {
        return {
          keys: collected,
          truncated: false,
          nextContinuationToken: null
        };
      }

      continuationToken = response.NextContinuationToken;
      truncated = true;
    }

    return {
      keys: collected,
      truncated,
      nextContinuationToken: continuationToken ?? null
    };
  }

  /** Aborts every unfinished multipart upload under `prefix` (parts of uploads that will never complete). */
  async abortMultipartUploads(prefix: string): Promise<number> {
    validateStorageKey(prefix);
    let aborted = 0;
    let keyMarker: string | undefined;
    let uploadIdMarker: string | undefined;
    do {
      const page = await this.client.send(new ListMultipartUploadsCommand({ Bucket: this.bucket, Prefix: prefix, KeyMarker: keyMarker, UploadIdMarker: uploadIdMarker }));
      for (const upload of page.Uploads ?? []) {
        if (!upload.Key || !upload.UploadId) continue;
        await this.client.send(new AbortMultipartUploadCommand({ Bucket: this.bucket, Key: upload.Key, UploadId: upload.UploadId }));
        aborted += 1;
      }
      keyMarker = page.IsTruncated ? page.NextKeyMarker : undefined;
      uploadIdMarker = page.IsTruncated ? page.NextUploadIdMarker : undefined;
    } while (keyMarker);
    return aborted;
  }

  async deleteKeys(keys: string[]): Promise<void> {
    const uniqueKeys = [...new Set(keys.map((key) => key.trim()).filter(Boolean))];
    if (uniqueKeys.length === 0) {
      return;
    }

    if (uniqueKeys.length === 1) {
      await this.client.send(
        new DeleteObjectCommand({
          Bucket: this.bucket,
          Key: uniqueKeys[0]
        })
      );
      return;
    }

    for (let index = 0; index < uniqueKeys.length; index += 1000) {
      const batch = uniqueKeys.slice(index, index + 1000);
      const response = await this.client.send(
        new DeleteObjectsCommand({
          Bucket: this.bucket,
          Delete: {
            Objects: batch.map((key) => ({ Key: key })),
            Quiet: true
          }
        })
      );
      const failures = (response?.Errors ?? []).filter((err) => err.Code !== "NoSuchKey");
      if (failures.length > 0) {
        const sample = failures
          .slice(0, 5)
          .map((err) => `${err.Key ?? "unknown"}:${err.Code ?? err.Message ?? "error"}`)
          .join(", ");
        throw new Error(`S3 DeleteObjects failed for ${failures.length} key(s): ${sample}`);
      }
    }
  }

  async downloadToTempFile(key: string, pattern: string, options?: StorageReadOptions): Promise<string> {
    validateStorageKey(key);
    const response = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    try {
      if (typeof response.ContentLength === "number") {
        assertObjectWithinReadLimit(key, response.ContentLength, options?.maxBytes);
      }
    } catch (error) {
      (response.Body as { destroy?: () => void } | undefined)?.destroy?.();
      throw error;
    }
    const directory = await mkdtemp(path.join(tmpdir(), "docslurp-"));
    const filename = pattern.replace(/\*/g, Math.random().toString(36).slice(2));
    const filePath = path.join(directory, filename);
    let sizeBytes = 0;
    const limit = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        sizeBytes += chunk.length;
        try {
          assertObjectWithinReadLimit(key, sizeBytes, options?.maxBytes);
          callback(null, chunk);
        } catch (error) {
          callback(error as Error);
        }
      },
    });
    try {
      const source = response.Body
        ? Readable.fromWeb(response.Body.transformToWebStream() as import("node:stream/web").ReadableStream<Uint8Array>)
        : Readable.from([]);
      await pipeline(source, limit, createWriteStream(filePath, { flags: "wx" }));
      if (response.ContentLength !== undefined && sizeBytes !== response.ContentLength) {
        throw new Error("Incomplete storage object body");
      }
      return filePath;
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      if (error instanceof StorageObjectTooLargeError) throw error;
      throw new StorageReadError(error);
    }
  }

  async downloadSourceToTempFile(
    key: SourceStorageKey,
    pattern: string,
    options?: StorageReadOptions
  ): Promise<string> {
    return await this.downloadToTempFile(key, pattern, options);
  }

  async putArtifactJson(key: ArtifactStorageKey, value: unknown): Promise<void> {
    await this.putJson(key, value);
  }

  uri(key: string): string {
    return artifactUri(this.bucket, key);
  }
}

export async function cleanupTempFile(filePath: string): Promise<void> {
  await rm(filePath, { force: true });
  await rm(path.dirname(filePath), { force: true, recursive: true });
}

export async function readJsonFile<T>(filePath: string): Promise<T> {
  const data = await readFile(filePath, "utf8");
  return JSON.parse(data) as T;
}

export function keyFromStorageUri(uriOrKey: string, bucket: string): string | null {
  return keyFromArtifactUri(uriOrKey, bucket);
}

export function sourceStorageKey(key: string): SourceStorageKey {
  validateStorageKey(key);
  return key as SourceStorageKey;
}

export function artifactStorageKey(key: string): ArtifactStorageKey {
  validateStorageKey(key);
  return key as ArtifactStorageKey;
}

export { documentArtifactRoot, runArtifactRoot } from "../lib/artifact-root.js";

export function buildArtifactStorageKey(...segments: string[]): ArtifactStorageKey {
  if (segments.length === 0) {
    throw new Error("artifact storage key requires at least one segment");
  }

  return artifactStorageKey(segments.map(safeStoragePathSegment).join("/"));
}

export function collectOrphanedStorageKeys(
  listedKeys: string[],
  referencedKeys: Iterable<string>,
  options?: { ignoredPrefixes?: string[] }
): string[] {
  const ignoredPrefixes = options?.ignoredPrefixes ?? ["system/integrity/"];
  const referenced = new Set(referencedKeys);

  return [...new Set(
    listedKeys.filter((key) =>
      key.trim()
      && !referenced.has(key)
      && !ignoredPrefixes.some((prefix) => key.startsWith(prefix))
    )
  )];
}

function validateStorageKey(key: string): void {
  // An unscanned document's unreadable key (lib/parse-source.ts): refused by name, whichever reader asked.
  assertReadableSourceKey(key);
  if (key !== key.trim() || key.length === 0) {
    throw new Error("storage key must be a non-empty trimmed string");
  }

  if (key.startsWith("s3://")) {
    throw new Error("storage key must be bucket-local, not an s3 uri");
  }

  if (key.startsWith("/") || key.includes("\\") || key.includes("//")) {
    throw new Error(`unsafe storage key: ${key}`);
  }

  if (key.split("/").some((segment) => segment === "." || segment === ".." || segment.length === 0)) {
    throw new Error(`unsafe storage key path segment: ${key}`);
  }

  if (/[\u0000-\u001f\u007f]/.test(key)) {
    throw new Error("storage key must not contain control characters");
  }
}

function safeStoragePathSegment(segment: string): string {
  if (segment.length === 0 || segment !== segment.trim()) {
    throw new Error("storage path segment must be a non-empty trimmed string");
  }

  if (segment === "." || segment === ".." || /[\u0000-\u001f\u007f]/.test(segment)) {
    throw new Error(`unsafe storage path segment: ${segment}`);
  }

  return encodeURIComponent(segment);
}

/** A response body as chunks that can stop early (a Node stream or a web stream), or null when it offers neither. */
function boundedBodyChunks(body: unknown): { chunks: AsyncIterable<Uint8Array>; cancel: () => void } | null {
  if (!body || typeof body !== "object") return null;
  const candidate = body as { [Symbol.asyncIterator]?: unknown; destroy?: () => void; transformToWebStream?: () => ReadableStream<Uint8Array> };
  if (typeof candidate[Symbol.asyncIterator] === "function") {
    return { chunks: body as AsyncIterable<Uint8Array>, cancel: () => candidate.destroy?.() };
  }
  if (typeof candidate.transformToWebStream === "function") {
    const reader = candidate.transformToWebStream().getReader();
    return {
      chunks: { async *[Symbol.asyncIterator]() {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return;
          if (value) yield value;
        }
      } },
      cancel: () => { void reader.cancel().catch(() => undefined); candidate.destroy?.(); },
    };
  }
  return null;
}

function assertObjectWithinReadLimit(key: string, sizeBytes: number, maxBytes?: number): void {
  if (typeof maxBytes !== "number") {
    return;
  }

  if (!Number.isFinite(maxBytes) || maxBytes < 0) {
    throw new Error(`storage maxBytes must be a non-negative finite number for ${key}`);
  }

  if (sizeBytes > maxBytes) {
    throw new StorageObjectTooLargeError(key, sizeBytes, maxBytes);
  }
}

/** Headers stored with an object: an HTTP Expires date and user metadata (x-amz-meta-*). */
export interface StorageObjectOptions {
  expires?: Date;
  metadata?: Record<string, string>;
}

class MultipartUploadWriter extends Writable {
  readonly done: Promise<void>;

  private readonly client: S3Client;
  private readonly bucket: string;
  private readonly key: string;
  private readonly contentType: string;
  private readonly partSizeBytes: number;
  private readonly object: StorageObjectOptions;

  private readonly completedParts: Array<{ ETag?: string; PartNumber: number }> = [];
  private readonly pendingChunks: Buffer[] = [];

  private uploadId?: string;
  private totalBufferedBytes = 0;
  private nextPartNumber = 1;
  private bytesWritten = 0;
  private settled = false;
  private resolveDone!: () => void;
  private rejectDone!: (error: Error) => void;

  constructor(args: {
    client: S3Client;
    bucket: string;
    key: string;
    contentType: string;
    partSizeBytes?: number;
    object?: StorageObjectOptions;
  }) {
    super();
    this.object = args.object ?? {};
    this.client = args.client;
    this.bucket = args.bucket;
    this.key = args.key;
    this.contentType = args.contentType;
    this.partSizeBytes = Math.max(5 * 1024 * 1024, args.partSizeBytes ?? 8 * 1024 * 1024);
    this.done = new Promise<void>((resolve, reject) => {
      this.resolveDone = resolve;
      this.rejectDone = reject;
    });
  }

  override _write(
    chunk: string | Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void
  ): void {
    void this.handleWrite(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)).then(
      () => callback(),
      (error) => callback(toError(error))
    );
  }

  override _final(callback: (error?: Error | null) => void): void {
    void this.finishUpload().then(
      () => callback(),
      (error) => callback(toError(error))
    );
  }

  override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
    if (!error || this.settled) {
      callback(error);
      return;
    }

    void this.abortUpload(error).finally(() => callback(error));
  }

  private async handleWrite(chunk: Buffer): Promise<void> {
    this.pendingChunks.push(chunk);
    this.totalBufferedBytes += chunk.length;
    this.bytesWritten += chunk.length;

    while (this.totalBufferedBytes >= this.partSizeBytes) {
      await this.flushPart();
    }
  }

  private async finishUpload(): Promise<void> {
    try {
      if (!this.uploadId && this.bytesWritten === 0) {
        await this.client.send(
          new PutObjectCommand({
            Bucket: this.bucket,
            Key: this.key,
            Body: new Uint8Array(),
            ContentType: this.contentType,
            Expires: this.object.expires,
            Metadata: this.object.metadata
          })
        );
        this.settle();
        return;
      }

      await this.flushPart(true);
      if (!this.uploadId) {
        this.settle();
        return;
      }

      await this.client.send(
        new CompleteMultipartUploadCommand({
          Bucket: this.bucket,
          Key: this.key,
          UploadId: this.uploadId,
          MultipartUpload: {
            Parts: this.completedParts
          }
        })
      );
      this.settle();
    } catch (error) {
      await this.abortUpload(error);
      throw toError(error);
    }
  }

  private async flushPart(force = false): Promise<void> {
    if (this.totalBufferedBytes === 0) {
      return;
    }

    if (!force && this.totalBufferedBytes < this.partSizeBytes) {
      return;
    }

    // Cut exactly partSizeBytes for every non-final part: R2 (and other strict stores) reject
    // CompleteMultipartUpload with InvalidPart when non-trailing parts differ in length.
    const all =
      this.pendingChunks.length === 1
        ? this.pendingChunks[0]!
        : Buffer.concat(this.pendingChunks, this.totalBufferedBytes);
    const cut = force ? all.length : this.partSizeBytes;
    const body = all.subarray(0, cut);
    const rest = all.subarray(cut);
    this.pendingChunks.length = 0;
    this.totalBufferedBytes = rest.length;
    if (rest.length) this.pendingChunks.push(rest);

    const uploadId = await this.ensureUpload();
    const partNumber = this.nextPartNumber++;
    const response = await this.client.send(
      new UploadPartCommand({
        Bucket: this.bucket,
        Key: this.key,
        UploadId: uploadId,
        PartNumber: partNumber,
        Body: body,
        ContentLength: body.length
      })
    );

    this.completedParts.push({
      ETag: response.ETag,
      PartNumber: partNumber
    });
  }

  private async ensureUpload(): Promise<string> {
    if (this.uploadId) {
      return this.uploadId;
    }

    const response = await this.client.send(
      new CreateMultipartUploadCommand({
        Bucket: this.bucket,
        Key: this.key,
        ContentType: this.contentType,
        Expires: this.object.expires,
        Metadata: this.object.metadata
      })
    );

    if (!response.UploadId) {
      throw new Error(`failed to create multipart upload for ${this.key}`);
    }

    this.uploadId = response.UploadId;
    return this.uploadId;
  }

  private async abortUpload(cause?: unknown): Promise<void> {
    if (this.uploadId) {
      try {
        await this.client.send(
          new AbortMultipartUploadCommand({
            Bucket: this.bucket,
            Key: this.key,
            UploadId: this.uploadId
          })
        );
      } catch {
        // Best effort cleanup after an upload failure.
      }
    }

    this.settle(toError(cause ?? new Error(`multipart upload aborted for ${this.key}`)));
  }

  private settle(error?: Error): void {
    if (this.settled) {
      return;
    }
    this.settled = true;
    if (error) {
      this.rejectDone(error);
    } else {
      this.resolveDone();
    }
  }
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

/** A conditional write that found the key taken: 412 Precondition Failed, or 409 for a concurrent conditional write. */
function isConditionalConflict(error: unknown): boolean {
  const e = error as { name?: unknown; Code?: unknown; $metadata?: { httpStatusCode?: unknown } } | null;
  const status = e?.$metadata?.httpStatusCode;
  return status === 412 || status === 409 || e?.name === "PreconditionFailed" || e?.Code === "PreconditionFailed" || e?.name === "ConditionalRequestConflict";
}
