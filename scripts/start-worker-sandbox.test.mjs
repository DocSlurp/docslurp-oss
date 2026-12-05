// scripts/start-worker.sh: which prerequisite checks run before the worker, by parser sandbox provider and image kind.
import test from "node:test";
import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const startup = new URL("./start-worker.sh", import.meta.url).pathname;
const stamp = (hours) => {
  const d = new Date(Date.now() - hours * 3600000);
  return `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()]} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]} ${d.getUTCDate()} ${d.toISOString().slice(11, 19)} ${d.getUTCFullYear()}`;
};

async function fixture(t, { prerequisitesExit = 0, signatureAgeHours = 1 } = {}) {
  const dir = await mkdtemp(join(process.env.TMPDIR || tmpdir(), "start-worker-sandbox-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, "scripts"));
  await mkdir(join(dir, "vendor-artifacts", "operator-config"), { recursive: true });
  await copyFile(startup, join(dir, "scripts", "start-worker.sh"));
  await writeFile(join(dir, "vendor-artifacts", "operator-config", "worker-host.mjs"), "");
  const bin = join(dir, "bin"), db = join(dir, "db"), run = join(dir, "run"), log = join(dir, "log");
  for (const path of [bin, db, run, log]) await mkdir(path);
  const prerequisites = join(dir, "prerequisites.jsonl"), worker = join(dir, "worker"), freshclamCalls = join(dir, "freshclam.jsonl");
  await writeFile(join(bin, "clamscan"), `#!/bin/sh\necho 'ClamAV 1.4.3/123/${stamp(signatureAgeHours)}'\n`, { mode: 0o755 });
  await writeFile(join(bin, "freshclam"), `#!${process.execPath}\nrequire('node:fs').appendFileSync(${JSON.stringify(freshclamCalls)},JSON.stringify(process.argv.slice(2))+'\\n');if(process.argv.includes('--daemon')){process.on('SIGTERM',()=>process.exit(0));setInterval(()=>{},1000);}\n`, { mode: 0o755 });
  await writeFile(
    join(bin, "node"),
    `#!${process.execPath}
const fs=require('node:fs');
if(process.argv[2]?.includes('check-worker-prerequisites')){fs.appendFileSync(${JSON.stringify(prerequisites)},JSON.stringify(process.argv.slice(3))+'\\n');process.exit(${prerequisitesExit});}
fs.writeFileSync(${JSON.stringify(worker)},'started');setTimeout(()=>process.exit(0),200);
`,
    { mode: 0o755 },
  );
  const env = {
    PATH: `${bin}:/usr/bin:/bin`,
    HOME: dir,
    NODE_ENV: "production",
    DOCSLURP_PROFILE: "service",
    DOCSLURP_WORKER_INSTALL_HEAVY_DEPS_ON_STARTUP: "false",
    DOCSLURP_DEPLOYMENT_PROFILE: "lean",
    DOCSLURP_CLAMAV_DB_DIR: db,
    DOCSLURP_CLAMAV_RUN_DIR: run,
    DOCSLURP_CLAMAV_LOG_DIR: log,
    DOCSLURP_CLAMAV_MANAGE_DAEMON: "false",
    DOCSLURP_CLAMAV_REQUIRE_DAEMON: "false",
    DOCSLURP_CLAMAV_MANAGE_UPDATER: "false",
    DOCSLURP_CLAMAV_UPDATE_ON_STARTUP: "if-stale",
  };
  return {
    run(extra = {}) {
      const result = spawnSync("bash", [join(dir, "scripts", "start-worker.sh")], { env: { ...env, ...extra }, encoding: "utf8", timeout: 15000 });
      assert.equal(result.error, undefined, "startup must settle without a test timeout");
      return result;
    },
    async prerequisiteCalls() {
      try { return (await readFile(prerequisites, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse); } catch { return []; }
    },
    async workerStarted() {
      try { return (await readFile(worker, "utf8")) === "started"; } catch { return false; }
    },
    async freshclamCalls() {
      try { return (await readFile(freshclamCalls, "utf8")).trim().split("\n").filter(Boolean).map(JSON.parse); } catch { return []; }
    },
  };
}

test("the remote VM provider is probed once, by the worker: the prerequisite check runs without --sandbox", async (t) => {
  for (const provider of ["modal", " Modal\t", ""]) {
    const f = await fixture(t);
    const result = f.run({ DOCSLURP_PARSER_SANDBOX: provider });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(await f.prerequisiteCalls(), [["--profile=lean"]], `provider ${JSON.stringify(provider)}`);
    assert.match(result.stdout, /parser sandbox provider=modal: probed by the worker before it polls/);
    assert.equal(await f.workerStarted(), true);
  }
});

test("a local provider keeps the shell probe, which runs the real parser binaries inside it", async (t) => {
  for (const provider of ["bubblewrap", "landlock"]) {
    const f = await fixture(t);
    f.run({ DOCSLURP_PARSER_SANDBOX: provider, NODE_ENV: "development", DOCSLURP_PROFILE: "" });
    assert.deepEqual(await f.prerequisiteCalls(), [["--profile=lean", "--sandbox"]], provider);
  }
  // Development with no provider configured resolves to a local one (bubblewrap on Linux): probed here.
  const f = await fixture(t);
  f.run({ DOCSLURP_PARSER_SANDBOX: "", NODE_ENV: "development", DOCSLURP_PROFILE: "" });
  assert.deepEqual(await f.prerequisiteCalls(), [["--profile=lean", "--sandbox"]]);
});

test("a local provider outside development is still probed here, so the policy refusal stops startup before the worker", async (t) => {
  const f = await fixture(t, { prerequisitesExit: 1 });
  const result = f.run({ DOCSLURP_PARSER_SANDBOX: "bubblewrap" });
  assert.notEqual(result.status, 0);
  assert.deepEqual(await f.prerequisiteCalls(), [["--profile=lean", "--sandbox"]]);
  assert.equal(await f.workerStarted(), false);
});

test("a failed prerequisite check stops startup before ClamAV and the worker, with or without the shell probe", async (t) => {
  const f = await fixture(t, { prerequisitesExit: 1, signatureAgeHours: 48 });
  const result = f.run({ DOCSLURP_PARSER_SANDBOX: "modal" });
  assert.notEqual(result.status, 0);
  assert.equal(await f.workerStarted(), false);
  assert.deepEqual(await f.freshclamCalls(), []);
});

test("a vm-only image checks its own profile and runs only with the remote VM provider", async (t) => {
  let f = await fixture(t);
  let result = f.run({ DOCSLURP_HOST_PARSERS: "vm-only", DOCSLURP_PARSER_SANDBOX: "modal" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(await f.prerequisiteCalls(), [["--profile=vm-host"]]);
  assert.equal(await f.workerStarted(), true);

  for (const extra of [
    { DOCSLURP_PARSER_SANDBOX: "bubblewrap", NODE_ENV: "development", DOCSLURP_PROFILE: "" },
    { DOCSLURP_PARSER_SANDBOX: "", NODE_ENV: "development", DOCSLURP_PROFILE: "" },
    { DOCSLURP_PARSER_SANDBOX: "landlock" },
    { DOCSLURP_PARSER_SANDBOX: "none", NODE_ENV: "test", DOCSLURP_PROFILE: "" },
  ]) {
    f = await fixture(t);
    result = f.run({ DOCSLURP_HOST_PARSERS: "VM-ONLY ", ...extra });
    assert.equal(result.status, 1, JSON.stringify(extra));
    assert.match(result.stderr, /no host parsers \(DOCSLURP_HOST_PARSERS=vm-only\).*Refusing to start/);
    assert.deepEqual(await f.prerequisiteCalls(), [], "refused before any check runs");
    assert.equal(await f.workerStarted(), false);
  }
});

test("an unknown DOCSLURP_HOST_PARSERS value refuses startup", async (t) => {
  const f = await fixture(t);
  const result = f.run({ DOCSLURP_HOST_PARSERS: "vm_only", DOCSLURP_PARSER_SANDBOX: "modal" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DOCSLURP_HOST_PARSERS must be local or vm-only/);
  assert.equal(await f.workerStarted(), false);
});

test("the host ClamAV bootstrap still runs for the remote VM provider: scanner VMs are seeded from these signatures", async (t) => {
  const f = await fixture(t, { signatureAgeHours: 48 });
  let result = f.run({ DOCSLURP_PARSER_SANDBOX: "modal", DOCSLURP_CLAMAV_MAX_DB_AGE_HOURS: "24", DOCSLURP_HOST_PARSERS: "vm-only" });
  assert.equal(result.status, 1, "stale host signatures still stop a vm-only host");
  assert.match(result.stderr, /signature database is stale/);
  assert.equal(await f.workerStarted(), false);
  assert.equal((await f.freshclamCalls()).length, 1, "freshclam was tried first");
  result = f.run({ DOCSLURP_PARSER_SANDBOX: "modal", DOCSLURP_CLAMAV_ENABLED: "false", DOCSLURP_HOST_PARSERS: "vm-only" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /DOCSLURP_CLAMAV_ENABLED.*Refusing to start/);
});
