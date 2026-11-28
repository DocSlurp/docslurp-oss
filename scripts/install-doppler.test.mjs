// scripts/install-doppler.sh, scripts/doppler-bin-dir.sh and scripts/lib/doppler-bin-dir.mjs, without the network or a
// compiler: a fixture pin points at local tarballs (file: URLs) whose "tools" are small shell scripts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
import { resolveDopplerBinDir, dopplerTool } from "./lib/doppler-bin-dir.mjs";

const installer = resolve("scripts/install-doppler.sh");
const helper = resolve("scripts/doppler-bin-dir.sh");
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const SHORT = COMMIT.slice(0, 7);
const TOOLS = ["pdftotext", "pdftohtml", "pdfinfo", "pdfimages", "pdftoppm", "pdfseparate", "pdfunite", "pdfpagecount", "doppler-md", "pdftomarkdown"];
const systemInstall = existsSync("/usr/lib/doppler/bin/pdftomarkdown");

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const script = (file, body) => { writeFileSync(file, `#!/bin/bash\n${body}\n`); chmodSync(file, 0o755); };

/** A scratch directory with a fake prebuilt tarball, a fake source tarball and helpers to write pins and run the scripts. */
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "install-doppler-test."));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: join(dir, "home"), XDG_DATA_HOME: join(dir, "data"), XDG_CACHE_HOME: join(dir, "cache"), TMPDIR: dir };
  for (const name of ["DOCSLURP_DOPPLER_BIN_DIR", "DOCSLURP_DOPPLER_PIN", "DOCSLURP_DOPPLER_STAGE", "DOCSLURP_DOPPLER_DOCKER", "RUNNER_TEMP"]) delete env[name];
  mkdirSync(env.HOME);
  const run = (args, extraEnv = {}) => spawnSync("bash", [installer, ...args], { env: { ...env, ...extraEnv }, encoding: "utf8" });
  const target = run(["--print-target"]).stdout.trim();

  const top = join(dir, "pack", `doppler-test-${target}`);
  mkdirSync(join(top, "bin"), { recursive: true });
  mkdirSync(join(top, "lib"));
  writeFileSync(join(top, "lib", "libpoppler.fixture"), "");
  for (const tool of TOOLS) script(join(top, "bin", tool), "exit 0");
  script(join(top, "bin", "pdftotext"), 'if [[ "${1:-}" == -v ]]; then echo "pdftotext version 0 (fixture)" >&2; else echo "Hello from Doppler"; fi');
  script(join(top, "bin", "pdftomarkdown"), '[[ "${1:-}" != --help ]] || exit 0\n[[ ! -e "$(dirname "$0")/broken" ]] || exit 1\necho "# Hello from Doppler"');
  const binaries = join(dir, "doppler-bin.tar.gz");
  assert.equal(spawnSync("tar", ["-czf", binaries, "-C", join(dir, "pack"), `doppler-test-${target}`]).status, 0);
  mkdirSync(join(dir, "srcpack", "doppler-src"), { recursive: true });
  writeFileSync(join(dir, "srcpack", "doppler-src", "CMakeLists.txt"), "");
  const source = join(dir, "doppler-src.tar.gz");
  assert.equal(spawnSync("tar", ["-czf", source, "-C", join(dir, "srcpack"), "doppler-src"]).status, 0);

  let pins = 0;
  const pin = (overrides = {}) => {
    const file = join(dir, `pin-${pins++}.json`);
    writeFileSync(file, JSON.stringify({
      name: "Doppler",
      commit: COMMIT,
      source: { url: pathToFileURL(source).href, sha256: sha256(source), prefix: "doppler-src" },
      binaries: { [target]: { url: pathToFileURL(binaries).href, sha256: sha256(binaries) } },
      ...overrides,
    }));
    return file;
  };
  return { dir, env, run, pin, target, userBase: join(env.XDG_DATA_HOME, "docslurp", "doppler") };
}

