# Contributing to DocSlurp

Thanks for your interest. DocSlurp moves quickly, so small, focused contributions that match the current direction are the easiest to merge. Please open an issue before starting anything large.

## Layout

`pnpm` monorepo:

- `worker/`: the ingestion pipeline (TypeScript, Temporal)
- `packages/*`: the SDK (with its `/embed` subpath), CLI, `contrib-*` integrations and compatibility clients; `packages/shared` holds shared contracts

Stack: TypeScript (strict), Hono, Postgres, MinIO/S3, Redis, Temporal. Node.js 24 and pnpm 10 are required.

## Development setup

```bash
pnpm install
pnpm --filter @docslurp/worker build
```

### Doppler: the PDF extractor

PDF text for development, tests and evals comes from Doppler's `pdftomarkdown`, never from stock `pdftotext`: stock Poppler
lacks the fork's layout, table and page-fact output, so its text is not what DocSlurp extracts.
[Doppler](https://github.com/DocSlurp/doppler) (GPL-2.0-or-later) is pinned to [v0.1.3](https://github.com/DocSlurp/doppler/releases/tag/v0.1.3) in `worker/doppler.json` and always runs as
separate executables, off `PATH`. Install it once per pin; every download is checked against the pinned sha256 first.

**Without Docker** (Linux and macOS, no sudo):

```bash
bash scripts/install-doppler.sh                 # prints the build-dependency command if something is missing
bash scripts/install-doppler.sh --install-deps  # or let it install them (apt, dnf, pacman, Homebrew; sudo on Linux)
```

This installs the fork's utilities (`pdftotext`, `pdfinfo`, `pdftoppm`, `pdfimages`, `pdfregions`, `pdfpagecount`, ...), its
library and the `doppler-md` / `pdftomarkdown` converter into `~/.local/share/docslurp/doppler/<commit>` (or
`$XDG_DATA_HOME`), points `~/.local/share/docslurp/doppler/current` at it and prints the line for your `.env`:

```bash
DOCSLURP_DOPPLER_BIN_DIR=/home/you/.local/share/docslurp/doppler/current/bin
```

On Linux (x86_64 and aarch64) the pin lists release binaries (`binaries` in `worker/doppler.json`), so this downloads and
verifies them: no compiler, a few seconds. This release omits a macOS binary (DocSlurp/doppler#83), so on macOS the script builds
from the pinned source, a few minutes: a C++ toolchain, CMake, Ninja and Rust 1.88 or newer (`rustup` works;
`DOCSLURP_DOPPLER_CARGO` names a specific cargo). `--from-source` forces that build on Linux too, and `--utilities-only`
(the C++ utilities, what the worker test job needs) always builds from source. The utilities load the fork's library through a path relative to themselves, so a distro Poppler
with the same library name is never used and nothing needs `LD_LIBRARY_PATH`. `--prefix DIR` installs elsewhere.

**With Docker** (nothing but Docker on the host):

```bash
bash scripts/install-doppler.sh --docker
```

This pulls the published image the pin names (`image` in `worker/doppler.json`, `ghcr.io/docslurp/doppler` by digest) and
writes wrapper scripts with the same tool names; a pin with no `image` builds `docslurp-doppler:<commit>` from the pinned
source with `scripts/doppler.Dockerfile` instead, and `--image NAME` uses another image. Each call runs the tool
in a container with no network, a read-only root and only the input file's directory mounted, read-only. Wrappers read
files and write to stdout (`pdftomarkdown file.pdf`, `pdftotext file.pdf -`); options that write files or directories are
not supported. They serve the command line, scripts and evals, not the worker's sandboxed local PDF mode.

**Verify, and find it from a script:**

```bash
bash scripts/install-doppler.sh --check                           # the tools run, load the fork's library, convert a PDF
"$(bash scripts/doppler-bin-dir.sh)/pdftomarkdown" some.pdf       # shell
node -e 'import("./scripts/lib/doppler-bin-dir.mjs").then((m) => console.log(m.dopplerTool("pdftomarkdown")))'
```

`scripts/doppler-bin-dir.sh` and `scripts/lib/doppler-bin-dir.mjs` resolve `DOCSLURP_DOPPLER_BIN_DIR`, then the per-user
install, then `/usr/lib/doppler/bin`. They never search `PATH` and fail with the install command when the converter is
missing; use them in scripts and evals instead of calling a bare `pdftotext`.

**Worker tests and local PDF mode.** With `DOCSLURP_DOPPLER_BIN_DIR` set, the worker's real-tool tests run instead of
skipping (PDF page counts use `pdfpagecount` under `prlimit`, from util-linux); CI sets `DOCSLURP_REQUIRE_DOPPLER_TOOLS=1` so
they cannot skip. A worker in local PDF mode (`DOCSLURP_PDF_MODE=local`) under the bubblewrap parser sandbox sees Doppler only
inside the sandbox's read-only `/usr`: install it there with `bash scripts/install-doppler.sh --system` (`/usr/lib/doppler`,
sudo; the worker's default, so no `.env` line). The worker runs on Linux only: on macOS the install serves the command line,
scripts and evals, and the worker runs in a Linux container or VM. The macOS path is not covered by CI.

Local development runs with `NODE_ENV` `development` (or unset). Only there does the worker accept the development-only
settings that weaken untrusted-file protection; anywhere else, including staging and preview, it refuses to start with
any of them set: `QUARANTINE_ENABLED=false`, `DOCSLURP_PARSER_SANDBOX=none`, `DOCSLURP_PARSER_SANDBOX_ALLOW_UNISOLATED`,
`DOCSLURP_SANDBOX_ALLOW_UNFILTERED_SOCKETS`, `QUARANTINE_FAIL_OPEN_ON_TOOL_MISSING` and
`DOCSLURP_CLAMAV_FAIL_OPEN_ON_STALE_DB`. ClamAV fails closed on a stale or missing signature database by default, in
development too: keep signatures fresh (`freshclam`), or opt in to a warning for local work with
`DOCSLURP_CLAMAV_FAIL_OPEN_ON_STALE_DB=true` in your `.env`. The worker images set `NODE_ENV=production`; pass
`-e NODE_ENV=development` to run one as a local development container.

The web dashboard is not part of this repository, so there is no `pnpm dev` UI host here. Exercise changes through the REST API, the CLI, the SDK or MCP.

## Before you open a pull request

1. `pnpm typecheck`
2. `pnpm test` (worker, packages and scripts)
3. `pnpm build`
4. For worker or runtime dependency changes, check the Docker image still builds.

Tests that need third-party PDFs fetch them on first use with `pnpm fixtures:fetch` into the gitignored `.cache/`; never commit them.

Database schema changes go only through `server/db/migrations`: run `pnpm db:new <name>` and write the SQL in the `YYYYMMDDTHHMM_<name>.sql` file it creates (UTC). There is no journal to edit and no number to pick, so two branches never collide; the runner (`server/db/migration-runner.mjs`) applies every file a database has not recorded, in name order, one transaction per file. Tests build their databases by applying the migrations in order.

### Real Postgres and Redis tests

Most tests use an in-memory PGlite database built from `server/db/migrations` (`worker/src/test/migrated-db.ts`). The first test in a run applies every migration and dumps the result to a cache under the OS temp directory (`DOCSLURP_TEST_PGLITE_CACHE_DIR` overrides it), keyed by the sha256 of every migration file; later tests load that dump instead of migrating again. The cache only saves time: an unusable cache directory, a dump that fails its checksum or ledger check, or a build lock held by another process for over a minute falls back to migrating from zero with a warning. `DOCSLURP_TEST_PGLITE_SNAPSHOT=off` migrates from zero every time. Tests that need real Postgres (lock contention, concurrent transactions, roles) or Redis read `TEST_DATABASE_URL` and/or `TEST_REDIS_URL` and skip without them. `scripts/run-database-tests.mjs` finds them by those two names, gives each file its own fresh copy of a migrated template database, and fails on any skipped test. CI runs it in the `database integration` job. To run it locally against disposable services:

```bash
docker compose up -d postgres redis   # or any local Postgres/Redis whose databases you can throw away
export TEST_DATABASE_ADMIN_URL=postgres://docslurp:docslurp@127.0.0.1:5432 TEST_DATABASE_TEMPLATE=docslurp_test_tmpl
export TEST_REDIS_URL=redis://127.0.0.1:6379
docker compose exec postgres createdb -U docslurp docslurp_test_tmpl
DATABASE_URL="$TEST_DATABASE_ADMIN_URL/$TEST_DATABASE_TEMPLATE" node server/db/migrate.mjs
node scripts/run-database-tests.mjs [file filter]
```

A new test of this kind just reads `TEST_DATABASE_URL` / `TEST_REDIS_URL`; there is nothing to register. Do not give it its own variable: the runner refuses test files gated on a database or Redis variable it never sets. Never export `TEST_DATABASE_URL` for a whole `pnpm test` run, since every gated file would then share and wipe one database. The server and worker test setups refuse a `TEST_DATABASE_URL` that is not on a loopback host or whose database name does not look disposable (a `test`, `tmp` or `scratch` word, or the runner's `dbtest_<n>`), so a mistyped URL fails loudly instead of writing to your development database.

## Style

- TypeScript strict mode, 2-space indentation, double quotes in server code.
- Keep new code in the package that owns it (routes in `server/`, pipeline stages in `worker/src/stages/`).
- Every LLM or embedding call must log usage as `[ai-usage] <metric> model=<id> input_tokens=<n> output_tokens=<n>` and persist it through the existing usage recorder.
- Add a test for behaviour you change.

## Commits and pull requests

Short imperative subjects ("Fix worker timeout on large PDFs") with a body explaining why. Keep pull requests small, describe user-visible behaviour, and note any environment variable or schema change.

AI-assisted contributions are welcome. You are responsible for reviewing the code, its license compatibility and its tests.

## Licensing of contributions and the CLA

DocSlurp uses different licenses for different parts of the tree (BUSL-1.1, converting to Apache-2.0 after three years, for the server, worker and CLI; MIT for the SDKs, shared contracts and client integrations; see [LICENSE](LICENSE)). To keep that model workable, and to let us offer commercial terms, **every contributor signs the [Contributor License Agreement](CLA.md)** before a pull request can be merged.

- **You keep the copyright** in your contribution. You grant 17th Street Labs, LLC (DocSlurp) a copyright and patent license that includes the right to relicense it, and you confirm the work is yours to contribute. It is modelled on the Apache individual and corporate CLAs.
- **Individuals:** open a pull request. The CLA Assistant bot comments with the exact sentence to reply with; the check turns green once you have signed. You sign once; it covers later pull requests under the same CLA version.
- **Employees:** if your employer may own what you write, ask it to sign the corporate CLA (Part B of [CLA.md](CLA.md)) and email it to **legal@docslurp.io**, listing your GitHub username. Do this before you contribute.
- **Not required:** DocSlurp organization members, and bots such as Dependabot.
- Accepted pull requests are merged in our private monorepo and published here by the exporter, so the commit that lands here may be re-created by the exporter. We keep you as the commit author or credit you by name in the commit message.
- Do not submit code you do not have the right to license, including output copied from other projects. Say so in the pull request if part of your change comes from elsewhere, and name its license.

Questions about the CLA: **legal@docslurp.io**.

## Security and conduct

Report vulnerabilities privately to **legal@docslurp.io** as described in [SECURITY.md](SECURITY.md), not in public issues. By participating you agree to the [Code of Conduct](CODE_OF_CONDUCT.md); conduct reports also go to **legal@docslurp.io**. The name and logo are covered by the [trademark policy](TRADEMARK.md).
