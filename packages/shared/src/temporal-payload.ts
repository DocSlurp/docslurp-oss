import { AsyncLocalStorage } from "node:async_hooks";
import { createCipheriv, createDecipheriv, createSecretKey, randomBytes, type KeyObject } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { metrics } from "@opentelemetry/api";
import type { DataConverter, Payload, PayloadCodec, SerializationContext } from "@temporalio/common";

// Resolve from the workspace package in both the worker and the bundled web
// server. This also shares the SDK's Node protobuf module with other clients.
const sharedManifest = createRequire(import.meta.url).resolve("@docslurp/shared/package.json");
const sdkRequire = createRequire(sharedManifest);
const proto = sdkRequire("@temporalio/proto") as typeof import("@temporalio/proto");
const { ApplicationFailure } = sdkRequire("@temporalio/common") as typeof import("@temporalio/common");
const PayloadMessage = proto.temporal.api.common.v1.Payload;
const ENCODING = "binary/docslurp-aes256gcm-v1";
const encodingBytes = Buffer.from(ENCODING);
const WORKFLOW_ENCODING = "binary/docslurp-aes256gcm-workflow-v1";
const workflowEncodingBytes = Buffer.from(WORKFLOW_ENCODING);
const CLAIM_ENCODING = "binary/docslurp-aes256gcm-claim-v1";
const claimEncodingBytes = Buffer.from(CLAIM_ENCODING);
export const TEMPORAL_CLAIM_PREFIX = "temporal-payloads/v1/";
const DEFAULT_THRESHOLD = 128 * 1024;
const MIN_THRESHOLD = 4 * 1024;
const MAX_THRESHOLD = 1024 * 1024;
const MAX_OBJECT_BYTES = 16 * 1024 * 1024;
const INLINE_FALLBACK_MAX = 1024 * 1024;
const meter = metrics.getMeter("docslurp.temporal-payload");
const storageLatency = meter.createHistogram("temporal.payload.storage.duration", { unit: "ms" });
const inlineFallbacks = meter.createCounter("temporal.payload.storage.inline_fallback");
const STORAGE_SLOTS = 8;
const CLAIM_QUEUE_TIMEOUT_MS = 1_000;
const CLAIM_WRITE_BACKOFF_MS = 10_000;
class ClaimQueueTimeout extends Error {}
const MAX_CLAIM_BYTES = 512;
const entityId = "[a-zA-Z0-9_-]{1,128}";
const scopePattern = new RegExp(`^(?:org|run|document)/${entityId}$|^system$`);
const pipelineId = /^run-([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})(?:-pages-[a-f0-9]{8}-[0-9]+)?$/;
const pageRenderId = new RegExp(`^page-render:v3:(${entityId}):${entityId}:[0-9]+:(?:reader|export):(?:120|250)dpi$`);
const documentExportId = new RegExp(`^document-export:(${entityId})$`);
const materializeId = new RegExp(`^materialize:(${entityId}):[0-9a-z]+$`);

export interface TemporalClaimStore {
  put(key: string, ciphertext: Uint8Array): Promise<void>;
  get(key: string, expectedBytes: number): Promise<Uint8Array>;
}

const replayScope = new AsyncLocalStorage<true>();

/** The worker suppresses claim uploads for commands regenerated during replay. */
export function withoutTemporalClaimWrites<T>(run: () => T): T {
  return replayScope.run(true, run);
}

interface ClaimOptions {
  store: TemporalClaimStore;
  /** Return an org/<id>, run/<id>, document/<id> or system scope from trusted workflow identity. */
  scope(workflowId: string): string | undefined | Promise<string | undefined>;
}

/** Recognize tenant IDs already encoded in the app's stable workflow IDs. */
export function temporalPipelineClaimScope(
  workflowId: string,
  exportOrganization?: (exportId: string) => Promise<string | undefined>,
): ReturnType<ClaimOptions["scope"]> {
  const runId = pipelineId.exec(workflowId)?.[1] ?? pageRenderId.exec(workflowId)?.[1];
  if (runId) return `run/${runId}`;
  const documentId = materializeId.exec(workflowId)?.[1];
  if (documentId) return `document/${documentId}`;
  const exportId = documentExportId.exec(workflowId)?.[1];
  if (exportId && exportOrganization) {
    return exportOrganization(exportId).then((orgId) => orgId ? `org/${orgId}` : undefined);
  }
  return undefined;
}

function claimContext(context?: SerializationContext): { namespace: string; workflowId: string } | undefined {
  if (context?.type === "nexus" || !context?.workflowId) return undefined;
  return { namespace: context.namespace, workflowId: context.workflowId };
}