test("argument handling: help, unknown and conflicting options", (t) => {
  const { run } = sandbox(t);
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--from-source/);
  assert.match(help.stdout, /--docker/);
  for (const args of [["--bogus"], ["--system", "--prefix", "/x"], ["--from-source", "--docker"], ["--prefix"], ["--image", "x"], ["--docker", "--utilities-only"]]) {
    const result = run(args);
    assert.equal(result.status, 2, `${args.join(" ")}: ${result.stderr}`);
    assert.match(result.stderr, /--help/);
  }
});

test("a pinned prebuilt is verified, unpacked into the per-user directory and found by the helpers", (t) => {
  const { run, pin, env, userBase } = sandbox(t);
  const file = pin();
  const first = run(["--pin", file]);
  assert.equal(first.status, 0, first.stderr);
  const binDir = join(userBase, "current", "bin");
  assert.match(first.stdout, new RegExp(`installed in ${join(userBase, SHORT)} \\(prebuilt\\)`));
  assert.ok(first.stdout.split("\n").includes(`DOCSLURP_DOPPLER_BIN_DIR=${binDir}`), first.stdout);
  assert.equal(readlinkSync(join(userBase, "current")), SHORT);
  assert.match(readFileSync(join(userBase, SHORT, ".doppler-install"), "utf8"), new RegExp(`^commit=${COMMIT}\nmode=prebuilt\n`));
  assert.ok(existsSync(join(userBase, SHORT, "lib", "libpoppler.fixture")));

  const again = run(["--pin", file]);
  assert.equal(again.status, 0, again.stderr);
  assert.match(again.stdout, /already installed/);

  const check = run(["--pin", file, "--check"]);
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /works/);

  const shell = spawnSync("bash", [helper], { env, encoding: "utf8" });
  assert.equal(shell.status, 0, shell.stderr);
  assert.equal(shell.stdout.trim(), binDir);
  assert.equal(resolveDopplerBinDir(env), binDir);
  assert.equal(dopplerTool("pdftomarkdown", env), join(binDir, "pdftomarkdown"));
  // DOCSLURP_DOPPLER_BIN_DIR wins, and --check follows it.
  const explicit = join(userBase, SHORT, "bin");
  assert.equal(resolveDopplerBinDir({ ...env, DOCSLURP_DOPPLER_BIN_DIR: explicit }), explicit);
  assert.equal(run(["--pin", file, "--check"], { DOCSLURP_DOPPLER_BIN_DIR: explicit }).status, 0);
});

test("--prefix installs there, prints that bin directory and makes no current link", (t) => {
  const { run, pin, dir, userBase } = sandbox(t);
  const prefix = join(dir, "my prefix");
  const result = run(["--pin", pin(), "--prefix", prefix]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.split("\n").includes(`DOCSLURP_DOPPLER_BIN_DIR=${join(prefix, "bin")}`), result.stdout);
  assert.ok(existsSync(join(prefix, "bin", "pdftomarkdown")));
  assert.equal(existsSync(userBase), false);
  assert.equal(run(["--pin", pin(), "--prefix", "/usr"]).status, 1);
});

test("a tampered prebuilt tarball is refused and nothing is installed", (t) => {
  const { run, pin, target, dir, userBase } = sandbox(t);
  const good = JSON.parse(readFileSync(pin(), "utf8")).binaries[target];
  const result = run(["--pin", pin({ binaries: { [target]: { ...good, sha256: "0".repeat(64) } } })]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /sha256 mismatch/);
  assert.match(result.stderr, /nothing was installed/);
  assert.equal(existsSync(userBase), false);
  // A pin with no digest is refused too.
  const unpinned = run(["--pin", pin({ binaries: { [target]: { url: good.url } } }), "--prefix", join(dir, "p")]);
  assert.equal(unpinned.status, 1);
  assert.match(unpinned.stderr, /refusing an unverified download/);
});

