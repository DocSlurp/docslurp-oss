import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { Context } from "@temporalio/activity";
import { Client } from "@temporalio/client";
import { ApplicationFailure } from "@temporalio/common";
import { TestWorkflowEnvironment } from "@temporalio/testing";
import { Runtime, DefaultLogger } from "@temporalio/worker";
import { createTemporalDataConverter } from "@docslurp/shared/temporal-payload";
import { expect, it } from "vitest";
import { TemporalPayloadWorker as Worker } from "./payload-worker.js";

const workflowsPath = fileURLToPath(new URL("./testdata/payload-workflows.ts", import.meta.url));

it.skipIf(process.env.RUN_TEMPORAL_PAYLOAD_INTEGRATION !== "1")("continues and replays mixed histories across rotation", async () => {
  Runtime.install({ logger: new DefaultLogger("ERROR") });
  const server = await TestWorkflowEnvironment.createLocal({
    server: { namespace: "synthetic-payloads", startupTimeout: "30 seconds", executable: { type: "cached-download", downloadDir: process.env.TMPDIR } },
  });
  try {
    const keyRing = JSON.stringify({ old: Buffer.alloc(32, 1).toString("base64"), next: Buffer.alloc(32, 2).toString("base64") });
    const writeEnv = { TEMPORAL_PAYLOAD_ENCRYPTION: "on", TEMPORAL_PAYLOAD_KEYS: keyRing };
    const objects = new Map<string, Uint8Array>();
    const claims = {
      scope: () => "org/synthetic",
      store: {
        async put(key: string, value: Uint8Array) { objects.set(key, value); },
        async get(key: string) {
          const value = objects.get(key);
          if (!value) throw new Error("missing synthetic claim");
          return value;
        },
      },
    };
    const old = createTemporalDataConverter({ ...writeEnv, TEMPORAL_PAYLOAD_ACTIVE_KEY_ID: "old" }, claims);
    const next = createTemporalDataConverter({
      ...writeEnv, TEMPORAL_PAYLOAD_ACTIVE_KEY_ID: "next", TEMPORAL_PAYLOAD_CLAIM_CHECK: "on",
    }, claims);
    const readOnly = createTemporalDataConverter({ TEMPORAL_PAYLOAD_KEYS: keyRing }, claims);
    const client = (dataConverter = readOnly) => new Client({
      connection: server.connection, namespace: server.namespace, dataConverter,
    });
    const taskQueue = "codec-replay";
    const workflowId = `run-${randomUUID()}`;
    const large = "synthetic large payload ".repeat(7_000);
    const worker = await Worker.create({
      connection: server.nativeConnection, namespace: server.namespace, taskQueue, workflowsPath, dataConverter: next,
      activities: {
        async roundTrip(value: string) {
          const context = Context.current();
          if (value === large && context.info.attempt === 1) {
            context.heartbeat(value);
            throw ApplicationFailure.retryable("synthetic retry");
          }
          if (value === large) expect(context.info.heartbeatDetails).toBe(large);
          return value;
        },
      },
    });

    const history = await worker.runUntil(async () => {
      const handle = await client().workflow.start("mixedPayloads", {
        taskQueue, workflowId, args: ["original plaintext"], memo: { before: "plaintext memo" },
      });
      expect((await handle.describe()).memo).toEqual({ before: "plaintext memo" });
      const rotated = client(next).workflow.getHandle(workflowId);
      expect(await rotated.query("echo", large)).toBe(large);
      expect(await rotated.executeUpdate("echo", { args: [large] })).toBe(large);
      await client(old).workflow.getHandle(workflowId).signal("add", "old key");
      await rotated.signal("add", large);
      expect(await handle.result()).toEqual(["original plaintext", "old key", large]);

      const failure = await client(next).workflow.start("failWithDetails", {
        taskQueue, workflowId: `run-${randomUUID()}`, memo: { protected: large },
      });
      const readerHandle = client().workflow.getHandle(failure.workflowId);
      expect((await readerHandle.describe()).memo).toEqual({ protected: large });
      await expect(readerHandle.result()).rejects.toMatchObject({ cause: { message: "synthetic workflow failure", details: ["synthetic failure detail"] } });
      const failed = (await failure.fetchHistory()).events?.find(e => e.workflowExecutionFailedEventAttributes);
      const raw = failed?.workflowExecutionFailedEventAttributes?.failure;
      expect(raw?.message).toBe("Encoded failure");
      expect(raw?.stackTrace ?? "").toBe("");
      expect(Buffer.from(raw?.encodedAttributes?.metadata?.encoding ?? []).toString())
        .toBe("binary/docslurp-aes256gcm-workflow-v1");
      expect(objects.size).toBeGreaterThan(4);

      const child = await client(next).workflow.start("childRoundTrip", {
        taskQueue, workflowId: `run-${randomUUID()}`, args: [large],
      });
      expect(await client().workflow.getHandle(child.workflowId).result()).toBe(large);
      const failedChild = await client(next).workflow.start("childFailure", { taskQueue, workflowId: `run-${randomUUID()}` });
      await expect(client().workflow.getHandle(failedChild.workflowId).result()).rejects.toMatchObject({
        cause: { cause: { message: "synthetic workflow failure", details: ["synthetic failure detail"] } },
      });
      return handle.fetchHistory();
    });
    const signals = history.events?.flatMap(event => event.workflowExecutionSignaledEventAttributes?.input?.payloads ?? []);
    expect(signals?.map(payload => Buffer.from(payload.metadata?.["key-id"] ?? []).toString())).toEqual(["old", "next"]);
    expect(Buffer.from(history.events?.[0]?.workflowExecutionStartedEventAttributes?.input?.payloads?.[0].metadata?.encoding ?? []).toString())
      .toBe("json/plain");
    // SDK 1.25 forwards namespace at runtime although ReplayWorkerOptions
    // does not declare it. Authentication must use the original namespace.
    const replayOptions = { workflowsPath, namespace: server.namespace };
    await Worker.runReplayHistory({ ...replayOptions, dataConverter: readOnly }, history, workflowId);
    const objectsBeforeReplay = objects.size;
    await Worker.runReplayHistory({ ...replayOptions, dataConverter: next }, history, workflowId);
    expect(objects.size).toBe(objectsBeforeReplay);
  } finally {
    await server.teardown();
  }
}, 120_000);
