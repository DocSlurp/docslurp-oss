import { gzipSync } from "node:zlib";
import { ChildProcess } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runWithPerfContext } from "../lib/perf-context.js";
import { setDefaultParserSandbox } from "../sandbox/startup.js";
import type { CommandExit, SupervisedChild } from "../sandbox/teardown.js";
import { SandboxInfrastructureError, SandboxPolicyError, type ParserSandboxProvider, type SandboxCommand, type SandboxSessionContext } from "../sandbox/types.js";
import { CLAM_DAEMON_COMMAND_TIMEOUT_MS, CLAM_SCAN_BUDGET, CLAM_SCAN_COMMAND_MARGIN_MS, CLAM_SCAN_COMMAND_TIMEOUT_MS, CLAM_SCAN_LIMITS, clamScanCommandTimeoutMs, clamdLimitLines, clamscanLimitArgs, isClamEncryptedAlert, isClamLimitAlert } from "./clam-limits.js";
import { clamdConfig } from "../sandbox/providers/modal/scanner.js";
import { CommandRunner, clamDetection, parseClamDefinitionsHeader, readClamDefinitionsHeader, resetScannerPoolForTests } from "./runner.js";

/** A ClamAV database header (cvd/cld layout), stime in seconds. */
function header(version: number, stimeSeconds: number): string {
  return `ClamAV-VDB:11 Nov 2026 06-24 +0000:${version}:355854:90:46775b42909810433d77386e7ab35b2e:sig:svc.clamav-publisher:${stimeSeconds}`.padEnd(512, " ");
}