test("a tampered source tarball is refused before dependencies are installed or anything is built", (t) => {
  const { run, pin, dir } = sandbox(t);
  const stubs = join(dir, "stubs");
  mkdirSync(stubs);
  for (const name of ["sudo", "apt-get", "dnf", "pacman", "brew", "cmake"]) script(join(stubs, name), `echo ${name} >> "${join(dir, "called")}"`);
  const source = JSON.parse(readFileSync(pin(), "utf8")).source;
  const prefix = join(dir, "prefix");
  const result = run(["--pin", pin({ source: { ...source, sha256: "f".repeat(64) }, binaries: undefined }), "--from-source", "--install-deps", "--prefix", prefix],
    { PATH: `${stubs}:${process.env.PATH}` });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /sha256 mismatch/);
  assert.equal(existsSync(prefix), false);
  assert.equal(existsSync(join(dir, "called")), false);
});

test("missing build dependencies print the install command and never run sudo without --install-deps", (t) => {
  const { run, pin, dir } = sandbox(t);
  const stubs = join(dir, "stubs");
  mkdirSync(stubs);
  script(join(stubs, "pkg-config"), "exit 1");
  for (const name of ["sudo", "apt-get", "dnf", "pacman", "brew"]) script(join(stubs, name), `echo ${name} >> "${join(dir, "called")}"`);
  const result = run(["--pin", pin({ binaries: undefined }), "--prefix", join(dir, "prefix")], { PATH: `${stubs}:${process.env.PATH}` });
  assert.equal(result.status, 3, result.stderr);
  assert.match(result.stderr, /build dependencies are missing: .*freetype2\(dev\)/);
  assert.match(result.stderr, /Install them with:\n {2}(sudo |brew )/);
  assert.match(result.stderr, /--install-deps/);
  assert.equal(existsSync(join(dir, "called")), false);
  assert.equal(existsSync(join(dir, "prefix")), false);
});

test("--prebuilt fails when the pin has no binaries for this platform", (t) => {
  const { run, pin } = sandbox(t);
  const result = run(["--pin", pin({ binaries: { "plan9-mips": { url: "file:///nope", sha256: "0".repeat(64) } } }), "--prebuilt"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no prebuilt Doppler for /);
});

test("--check fails cleanly on a missing, incomplete, broken or outdated install", (t) => {
  const { run, pin, dir, userBase } = sandbox(t);
  const file = pin();
  const missing = run(["--pin", file, "--check"]);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /Doppler is not installed in .*run: bash scripts\/install-doppler\.sh/);

  const prefix = join(dir, "prefix");
  assert.equal(run(["--pin", file, "--prefix", prefix]).status, 0);
  assert.equal(run(["--pin", file, "--prefix", prefix, "--check"]).status, 0);

  const outdated = run(["--pin", pin({ commit: "f".repeat(40) }), "--prefix", prefix, "--check"]);
  assert.equal(outdated.status, 1);
  assert.match(outdated.stderr, new RegExp(`is ${SHORT}, but the pin is fffffff`));

  writeFileSync(join(prefix, "bin", "broken"), "");
  const broken = run(["--pin", file, "--prefix", prefix, "--check"]);
  assert.equal(broken.status, 1);
  assert.match(broken.stderr, /pdftomarkdown did not convert a one-page PDF/);
  // A broken install is not "already installed": the next run reinstalls it.
  assert.equal(run(["--pin", file, "--prefix", prefix]).status, 1);
  rmSync(join(prefix, "bin", "broken"));

  rmSync(join(prefix, "bin", "pdfpagecount"));
  const incomplete = run(["--pin", file, "--prefix", prefix, "--check"]);
  assert.equal(incomplete.status, 1);
  assert.match(incomplete.stderr, /incomplete: .*pdfpagecount is missing/);
  assert.equal(existsSync(userBase), false);
});

