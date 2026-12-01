import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { createTemporalClaimStore } from "./temporal-claim-s3.js";
import { resolveObjectStorageConfig } from "./connection-uri.js";

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@aws-sdk/client-s3", () => ({
  S3Client: class { send = send; },
  PutObjectCommand: class { constructor(readonly input: unknown) {} },
  GetObjectCommand: class { constructor(readonly input: unknown) {} },
  DeleteObjectCommand: class { constructor(readonly input: unknown) {} },
}));

it("uses the dedicated bucket and bounds object reads by authenticated size", async () => {
  const store = createTemporalClaimStore(resolveObjectStorageConfig({}), {
    TEMPORAL_PAYLOAD_BUCKET: "synthetic-claims",
  })!;
  const path = "temporal-payloads/v1/org/test/token";
  const data = Buffer.from([1, 3, 5]);
  send.mockResolvedValueOnce({});
  await store.put(path, data);
  expect(send.mock.calls[0][0].input).toMatchObject({ Bucket: "synthetic-claims", Key: path, Body: data });
  send.mockResolvedValueOnce({ ContentLength: 3, Body: Readable.from([data]) });
  await expect(store.get(path, 3)).resolves.toEqual(data);
  const wrongLength = Readable.from([data]);
  send.mockResolvedValueOnce({ ContentLength: 6, Body: wrongLength });
  await expect(store.get(path, 3)).rejects.toThrow("length mismatch");
  expect(wrongLength.destroyed).toBe(true);
  send.mockResolvedValueOnce({ ContentLength: 3, Body: Readable.from([data.subarray(0, 1)]) });
  await expect(store.get(path, 3)).rejects.toThrow("length mismatch");
  send.mockResolvedValueOnce({ ContentLength: 3, Body: Readable.from([Buffer.alloc(4)]) });
  await expect(store.get(path, 3)).rejects.toThrow("length mismatch");
});


it("probes put, get and delete with one synthetic object in the dedicated bucket", async () => {
  send.mockClear();
  let object: Buffer;
  send.mockImplementationOnce(async command => {
    object = command.input.Body;
    return {};
  }).mockImplementationOnce(async () => ({
    ContentLength: object.length, Body: Readable.from([object]),
  })).mockResolvedValueOnce({});
  const store = createTemporalClaimStore(resolveObjectStorageConfig({}), { TEMPORAL_PAYLOAD_BUCKET: "synthetic-claims" })!;
  await expect(store.probe()).resolves.toBeUndefined();
  const keys = send.mock.calls.map(([command]) => command.input.Key);
  expect(keys).toHaveLength(3);
  expect(new Set(keys).size).toBe(1);
  expect(keys[0]).toMatch(/^temporal-payloads\/v1\/system\/probe-/);
});