function encodeInline(bytes: Uint8Array, key: EncryptionKey, owner: ReturnType<typeof claimContext>): Payload {
  if (!owner) return wrap(key, encodingBytes, seal(bytes, key));
  return wrap(key, workflowEncodingBytes, seal(bytes, key,
    aad(WORKFLOW_ENCODING, key.idBytes.toString(), owner.namespace, owner.workflowId)));
}

function aad(...fields: string[]): Buffer {
  return Buffer.from(JSON.stringify(fields));
}

function wrap(key: EncryptionKey, encoding: Buffer, data: Buffer): Payload {
  return { metadata: { encoding: Buffer.from(encoding), "key-id": Buffer.from(key.idBytes) }, data };
}

function storageKey(scope: string, token: string): string {
  return `${TEMPORAL_CLAIM_PREFIX}${scope}/${token}`;
}
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const keyIdPattern = /^[a-zA-Z0-9_-]{1,64}$/;

interface EncryptionKey {
  key: KeyObject;
  idBytes: Buffer;
  aad: Buffer;
}

function readKeys(raw: string | undefined): Map<string, EncryptionKey> {
  const keys = new Map<string, EncryptionKey>();
  if (raw === undefined) return keys;
  let entries: unknown;
  try {
    entries = JSON.parse(raw);
  } catch {
    // JSON.parse errors can contain the secret input.
    throw new Error("TEMPORAL_PAYLOAD_KEYS must be a JSON object");
  }
  if (typeof entries !== "object" || entries === null || Array.isArray(entries)) {
    throw new Error("TEMPORAL_PAYLOAD_KEYS must be a JSON object");
  }
  const distinctKeys = new Set<string>();
  for (const [id, value] of Object.entries(entries)) {
    if (!keyIdPattern.test(id) || typeof value !== "string" || value.length !== 44) {
      throw new Error("Invalid Temporal payload key entry");
    }
    if (distinctKeys.has(value)) throw new Error("Temporal payload key IDs must use distinct keys");
    distinctKeys.add(value);
    const bytes = Buffer.from(value, "base64");
    try {
      if (bytes.length !== 32 || bytes.toString("base64") !== value) {
        throw new Error("Temporal payload keys must be canonical base64 AES-256 keys");
      }
      keys.set(id, {
        key: createSecretKey(bytes),
        idBytes: Buffer.from(id),
        aad: Buffer.from(`${ENCODING}\0${id}`),
      });
    } finally {
      bytes.fill(0);
    }
  }
  return keys;
}

function seal(data: Uint8Array, key: EncryptionKey, aad = key.aad): Buffer {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key.key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ciphertext = cipher.update(data);
  cipher.final();
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]);
}

function open(data: Uint8Array | null | undefined, key: EncryptionKey, aad = key.aad): Buffer {
  if (!data || data.length < NONCE_BYTES + TAG_BYTES) throw new Error("Malformed encrypted Temporal payload");
  const decipher = createDecipheriv("aes-256-gcm", key.key, data.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES });
  decipher.setAAD(aad);
  decipher.setAuthTag(data.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));
  const plaintext = decipher.update(data.subarray(NONCE_BYTES + TAG_BYTES));
  try {
    decipher.final();
    return plaintext;
  } catch {
    plaintext.fill(0);
    throw new Error("Temporal payload authentication failed");
  }
}

/** Hosted deploys attest the active key after verifying the decoder fleet. */
export function assertTemporalPayloadWriteGate(env: NodeJS.ProcessEnv = process.env): void {
  if (!env.FLY_APP_NAME) return;
  if (env.TEMPORAL_PAYLOAD_REQUIRE_CONFIG === "on" &&
      (!env.TEMPORAL_PAYLOAD_KEYS || !env.TEMPORAL_PAYLOAD_ACTIVE_KEY_ID ||
       !env.TEMPORAL_PAYLOAD_ENCRYPTION || !env.TEMPORAL_PAYLOAD_CLAIM_CHECK)) {
    throw new Error("Temporal payload release requires explicit mode and keyring configuration");
  }
  if (env.TEMPORAL_PAYLOAD_ENCRYPTION === "on" &&
      (!env.TEMPORAL_PAYLOAD_ACTIVE_KEY_ID ||
       env.TEMPORAL_PAYLOAD_VERIFIED_KEY_ID !== env.TEMPORAL_PAYLOAD_ACTIVE_KEY_ID)) {
    throw new Error("Temporal payload writes require the active key to pass fleet verification");
  }
  if (env.TEMPORAL_PAYLOAD_CLAIM_CHECK === "on" &&
      (!env.TEMPORAL_PAYLOAD_BUCKET || env.TEMPORAL_PAYLOAD_VERIFIED_BUCKET !== env.TEMPORAL_PAYLOAD_BUCKET)) {
    throw new Error("Temporal claim writes require a verified bucket lifecycle");
  }
}

