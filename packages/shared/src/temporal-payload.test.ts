import { describe, expect, it, vi } from "vitest";
import { defaultPayloadConverter, type Payload, type WorkflowSerializationContext } from "@temporalio/common";
import { temporal } from "@temporalio/proto";
import { assertTemporalPayloadWriteGate, createTemporalDataConverter, temporalPipelineClaimScope } from "./temporal-payload.js";

const keys = JSON.stringify({ old: Buffer.alloc(32, 1).toString("base64"), next: Buffer.alloc(32, 2).toString("base64") });
const plain = { data: Buffer.from("synthetic text"), metadata: { encoding: Buffer.from("binary/plain"), other: Buffer.from([0, 255]) } };
const owner: WorkflowSerializationContext = { type: "workflow", namespace: "test", workflowId: "run-1" };
const nextKey = { TEMPORAL_PAYLOAD_KEYS: keys, TEMPORAL_PAYLOAD_ENCRYPTION: "on", TEMPORAL_PAYLOAD_ACTIVE_KEY_ID: "next" };
const asBytes = (payload: Payload) => temporal.api.common.v1.Payload.encode(payload).finish();

describe("Temporal payload codec", () => {
  it("passes through plaintext exactly and reads both key generations with writes off", async () => {
    const reader = createTemporalDataConverter({ TEMPORAL_PAYLOAD_KEYS: keys });
    const old = createTemporalDataConverter({ ...nextKey, TEMPORAL_PAYLOAD_ACTIVE_KEY_ID: "old" });
    const next = createTemporalDataConverter(nextKey);
    const payloads = [plain, defaultPayloadConverter.toPayload(undefined)];
    expect(await reader.payloadCodecs![0].encode(payloads)).toBe(payloads);
    expect(reader.failureConverterPath).toBeUndefined();
    const [oldPayload] = await old.payloadCodecs![0].encode([plain]);
    const [newPayload, encryptedNull] = await next.payloadCodecs![0].encode(payloads);
    expect(oldPayload.metadata?.["key-id"]).toEqual(Buffer.from("old"));
    expect(newPayload.metadata?.["key-id"]).toEqual(Buffer.from("next"));
    const decoded = await reader.payloadCodecs![0].decode([plain, oldPayload, newPayload, encryptedNull]);
    expect(decoded[0]).toBe(plain);
    expect(decoded.map(asBytes)).toEqual([plain, plain, ...payloads].map(asBytes));
  });

  it("randomizes encryption and rejects missing keys, substituted keys and modified bytes", async () => {
    const codec = createTemporalDataConverter(nextKey).payloadCodecs![0];
    const [first, second] = await codec.encode([plain, plain]);
    expect(Buffer.from(first.data!).subarray(0, 12)).not.toEqual(Buffer.from(second.data!).subarray(0, 12));
    expect(Buffer.from(first.data!).includes(plain.data)).toBe(false);
    const unkeyed = createTemporalDataConverter({}).payloadCodecs![0];
    await expect(unkeyed.decode([first])).rejects.toThrow("Unknown Temporal payload key ID");
    await expect(codec.decode([{ ...first, metadata: { ...first.metadata, "key-id": Buffer.from("old") } }]))
      .rejects.toThrow("authentication failed");
    const corrupted = Buffer.from(first.data!);
    corrupted[corrupted.length - 1] ^= 1;
    await expect(codec.decode([{ ...first, data: corrupted }])).rejects.toThrow("authentication failed");
  });

  it("refuses invalid config without including key material in errors", () => {
    expect(() => createTemporalDataConverter({ TEMPORAL_PAYLOAD_KEYS: "PRIVATE_VALUE" }))
      .toThrow(/^TEMPORAL_PAYLOAD_KEYS must be a JSON object$/);
    expect(() => createTemporalDataConverter({ ...nextKey, TEMPORAL_PAYLOAD_KEYS: "{}" })).toThrow("must name a configured");
    expect(() => createTemporalDataConverter({ ...nextKey, TEMPORAL_PAYLOAD_CLAIM_CHECK: "on" })).toThrow("object store");
    expect(() => createTemporalDataConverter({ ...nextKey, TEMPORAL_PAYLOAD_THRESHOLD_BYTES: "0" })).toThrow("THRESHOLD_BYTES");
  });

  it("authenticates the workflow before fetching and rejects swapped ciphertext", async () => {
    const objects = new Map<string, Uint8Array>();
    const store = {
      put: vi.fn(async (key: string, bytes: Uint8Array) => { objects.set(key, bytes); }),
      get: vi.fn(async (key: string) => objects.get(key)!),
    };
    const claims = { store, scope: (id: string) => id === owner.workflowId ? "org/org-one" : "org/org-two" };
    const writer = createTemporalDataConverter({
      ...nextKey, TEMPORAL_PAYLOAD_CLAIM_CHECK: "on", TEMPORAL_PAYLOAD_THRESHOLD_BYTES: "4096",
    }, claims).payloadCodecs![0];
    const reader = createTemporalDataConverter({ TEMPORAL_PAYLOAD_KEYS: keys }, claims).payloadCodecs![0];
    const large = defaultPayloadConverter.toPayload("synthetic".repeat(600));
    await writer.encode([plain], owner);
    expect(store.put).not.toHaveBeenCalled();

    const [first, second] = await writer.encode([large, large], owner);
    const [[firstKey, firstBytes], [secondKey, secondBytes]] = store.put.mock.calls;
    expect(firstKey).toMatch(/^temporal-payloads\/v1\/org\/org-one\/[0-9a-f]{32}$/);
    expect(Buffer.from(firstBytes).includes(Buffer.from("synthetic"))).toBe(false);
    expect(first.data!.length).toBeLessThan(128);
    await expect(reader.decode([first], { ...owner, workflowId: "run-2" })).rejects.toThrow("authentication failed");
    await expect(reader.decode([first], { ...owner, namespace: "other" })).rejects.toThrow("authentication failed");
    await expect(reader.decode([first])).rejects.toThrow("workflow identity");
    expect(store.get).not.toHaveBeenCalled();

    const [roundTrip] = await reader.decode([second], owner);
    expect(asBytes(roundTrip)).toEqual(asBytes(large));
    objects.set(firstKey, secondBytes);
    await expect(reader.decode([first], owner)).rejects.toThrow("authentication failed");
    objects.delete(secondKey);
    store.get.mockRejectedValueOnce(new Error("secret storage detail"));
    await expect(reader.decode([second], owner)).rejects.toMatchObject({
      message: "Temporal payload storage read failed",
      type: "TemporalClaimStorageUnavailable",
      nextRetryDelay: "30 seconds",
    });
  });

  it("binds inline ciphertext to the workflow and rejects incomplete hosted writer config", async () => {
    const codec = createTemporalDataConverter(nextKey).payloadCodecs![0];
    const [ciphertext] = await codec.encode([plain], owner);
    await expect(codec.decode([ciphertext], { ...owner, workflowId: "foreign" })).rejects.toThrow("authentication failed");
    const [decoded] = await codec.decode([ciphertext], owner);
    expect(asBytes(decoded)).toEqual(asBytes(plain));

    const fly = { ...nextKey, FLY_APP_NAME: "synthetic", TEMPORAL_PAYLOAD_REQUIRE_CONFIG: "on" };
    expect(() => assertTemporalPayloadWriteGate(fly)).toThrow("explicit mode");
    const writers = { ...fly, TEMPORAL_PAYLOAD_CLAIM_CHECK: "off" };
    expect(() => assertTemporalPayloadWriteGate(writers)).toThrow("fleet verification");
    expect(() => assertTemporalPayloadWriteGate({ ...writers, TEMPORAL_PAYLOAD_VERIFIED_KEY_ID: "next" })).not.toThrow();
  });

  it("queues concurrent claim reads and writes within the storage cap", async () => {
    let active = 0;
    let peak = 0;
    const objects = new Map<string, Uint8Array>();
    const delayed = async () => {
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
    };
    const claims = {
      scope: () => "org/synthetic",
      store: {
        async put(key: string, bytes: Uint8Array) { await delayed(); objects.set(key, bytes); },
        async get(key: string) { await delayed(); return objects.get(key)!; },
      },
    };
    const codec = createTemporalDataConverter({
      ...nextKey, TEMPORAL_PAYLOAD_CLAIM_CHECK: "on", TEMPORAL_PAYLOAD_THRESHOLD_BYTES: "4096",
    }, claims).payloadCodecs![0];
    const value = defaultPayloadConverter.toPayload("payload".repeat(800));
    const input = Array.from({ length: 24 }, () => [value]);
    const encoded = await Promise.all(input.map(payloads => codec.encode(payloads, owner)));
    expect(objects.size).toBe(input.length);
    const decoded = await Promise.all(encoded.map(payloads => codec.decode(payloads, owner)));
    expect(decoded.flat().map(asBytes)).toEqual(input.flat().map(asBytes));
    expect(peak).toBe(8);
  });

  it("keeps large writes queued and treats wait expiry as capacity, not a storage outage", async () => {
    vi.useFakeTimers();
    let unblock!: () => void;
    const held = new Promise<void>(resolve => { unblock = resolve; });
    const put = vi.fn(async () => { await held; });
    const codec = createTemporalDataConverter({
      ...nextKey, TEMPORAL_PAYLOAD_CLAIM_CHECK: "on", TEMPORAL_PAYLOAD_THRESHOLD_BYTES: "4096",
    }, { scope: () => "system", store: { put, get: vi.fn() } }).payloadCodecs![0];
    try {
      const small = defaultPayloadConverter.toPayload("payload".repeat(800));
      const oversized = defaultPayloadConverter.toPayload(Buffer.alloc(2 * 1024 * 1024));
      const first = Array.from({ length: 8 }, () => codec.encode([small], owner));
      const fallback = codec.encode([small], owner);
      const largeWrite = codec.encode([oversized], owner);
      await vi.advanceTimersByTimeAsync(1_001);
      expect(put).toHaveBeenCalledTimes(8);
      const [inline] = await fallback;
      expect(Buffer.from(inline.metadata!.encoding).toString()).toBe("binary/docslurp-aes256gcm-workflow-v1");
      unblock();
      await Promise.all([...first, largeWrite]);
      expect(put).toHaveBeenCalledTimes(9);
      await codec.encode([small], owner);
      expect(put).toHaveBeenCalledTimes(10);
    } finally {
      unblock();
      vi.useRealTimers();
    }
  });

  it("stops retrying claim writes during an outage and never falls back above the inline limit", async () => {
    const put = vi.fn(async () => { throw new Error("synthetic storage outage"); });
    const codec = createTemporalDataConverter({
      ...nextKey, TEMPORAL_PAYLOAD_CLAIM_CHECK: "on", TEMPORAL_PAYLOAD_THRESHOLD_BYTES: "4096",
    }, { scope: () => "system", store: { put, get: vi.fn() } }).payloadCodecs![0];
    const value = defaultPayloadConverter.toPayload("payload".repeat(800));
    const repeated = [value, value, value];
    const encoded = await codec.encode(repeated, owner);
    expect(put).toHaveBeenCalledTimes(1);
    expect((await codec.decode(encoded, owner)).map(asBytes)).toEqual(repeated.map(asBytes));
    await expect(codec.encode([defaultPayloadConverter.toPayload(Buffer.alloc(2 * 1024 * 1024))], owner))
      .rejects.toThrow("storage write failed");
    expect(put).toHaveBeenCalledTimes(1);
  });

  it("uses tenant identifiers only from recognized workflow identities", async () => {
    const run = "3ea68941-0ac7-433b-b8a1-4577d0d9e557";
    expect(temporalPipelineClaimScope(`run-${run}`)).toBe(`run/${run}`);
    expect(temporalPipelineClaimScope(`run-${run}-pages-0123abcd-3`)).toBe(`run/${run}`);
    expect(temporalPipelineClaimScope(`page-render:v3:${run}:doc:1:reader:120dpi`)).toBe(`run/${run}`);
    expect(temporalPipelineClaimScope("materialize:doc:1abcdefgh")).toBe("document/doc");
    expect(temporalPipelineClaimScope("run-../../foreign")).toBeUndefined();
    expect(temporalPipelineClaimScope("system-backup")).toBeUndefined();
    await expect(temporalPipelineClaimScope("document-export:id", async () => "org-id")).resolves.toBe("org/org-id");
  });
});