describe("ClamAV definitions header (host-side freshness)", () => {
  it("reads the daily version and signature time clamscan --version prints", () => {
    // `clamscan --version` printed `ClamAV 1.4.6/28180/Wed Nov 11 06:24:27 2026` for this header (live Modal check).
    expect(parseClamDefinitionsHeader(header(28180, 1794378267))).toEqual({ version: 28180, signatureTimeMs: Date.UTC(2026, 10, 11, 6, 24, 27) });
  });

  it.each([
    ["not a database", "PK\u0003\u0004 zip bytes"],
    ["too few fields", "ClamAV-VDB:11 Nov 2026:28180:1"],
    ["a non-numeric version", header(0, 1794378267).replace(":0:", ":x:")],
    ["a missing signature time", "ClamAV-VDB:11 Nov 2026 06-24 +0000:28180:1:90:md5:sig:builder:"],
  ])("refuses %s", (_label, text) => {
    expect(parseClamDefinitionsHeader(text)).toBeNull();
  });

  it("reads the newer of daily.cld and daily.cvd, as ClamAV loads it, and refuses when no daily file is staged", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "docslurp-clam-header-"));
    try {
      await writeFile(path.join(dir, "daily.cvd"), header(1, 1_700_000_000));
      await writeFile(path.join(dir, "daily.cld"), header(2, 1_700_000_000));
      await writeFile(path.join(dir, "main.cvd"), header(3, 1_700_000_000));
      const files = [path.join(dir, "main.cvd"), path.join(dir, "daily.cvd"), path.join(dir, "daily.cld")];
      expect((await readClamDefinitionsHeader(files)).version).toBe(2);
      // A stale cld left next to a newer cvd (council L3): the cvd is what loads.
      await writeFile(path.join(dir, "daily.cvd"), header(5, 1_700_000_000));
      expect((await readClamDefinitionsHeader(files)).version).toBe(5);
      await writeFile(path.join(dir, "daily.cld"), "garbage");
      await expect(readClamDefinitionsHeader(files)).rejects.toThrow(/malformed/);
      await expect(readClamDefinitionsHeader([path.join(dir, "main.cvd")])).rejects.toThrow(/daily signatures are not staged/);
      await writeFile(path.join(dir, "daily.cvd"), "garbage");
      await expect(readClamDefinitionsHeader([path.join(dir, "daily.cvd")])).rejects.toThrow(/malformed/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("local scanner process output", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each(["stdout", "stderr"] as const)("fails the scan when %s exceeds its byte limit", async (stream) => {
    vi.stubEnv("WORKER_COMMAND_MAX_OUTPUT_BYTES", "16");
    const child = Object.assign(new ChildProcess(), { stdout: new PassThrough(), stderr: new PassThrough() });
    let finish!: (exit: CommandExit) => void;
    const done = new Promise<CommandExit>((resolve) => { finish = resolve; });
    const supervised: SupervisedChild = {
      done,
      exited: Promise.resolve({ code: 0, signal: null }),
      terminate: vi.fn(),
      terminated: new AbortController().signal,
    };
    const plan = { binary: "clamscan", args: [], available: true };
    const result = new CommandRunner()["collectChild"](plan, child, supervised, "malware-scan");
    child[stream].write("é".repeat(8));
    expect(supervised.terminate).not.toHaveBeenCalled();
    child[stream].end("!");
    child[stream === "stderr" ? "stdout" : "stderr"].end();
    expect(supervised.terminate).toHaveBeenCalledWith(new Error(`clamscan ${stream} exceeded 16 bytes`), { immediate: true });

    finish({ code: 0, signal: null, reason: null });
    await expect(result).rejects.toThrow(`clamscan ${stream} exceeded 16 bytes`);
  });
});

/** A database header followed by a gzip'd tar holding one hash database line naming Eicar-Test-Signature. */
function withNames(header: string): Buffer {
  const body = "44d88612fea8a8f36de82e1278abb02f:68:Eicar-Test-Signature\n";
  const entry = Buffer.alloc(512);
  entry.write("daily.hdb", 0, "latin1");
  entry.write(body.length.toString(8).padStart(11, "0") + "\0", 124, "latin1");
  const data = Buffer.alloc(512);
  data.write(body, 0, "latin1");
  return Buffer.concat([Buffer.from(header, "latin1"), gzipSync(Buffer.concat([entry, data, Buffer.alloc(1024)]))]);
}

describe("malware scans in a scanner session", () => {
  let dir: string;
  let contexts: SandboxSessionContext[];
  let commands: SandboxCommand[];
  let exit: number;
  let stdout: string;
  let closes: number;
  let openFailures = 0;
  let prepared: string[];
  let prepareGate: Promise<void> | undefined;
  /** Per-command answer (the source path decides), else `exit` and `stdout`. */
  let answer: ((command: SandboxCommand) => { exitCode: number; stdout: string }) | undefined;

  function register(id = "modal", withPrepare = false) {
    const provider = {
      id,
      openSession: async (_config: unknown, context: SandboxSessionContext) => {
        contexts.push(context);
        if (openFailures > 0) { openFailures--; throw new SandboxInfrastructureError("modal sandbox creation failed: no capacity"); }
        return {
          providerId: id,
          isolation: { filesystem: true, network: "full", processes: true, location: "remote" },
          run: async (command: SandboxCommand) => {
            // As the modal provider: a scanner command without its organization never runs.
            if (context.scanner && !command.tenantKey) throw new SandboxPolicyError("a scanner session command needs its organization and document");
            commands.push(command);
            const answered = answer?.(command);
            const batched = !command.args.includes("--infected");
            return {
              exitCode: answered?.exitCode ?? exit, stdout: answered?.stdout ?? stdout, stderr: "", cpuSeconds: 0,
              ...(context.scanner && { scannerVmTimings: batched ? { stagingMs: 4, commandMs: 7, controlMs: 3 } : { stagingMs: 2, commandMs: 5, controlMs: 1 } }),
            };
          },
          close: async () => { closes++; },
        };
      },
      ...(withPrepare ? { prepareScanner: async (_config: unknown, spec: { signatureSetHash: string }) => { prepared.push(spec.signatureSetHash); await prepareGate; } } : {}),
    } as unknown as ParserSandboxProvider;
    setDefaultParserSandbox({ provider, config: {}, isolation: { filesystem: true, network: "full", processes: true, location: "remote" }, tools: ["clamdscan", "clamscan"] });
  }

  async function stage(stimeSeconds: number) {
    await writeFile(path.join(dir, "daily.cvd"), withNames(header(28180, stimeSeconds)));
    await writeFile(path.join(dir, "main.cvd"), withNames(header(62, stimeSeconds)));
  }

  const inOrg = <T>(orgId: string, fn: () => Promise<T>) => runWithPerfContext({ runId: "run", documentId: "doc", orgId, scope: "document", stageName: "quarantine", pushPerformance: () => {}, pushUsage: () => {} }, fn);

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "docslurp-scanner-scan-"));
    await resetScannerPoolForTests();
    contexts = []; commands = []; exit = 0; stdout = ""; closes = 0; prepared = []; prepareGate = undefined; answer = undefined;
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DOCSLURP_CLAMAV_DB_DIR", dir);
    vi.stubEnv("DOCSLURP_QUARANTINE_SCAN_SNAPSHOT", "on");
    register();
    await stage(Math.floor(Date.now() / 1000) - 3600);
  });
  afterEach(async () => {
    await resetScannerPoolForTests();
    setDefaultParserSandbox(undefined);
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  });

  async function scan(orgId: string | null = "org-a", name = "upload.pdf", budgetMs?: number) {
    const source = path.join(dir, name);
    await writeFile(source, "%PDF-1.4");
    const run = () => new CommandRunner().withMalwareScanner(() => new CommandRunner().scanForMalware(source, undefined, budgetMs));
    return orgId === null
      ? await runWithPerfContext({ runId: "run", documentId: "doc", scope: "document", stageName: "quarantine", pushPerformance: () => {}, pushUsage: () => {} }, run)
      : await inOrg(orgId, run);
  }

  it("the client waits for clamd's own MaxScanTime verdict whatever the budget, so no orphaned scan holds a daemon thread (council M1)", async () => {
    for (const budget of [560_000, 10 * 3_600_000, Number.NaN, undefined]) {
      await scan("org-a", "upload.pdf", budget);
      expect(commands.at(-1)!.limits.timeoutMs).toBe(CLAM_DAEMON_COMMAND_TIMEOUT_MS);
    }
  });

  it("a scan killed at its budget is an error verdict, never clean (issue #842)", async () => {
    exit = 124; stdout = "";
    expect((await scan("org-a", "upload.pdf", 560_000)).status).toBe("error");
  });

  it("opens a scanner session keyed by the staged signature set, and runs clamdscan --fdpass there with the run's organization", async () => {
    const result = await scan();
    expect(result).toMatchObject({
      status: "clean", engine: "clamdscan", databaseStatus: "fresh",
      timings: { vm: { stagingMs: 2, commandMs: 5, controlMs: 1 } },
    });
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.scanner).toMatchObject({ expectedVersion: 28180 });
    expect(contexts[0]!.scanner!.signatureSetHash).toMatch(/^[0-9a-f]{64}$/);
    // One command, no version-check VM command: freshness came from the host header.
    expect(commands).toHaveLength(1);
    expect(commands[0]).toMatchObject({ binary: "clamdscan", tenantKey: "org-a", requiresScanner: true });
    expect(commands[0]!.args).toEqual(expect.arrayContaining(["--fdpass", "--no-summary", "--infected"]));
  });

  it("an authored EICAR verdict (exit 1) is infected, with its signature", async () => {
    exit = 1; stdout = "/tmp/upload.pdf: Eicar-Test-Signature FOUND\n";
    expect(await scan()).toMatchObject({ status: "infected", signature: "Eicar-Test-Signature" });
  });

  it("a limit alert from clamd (AlertExceedsMax) is not clean: exit 1 with its Heuristics.Limits signature (council M2)", async () => {
    exit = 1; stdout = "/tmp/upload.pdf: Heuristics.Limits.Exceeded.MaxFileSize FOUND\n";
    expect(await scan()).toMatchObject({ status: "infected", signature: "Heuristics.Limits.Exceeded.MaxFileSize" });
    // No budget given: the floor's command timeout (issue #842), never past the ceiling's.
    expect(commands[0]!.limits.timeoutMs).toBe(CLAM_DAEMON_COMMAND_TIMEOUT_MS);
  });

  it("an encrypted-content alert from clamd is unscannable, not infected and not clean (council re-check H1)", async () => {
    exit = 1; stdout = "/tmp/upload.pdf: Heuristics.Encrypted.PDF FOUND\n";
    expect(await scan()).toMatchObject({ status: "unscannable", signature: "Heuristics.Encrypted.PDF" });
  });

  it("reuse off (kill switch): the scanner session is opened for one document and closed with it", async () => {
    vi.stubEnv("DOCSLURP_QUARANTINE_SCANNER_REUSE", "off");
    await scan();
    await scan();
    expect(contexts.map((context) => context.activityId)).toEqual(["scanner:run:doc", "scanner:run:doc"]);
    expect(closes).toBe(2);
  });

  it("warm reuse: one shared scanner session serves documents of several organizations, each getting only its own verdict", async () => {
    answer = (command) => command.args.at(-1)!.endsWith("infected.pdf")
      ? { exitCode: 1, stdout: `${command.args.at(-1)}: Eicar-Test-Signature FOUND\n` }
      : { exitCode: 0, stdout: "" };
    const [a, b, c] = await Promise.all([scan("org-a", "a.pdf"), scan("org-b", "infected.pdf"), scan("org-a", "c.pdf")]);
    expect(a).toMatchObject({ status: "clean", signature: null });
    expect(b).toMatchObject({ status: "infected", signature: "Eicar-Test-Signature" });
    expect(c).toMatchObject({ status: "clean", signature: null });
    expect(a.stdout).toBe("");
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.activityId).toMatch(/^scanner-pool:/);
    expect(commands.map((command) => command.tenantKey).sort()).toEqual(["org-a", "org-a", "org-b"]);
    // The shared session stays open for the next document.
    expect(closes).toBe(0);
  });

  it("warm reuse: a scan without the run's organization is refused, never clean", async () => {
    const result = await scan(null).catch((error: unknown) => ({ status: "thrown", error }));
    expect(result.status === "thrown" || result.status === "error").toBe(true);
    expect(result.status).not.toBe("clean");
    expect(commands).toHaveLength(0);
  });

  it("warm reuse: a detection name outside the strict charset is an error verdict, never relayed", async () => {
    exit = 1; stdout = "/tmp/upload.pdf: another-org's text FOUND\n";
    const result = await scan();
    expect(result).toMatchObject({ status: "error", signature: null, stdout: "" });
  });

  it("warm reuse: a failed session open retires it; the next document opens a new one (council #602 M1)", async () => {
    openFailures = 1;
    await expect(scan()).rejects.toThrow(/creation failed/);
    expect((await scan()).status).toBe("clean");
    expect(contexts).toHaveLength(2);
  });

  it("warm reuse: a document that scans twice takes two leases on the one shared session", async () => {
    const source = path.join(dir, "two.pdf");
    await writeFile(source, "%PDF-1.4");
    const runner = new CommandRunner();
    const results = await inOrg("org-a", () => runner.withMalwareScanner(async () => [await runner.scanForMalware(source), await runner.scanForMalware(source)]));
    expect(results.map((result) => result.status)).toEqual(["clean", "clean"]);
    expect(contexts).toHaveLength(1);
    expect(commands).toHaveLength(2);
  });

  describe("batched scans (DOCSLURP_QUARANTINE_SCAN_BATCH)", () => {
    async function files(...names: string[]) {
      return await Promise.all(names.map(async (name) => { const source = path.join(dir, name); await writeFile(source, "%PDF-1.4"); return source; }));
    }
    const batch = (sources: string[]) => inOrg("org-a", () => {
      const runner = new CommandRunner();
      return runner.withMalwareScanner(() => runner.scanForMalwareBatch(sources.map((source) => ({ source }))));
    });
    /** clamdscan without --infected: one line per file, in argument order. */
    const perFile = (infected: (source: string) => boolean) => (command: SandboxCommand) => {
      const sources = command.args.filter((arg) => arg.startsWith(dir));
      const lines = sources.map((source) => infected(source) ? `${source}: Eicar-Test-Signature FOUND` : `${source}: OK`);
      return { exitCode: sources.some(infected) ? 1 : 0, stdout: `${lines.join("\n")}\n` };
    };

    it("one command scans every file; one infected file in the batch is the only one infected, with only its own line", async () => {
      const sources = await files("a.pdf", "infected.pdf", "c.pdf");
      answer = perFile((source) => source.endsWith("infected.pdf"));
      const results = await batch(sources);
      expect(commands).toHaveLength(1);
      expect(commands[0]).toMatchObject({ binary: "clamdscan", tenantKey: "org-a", requiresScanner: true });
      expect(commands[0]!.args).toEqual(expect.arrayContaining(["--fdpass", "--no-summary", ...sources]));
      expect(commands[0]!.args).not.toContain("--infected");
      expect(results.map((result) => result.status)).toEqual(["clean", "infected", "clean"]);
      expect(results[1]).toMatchObject({ signature: "Eicar-Test-Signature", stdout: `${sources[1]}: Eicar-Test-Signature FOUND\n` });
      expect(results[0]!.stdout).toBe("");
      expect(results[2]!.stdout).toBe("");
    });

    it("a line naming no file of the batch settles nothing: every file is scanned again on its own", async () => {
      const sources = await files("a.pdf", "b.pdf");
      answer = (command) => command.args.includes("--infected")
        ? { exitCode: 0, stdout: "" }
        : { exitCode: 0, stdout: `${sources[0]}: OK\n/tmp/other-run.pdf: OK\n${sources[1]}: OK\n` };
      const results = await batch(sources);
      expect(results.map((result) => result.status)).toEqual(["clean", "clean"]);
      // The batch, then one command per file.
      expect(commands).toHaveLength(3);
      expect(commands.slice(1).every((command) => command.args.includes("--infected"))).toBe(true);
    });

    it("a missing, repeated or error line, or an exit other than 0 or 1, leaves that file to its own scan, never clean", async () => {
      const sources = await files("a.pdf", "b.pdf", "c.pdf", "infected.pdf");
      answer = (command) => {
        if (command.args.includes("--infected")) {
          const source = command.args.at(-1)!;
          return source.endsWith("infected.pdf") ? { exitCode: 1, stdout: `${source}: Eicar-Test-Signature FOUND\n` } : { exitCode: 0, stdout: "" };
        }
        // a.pdf answered; b.pdf twice; c.pdf an error; infected.pdf missing. Exit 0 would contradict nothing here.
        return { exitCode: 0, stdout: `${sources[0]}: OK\n${sources[1]}: OK\n${sources[1]}: OK\n${sources[2]}: lstat() failed ERROR\n` };
      };
      const results = await batch(sources);
      expect(results.map((result) => result.status)).toEqual(["clean", "clean", "clean", "infected"]);
      // a.pdf settled by the batch; the other three scanned again on their own.
      expect(commands).toHaveLength(4);
      expect(results.map((result) => result.timings?.vm)).toEqual([
        { stagingMs: 4, commandMs: 7, controlMs: 3 },
        ...Array(3).fill({ stagingMs: 6, commandMs: 12, controlMs: 4 }),
      ]);
      // An exit-2 batch (a scan error) settles nothing.
      commands = [];
      answer = (command) => command.args.includes("--infected") ? { exitCode: 0, stdout: "" } : { exitCode: 2, stdout: `${sources[0]}: OK\n` };
      expect((await batch(sources.slice(0, 2))).map((result) => result.status)).toEqual(["clean", "clean"]);
      expect(commands).toHaveLength(3);
    });

    it("an exit code that disagrees with the lines (clean exit with a detection) settles nothing", async () => {
      const sources = await files("a.pdf", "infected.pdf");
      answer = (command) => command.args.includes("--infected")
        ? (command.args.at(-1)!.endsWith("infected.pdf") ? { exitCode: 1, stdout: `${command.args.at(-1)}: Eicar-Test-Signature FOUND\n` } : { exitCode: 0, stdout: "" })
        : { exitCode: 0, stdout: `${sources[0]}: OK\n${sources[1]}: Eicar-Test-Signature FOUND\n` };
      expect((await batch(sources)).map((result) => result.status)).toEqual(["clean", "infected"]);
      expect(commands).toHaveLength(3);
    });

    it("a detection name outside the loaded signatures is never a batch verdict", async () => {
      const sources = await files("a.pdf", "b.pdf");
      answer = (command) => command.args.includes("--infected") ? { exitCode: 0, stdout: "" } : { exitCode: 1, stdout: `${sources[0]}: OK\n${sources[1]}: Unknown-Name FOUND\n` };
      const results = await batch(sources);
      // Nothing of that answer is used: both files are scanned again on their own (here clean).
      expect(results.map((result) => result.status)).toEqual(["clean", "clean"]);
      expect(commands).toHaveLength(3);
    });

    it("outside a pooled scanner session (reuse off) every file is scanned on its own", async () => {
      vi.stubEnv("DOCSLURP_QUARANTINE_SCANNER_REUSE", "off");
      const sources = await files("a.pdf", "b.pdf");
      expect((await batch(sources)).map((result) => result.status)).toEqual(["clean", "clean"]);
      expect(commands).toHaveLength(2);
      expect(commands.every((command) => command.args.includes("--infected"))).toBe(true);
    });
  });

  it.each([
    ["a tab separator", "fd[3]:\tLEAKED FOUND\n"],
    ["a CR hiding the record", "x: LEAKED FOUND\rx: Eicar-Test-Signature FOUND\n"],
    ["a name outside the loaded set", "/tmp/upload.pdf: Smuggled.Data.0123 FOUND\n"],
  ])("r3 H1: on the host too, %s is an error verdict, never relayed", async (_label, output) => {
    exit = 1; stdout = output;
    expect(await scan()).toMatchObject({ status: "error", signature: null, stdout: "" });
  });

  it("warm reuse: a clamd error is an error verdict, never clean", async () => {
    exit = 2;
    expect((await scan()).status).toBe("error");
    exit = 0;
    expect((await scan()).status).toBe("clean");
  });

  it("warm reuse: stale signatures block scanning on the shared session too", async () => {
    await stage(Math.floor(Date.now() / 1000) - 48 * 3600);
    const result = await scan();
    expect(result).toMatchObject({ status: "error", databaseStatus: "stale" });
    expect(commands).toHaveLength(0);
  });

  it("warm reuse: a signature update builds the new snapshot in the background while the fresh old set keeps serving", async () => {
    register("modal", true);
    let open!: () => void;
    prepareGate = new Promise<void>((resolve) => { open = resolve; });
    await scan();
    expect(contexts).toHaveLength(1);
    const first = contexts[0]!.scanner!.signatureSetHash;
    await stage(Math.floor(Date.now() / 1000) - 1800);
    await writeFile(path.join(dir, "daily.cvd"), withNames(header(28181, Math.floor(Date.now() / 1000) - 1800)));
    // The old set (fresh) still serves while the new snapshot builds.
    expect((await scan()).status).toBe("clean");
    expect(contexts).toHaveLength(1);
    expect(prepared).toHaveLength(1);
    expect(prepared[0]).not.toBe(first);
    open();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((await scan()).status).toBe("clean");
    expect(contexts).toHaveLength(2);
    expect(contexts[1]!.scanner).toMatchObject({ signatureSetHash: prepared[0], expectedVersion: 28181 });
    // The old session closed once its last document was done.
    expect(closes).toBe(1);
  });

  it("warm reuse: stale old signatures are never served while a new set builds: the new set opens in the foreground", async () => {
    register("modal", true);
    vi.stubEnv("DOCSLURP_CLAMAV_MAX_DB_AGE_HOURS", "24");
    await stage(Math.floor(Date.now() / 1000) - 23.99 * 3600);
    await scan();
    expect(contexts).toHaveLength(1);
    // The old set ages past the limit; a new one is staged.
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 3600_000);
    await writeFile(path.join(dir, "daily.cvd"), withNames(header(28181, Math.floor(now / 1000))));
    expect((await scan()).status).toBe("clean");
    expect(prepared).toHaveLength(0);
    expect(contexts).toHaveLength(2);
    expect(contexts[1]!.scanner).toMatchObject({ expectedVersion: 28181 });
  });

  it.each([2, null])("a scanner failure (exit %s) is an error verdict, never clean or skipped (fail closed)", async (code) => {
    exit = code as number;
    expect((await scan()).status).toBe("error");
  });

  it("stale signatures fail closed before any VM command runs", async () => {
    await stage(Math.floor(Date.now() / 1000) - 48 * 3600);
    const result = await scan();
    expect(result.status).toBe("error");
    expect(result.databaseStatus).toBe("stale");
    expect(commands).toHaveLength(0);
  });

  it("a header dated in the future is not fresh (fail closed)", async () => {
    await stage(Math.floor(Date.now() / 1000) + 3 * 3600);
    expect((await scan()).status).toBe("error");
    expect(commands).toHaveLength(0);
  });

  it("scans a document of any organization (no per-organization compute binding)", async () => {
    expect(await scan("org-b")).toMatchObject({ status: "clean" });
    expect(commands[0]).toMatchObject({ tenantKey: "org-b" });
  });

  it("with the flag off, no scanner session is opened", async () => {
    vi.stubEnv("DOCSLURP_QUARANTINE_SCAN_SNAPSHOT", "off");
    const ran = await new CommandRunner().withMalwareScanner(async () => "ran");
    expect(ran).toBe("ran");
    expect(contexts).toHaveLength(0);
  });

  it("a provider without scanner sessions keeps the per-command path, loudly", async () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    register("bubblewrap");
    expect(await new CommandRunner().withMalwareScanner(async () => "ran")).toBe("ran");
    expect(contexts).toHaveLength(0);
    expect(error).toHaveBeenCalledWith(expect.stringContaining("scanner-snapshot-unsupported"));
  });

  it("SP-1: scanForMalwareBatch settles 12 infected files in one command (scaled CLAM_MAX_RECORDS)", async () => {
    const files = Array.from({ length: 12 }, (_, i) => path.join(dir, `infected-${i}.pdf`));
    answer = (cmd) => {
      const lines = cmd.args.filter((a) => files.includes(a)).map((f) => `${f}: Eicar-Test-Signature FOUND`).join("\n") + "\n";
      return { exitCode: 1, stdout: lines };
    };
    const runner = new CommandRunner();
    const results = await inOrg("org-a", () =>
      runner.withMalwareScanner(() => runner.scanForMalwareBatch(files.map((source) => ({ source }))))
    );
    expect(commands).toHaveLength(1);
    expect(results).toHaveLength(12);
    expect(results.every((r) => r.status === "infected" && r.signature === "Eicar-Test-Signature")).toBe(true);
    expect(results.every((r) => r.timings?.batchSize === 12)).toBe(true);
  });

  it("DD-4: measures VM admission delay (onStart) in leaseMs and post-admission work in execMs for single and batched scans", async () => {
    const provider = {
      id: "modal",
      openSession: async (_config: unknown, context: SandboxSessionContext) => {
        contexts.push(context);
        return {
          providerId: "modal",
          reportsStart: true,
          isolation: { filesystem: true, network: "full", processes: true, location: "remote" },
          run: async (command: SandboxCommand, _signal?: AbortSignal, hooks?: { onStart?: () => void }) => {
            commands.push(command);
            await new Promise((r) => setTimeout(r, 45));
            hooks?.onStart?.();
            await new Promise((r) => setTimeout(r, 25));
            const batchFiles = command.args.filter((a) => a.startsWith(dir));
            const out = batchFiles.length > 1 ? batchFiles.map((f) => `${f}: OK`).join("\n") + "\n" : "";
            return { exitCode: 0, stdout: out, stderr: "", cpuSeconds: 0 };
          },
          close: async () => { closes++; },
        };
      },
    } as unknown as ParserSandboxProvider;
    setDefaultParserSandbox({ provider, config: {}, isolation: { filesystem: true, network: "full", processes: true, location: "remote" }, tools: ["clamdscan", "clamscan"] });

    const runner = new CommandRunner();
    const single = await inOrg("org-a", () =>
      runner.withMalwareScanner(() => runner.scanForMalware(path.join(dir, "single.pdf")))
    );
    expect(single.timings?.leaseMs).toBeGreaterThanOrEqual(35);
    expect(single.timings?.execMs).toBeGreaterThanOrEqual(15);
    expect(single.timings?.batchSize).toBe(1);

    const batched = await inOrg("org-a", () =>
      runner.withMalwareScanner(() => runner.scanForMalwareBatch([
        { source: path.join(dir, "b1.pdf") },
        { source: path.join(dir, "b2.pdf") }
      ]))
    );
    expect(batched).toHaveLength(2);
    for (const r of batched) {
      expect(r.timings?.leaseMs).toBeGreaterThanOrEqual(35);
      expect(r.timings?.execMs).toBeGreaterThanOrEqual(15);
      expect(r.timings?.batchSize).toBe(2);
    }
  });

  it("DD-4/DD-8: reports batchSize=1 when scanForMalwareBatch bypasses batching on duplicate paths", async () => {
    const dup = path.join(dir, "same.pdf");
    const runner = new CommandRunner();
    const results = await inOrg("org-a", () =>
      runner.withMalwareScanner(() => runner.scanForMalwareBatch([{ source: dup }, { source: dup }]))
    );
    expect(results).toHaveLength(2);
    expect(results.every((r) => r.timings?.batchSize === 1)).toBe(true);
  });
});