test("the helpers never fall back to PATH", { skip: systemInstall && "a system Doppler is installed" }, (t) => {
  const { env, dir } = sandbox(t);
  const stock = join(dir, "stock");
  mkdirSync(stock);
  for (const tool of ["pdftomarkdown", "pdftotext"]) script(join(stock, tool), "echo stock");
  const withStock = { ...env, PATH: `${stock}:${env.PATH}` };
  const shell = spawnSync("bash", [helper], { env: withStock, encoding: "utf8" });
  assert.equal(shell.status, 1);
  assert.equal(shell.stdout, "");
  assert.match(shell.stderr, /bash scripts\/install-doppler\.sh/);
  assert.throws(() => resolveDopplerBinDir(withStock), /bash scripts\/install-doppler\.sh/);
  // A configured directory without the converter is an error, not a reason to look elsewhere.
  const empty = join(dir, "empty");
  mkdirSync(empty);
  assert.equal(spawnSync("bash", [helper], { env: { ...withStock, DOCSLURP_DOPPLER_BIN_DIR: empty }, encoding: "utf8" }).status, 1);
  assert.throws(() => resolveDopplerBinDir({ ...withStock, DOCSLURP_DOPPLER_BIN_DIR: empty }), /no executable pdftomarkdown/);
});

test("--docker writes wrappers that run offline, read-only, with only the input's directory mounted", (t) => {
  const { run, pin, dir } = sandbox(t);
  const log = join(dir, "docker.log");
  const docker = join(dir, "docker-stub");
  script(docker, `printf '%s\\n' "$*" >> "${log}"\n[[ "$1" != run ]] || echo "Hello from Doppler"`);
  const prefix = join(dir, "prefix");
  const result = run(["--pin", pin(), "--docker", "--prefix", prefix], { DOCSLURP_DOPPLER_DOCKER: docker });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /container wrappers \(image docslurp-doppler:0123456\)/);
  assert.match(readFileSync(log, "utf8"), /^image inspect docslurp-doppler:0123456$/m);
  assert.ok(lstatSync(join(prefix, "bin", "pdftomarkdown")).isSymbolicLink());

  const input = join(dir, "in put");
  mkdirSync(input);
  writeFileSync(join(input, "a.pdf"), "%PDF-1.4\n");
  writeFileSync(log, "");
  // The worker's local-mode argv: pdftomarkdown -f 1 -l N -- <absolute source>.
  const converted = spawnSync(join(prefix, "bin", "pdftomarkdown"), ["-f", "1", "-l", "2", "--", join(input, "a.pdf")], { encoding: "utf8", cwd: "/" });
  assert.equal(converted.status, 0, converted.stderr);
  const line = readFileSync(log, "utf8").trim();
  assert.match(line, /^run --rm -i --network none --read-only --cap-drop ALL --security-opt no-new-privileges /);
  assert.equal(line.match(/--mount /g).length, 1);
  assert.ok(line.includes(`--mount type=bind,source=${input},target=/in/0,readonly`), line);
  assert.ok(line.endsWith("--entrypoint pdftomarkdown docslurp-doppler:0123456 -f 1 -l 2 -- /in/0/a.pdf"), line);

  // A pinned published image is used as is; a native install afterwards replaces the wrappers.
  writeFileSync(log, "");
  const published = run(["--pin", pin({ image: "ghcr.io/docslurp/doppler:test" }), "--docker", "--prefix", prefix], { DOCSLURP_DOPPLER_DOCKER: docker });
  assert.equal(published.status, 0, published.stderr);
  assert.match(readFileSync(join(prefix, ".doppler-install"), "utf8"), /^image=ghcr\.io\/docslurp\/doppler:test$/m);
  assert.equal(run(["--pin", pin(), "--prefix", prefix]).status, 0);
  assert.equal(lstatSync(join(prefix, "bin", "pdftomarkdown")).isSymbolicLink(), false);
  assert.equal(lstatSync(join(prefix, "libexec", "doppler-docker")).isFile(), true);
});
