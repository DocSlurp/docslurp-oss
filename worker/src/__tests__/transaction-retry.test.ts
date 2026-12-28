import { describe, expect, it } from "vitest";

import { isRetryableTransactionError, lockConflictFingerprint, retryTransaction } from "../db/transaction-retry.js";

const pgError = (code: string) => Object.assign(new Error(code), { code });

describe("retryTransaction", () => {
  const quiet = { sleep: async () => undefined, log: () => undefined, random: () => 0 };

  it("retries deadlock and serialization victims, then returns the result", async () => {
    const failures = [pgError("40P01"), pgError("40001")];
    const attempts: number[] = [];
    const result = await retryTransaction("t", async (attempt) => {
      attempts.push(attempt);
      const failure = failures.shift();
      if (failure) throw failure;
      return "ok";
    }, quiet);
    expect(result).toBe("ok");
    expect(attempts).toEqual([1, 2, 3]);
  });

  it("does not retry other errors", async () => {
    let calls = 0;
    await expect(retryTransaction("t", async () => {
      calls++;
      throw pgError("23505");
    }, quiet)).rejects.toMatchObject({ code: "23505" });
    expect(calls).toBe(1);
  });

  it("gives up after the attempt budget with the last error", async () => {
    let calls = 0;
    await expect(retryTransaction("t", async () => {
      calls++;
      throw pgError("40P01");
    }, { ...quiet, attempts: 3 })).rejects.toMatchObject({ code: "40P01" });
    expect(calls).toBe(3);
  });

  it("backs off exponentially with jitter", async () => {
    const delays: number[] = [];
    let calls = 0;
    await retryTransaction("t", async () => {
      if (++calls < 4) throw pgError("40P01");
      return null;
    }, { sleep: async (ms) => { delays.push(ms); }, log: () => undefined, random: () => 0.5, baseDelayMs: 10 });
    expect(delays).toEqual([15, 30, 60]);
  });

  it("recognises only Postgres retryable codes", () => {
    expect(isRetryableTransactionError(pgError("40P01"))).toBe(true);
    expect(isRetryableTransactionError(pgError("40001"))).toBe(true);
    expect(isRetryableTransactionError(pgError("57014"))).toBe(false);
    expect(isRetryableTransactionError(new Error("deadlock detected"))).toBe(false);
    expect(isRetryableTransactionError(null)).toBe(false);
  });
});

/** A deadlock error shaped as postgres.js reports it (PostgresError fields). */
const deadlock = (fields: Record<string, unknown> = {}) => Object.assign(new Error("deadlock detected"), {
  code: "40P01",
  detail: [
    "Process 41 waits for ShareLock on transaction 9001; blocked by process 42.",
    "Process 42 waits for ShareLock on transaction 9000; blocked by process 41.",
    "Process 41: with checkpoint as (",
    "        insert into document_run_stage_states (run_id, document_id, stage_name) values ($1, $2, $3)",
    "        on conflict (run_id, document_id, stage_name) do update set status = 'processing'",
    "        returning 1",
    "      )",
    "      update documents set status = $4 where id = $5",
    "Process 42: select 1 from project_runs where id = $1 for no key update",
  ].join("\n"),
  where: 'while updating tuple (3,7) in relation "project_corpus_stats"\nSQL statement "UPDATE project_corpus_stats SET document_count = 1"\nPL/pgSQL function apply_project_corpus_stats() line 18 at SQL statement',
  table_name: "project_corpus_stats",
  ...fields,
});

describe("lockConflictFingerprint", () => {
  it("names the lock kinds, the tables each statement writes and the trigger function, without statement text", () => {
    const fingerprint = lockConflictFingerprint(deadlock());
    expect(fingerprint).toContain("waits=ShareLock/transaction,ShareLock/transaction");
    expect(fingerprint).toContain("statements=insert document_run_stage_states+update documents | row-lock");
    expect(fingerprint).toContain("functions=apply_project_corpus_stats");
    expect(fingerprint).toContain("table=project_corpus_stats");
    expect(fingerprint).not.toMatch(/processing|\$1|returning|status/);
  });

  it("never carries a literal, and is empty for an error without conflict fields", () => {
    const secret = deadlock({ detail: "Process 1: update documents set filename = 'Q3 layoffs.pdf' where id = 'doc-secret'" });
    expect(lockConflictFingerprint(secret)).toContain("statements=update documents");
    expect(lockConflictFingerprint(secret)).not.toMatch(/layoffs|secret|filename/);
    expect(lockConflictFingerprint(new Error("x"))).toBe("");
    expect(lockConflictFingerprint(null)).toBe("");
  });

  it("does not emit identifiers found inside user literals or arbitrary postgres diagnostics", () => {
    const fingerprint = lockConflictFingerprint(deadlock({
      detail: "Process 1: update documents set title = 'please update private_name'",
      where: 'while locking tuple (3,7) in relation "project_runs"\nPL/pgSQL function private_name()',
      table_name: "private_name", constraint_name: "private_name",
    }));
    expect(fingerprint).toContain("relation=project_runs");
    expect(fingerprint).not.toContain("private_name");
  });

  it("is bounded", () => {
    const wide = deadlock({ detail: `Process 1: ${Array.from({ length: 200 }, (_, i) => `update t${i} set a = 1`).join("; ")}` });
    expect(lockConflictFingerprint(wide).length).toBeLessThanOrEqual(400);
  });
});

describe("retryTransaction conflict logging", () => {
  const base = { sleep: async () => undefined, random: () => 0 };

  it("adds the fingerprint to each retry line and logs the last victim as exhausted", async () => {
    const lines: string[] = [];
    await expect(retryTransaction("checkpoint run=r1", async () => { throw deadlock(); }, { ...base, attempts: 2, log: (line) => lines.push(line) }))
      .rejects.toMatchObject({ code: "40P01" });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^\[db-retry\] checkpoint run=r1 attempt=1\/2 code=40P01 retryInMs=\d+ waits=.*functions=apply_project_corpus_stats/);
    expect(lines[1]).toMatch(/^\[db-retry\] checkpoint run=r1 attempt=2\/2 code=40P01 exhausted waits=/);
  });

  it("includes the failure details for an error with no conflict fields, and logs nothing for other errors", async () => {
    const lines: string[] = [];
    let calls = 0;
    await retryTransaction("t", async () => { if (++calls < 2) throw pgError("40001"); return 1; }, { ...base, log: (line) => lines.push(line) });
    expect(lines).toHaveLength(1);
    const [prefix, details] = lines[0]!.split(" error=");
    expect(prefix).toBe("[db-retry] t attempt=1/4 code=40001 retryInMs=20");
    expect(JSON.parse(details!)).toMatchObject({ code: "40001", message: "40001", stacktrace: expect.any(String) });
    lines.length = 0;
    await expect(retryTransaction("t", async () => { throw pgError("23505"); }, { ...base, log: (line) => lines.push(line) })).rejects.toBeDefined();
    expect(lines).toEqual([]);
  });
});
