import { runWithPerfContext } from "../../../lib/perf-context.js";
import { randomUUID } from "node:crypto";
import { isDocumentLevelFailure } from "../../../lib/document-failure.js";
import { createClient } from "redis";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createWorkspaceAdmissionReader, modalCreateFailure, ModalWorkspaceAdmission, workspaceCreateMiddleware } from "./workspace-admission.js";

describe("Modal workspace admission configuration", () => {
  const readWorkspaceAdmission = createWorkspaceAdmissionReader();
  it("keeps existing installations opt-in and refuses a process-local fallback when enabled", () => {
    expect(readWorkspaceAdmission({})).toBeUndefined();
    expect(() => readWorkspaceAdmission({ DOCSLURP_MODAL_WORKSPACE_ADMISSION: "on" })).toThrow("shared Redis");
    const env = { DOCSLURP_MODAL_WORKSPACE_ADMISSION: "on", REDIS_URL: "redis://redis:6379" };
    const admission = readWorkspaceAdmission({ ...env, MODAL_ENVIRONMENT: "staging", DOCSLURP_MODAL_APP: "scanner" });
    expect(admission?.scope).toBe("default");
    expect(readWorkspaceAdmission({ ...env, MODAL_ENVIRONMENT: "production", DOCSLURP_MODAL_APP: "parser" })).toBe(admission);
  });

  it("separates a store outage and upstream resource exhaustion from ordinary VM errors", async () => {
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const admission = new ModalWorkspaceAdmission("test", async () => { throw new Error("connection lost"); });
      await expect(admission.acquire("parser", 900_000)).rejects.toMatchObject({ outcome: "store-unavailable", strikes: false });
      const exhausted = new Error("RESOURCE_EXHAUSTED: Concurrent sandbox limit (250) exceeded for the workspace");
      const failure = modalCreateFailure("scanner-restore", exhausted);
      expect(failure).toMatchObject({ outcome: "provider-capacity", strikes: false, cause: exhausted });
      expect(isDocumentLevelFailure(failure)).toBe(false);
      const transport = new Error("transport reset");
      expect(modalCreateFailure("scanner-restore", transport)).toBe(transport);
    } finally {
      log.mockRestore();
    }
  });

  it.each(["SandboxCreate", "SandboxCreateV2", "SandboxRestore", "SandboxRestoreV2"])("requires a lease at the actual %s RPC", async (name) => {
    const call = {
      method: { path: `/modal.client.ModalClient/${name}` },
      next: vi.fn(async function* () { return "sent"; }),
    } as unknown as Parameters<typeof workspaceCreateMiddleware>[0];
    await expect(workspaceCreateMiddleware(call, {}).next()).rejects.toThrow("dispatch deadline");
    expect(call.next).not.toHaveBeenCalled();

    const admission = new ModalWorkspaceAdmission("test", async () => [1, 1, 0]);
    const lease = await admission.acquire("parser", 900_000);
    await expect(lease.runCreate(() => workspaceCreateMiddleware(call, {}).next())).resolves.toMatchObject({ value: "sent" });
    expect(call.next).toHaveBeenCalledWith(call.request, expect.objectContaining({ retries: 0 }));
  });

  it("never retries a lookalike outside the allocation RPC or dispatches after release", async () => {
    const admission = new ModalWorkspaceAdmission("test", async () => [1, 1, 0]);
    const lease = await admission.acquire("reader", 60_000);
    const fail = vi.fn(async () => { throw new Error("Concurrent sandbox limit (250) exceeded for the workspace"); });
    await expect(lease.runCreate(fail)).rejects.toThrow("Concurrent");
    expect(fail).toHaveBeenCalledOnce();
    await lease.release();
    const call = { method: { path: "/modal.client.ModalClient/SandboxCreateV2" }, next: vi.fn() } as unknown as Parameters<typeof workspaceCreateMiddleware>[0];
    await expect(lease.runCreate(() => workspaceCreateMiddleware(call, {}).next())).rejects.toThrow("deadline");
    expect(call.next).not.toHaveBeenCalled();
  });

  it("only releases an explicit workspace-cap rejection when no SDK retry could have created a VM", async () => {
    const rejection = new Error("RESOURCE_EXHAUSTED: Concurrent sandbox limit (250) exceeded for the workspace");
    function rpc(error: Error) {
      return {
        method: { path: "/modal.client.ModalClient/SandboxCreateV2" },
        next: async function* () { throw error; },
      } as unknown as Parameters<typeof workspaceCreateMiddleware>[0];
    }
    const attempt = (error: Error) => workspaceCreateMiddleware(rpc(error), {}).next();
    const admission = new ModalWorkspaceAdmission("test", async () => [1, 1, 0]);
    const recovered = await admission.acquire("document", 900_000);
    const retry = vi.fn().mockImplementationOnce(() => attempt(rejection)).mockResolvedValue("created");
    await expect(recovered.runCreate(retry)).resolves.toBe("created");
    expect(retry).toHaveBeenCalledTimes(2);
    const denied = await admission.acquire("parser", 900_000);
    await expect(denied.runCreate(() => attempt(rejection))).rejects.toBe(rejection);
    expect(denied.mayReleaseRejectedCreate(rejection)).toBe(true);

    const uncertain = await admission.acquire("parser", 900_000);
    await uncertain.runCreate(async () => {
      await expect(attempt(new Error("connection lost"))).rejects.toThrow("connection lost");
      await expect(attempt(rejection)).rejects.toBe(rejection);
    });
    expect(uncertain.mayReleaseRejectedCreate(rejection)).toBe(false);
  });
});