describe("ClamAV scan limits (council M2: files over 100 MB scanned clean)", () => {
  const MiB = 1024 * 1024;
  const bytes = (size: string) => Number(size.replace(/M$/, "")) * MiB;

  it("covers every byte quarantine downloads (default upload 500 MiB, download cap 512 MiB) and stays within libclamav's 2 GiB", () => {
    expect(bytes(CLAM_SCAN_LIMITS.maxFileSize)).toBeGreaterThanOrEqual(512 * MiB);
    expect(bytes(CLAM_SCAN_LIMITS.maxScanSize)).toBeGreaterThanOrEqual(bytes(CLAM_SCAN_LIMITS.maxFileSize));
    expect(bytes(CLAM_SCAN_LIMITS.maxScanSize)).toBeLessThan(2048 * MiB);
    expect(CLAM_SCAN_COMMAND_TIMEOUT_MS).toBeGreaterThan(CLAM_SCAN_LIMITS.maxScanTimeMs);
  });

  it("the per-command clamscan plan (flags off, today's production path) applies the limits and alerts on any limit hit", async () => {
    // Reviewer's reproducer shape: an EICAR followed by more than 100 MB of padding. Before the fix clamscan ran with
    // libclamav's 100 MB MaxFileSize, skipped the file and exited 0 (clean).
    const plan = await new CommandRunner().clamScan("/tmp/docslurp-quarantine-eicar-110mb.bin");
    expect(plan.args).toEqual(expect.arrayContaining(clamscanLimitArgs()));
    expect(plan.args).toContain("--alert-exceeds-max=yes");
    expect(plan.args).toContain("--max-filesize=1024M");
    expect(plan.args.at(-1)).toBe("/tmp/docslurp-quarantine-eicar-110mb.bin");
    expect(plan.timeoutMs).toBe(clamScanCommandTimeoutMs(CLAM_SCAN_BUDGET.floorMs));
  });

  it("the scanner VMs' clamd config carries the same limits and AlertExceedsMax", () => {
    const config = clamdConfig("/opt/docslurp-assets/clam-x");
    for (const line of clamdLimitLines()) expect(config.split("\n")).toContain(line);
    expect(config).toMatch(/^AlertExceedsMax yes$/m);
    expect(config).toMatch(/^MaxFileSize 1024M$/m);
    expect(config).toMatch(/^StreamMaxLength 1024M$/m);
  });

  it("both scan paths alert on encrypted archives and documents (council re-check H1)", async () => {
    const plan = await new CommandRunner().clamScan("/tmp/upload.zip");
    expect(plan.args).toEqual(expect.arrayContaining(["--alert-encrypted-archive=yes", "--alert-encrypted-doc=yes"]));
    const config = clamdConfig("/opt/docslurp-assets/clam-x").split("\n");
    expect(config).toEqual(expect.arrayContaining(["AlertEncryptedArchive yes", "AlertEncryptedDoc yes"]));
  });

  it("recognizes ClamAV's encrypted-content alerts and nothing else", () => {
    expect(isClamEncryptedAlert("Heuristics.Encrypted.Zip")).toBe(true);
    expect(isClamEncryptedAlert("Heuristics.Encrypted.PDF")).toBe(true);
    expect(isClamEncryptedAlert("Heuristics.Encrypted")).toBe(true);
    expect(isClamEncryptedAlert("Heuristics.EncryptedX")).toBe(false);
    expect(isClamEncryptedAlert("Heuristics.Limits.Exceeded.MaxFileSize")).toBe(false);
    expect(isClamEncryptedAlert("Eicar-Test-Signature")).toBe(false);
    expect(isClamEncryptedAlert(null)).toBe(false);
  });

  it("an exit-1 verdict is unscannable only when every detection is an encryption alert", () => {
    expect(clamDetection("/w/a.zip: Heuristics.Encrypted.Zip FOUND\n", "")).toEqual({ status: "unscannable", signature: "Heuristics.Encrypted.Zip" });
    // Malware next to an encrypted member is reported as malware.
    expect(clamDetection("/w/a.zip: Heuristics.Encrypted.Zip FOUND\n/w/a.zip: Eicar-Test-Signature FOUND\n", ""))
      .toEqual({ status: "infected", signature: "Eicar-Test-Signature" });
    expect(clamDetection("/w/a.pdf: Heuristics.Limits.Exceeded.MaxFiles FOUND\n", "")).toEqual({ status: "infected", signature: "Heuristics.Limits.Exceeded.MaxFiles" });
    expect(clamDetection("", "")).toEqual({ status: "infected", signature: null });
  });

  it("skips scanner diagnostics and reads detection records from either stream", () => {
    const diagnostics = "LibClamAV Warning: skipped unknown metadata field\r\n".repeat(4_096);
    const started = performance.now();
    expect(clamDetection(`${diagnostics}/w/archive:v1.zip: Heuristics.Encrypted.Zip FOUND\r\n`,
      "/w/archive:v1.zip:\tEicar-Test-Signature  FOUND\r\n"))
      .toEqual({ status: "infected", signature: "Eicar-Test-Signature" });
    expect(performance.now() - started).toBeLessThan(1_000);
  });

  it("recognizes ClamAV's limit alerts and nothing else", () => {
    expect(isClamLimitAlert("Heuristics.Limits.Exceeded.MaxFileSize")).toBe(true);
    expect(isClamLimitAlert("Heuristics.Limits.Exceeded")).toBe(true);
    expect(isClamLimitAlert("Eicar-Test-Signature")).toBe(false);
    expect(isClamLimitAlert("Heuristics.Encrypted.PDF")).toBe(false);
    expect(isClamLimitAlert(null)).toBe(false);
  });
});