/** Node-side only. Workflow bundles load the failure converter separately and never receive keys. */
export function createTemporalDataConverter(
  env: NodeJS.ProcessEnv = process.env,
  claims?: ClaimOptions,
): DataConverter {
  const mode = env.TEMPORAL_PAYLOAD_ENCRYPTION ?? "off";
  if (mode !== "off" && mode !== "on") throw new Error("TEMPORAL_PAYLOAD_ENCRYPTION must be off or on");
  const keys = readKeys(env.TEMPORAL_PAYLOAD_KEYS);
  const activeId = env.TEMPORAL_PAYLOAD_ACTIVE_KEY_ID;
  const activeKey = activeId === undefined ? undefined : keys.get(activeId);
  if ((mode === "on" || activeId !== undefined) && !activeKey) {
    throw new Error("TEMPORAL_PAYLOAD_ACTIVE_KEY_ID must name a configured payload key");
  }

  const claimMode = env.TEMPORAL_PAYLOAD_CLAIM_CHECK ?? "off";
  if (claimMode !== "on" && claimMode !== "off") throw new Error("TEMPORAL_PAYLOAD_CLAIM_CHECK must be off or on");
  if (claimMode === "on" && (mode !== "on" || !claims)) {
    throw new Error("Temporal claim-check writes require encryption and an object store");
  }
  const threshold = env.TEMPORAL_PAYLOAD_THRESHOLD_BYTES === undefined
    ? DEFAULT_THRESHOLD : Number(env.TEMPORAL_PAYLOAD_THRESHOLD_BYTES);
  if (!Number.isSafeInteger(threshold) || threshold < MIN_THRESHOLD || threshold > MAX_THRESHOLD) {
    throw new Error("Invalid TEMPORAL_PAYLOAD_THRESHOLD_BYTES");
  }

  // Bound storage operation concurrency across all queues on this process's converter.
  // Do not let a large claim backlog hold an unbounded number of workflow slots.
  let activeOperations = 0;
  let claimsBlockedUntil = 0;
  const waiters = new Set<() => void>();
  async function withStorageSlot<T>(operation: "put" | "get", run: () => Promise<T>, mayFallBack = false): Promise<T> {
    const started = performance.now();
    if (activeOperations < STORAGE_SLOTS) {
      activeOperations++;
    } else {
      await new Promise<void>((resolve, reject) => {
        const release = () => {
          if (timeout) clearTimeout(timeout);
          resolve();
        };
        // Claims already in history have no inline fallback. Queue them even
        // under burst load, while bounding individual requests in the store.
        const timeout = mayFallBack ? setTimeout(() => {
          waiters.delete(release);
          storageLatency.record(performance.now() - started, { operation, outcome: "queue_timeout" });
          reject(new ClaimQueueTimeout("Temporal payload storage queue timed out"));
        }, CLAIM_QUEUE_TIMEOUT_MS) : undefined;
        waiters.add(release);
      });
    }
    let outcome = "ok";
    try {
      return await run();
    } catch (error) {
      outcome = "error";
      throw error;
    } finally {
      const next = waiters.values().next().value;
      if (next) {
        waiters.delete(next);
        next();
      } else {
        activeOperations--;
      }
      storageLatency.record(performance.now() - started, { operation, outcome });
    }
  }

  function inlineAfterWriteFailure(bytes: Uint8Array, key: EncryptionKey, owner: ReturnType<typeof claimContext>, reason: string): Payload {
    if (bytes.length > INLINE_FALLBACK_MAX) throw new Error("Temporal payload storage write failed");
    inlineFallbacks.add(1, { reason });
    return encodeInline(bytes, key, owner);
  }

  async function encodeClaim(claims: ClaimOptions, bytes: Uint8Array, key: EncryptionKey, context?: SerializationContext): Promise<Payload> {
    const owner = claimContext(context);
    let scope: string | undefined;
    try {
      scope = owner && await claims.scope(owner.workflowId);
    } catch {
      throw new Error("Temporal payload storage scope resolution failed");
    }
    // Some SDK paths have no trusted context, and unknown workflows may be
    // tenant-owned. Keep those payloads inline and encrypted.
    if (!owner || scope === undefined) return encodeInline(bytes, key, owner);
    if (!scopePattern.test(scope)) throw new Error("Invalid Temporal payload storage scope");
    if (bytes.length > MAX_OBJECT_BYTES - NONCE_BYTES - TAG_BYTES) throw new Error("Temporal payload exceeds claim size limit");
    if (performance.now() < claimsBlockedUntil) return inlineAfterWriteFailure(bytes, key, owner, "backoff");
    const token = randomBytes(16).toString("hex");
    const objectKey = storageKey(scope, token);
    const id = key.idBytes.toString();
    const reference = Buffer.from(`${scope}:${token}:${bytes.length + NONCE_BYTES + TAG_BYTES}`);
    const pointer = seal(reference, key, aad(CLAIM_ENCODING, "claim", id, owner.namespace, owner.workflowId));
    try {
      await withStorageSlot("put", () => claims.store.put(objectKey,
        seal(bytes, key, aad(CLAIM_ENCODING, "object", id, objectKey))), bytes.length <= INLINE_FALLBACK_MAX);
    } catch (error) {
      if (error instanceof ClaimQueueTimeout) return inlineAfterWriteFailure(bytes, key, owner, "queue_timeout");
      // Retain the encrypted inline path for payloads safely below Temporal's
      // per-payload limit. Large inputs fail without writing an invalid claim.
      claimsBlockedUntil = performance.now() + CLAIM_WRITE_BACKOFF_MS;
      return inlineAfterWriteFailure(bytes, key, owner, "storage_unavailable");
    }
    return wrap(key, claimEncodingBytes, pointer);
  }

  async function decodeClaim(payload: Payload, key: EncryptionKey, context?: SerializationContext): Promise<Payload> {
    const owner = claimContext(context);
    if (!claims || !owner) throw new Error("Missing Temporal claim store or workflow identity");
    if (!payload.data || payload.data.length > MAX_CLAIM_BYTES) throw new Error("Invalid Temporal payload claim");
    const id = key.idBytes.toString();
    const reference = open(payload.data, key, aad(CLAIM_ENCODING, "claim", id, owner.namespace, owner.workflowId));
    const [scope, token, size, extra] = reference.toString().split(":");
    const expectedBytes = Number(size);
    if (!scope || !scopePattern.test(scope) || !token || !/^[a-f0-9]{32}$/.test(token) ||
        !Number.isSafeInteger(expectedBytes) || expectedBytes < NONCE_BYTES + TAG_BYTES ||
        expectedBytes > MAX_OBJECT_BYTES || extra !== undefined) {
      throw new Error("Invalid Temporal payload claim");
    }
    const objectKey = storageKey(scope, token);
    return withStorageSlot("get", async () => {
      const ciphertext = await claims.store.get(objectKey, expectedBytes).catch(() => {
        throw ApplicationFailure.create({
          message: "Temporal payload storage read failed",
          type: "TemporalClaimStorageUnavailable",
          nextRetryDelay: "30 seconds",
        });
      });
      if (ciphertext.length !== expectedBytes) throw new Error("Temporal claim object length mismatch");
      return PayloadMessage.decode(open(ciphertext, key, aad(CLAIM_ENCODING, "object", id, objectKey)));
    });
  }

  const codec: PayloadCodec = {
    async encode(payloads, context) {
      if (!activeKey || mode === "off") return payloads;
      const encoded: Payload[] = [];
      for (const payload of payloads) {
        const bytes = PayloadMessage.encode(payload).finish();
        encoded.push(claimMode === "on" && claims && bytes.length > threshold && !replayScope.getStore()
          ? await encodeClaim(claims, bytes, activeKey, context)
          : encodeInline(bytes, activeKey, claimContext(context)));
      }
      return encoded;
    },
    async decode(payloads, context) {
      const decoded = payloads.slice();
      const claimReads: Array<() => Promise<void>> = [];
      for (const [index, payload] of payloads.entries()) {
        const encoding = payload.metadata?.encoding;
        const isClaim = encoding != null && claimEncodingBytes.equals(encoding);
        const bound = encoding != null && workflowEncodingBytes.equals(encoding);
        if (!isClaim && !bound && (!encoding || !encodingBytes.equals(encoding))) {
          continue;
        }
        const id = payload.metadata?.["key-id"];
        const key = id && id.length <= 64 ? keys.get(Buffer.from(id).toString("utf8")) : undefined;
        if (!key) throw new Error("Unknown Temporal payload key ID");
        const owner = bound && claimContext(context);
        if (bound && !owner) throw new Error("Missing Temporal payload workflow identity");
        if (isClaim) {
          claimReads.push(async () => { decoded[index] = await decodeClaim(payload, key, context); });
        } else {
          decoded[index] = PayloadMessage.decode(open(payload.data, key, owner
            ? aad(WORKFLOW_ENCODING, key.idBytes.toString(), owner.namespace, owner.workflowId)
            : undefined));
        }
      }
      for (let index = 0; index < claimReads.length; index += 4) {
        await Promise.all(claimReads.slice(index, index + 4).map(read => read()));
      }
      return decoded;
    },
  };
  return {
    payloadCodecs: [codec],
    failureConverterPath: mode === "on"
      ? join(dirname(sharedManifest), "dist", "temporal-payload-failure.cjs")
      : undefined,
  };
}