const redisUrl = process.env.TEST_REDIS_URL;
describe.skipIf(!redisUrl)("Modal workspace admission over shared Redis", () => {
  const clients = [createClient({ url: redisUrl }), createClient({ url: redisUrl })];
  const testKeys: string[] = [];
  beforeAll(async () => {
    for (const client of clients) client.on("error", () => {});
    await Promise.all(clients.map((client) => client.connect()));
  });
  afterEach(async () => {
    if (testKeys.length) await clients[0]!.del(testKeys.splice(0));
  });
  afterAll(async () => {
    await Promise.all(clients.map((client) => client.quit()));
  });

  function fleet(limits: ConstructorParameters<typeof ModalWorkspaceAdmission>[2] = {}) {
    const scope = "test-" + randomUUID();
    const prefix = `docslurp:modal-workspace:{${scope}}`;
    const leases = `${prefix}:leases`;
    const queue = `${prefix}:queue`;
    testKeys.push(leases, queue);
    const workers = clients.map((client) => new ModalWorkspaceAdmission(scope, (command, signal) =>
      client.sendCommand(command, signal && { abortSignal: signal }), { limit: 1, ...limits }, new Set(["benchmark"])));
    return { a: workers[0]!, b: workers[1]!, leases, queue };
  }

  it("atomically enforces one fleet cap across two clients and resumes queued work on release", async () => {
    const { a, b, leases, queue } = fleet();
    const active = await a.acquire("parser", 900_000);
    const waiting = b.acquire("scanner-restore", 900_000);
    await vi.waitFor(async () => expect(await clients[0]!.zCard(queue)).toBe(1));
    expect(await clients[1]!.zCard(leases)).toBe(1);
    await active.release();
    await (await waiting).release();
    expect(await clients[0]!.zCard(leases)).toBe(0);
    expect(await clients[0]!.zCard(queue)).toBe(0);
  });

  it("lets background readers borrow idle slots and prioritizes recent customer demand across plugins", async () => {
    const { a, b, queue } = fleet();
    const background = () => runWithPerfContext({ runId: "r", orgId: "benchmark", scope: "document", stageName: "read", pushPerformance() {} },
      () => a.acquire("reader", 60_000));
    const active = await background();
    const next = background();
    await vi.waitFor(async () => expect(await clients[0]!.zCard(queue)).toBe(1));
    const customer = b.acquire("document-batch", 60_000);
    await vi.waitFor(async () => expect(await clients[0]!.zCard(queue)).toBe(2));
    await active.release();
    const winner = await Promise.race([customer.then(() => "customer"), next.then(() => "background")]);
    expect(winner).toBe("customer");
    await (await customer).release();
    await (await next).release();
  });

  it("refuses excess waiters and drops timed-out, aborted, and shutting-down work without releasing another VM", async () => {
    const { a, b, leases, queue } = fleet({ queueLimit: 1, maxWaitMs: 800 });
    const active = await a.acquire("probe", 900_000);
    const abort = new AbortController();
    const waiting = b.acquire("parser", 900_000, abort.signal);
    const cancellation = expect(waiting).rejects.toMatchObject({ name: "SandboxRunError" });
    await vi.waitFor(async () => expect(await clients[0]!.zCard(queue)).toBe(1));
    await expect(a.acquire("scanner-build", 900_000)).rejects.toMatchObject({ outcome: "queue-full" });
    abort.abort();
    await cancellation;
    await vi.waitFor(async () => expect(await clients[1]!.zCard(queue)).toBe(0));
    await expect(b.acquire("parser", 900_000)).rejects.toMatchObject({ outcome: "queue-timeout" });
    await vi.waitFor(async () => expect(await clients[1]!.zCard(queue)).toBe(0));

    const shutdown = expect(b.acquire("parser", 900_000)).rejects.toMatchObject({ sessionLevel: true });
    await vi.waitFor(async () => expect(await clients[0]!.zCard(queue)).toBe(1));
    b.stop();
    await shutdown;
    expect(await clients[0]!.zCard(leases)).toBe(1);
    await active.release();
  });

  it("shortens a known running VM's crash backstop and automatically reclaims expired slots", async () => {
    const { a, b, leases } = fleet({ lifetimeMarginMs: 3_000 });
    const active = await a.acquire("scanner-build", 900_000);
    const [reservation] = await clients[0]!.zRangeWithScores(leases, 0, -1);
    await active.started();
    const [confirmed] = await clients[0]!.zRangeWithScores(leases, 0, -1);
    expect(reservation!.score - confirmed!.score).toBeGreaterThan(20 * 60_000);
    // Model Redis time moving beyond the provider lifetime without sleeping through it.
    await clients[0]!.zAdd(leases, { score: 1, value: reservation!.value });
    const next = await b.acquire("parser", 900_000);
    await active.release(); // a late teardown cannot release a different worker's lease
    expect(await clients[0]!.zCard(leases)).toBe(1);
    await next.release();
  });
});
