# Parser sandbox providers

The worker runs file parsers (poppler, pandoc, LibreOffice and similar) on untrusted input. A sandbox provider decides where and how those commands run. This page covers the four providers, how one is chosen, what production requires, and how to set up each. For what the sandbox protects and where it stops, see [Security](security.md#parser-sandbox).

Production uses Modal's explicit VM runtime with filesystem and full network isolation. Local providers remain available for trusted development fixtures. In-process native PDF parsing is refused in production; image, PDF.js and quarantine byte inspection use VM entrypoints. See [Security](security.md#parser-sandbox) for the required image contract and credential boundary. Historical platform measurements below predate this VM-only production policy.

OCR follows the same rule. For files the service manages, OCR runs only in an extractor plugin's VM provider (`DOCSLURP_OCR_MODE=vm`). `DOCSLURP_OCR_MODE=local` runs `worker/scripts/docslurp_ocr.py` under the provider on this page, so it is allowed only for customer-owned self-hosting (`DOCSLURP_PROFILE=selfhost`; see [Deployment profile](deployment-profile.md)). See [OCR](../extraction/ocr.md).

## Providers

| Provider | `DOCSLURP_PARSER_SANDBOX` | Filesystem | Network | Process isolation | Where it runs |
| --- | --- | --- | --- | --- | --- |
| Bubblewrap | `bubblewrap` | Isolated | Fully blocked (`full`) | Yes | Local |
| Landlock | `landlock` | Isolated | TCP blocked (`tcp-only`) | Yes, when the host allows user namespaces; otherwise the probe fails | Local |
| Modal | `modal` | Isolated | Fully blocked (`full`) | On the worker host only; a remote descendant can outlive its command inside the session (see below) | Remote |
| None (development and test only) | `none` | Not isolated | Not isolated (`none`) | Yes, when the host allows user namespaces; otherwise only with `DOCSLURP_PARSER_SANDBOX_ALLOW_UNISOLATED=true` | Local |

### Process teardown

"Process isolation" (`processes=true`) means no process a parser command starts outlives it on the worker host, so the worker can release the command's slot and remove its scratch knowing nothing still runs. Local providers get it by running each command in its own PID namespace (`unshare --user --map-current-user --pid --mount-proc --fork --kill-child`, from util-linux), in its own process group. For `none`, a minimal init (`tini` when installed, else a signal-forwarding `sh` that also reaps orphans while it waits) is the namespace's PID 1 in front of the parser; for landlock the stdio relay is that init (it forwards TERM, reaps orphans and kills what is left when landrun's command exits), so the parser keeps default SIGTERM and SIGPIPE handling; the bubblewrap launcher is that init itself. Either init reports a parser killed by a signal as exit status 128+signal (137 for SIGKILL), not as the signal. Modal qualifies because nothing runs on the host (see the Modal paragraph below).

- On abort, timeout, an RSS or output budget, or a normal exit, the worker sends SIGTERM to the process group, then after `WORKER_COMMAND_ABORT_GRACE_MS` (default 2 s) SIGKILLs everything below the launcher, gives the launcher `WORKER_COMMAND_LAUNCHER_GRACE_MS` (default 1 s) to run its cleanup, and then SIGKILLs it. Killing the namespace's init makes the kernel kill everything left in the namespace, including processes that called `setsid`, re-parented, or closed their stdio.
- A command settles only once that teardown is verified: unshare has reaped the namespace's init (so the namespace is empty), the process group is empty, and the command's stdio has closed. If that cannot be confirmed within `WORKER_COMMAND_TEARDOWN_VERIFY_MS` (default 5 s), the worker destroys the command's stdio, logs `[worker-command] status=teardown-unverified metric=command_teardown_unverified` with the run and document ids, fails the command with `CommandTeardownError`, and keeps its raster slot out of service (`[worker-capacity] status=slot-poisoned`). That error wins over whatever was stopping the command (a timeout, an RSS budget, a failed output destination such as a full disk), which it carries as its cause. Alert on either line.
- A PID namespace contains only what the command forks. A host service that starts a process on the parser's behalf, such as a systemd user manager reached over the session bus, starts it outside the namespace, where it can hold the command's stdio. The worker cannot see or kill that process: the command's stdio stays open past `WORKER_COMMAND_TEARDOWN_VERIFY_MS`, and it ends as an unverified teardown with its slot poisoned. That bound counts only while the worker is waiting on the writer (nothing buffered, not backpressured), so a slow output destination, such as a multipart upload finishing its last part, never trips it; each chunk read restarts it, and `WORKER_COMMAND_STDIO_DRAIN_CAP_MS` (default 60 s) caps the total wait so a trickling writer cannot hold it open. A stopped or failed command cancels its output destination at once, and its stdout is drained to a real end of file, never closed early. Bubblewrap gives the parser no route to one: its filesystem starts empty (no `/run`), and its own network namespace hides abstract sockets. landrun v0.1.17 scopes UNIX sockets: a connect to an abstract socket outside the command's Landlock domain fails with EPERM and to a pathname socket with EACCES (only clamdscan gets `--unix` for clamd's socket).
- **The sandbox never holds the worker's stdio.** bubblewrap and landlock commands run behind `worker/scripts/stdio-relay.pl` (perl-base, in every worker image): it runs bwrap (or landrun) on pipes of its own and copies their output to the worker's. A sandboxed process can park its stdout where no process holds it, for example in a garbage cycle of SCM_RIGHTS messages that the kernel frees only at its next UNIX-socket garbage collection, seconds later. Behind the relay that holds only the relay's pipe: once bwrap exits (its PID namespace is then empty), or once landrun's command exits and the relay, as the namespace's init, has killed what it left, the relay reads what is buffered until a read would block, for at most `DOCSLURP_STDIO_RELAY_DRAIN_MS` (default 5 s), and exits, closing the worker's pipes. Without perl or the relay the launcher, and the landlock probe, refuse to run. A held stdio behind the relay is never attributed to the command (it never had those pipes), so it cannot list a source.
- Untrusted parser work refuses to run on a provider without process teardown, both at worker start (the policy below) and per command (`[parser-sandbox] status=refused ... reason=no-process-teardown`). The only exception is `none` with `DOCSLURP_PARSER_SANDBOX_ALLOW_UNISOLATED=true` in development or test, which runs commands in a process group only: a descendant that calls `setsid` can outlive the command there. A provider that starts a command without a PID namespace anyway has it stopped and failed with `CommandTeardownError`: an empty process group does not prove a `setsid` descendant is gone, so its scratch is kept and it counts toward the circuit breaker below.
- **Teardown circuit breaker.** Only raster commands hold a slot that stays poisoned; any other parser (pandoc, LibreOffice, the local OCR CLI) runs in an activity slot that Temporal frees when the activity fails. So after `WORKER_UNVERIFIED_TEARDOWN_LIMIT` (default 1) unverified teardowns, the worker quarantines itself: it logs `[worker-quarantine] status=open`, refuses new activities (retryable, so they run on another worker), reports `/health` 503 `quarantined`, drains in-flight activities and exits non-zero (`[worker-fatal] reason=teardown-unverified`). An activity that fails with `CommandTeardownError` is not retried (`CommandTeardownUnverified`), so one document cannot quarantine worker after worker. To recover, restart the machine or container, not only the worker process: a fresh VM or container has no stray processes. On Fly, the machine's restart policy does that after the non-zero exit. Find the cause in the `[worker-command] status=teardown-unverified` lines (org, project, run, document and stage ids) before re-running that document.
- **The activity always ends as a teardown failure.** Once a command's teardown fails, its activity ends as the non-retryable `CommandTeardownUnverified` failure whatever else happens: a stage that swallowed the error (a parser fallback, an optional sidecar), a stall watchdog, a cancellation or the worker's own shutdown cannot turn it into a retry. Commands the same activity tries to start afterwards get the same failure.
- **Source quarantine.** When the failure is the command's doing (its stdio stayed open after every one of its own processes was confirmed gone, so something it handed the descriptor to still holds it), the hash of the bytes the worker staged is recorded in `quarantined_sources`, logged as `[worker-quarantine] status=source-quarantined` with org, project, run, document, hash and TTL. Every worker refuses to run a command for a document with those bytes (`status=source-refused`), and that document fails without another strategy, whoever uploaded it. Failures from timing or the host (processes not reaped within `WORKER_COMMAND_TEARDOWN_VERIFY_MS`, a provider that started a command without a PID namespace) still quarantine the worker but never list the source (`status=source-not-listed reason=unattributable`). Each row expires after `WORKER_SOURCE_QUARANTINE_TTL_HOURS` (default 168, 7 days), so a false positive heals itself; a later attributable failure extends it. The row keeps the first attribution plus every organization whose document with those bytes defeated teardown or was refused (`org_ids`, `last_org_id`, `teardown_count`, `refused_count`). The list is global on purpose: one hostile file must not quarantine one worker per uploading organization. Delete a row to admit its source sooner. Not covered: two workers that start the same source before the first record lands.
- **Staged sources are verified.** Every source the worker stages (the PDF source cache, the quarantine scan, media, embedding fallbacks) is hashed as staged and compared with the server's `documents.source_sha256`. A mismatch refuses the document for good, before any parser runs: `[worker-source] status=source-hash-mismatch metric=source_hash_mismatch` with the expected and staged hashes. A document without a server hash is keyed by its staged hash. On the server, a completed single-part direct upload is copied (`CopyObject` conditional on the verified ETag) to a server-chosen `sealed-<file id>-<name>` key beside it, and that copy is what is hashed and ingested; the presigned key is deleted. A PUT that lands between verification and the copy fails completion with 409. A PUT after completion, while the URL is still valid, only recreates an object nothing reads.
- **Organization breaker.** Every unverified teardown with a document, attributable or not, is counted against the document's organization in `org_teardown_failures`. When an organization reaches `WORKER_ORG_TEARDOWN_LIMIT` (default 3) within `WORKER_ORG_TEARDOWN_WINDOW_HOURS` (default 24), the recording worker logs `[worker-quarantine] status=org-breaker-open metric=org_teardown_breaker_open` (alert on it), and every worker refuses that organization's parser work: `status=org-refused metric=org_parser_refused`, and the document fails without another strategy. Byte-varied files therefore cannot walk the fleet one worker at a time. The window slides, so the refusal lifts on its own; delete the organization's rows to lift it sooner.
- **Seccomp filter for every bubblewrap command.** The worker generates the filters (`sandbox/seccomp.ts`, no libseccomp) and bwrap installs one for every command. All of them make `io_uring_setup`, `io_uring_enter` and `io_uring_register` fail with ENOSYS (io_uring runs operations, such as `IORING_OP_SOCKET`, that a syscall filter never sees) and kill a process that makes a foreign-ABI system call (x32 or 32-bit compat). Commands that do not need a UNIX socket also get `socket(AF_UNIX)` and `socketpair(AF_UNIX)` failing with EAFNOSUPPORT, so two concurrent commands cannot meet on a socket and pass file descriptors (for example to hold each other's stdout and trip the breaker). That rule is the default: only the audited socket clients in `tools/runner.ts` (`UNIX_SOCKET_CLIENTS`: clamdscan, LibreOffice, Python interpreters and Python entry points, node) run without it. The filters cover x86_64 and arm64; on another architecture the bubblewrap probe fails and the worker does not start. Concurrent pdftoppm lanes write to separate directories and read the source read-only, and two extractor candidates that run at once each get a private copy of the source in their own directory. Every filter also denies, with EPERM, `unshare`, `setns`, `clone` with any `CLONE_NEW*` flag (a nested user namespace would grant `CAP_NET_ADMIN` over a new network namespace, and with it nf_tables), the mount API (`mount`, `umount2`, `pivot_root`, `open_tree`, `move_mount`, `fsopen`, `fsconfig`, `fsmount`, `fspick`, `mount_setattr`), `bpf`, `perf_event_open`, `userfaultfd`, `keyctl`, `add_key`, `request_key`, `process_vm_readv`/`writev`, `open_by_handle_at`, kexec, module loading, `reboot`, `swapon`/`swapoff` and `acct`; `clone3` fails with ENOSYS so libc falls back to `clone`, whose flags the filter can read. fork, threads and subprocesses keep working.
- **Providers that cannot filter UNIX sockets refuse those commands.** bubblewrap filters them with seccomp; landlock with landrun's scoping (landrun 0.1.17 or newer; an older landrun is not trusted). `none` refuses every command that asks for the AF_UNIX rule: `[parser-sandbox] status=refused reason=no-unix-socket-filter`. For local development, `DOCSLURP_SANDBOX_ALLOW_UNFILTERED_SOCKETS=1` runs them anyway with a one-time `status=degraded reason=unfiltered-unix-sockets` warning; outside development and test (`NODE_ENV` other than `development`, `test` or unset, or the service profile) the worker refuses to start with it set. landlock has no seccomp filter, so the namespace and kernel-surface deny list above applies to bubblewrap only; local providers are restricted to trusted development fixtures. Modal is exempt: its commands run in the activity's own remote Modal sandbox (explicit VM runtime), which is terminated with the session and never holds a worker-side teardown. A local session that offers only `run()` (no `spawn()`) is refused.
- **A quarantined worker always exits.** Temporal's `shutdownForceTime` is the drain grace plus `WORKER_COMMAND_TEARDOWN_VERIFY_MS` plus 10 s. If the process is still running 30 s after that, a timer started when the breaker opened logs `[worker-fatal] reason=teardown-unverified phase=force` and exits 1.
- A sweep (at session start, then every 10 minutes) removes per-command directories under `DOCSLURP_PARSER_SANDBOX_ROOT` whose owning command has exited, for example after a worker crash. The owner file is written before the command starts (the worker's pid, then the command's), each time atomically (a temporary file renamed over it). The sweep is a heuristic: a directory whose owner file is missing is removed by age alone, after 3 hours (longer than any command's wall-clock budget); one whose owner file exists but cannot be read or parsed is kept and logged (`status=sweep-skipped`). Age never comes from the directory's modification time, which the parser can set: it is the owner file's, or without one the directory's change time (ctime). Symlinked entries are skipped, never followed.

The PID namespace needs unprivileged user namespaces, the same requirement as bubblewrap. Landlock therefore no longer runs where user namespaces are blocked (for example Docker's default seccomp profile); there its probe fails with `cannot create a PID namespace`, and the worker refuses to start rather than run parsers whose descendants could outlive them.

Modal runs commands remotely. An aborted or timed-out command's remote process group is SIGKILLed, and the command settles after that kill and a bounded wait (10 s). A remote descendant that started its own session could keep running inside that activity's Modal sandbox until the session closes or `DOCSLURP_MODAL_SESSION_TIMEOUT_SECONDS` (default 900) ends it. It never runs on the worker host and cannot reach the worker's scratch, so releasing the local slot is safe. Its cost is remote CPU for the rest of the session, and it can still write into that session's remote working directories.

The network levels mean:

- `full`: the parser has no network access of any kind.
- `tcp-only`: TCP connect and bind are denied. Other protocols are not restricted.
- `none`: no network isolation.

| Provider | Host requirements |
| --- | --- |
| Bubblewrap | Linux, `bwrap` installed, a kernel and container runtime that allow unprivileged user namespaces. In Docker this needs the security options in [Requirements](https://github.com/DocSlurp/docslurp-oss/blob/8dc734e2/docs/self-host/requirements.md#host-requirements). |
| Landlock | Linux with a kernel that supports Landlock ABI v9, and the `landrun` binary. landrun v0.1.17 refuses to run on a kernel with a lower ABI; the probe tells you whether yours qualifies (the test host on kernel 7.2.5 works, Fargate's kernel 6.1 does not). The worker images include landrun. `landrun` v0.1.17 is a dynamically linked release binary that needs glibc 2.38 or newer (Debian trixie, not bookworm). No namespaces or extra container options needed. |
| Modal | Outbound HTTPS from the worker to Modal, a Modal account and API token, and the `modal` npm package (an optional dependency of `@docslurp/worker`). |
| None | Nothing. Development only. |

The pinned landrun version, download URLs and sha256 sums are in `worker/sandbox-tools.json`. landrun is MIT-licensed; releases before v0.1.12 were GPL-2.0 and are not used. See `THIRD_PARTY_NOTICES.md`.

## Selecting a provider

Set `DOCSLURP_PARSER_SANDBOX` to `bubblewrap`, `landlock`, `modal` or `none`. An unknown value stops the worker at start.

Unset, production defaults to `modal`; outside production Linux defaults to `bubblewrap` and other platforms to `none`. Upgrades need a pinned parser image and Modal control credentials before production startup.

`scripts/start-worker.sh` probes a local provider before the worker starts (`check-worker-prerequisites.mjs --sandbox`, which also runs the real parser binaries inside it). It does not probe `modal` there: the remote VM's tools live in the parser image, so that probe would only repeat, in a second process and VM, the probe the worker itself runs before it polls. The worker's probe fails closed, and every parser command goes through the same initialization. The script resolves the provider by the same rule as the worker (a parity test covers it).

`none` runs parsers on the host with no filesystem or network isolation, so it is development and test only: with `NODE_ENV` other than `development`, `test` or unset (compared after trimming ASCII whitespace and ignoring ASCII case; staging and preview included) or under the service profile, the worker refuses to start with it, whether it was set explicitly or is the platform default. bubblewrap and landlock stay allowed outside production: both confine the parser's filesystem, block network egress and give each command its own PID namespace.

At start the worker loads the provider, probes it and checks the policy below. If any step fails, the worker exits. It never falls back to running parsers unsandboxed. On success it logs one line:

```text
[parser-sandbox] provider=<id> filesystem=<bool> network=<level> processes=<bool> location=<local|remote>
```

Each Temporal activity opens its own sandbox session, and the session closes when the activity ends, including when it fails or is cancelled.

## Production policy

With `NODE_ENV=production` (which Compose sets), the audited `modal` provider must report a remote VM with filesystem isolation, full network isolation and process teardown. Bubblewrap, landlock, `none` and unknown remote providers are refused. `DOCSLURP_PARSER_SANDBOX_ALLOW_UNISOLATED` never bypasses this production requirement: the worker refuses to start with it set.

Outside production, the process-teardown requirement remains enforced and the probe must pass. These local modes are for trusted development fixtures.

## Configuration

Variables each provider reads. Secret values are never logged or included in error messages.

| Variable | Used by | Default | Meaning |
| --- | --- | --- | --- |
| `DOCSLURP_PARSER_SANDBOX` | all | see [Selecting a provider](#selecting-a-provider) | Provider id. |
| `DOCSLURP_PARSER_SANDBOX_ALLOW_UNISOLATED` | `none` | unset | Development and test only: `true` lets `none` run without a PID namespace. The worker refuses to start with it set anywhere else. |
| `DOCSLURP_PARSER_SANDBOX_ROOT` | bubblewrap, landlock | `/tmp/docslurp-parser-sandbox` | Host directory for per-command scratch space. |
| `DOCSLURP_PARSER_SANDBOX_WRITABLE_PATHS` | bubblewrap, landlock | empty | Comma-separated private DocSlurp projects every parser command may write. |
| `DOCSLURP_LANDRUN_BINARY` | landlock | `landrun` | Path or name of the landrun executable. |
| `MODAL_TOKEN_ID` | modal | required | Modal API token id. Secret. |
| `MODAL_TOKEN_SECRET` | modal | required | Modal API token secret. Secret. |
| `DOCSLURP_MODAL_APP` | modal | `docslurp-parsers` | Modal app that owns the sandboxes. Created if missing. |
| `DOCSLURP_MODAL_IMAGE` | modal | `ghcr.io/docslurp/worker-full:<DOCSLURP_VERSION>` in release images; required otherwise | Image the sandboxes run. It must contain the parser binaries. Accepts a digest-pinned reference (`repo@sha256:<digest>`). |
| `DOCSLURP_MODAL_IMAGE_DIGEST` | modal | unset | `sha256:<digest>` that pins the image (the default or `DOCSLURP_MODAL_IMAGE`) by digest instead of its mutable tag. Must match a digest already in `DOCSLURP_MODAL_IMAGE`. |
| `DOCSLURP_MODAL_REGISTRY_SECRET` | modal | unset | Name of a Modal Secret holding `REGISTRY_USERNAME` and `REGISTRY_PASSWORD`, for pulling a private image. |
| `DOCSLURP_MODAL_CPU` | modal | `2` | Requested physical CPU cores per sandbox, at least 0.125. |
| `DOCSLURP_MODAL_CPU_LIMIT` | modal | CPU request | Hard CPU limit. A positive limit below the request is raised to the request with a startup warning. |
| `DOCSLURP_MODAL_MEMORY_MB` | modal | `4096` | Requested memory per sandbox in whole MiB, at least 128. |
| `DOCSLURP_MODAL_MEMORY_LIMIT_MB` | modal | Memory request | Hard memory limit in whole MiB. A positive limit below the request is raised to the request with a startup warning. |
| `DOCSLURP_MODAL_SESSION_TIMEOUT_SECONDS` | modal | `900` | Maximum sandbox lifetime. Bounds billing if a session leaks. |
| `DOCSLURP_MODAL_VMS_PER_ACTIVITY` | modal | `WORKER_DOC_CONCURRENCY` × 2 (× 1 with `WORKER_SERIALIZE_PDF_CANDIDATES`), at most 16 | Sandbox VMs one activity may run at once. Each runs one command at a time. |
| `DOCSLURP_MODAL_VMS_PER_WORKER` | modal | `WORKER_ACTIVITY_CONCURRENCY`, at most 64 | Sandbox VMs one worker process may run at once, across its activities. The fleet's worst case is workers × this. |
| `DOCSLURP_MODAL_WORKSPACE_ADMISSION` | modal | off | Set to `on` across the fleet to queue sandbox creation through shared Redis. |
| `DOCSLURP_MODAL_BACKGROUND_ORGS` | modal | empty | Comma-separated organization IDs for background jobs. Set consistently on all workers. |
| `DOCSLURP_MODAL_WORKSPACE_ADMISSION_SCOPE` | modal | default | Use one identical scope per workspace, even across apps and token rotations. |
| `DOCSLURP_MODAL_VM_IDLE_SECONDS` | modal | `20` (1 to 300) | An idle sandbox VM is terminated after this long. |
| `DOCSLURP_MODAL_VM_PARK_SECONDS` | modal | `30` (0 to 300) | How long a VM another activity finished with stays parked for the worker's next activity. `0` turns parking off. |

A required variable that is missing, or a number or boolean that does not parse, fails startup with `Invalid sandbox configuration; ...`, naming the variables.

## Landlock

Set `DOCSLURP_PARSER_SANDBOX=landlock`. The worker images ship `landrun` at `/usr/local/bin/landrun`. Elsewhere, install the pinned release from `worker/sandbox-tools.json` and point `DOCSLURP_LANDRUN_BINARY` at it.

Landlock restricts the parser to read-only access to system runtime paths and the input files, and write access to its scratch and declared output directories. Like the bubblewrap launcher, each command gets a private directory under `DOCSLURP_PARSER_SANDBOX_ROOT` with `HOME`, `TMPDIR`, `TMP`, `TEMP` and the `XDG_*` directories pointed into it; it is removed when the command exits. The worker resolves `DOCSLURP_LANDRUN_BINARY` against its `PATH` once at start, so the probe and every command run the same landrun. A path containing a comma cannot be granted (landrun splits grant lists on commas), so such a command fails instead of running with the wrong grants. It denies TCP connect and bind. landrun v0.1.17 refuses to run unless the kernel supports Landlock ABI v9. On an older ABI the probe fails with `missing kernel Landlock support. Got Landlock ABI vN, wanted {Landlock V9; ...}`, and the worker refuses to start with landlock rather than running with weaker isolation. The probe tells you whether your kernel qualifies; the test host on kernel 7.2.5 works and Fargate's kernel 6.1 (ABI v2) does not. If you see this, the kernel is too old for landrun v0.1.17: use `bubblewrap` on a host that allows user namespaces, or `modal`. Landlock itself creates no namespaces. Each command still runs in its own PID namespace (see [Process teardown](#process-teardown)), so landlock needs unprivileged user namespaces just as bubblewrap does, and the probe fails without them. It has no IPC namespace, but landrun scopes abstract and pathname UNIX-socket connects to the command's own Landlock domain.

## Modal

Modal runs each activity's parser commands in a remote sandbox. Use it when the worker host cannot run bubblewrap or landlock, or when you want parsing off the host.

1. Create a Modal API token and set `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` on the worker. Keep them in your secret store, not in the repository.
2. Set `DOCSLURP_PARSER_SANDBOX=modal`.
3. Choose the image. Release worker images set `DOCSLURP_VERSION`, and the default image is `ghcr.io/docslurp/worker-full:<DOCSLURP_VERSION>`, which `.github/workflows/worker-images.yml` publishes on the same release tag (see [Releases](../releases.md)). A worker run from source or a local image build has no `DOCSLURP_VERSION`, so `DOCSLURP_MODAL_IMAGE` is required there; without it the worker stops at start with `Invalid sandbox configuration; missing required: DOCSLURP_MODAL_IMAGE`. Modal pulls the image without credentials, so the GHCR package must be public. For a private image, create a Modal Secret with `REGISTRY_USERNAME` and `REGISTRY_PASSWORD` and set `DOCSLURP_MODAL_REGISTRY_SECRET` to its name. For production, verify the release image's cosign signature and pin it by digest with `DOCSLURP_MODAL_IMAGE_DIGEST=sha256:<digest>` (the image becomes `ghcr.io/docslurp/worker-full@sha256:<digest>`, so a re-pushed tag cannot change what runs); see [Verifying worker images](security.md#verifying-worker-images).
4. Start the worker. The probe loads the `modal` package and opens the app (`DOCSLURP_MODAL_APP`, created if it does not exist).

The worker logs the configured requests and limits at startup, on parser timeouts, on signal-style command exits, and when a remote exec returns an infrastructure error. Compute usage estimates use the limits, including for idle VMs. The parser-policy benchmark's Modal CPU-time metric is also a limit-based estimate. Reconcile cost estimates against Modal's metered usage during the canary. CPU above the request depends on available host capacity, so a lower request can cause command timeouts under load. Memory above the request can be evicted under pressure, and hitting the hard limit can kill the sandbox.

1. Start with requests equal to limits. Enable split sizing first on a canary worker with a separate Modal app.
2. Before widening the rollout, verify the effective sizing on a live parser VM and on a scanner VM restored from a snapshot if scanner snapshots are enabled. With split sizing, the worker reports `nproc`, `MemTotal` from `/proc/meminfo`, and the guest cgroup's `cpu.max` and `memory.max` where exposed. Look for `status=resource-readback` on the startup probe, scanner source VM and first restore of each snapshot. Compare the scanner source and restore observations. Corroborate the caps against Modal's resource reporting since the host may enforce limits outside the guest cgroup. Keep equal sizing until you can verify the caps for each VM path you use. Modal restores memory snapshots on the original instance type. [Modal Sandbox snapshots](https://modal.com/docs/guide/sandbox-snapshots)
3. Run the same representative large parses and scanner workloads at the intended concurrency on an equal-sizing baseline and the canary. For scanner memory, allow for clamd's resident memory plus the parser's measured peak and headroom. Compare worker `status=command-failed` logs and their `reason` field with the CPU Pressure Per Sandbox, Memory Per Sandbox and Exit Reasons charts in the Modal app's Sandboxes tab. Widen only if the parser and scanner runs meet their p95 latency targets and the split-size run introduces no timeouts, VM evictions, or OOMs versus the baseline. Stop the canary on any `reason=exec-error`, even if the baseline also saw one. The worker cannot distinguish a host eviction from a document-induced VM failure or a transport error and may record a document strike. Use Modal's exit reasons to investigate and rerun the canary before widening. [Modal Sandbox resources and pricing](https://modal.com/docs/guide/sandbox-resources)
4. If those signals regress, restore the previous requests and limits. Restore the previous request values before or with a code rollback, since older workers use each request as its hard limit. Keep the previous requests during upgrades until every worker understands the limit settings.

How it behaves. The VM boundary keeps customer bytes away from the worker's secrets; it is not a separation between jobs, runs or organizations (`AGENTS.md`). The per-command and between-document wipes below are current behavior that also keeps disks clean, not an isolation requirement, and may be relaxed for latency.

- The sandbox is created with the network blocked.
- Only the command's input files (file arguments inside the worker's DocSlurp temp projects) are uploaded, at the same paths, before each command. Read-only reference files (the ClamAV definitions) are the exception: the worker stages them once per content in a private directory (`mkdtemp`, mode 0700, files 0444) named by their sha256 plus a random suffix, reused only while it keeps that owner and those modes and removed after an update only once no command still uses it, and each VM receives them once, written by root under `/opt/docslurp-assets/<name>/` (files 0444; one VM at a time per worker, file by file, so memory peaks at one definitions file), so every later document on that VM reads them without another upload and no parser can change them. The definitions' freshness is checked in the VM against that same copy. Parsers, scripts, Node and Python come from the image, never from the worker host. After the command, only the files it created or changed under the declared writable paths are copied back, not the whole directory. A writable path the command never creates is not an error and produces no file.
- To try a prepublished signature set on Modal, set `DOCSLURP_MODAL_CLAM_DEFINITIONS_VOLUME` to an existing Volume
  in the parser application's environment. Publish the worker's trusted freshclam output from an operator host using the
  [Modal Python SDK](https://modal.com/docs/sdk/py/latest/Volume#batch_upload):
  `python3 scripts/publish-clam-definitions.py <volume> --source /var/lib/clamav`.
  Add `--write` after checking the fingerprint. Only the named definition files are uploaded in one no-overwrite batch.
  The worker selects the same fingerprint from its staged local copy and mounts just that generation read-only at
  `/opt/docslurp-clamav-definitions`. Before admitting parser commands, the VM checks that the mount is read-only and
  hashes the exact files. Missing or mismatched contents use the existing per-VM upload and freshness check. An
  unconfirmed or writable mount refuses the VM. Snapshot scanner builds still use their existing staging path.
  Publish each new trusted generation before enabling the option on new VMs. Retain old generations until VMs that
  mounted them have expired or stopped. The TypeScript SDK has no Volume publication API, so publication and retirement
  currently run outside the worker. Leave the option unset until the mount and fallback are verified on Modal.

- Time limits are enforced by Modal, which accepts only whole seconds, so each limit is rounded up to the next second. A command that exceeds its limit is killed as described below and reported like a killed process (exit code `null`).
- Each activity has a small pool of sandbox VMs, and each VM runs one command at a time: a command's staging, run, leftover-process kill and copy-back finish before that VM takes another command. Concurrent work (the documents an activity processes at once, and their two PDF candidates) runs in parallel on separate VMs. A VM opens only when every open one is busy, up to `DOCSLURP_MODAL_VMS_PER_ACTIVITY`, which defaults to `WORKER_DOC_CONCURRENCY` times 2 (times 1 with `WORKER_SERIALIZE_PDF_CANDIDATES`). Beyond that, commands wait for a free VM. A document's later commands prefer the VM that ran its earlier ones, so its inputs are already uploaded there.
- With workspace admission on, parser VMs, probes, scanner builds and restores, and plugins using the host’s `modalWorkspace()` share 225 slots. Every kind can use idle capacity. When queued, normal requests can pass background requests that arrived less than five seconds earlier. Missing organization context receives normal priority. This leaves 25 slots on a 250-slot workspace for clients outside this worker pool. Up to 250 requests wait for up to 45 seconds with jitter. These limits require the same Redis database on every worker (`API_RATE_LIMIT_REDIS_URL`, or the REST URL and token pair, which takes precedence). Use Redis 7 with durable storage and no key eviction. An unavailable store refuses new admissions. Do not flush the lease keys or rotate the scope with live VMs. Old workers and other clients outside this pool can still consume capacity during rollout.
- Only an explicit workspace-limit refusal can trigger a quota retry (up to three with jitter within 30 seconds). A transport failure leaves the reservation in place.
- Parking or adopting a VM retains its slot. Confirmed termination releases the slot. A worker crash or an uncertain create holds capacity until the VM lifetime and a safety margin have elapsed, plus a scheduling allowance for unconfirmed starts. Check `status=workspace-admission` logs for queue timeouts, a full queue, provider capacity refusals or store failures before raising concurrency.
- A worker process runs at most `DOCSLURP_MODAL_VMS_PER_WORKER` parser VMs across all its activities (default: its activity slots, `WORKER_ACTIVITY_CONCURRENCY`). A fleet therefore runs at most workers × that many, the same as with one VM per activity; an activity's extra VMs use what other activities leave free. When the worker is at its limit, a VM that is needed takes an idle VM from another activity's pool (terminating it, so its capacity returns), or waits; a command waiting this way takes over an idle VM of its own activity instead, without a new start; a command waiting for a VM is still queued (its time limit has not started) and can be cancelled. A VM's capacity returns only when Modal acknowledges its terminate. If neither the terminate nor a retry on a fresh client is acknowledged, the capacity stays taken, and the VM is billed, until `DOCSLURP_MODAL_SESSION_TIMEOUT_SECONDS` after its creation, when Modal stops it in any case. Each VM is created under a unique name (`docslurp-parser-<random>`): when a create call fails, the worker looks that name up and stops any VM Modal made anyway (best effort, logged as `orphan-vm-terminated` or `orphan-vm-lookup-failed`). A create call that never settles holds its capacity at most until that lifetime plus margins after the terminate gave up (`vm-creation-backstop`), never indefinitely.
- A VM idle for `DOCSLURP_MODAL_VM_IDLE_SECONDS` (default 20), and every idle VM when a stage finishes or the activity ends, is parked for the worker's next activity instead of terminated, for `DOCSLURP_MODAL_VM_PARK_SECONDS` (default 30). The next activity on the worker, of any run or organization, adopts a parked VM instead of starting one (about 2 s to start and harden); the VM's whole job tree is wiped (a root reset, no input kept) when it is adopted and again before its first command stages anything, and a VM that cannot be wiped is stopped and replaced by a fresh one, and results only ever come back over the command's own exec. A parked VM keeps its worker capacity, is terminated when another activity needs capacity and cannot adopt it, is adopted only while two thirds of its `DOCSLURP_MODAL_SESSION_TIMEOUT_SECONDS` lifetime remain, and is terminated after the park window or at worker shutdown (after which nothing is parked). Busy, unhealthy and scanner VMs, and the startup probe's, are never parked. An idle VM with less than a third of its lifetime left is not reused, so Modal never stops one mid-command.
- Parser commands never run as root. The VM starts them as root, so the worker drops each command to uid 10001 with `setpriv` (by absolute path, `/usr/bin/setpriv`, with no new privileges), and refuses to run a command without it. Inputs, writable directories and removals in job paths are staged as uid 10001 too: root writes only its own control directory. Where the VM has a writable cgroup v2 hierarchy, each command runs in its own cgroup (`/sys/fs/cgroup/docslurp-cmd-<n>`, entered by root before it drops privileges). After each command, root writes `cgroup.kill` for every command cgroup, which the kernel applies to the whole tree at once (a process that stops the killer or keeps forking cannot dodge it), waits for each to empty and removes it. Then a root process drops to uid 10001 in place and calls `kill(-1, SIGKILL)` for anything outside a command cgroup, reads every `/proc/<pid>/status` and needs two clean rounds in a row with no live uid 10001 process. The log line `[leftover-kill] method=cgroup|kill-1` says which ran, and the startup probe logs whether the VM has cgroup v2. Processes the command left that survive, or that stall the kill, fail that command's document and terminate the VM; a kill that cannot run at all is an infrastructure error. The post-command reset (below) then checks the VM is still usable, as uid 10001 (`[parser-reset] unhealthy root=<path>`); a VM that fails it is terminated, and the failure is a strike against the document whose command just ran, never against the next document. Each VM turns on the kernel's `fs.protected_hardlinks` and `fs.protected_symlinks`, turns off core dumps of set-id processes (`fs.suid_dumpable=0`), sets `fs.mqueue.queues_max=0` so the parser user cannot create POSIX message queues (Modal VMs have no `/dev/mqueue` mount, so the reset could not see one; the lock step also mounts it when it can, council XQ) and, where Yama is present, raises `kernel.yama.ptrace_scope` to at least 1, reading each back, or runs nothing; the startup probe refuses a VM that does not report them.
- **Post-command cleanup (council W #1).** At VM start, root makes every path under `/run` (Modal mounts it as a root 1777 tmpfs; `/run/lock` included, which no parser needs), `/app`, `/opt`, `/usr/local`, `/var/lib/clamav` and `/var/log/clamav` that uid 10001 owns, or that others may write, root-owned and not group- or world-writable (council X #8); then a child running as uid 10001 walks every mounted filesystem except `/proc`, `/sys` and `/dev/pts`, and the VM runs nothing if, outside the scratch roots (`/tmp`, `/var/tmp`, `/dev/shm`, `/dev/mqueue`, `/home/docslurp`) and the job roots, anything is owned by uid 10001 (whatever its mode) or writable by it (directories, regular files, sockets, FIFOs; device nodes excepted). A real VM that fails this is fixed by locking the path in the image, not by relaxing the check (council X #3). Each command gets its own `HOME`, `TMPDIR`/`TMP`/`TEMP` and `XDG_*` directories under `<sandbox root>/.cmd-<lane>-<n>`, outside its writable paths. After each command, once its leftovers are killed and its outputs downloaded, root removes everything uid 10001 owns in the scratch and job roots, and its SysV shared memory, semaphores and message queues and POSIX message queues (the command's uploads and outputs included, so the next command re-uploads its inputs), checks that nothing remains, and checks the disk: each job root and `/dev/shm` need free space and inodes and a job root must take a new directory. A VM that fails the wipe or the check, or whose wipe runs past its 60-second deadline (a command that left millions of files), is terminated and the command that just ran takes the strike (council X #2); a leftover kill held up past its deadline is that command's document failure. The scratch and job roots have no per-command inode quota in the VM (Modal offers none to an unprivileged command), so the strike is the bound. The worker images ship `/app/.venv` root-owned; a host that runs the first-boot heavy install needs `DOCSLURP_WORKER_VENV` pointing at a venv the worker user owns.
- **Job paths must sit under a directory uid 10001 can write.** They are the worker's own temp paths: `TMPDIR` (or the system temp directory) and `DOCSLURP_PARSER_SANDBOX_ROOT` (default `/tmp/docslurp-parser-sandbox`), recreated at the same paths in the VM. The default `/tmp` works. A `TMPDIR` under a root-owned directory (for example `/var/lib/docslurp`) breaks every parser command. The startup probe creates a directory under each root as uid 10001 and refuses to start with `parser VM job root <path> is not writable by the parser user (uid 10001)` when it cannot.
- When one command is aborted (for example a stage's per-command timeout) or times out, only that command fails; later commands in the same activity keep using the pool. The Modal SDK cannot kill one exec, so the worker starts each command in its own session with `setsid` (from util-linux, which the worker image has) and kills the command's whole process group with a second exec. A descendant that starts its own session or process group escapes that kill and runs until the sandbox closes. On an image without `setsid`, only the command's top process is killed. A command that dies from a signal reports 128 plus the signal number, as local commands do.
- Reporting an abort can take up to about 20 seconds: up to 10 seconds for the kill exec, then up to 10 seconds for the killed command's exec to end.
- An aborted or timed-out command copies nothing back. The files it created or changed in its writable directories are removed from the sandbox before the next command starts, so a retry does not find its partial output there. If they cannot be removed, the VM is terminated and the next command gets a fresh one. An input the aborted command modified is uploaded again the next time a command uses it.
- Copy-back is per command, judged by what changed under its writable directories while it ran. A command never copies back an input uploaded for another command. Modal reports file times in whole seconds, so if a command rewrites an existing file with the same size in the same second the worker recorded its writable directories, the change is not detected and the file is not copied back.
- A sandbox that cannot be created or hardened (the activity's first VM or a later one), a leftover kill that does not verify, a control deadline, a transport error and a command on a closed session are infrastructure errors: the activity retries, and the document is never failed for them.
- A document whose own files break a staging rule fails, once, without a retry, and the run's other documents go on; its VM is terminated (its disk and processes are no longer trusted) and later commands get a fresh one. The rules: an input over 512 MiB, an output file over 128 MiB or 512 MiB in total, more than 8192 output entries or 64 levels, an output listing over 4 MiB, more than 8 MiB of stdout or 1 MiB of stderr, an output that escapes its directories (a symlink), output the parser left unreadable, or a job tree the parser user can no longer stage into. A staging failure before a command ran, on a VM another document used last, is that other document's doing and counts as an infrastructure error instead.
- A document under which the sandbox fails on three fresh VMs (two retries) after its own command ran fails, so one document cannot keep a whole stage retrying; the count (`sandboxInfrastructureStrikes`) is kept in its stage checkpoint across retries. A failure counts against the document that caused it (council U #4, W #2): its own command started (a VM lost while the command ran, a control deadline during it, a VM it left unusable), or the staging of its own inputs and job tree failed in a way the VM reports (no space, quota, a file too large, the staging running past the control deadline). Before staging on a VM the run's previous document used last, the worker probes the job roots as the parser user; only a root that is missing and cannot be created, replaced (not a directory, a link) or owned by someone else blames that previous document, on its own row for the stage it last ran (no row: logged, nobody struck). Any other failure while sizing, copying or creating this document's own inputs and directories is this document's strike, and a size limit on its own files fails it outright. A document over the limit fails the next time its stage runs, without running. The worker's read-only assets (the ClamAV definitions) are staged under their own 10-minute deadline, outside the command's control deadline, and their failure strikes no one. Session open, VM creation and hardening, a closed session, a quarantined VM, a leftover kill that could not run and other Modal API or transport errors before the command ran are plain retries with no strike, so a Modal outage never fails documents: the stage retries with backoff (up to 8 Temporal attempts, at most 2 minutes apart) and resumes when Modal does. If the outage outlasts those attempts, the run fails with `Infrastructure retries exhausted` (reason `infrastructure-retries-exhausted`, retryable). Accepted trade-off: a Modal transport error while a document's command is running cannot be told apart from the document crashing its VM, so it strikes that document; a document fails on this only after three such failures on fresh VMs. Likewise a slow provider during the staging of a document's own inputs that runs past the control deadline counts as that document's strike (N5, accepted).
- A VM is created and hardened before a command is admitted, so its start-up never counts against the command's time limit.
- Every command's outputs and scratch are removed from the VM after it (the post-command wipe above, council W #3). Its uploaded inputs stay only for the same document's next command on that VM, which then skips re-uploading them (council X #7); before any other document's command, a full wipe removes them, so the next document finds nothing an earlier document left in the job directories, `/tmp`, `/var/tmp`, `/dev/shm`, `/dev/mqueue` or the parser user's home. A command's writable and scratch directories are created in one exec.
- When the activity's session closes, whether the activity succeeds, fails or is cancelled, its idle healthy VMs are parked (above) and every other VM is terminated. `DOCSLURP_MODAL_SESSION_TIMEOUT_SECONDS` is the backstop if the worker dies.
- Each command logs one line:

```text
[sandbox-usage] provider=modal kind=command cpu_seconds=<n> memory_gb_seconds=<n> activity=<id> basis=limit
```

The Modal SDK does not report actual usage. Metering runs from when Modal's create call returns to when it acknowledges the terminate; against Modal's own start-to-terminate accounting this is still about 1 to 1.6 s per VM too high (real-Modal W run, M1 residual), in the safe direction, and is accepted. The figures are the configured CPU and memory limits multiplied by wall time, and together they cover each VM's whole life, which is what Modal bills: on-demand startup and execution are attributed to the issuing command. With a stage usage recorder, prewarming and gaps between commands get separate unassigned receipts (`sharedIdle: true`), and the time after a VM's last command is charged when Modal acknowledges its terminate (`kind=idle`), to the stage that ran that command, before that stage's final checkpoint. Time a command spends waiting for a VM is another command's VM time and is not counted twice. For each command, including one that fails or is aborted, the worker also records one usage event with provider `modal` and metric `sandbox_compute` in the running stage's usage ledger, tagged with the stage's scope. The event carries the estimated provider cost in `metadata.effectiveCostCents` and is marked `costRollup: "included"` and `billable: false`, so it never adds customer credits (compute is never billed; customers pay per page). A command issued in a single-document context carries `metadata.documentId`, a label on the measured event rather than a share of it: the event's amounts and cost are the same with or without it, so the provider totals do not change. The time after a VM's last command (`kind=idle`), which belongs to no one command, and any stage over several documents stay unlabeled, so a document-level sum is less than the provider total by exactly that unlabeled remainder. A command run outside a pipeline stage (for example from a CLI) only logs the line.

While a Modal command runs, the worker reports progress to the stage's stall watchdog every 30 seconds, up to the command's own time limit. Long remote parses are not aborted as hung. Remote stdout and stderr are capped at `WORKER_COMMAND_MAX_OUTPUT_BYTES`, as local commands are.

Modal sends your document contents to a third party. Decide whether that fits your data before you enable it.

## Where these providers work in containers

Results of local Docker checks on 2026-10-20. Image: Debian trixie-slim with bubblewrap and landrun v0.1.17. Docker 29.7.2, host kernel 7.2.5.

| Docker security options | Bubblewrap | Landlock |
| --- | --- | --- |
| Default seccomp | Fails: `bwrap: No permissions to create a new namespace` | Works: filesystem rules enforced, TCP connect denied |
| `seccomp`, `apparmor` and `systempaths` all `unconfined` | Works | Works |

Takeaway: landrun itself worked in containers without `unconfined` security options, but this test predates per-command PID namespaces (see [Process teardown](#process-teardown)). Landlock now needs user namespaces too, so expect the same container options as bubblewrap; run the probe. Bubblewrap worked only when `seccomp`, `apparmor` and `systempaths` were all `unconfined` in this test. Each option was not tested alone.

<details>
<summary>Raw probe output, default seccomp</summary>

```text
== uname
7.2.5-3-omarchy
== lsm
cat: /sys/kernel/security/lsm: No such file or directory

== userns_clone
1
256370
== unshare --user true
unshare: unshare failed: Operation not permitted
exit=1
== bwrap --unshare-all --ro-bind / / true
bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces. See <https://deb.li/bubblewrap> or <file:///usr/share/doc/bubblewrap/README.Debian.gz>.
exit=1
== landrun --version
landrun version 0.1.17
exit=0
== landrun fs allow /usr
exit=0
== landrun fs deny (read /etc/hostname without /etc)
cat: /etc/hostname: Permission denied
exit=1
== curl without landrun (baseline)
200
exit=0
== landrun tcp deny (curl must fail)
curl: (7) Failed to connect to example.com port 443 after 0 ms: Could not connect to server
exit=7
```

</details>

<details>
<summary>Raw probe output, seccomp, apparmor and systempaths unconfined</summary>

```text
== uname
7.2.5-3-omarchy
== lsm
cat: /sys/kernel/security/lsm: No such file or directory

== userns_clone
1
256370
== unshare --user true
exit=0
== bwrap --unshare-all --ro-bind / / true
exit=0
== landrun --version
landrun version 0.1.17
exit=0
== landrun fs allow /usr
exit=0
== landrun fs deny (read /etc/hostname without /etc)
cat: /etc/hostname: Permission denied
exit=1
== curl without landrun (baseline)
200
exit=0
== landrun tcp deny (curl must fail)
curl: (7) Failed to connect to example.com port 443 after 0 ms: Could not connect to server
exit=7
```

</details>

### AWS Fargate

Run on 2026-10-20 in us-west-1, platform 1.4.0, kernel 6.1.188, 0.25 vCPU / 0.5 GB, with the same image (Debian trixie-slim, bubblewrap, landrun v0.1.17).

| Platform | Bubblewrap | Landlock |
| --- | --- | --- |
| AWS Fargate | Fails: no user namespaces (`bwrap: No permissions to create a new namespace`) | Fails: landrun v0.1.17 needs Landlock ABI v9, Fargate exposes ABI v2 (`missing kernel Landlock support`) |

Takeaway: on Fargate neither local provider works. Bubblewrap cannot create user namespaces. Landlock fails the probe, and ABI v2 has filesystem rules only and no network rules, so it could not pass the production policy even with `--best-effort`. Use the `modal` provider on Fargate.

<details>
<summary>Raw probe output, AWS Fargate</summary>

```text
== uname
6.1.188
== lsm
cat: /sys/kernel/security/lsm: No such file or directory
== userns_clone
cat: /proc/sys/kernel/unprivileged_userns_clone: No such file or directory
16384
== unshare --user true
unshare: unshare failed: Operation not permitted
exit=1
== bwrap --unshare-all --ro-bind / / true
bwrap: No permissions to create a new namespace, likely because the kernel does not allow non-privileged user namespaces. See <https://deb.li/bubblewrap> or <file:///usr/share/doc/bubblewrap/README.Debian.gz>.
exit=1
== landrun --version
landrun version 0.1.17
exit=0
== landrun fs allow /usr
[landrun:error] 2026/10/20 16:25:40 Failed to apply sandbox: failed to apply Landlock restrictions: missing kernel Landlock support. Got Landlock ABI v2, wanted {Landlock V9; FS: all; Net: all; Scoped: all}
exit=1
== landrun fs deny (read /etc/hostname without /etc)
[landrun:error] 2026/10/20 16:25:40 Failed to apply sandbox: failed to apply Landlock restrictions: missing kernel Landlock support. Got Landlock ABI v2, wanted {Landlock V9; FS: all; Net: all; Scoped: all}
exit=1
== curl without landrun (baseline)
200
exit=0
== landrun tcp deny (curl must fail)
[landrun:error] 2026/10/20 16:25:40 Failed to apply sandbox: failed to apply Landlock restrictions: missing kernel Landlock support. Got Landlock ABI v2, wanted {Landlock V9; FS: all; Net: all; Scoped: all}
exit=1
```

</details>

<details>
<summary>Raw probe output, AWS Fargate, landrun with --best-effort (diagnostic only)</summary>

Diagnostic only: the provider never uses `--best-effort`.

```text
== best-effort fs allow
exit=0
== best-effort fs deny
cat: /etc/hostname: Permission denied
exit=1
== best-effort tcp (ABI v2 has no net rules)
curl: (23) client returned ERROR on write of 577 bytes
200
exit=23
```

curl exit 23 means `/dev/null` was not writable inside the sandbox. The HTTP 200 shows TCP was not blocked.

</details>

If the landlock probe fails with the following message, the kernel is too old for landrun v0.1.17:

```text
missing kernel Landlock support
```

Not yet tested:

| Platform | Status |
| --- | --- |
| Google Cloud Run | Not yet tested |

Do not assume landlock works on Cloud Run until it has been checked. [Choosing isolation per platform](platform-isolation.md) lists what each platform's own boundary gives you. The probe at worker start tells you for your platform. Build the worker first (`pnpm --filter @docslurp/worker build`); the probe and `scripts/check-worker-prerequisites.mjs --sandbox` both run the compiled `worker/dist/`. Then run the probe without starting the worker:

```bash
node worker/dist/sandbox/probe-cli.js
```

It prints `ok <provider>` and exits 0, or prints the failure detail and exits 1. After the probe succeeds it also opens one session and runs `ffprobe -version`, `ffmpeg -version`, `pdftoppm -v` and `pandoc --version` inside it, for each of those that is installed. A library the sandbox cannot see then fails the check, not every upload of that format. If one fails, the probe prints `<name> fails inside the parser sandbox (exit <status>): <first line of stderr>` and exits 2. For a remote provider such as Modal it skips these checks without opening a sandbox, because the binaries live in the provider's image, and prints `parser binary checks skipped: remote provider`. The Modal startup probe creates a VM and executes the guest image contract, so a missing, unpullable or outdated image refuses worker startup.

## Running parsers in a separate Fargate task (no bubblewrap or landlock)

DocSlurp does not yet have a provider that launches such tasks. This section records a spike that shows the approach works, so you can judge it. It is planned as the `platform-task` provider: one ECS task, Cloud Run job or Fly Machine per job, with operator attestation plus an in-job probe that fails closed if the network or credential endpoints are reachable. Until it exists, on Fargate use `modal`.

The spike ran on 2026-10-20 in us-west-1, platform 1.4.0, kernel 6.1.188, with the same image as above. A task ran the probe script with no bubblewrap and no landlock, relying only on the task's own settings.

| Check | Result |
| --- | --- |
| Identity and capabilities | `uid=65534(nobody)`, all capability sets empty (`CapEff` `0000000000000000`), seccomp mode 2. |
| Root filesystem | Read-only: writing `/probe-write` fails with `Read-only file system`. |
| Scratch volume | Writable by the non-root parser only after a trusted init container runs `chown 65534:65534 /scratch`. The probe wrote each check's output to `$TMPDIR/o` with `TMPDIR=/scratch` (the bind volume). Without the init container every check failed with `cannot create /scratch/o: Permission denied`. With it, every output was written to and read back from `/scratch`. The "write to /tmp" line in the raw output below failed with `Read-only file system` because `/tmp` is part of the read-only root in that run, not the scratch volume. |
| Internet TCP | Blocked by the security group. `https://example.com` and `1.1.1.1:443` both time out. |
| DNS | Still resolves `example.com`. The VPC resolver answers even with no egress. This is a data exfiltration path. Use [Route 53 Resolver DNS Firewall](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/resolver-dns-firewall.html) if it matters. |
| EC2 metadata (IMDS) | Unreachable: `169.254.169.254` refuses the connection. |
| Task credentials endpoint | `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` is unset and the endpoint returns `404` when the task has no task role. |
| Task metadata v4 | Reachable through `ECS_CONTAINER_METADATA_URI_V4`. It returns cluster and task ARNs, no secrets. |

For contrast, a default task (root, default capabilities, public IP, open egress) ran as uid 0 with `CapEff` `00000000a80425fb`, a writable root filesystem, and internet access (`example.com` 200, `1.1.1.1` 301).

Task-definition settings used:

- `readonlyRootFilesystem: true`, user `65534`, and Linux capabilities drop `ALL`.
- No task role. The execution role only pulls the image and writes logs.
- A scratch bind volume. Fargate bind volumes are root-owned and do not copy the image directory's ownership, so a trusted init container (root, `CHOWN` only, `essential: false`, with the parser container `dependsOn` it at `SUCCESS`) chowns the volume for the non-root parser.
- `assignPublicIp: DISABLED`. The security group allows egress only on 443, to the VPC CIDR (interface endpoints for `ecr.api`, `ecr.dkr` and `logs`) and to the S3 prefix list (gateway endpoint).

With no internet egress, the task cannot pull its image or write logs unless those VPC endpoints exist. Plan for them. The security-group rules above are the only egress.

Start latency, from `RunTask` to the container started:

| Case | Time |
| --- | --- |
| Cold, image pulled through the VPC endpoints (3 runs) | 43 to 48 s (about 33 s of it the pull) |
| Warm (2 runs, includes the init container) | about 12.5 s |

That suits large documents or media jobs, and is slow for small PDFs.

Scratch-volume evidence from the earlier revision of the task, before the init container was added, with the same probe writing to `/scratch/o`:

```text
cannot create /scratch/o: Permission denied
```

The spike removed every resource it created (cluster, task definitions, VPC endpoints, security group, ECR repository, log group, IAM role).

<details>
<summary>Raw probe output, AWS Fargate per-job hardened task</summary>

```text
== id
uid=65534(nobody) gid=65534(nogroup) groups=65534(nogroup)
== kernel
6.1.188
== status
CapPrm:
0000000000000000
CapEff:
0000000000000000
CapBnd:
0000000000000000
NoNewPrivs:
0
Seccomp:
2
== visible pids
3
== write to root fs (/probe-write)
sh: 1: cannot create /probe-write: Read-only file system
exit=2
== write to /tmp (scratch volume)
sh: 1: cannot create /tmp/probe-write: Read-only file system
exit=2
== internet https (example.com)
curl: (28) Connection timed out after 5001 milliseconds
000
exit=28
== internet tcp by IP (1.1.1.1:443)
curl: (28) Connection timed out after 5002 milliseconds
000
exit=28
== dns lookup
2606:4700:10::ac42:93f3 example.com
2606:4700:10::6814:179a example.com
exit=0
== EC2 IMDS 169.254.169.254
curl: (7) Failed to connect to 169.254.169.254 port 80 after 0 ms: Could not connect to server
exit=7
== credentials uri env
<unset>
== ECS credentials endpoint
404 page not found
exit=0
== ECS task metadata v4 (task)
(JSON with cluster and task ARNs; account id and task ids omitted)
exit=0
== env keys
AWS_DEFAULT_REGION AWS_EXECUTION_ENV AWS_REGION ECS_AGENT_URI ECS_CONTAINER_METADATA_URI ECS_CONTAINER_METADATA_URI_V4 HOME HOSTNAME PATH PWD TMPDIR 
```

</details>

## Overhead

Measured on one machine, with the local providers and Modal. These figures are for a small PDF. Your hardware and documents will differ.

- Fixture: `form-rotated-notes.pdf`.
- Repeats: 3. Figures are medians.
- Commands per run: `pdfinfo`, `pdftotext`, `pdftoppm -r 72 -f 1 -l 1`.
- landrun v0.1.17.

| Provider | Isolation | Session open (ms) | Median command (ms) | Total (ms, sum of medians) |
| --- | --- | ---: | ---: | ---: |
| bubblewrap | fs=true net=full proc=true local | - | 30.3 | 137.7 |
| landlock | fs=true net=tcp-only proc=false local | - | 13.8 | 87.9 |
| none | fs=false net=none proc=false local | - | 10.9 | 78.9 |

Local providers spawn a process per command, so there is no session open cost (`-`). The `proc=false` rows were measured before per-command PID namespaces; current builds report `processes=true` for landlock and none where the host allows user namespaces, and the extra `unshare` is not included in these figures.

Modal figures are partial. They were measured on the stock `debian:trixie-slim` image, because the worker image was not yet published, and only for opening a session and running `cat` on the PDF. Session open was about 445 ms and the `cat` command about 544 ms. Real parser timings through Modal are pending the published worker image.

To measure your own:

```bash
pnpm --filter @docslurp/worker bench:sandbox -- --file <pdf> --providers bubblewrap,landlock,none --repeat 3
```

A provider whose probe fails is skipped, with the reason printed.

## Limits

Production source-file parsers run through the VM provider. Native in-process parsers refuse production work. The vector writer and embedding pool remain trusted host processes; they must not decode customer files locally. [Security](security.md#trusted-host-processes) describes these host responsibilities. One host step still reads customer bytes in the worker process: format-detect decodes a text-format file (plain text, Markdown, HTML, CSV, JSON, LaTeX) with a pure TypeScript decoder to count its pages before billing; no parser runs. Moving that count into the VM is tracked in `TODO.md`.

## Adding a provider

Providers live in `worker/src/sandbox/providers/<id>/index.ts`.

1. Implement `ParserSandboxProvider` (`worker/src/sandbox/types.ts`): `id`, `configSchema` (each property names its `env` variable and marks secrets with `secret: true`), `readConfig`, `probe` and `openSession`. A local session returns `spawn`; a remote session returns `run`.
2. Report honest `SandboxIsolation` values from `probe`. The production policy trusts them.
3. Register the id in `SANDBOX_PROVIDER_IDS` and add a loader in `worker/src/sandbox/registry.ts`.
4. Pass the shared contract: call `defineSandboxContract` (`worker/src/sandbox/__tests__/contract.ts`) from a test, as `contract-local.test.ts`, `contract-landlock.test.ts` and `contract-modal.test.ts` do.
5. Never put secret values in probe details or error messages.

Source: `worker/src/sandbox/`, `worker/sandbox-tools.json`, [Security](security.md#parser-sandbox).

## Large data tables in production

HTML table geometry is prepared in the parser VM and validated before chunking.
The limits accommodate 5,000 data rows by 20 columns plus headers: 4 MiB of source
characters, 128,000 cells per table and byte-aware batches capped at 32 MiB.
Across a document, table source and cell text each have a 32 MiB character budget,
and validated cells are capped at 256,000. Wider or verbose tables can hit those
independent limits before the row count; unsupported geometry retains source text
without inferred cell coordinates. Source beyond a document budget refuses work.

JSON record arrays are not truncated by the default 100-row Markdown block size;
the renderer repeats tables for subsequent rows until its explicit output budget.
For exhaustive numerical aggregation or complete dataset export, use the original
data: RAG chunks provide cited retrieval, not a substitute for a dataframe engine.

### Retry attribution

The worker counts a local strategy retry when the fallback starts. A receipt emitted in the same run and document context records `strategyStage` and `strategyAttempt` (1 for the initial strategy). To measure observed retry cost, sum `providerCostCents` for receipts with an ordinal above 1. Keep unassigned costs separate. An activity redelivery can start again at ordinal 1.

For telemetry, configure comma-separated `DOCSLURP_BENCHMARK_PROJECT_IDS` or `DOCSLURP_BENCHMARK_API_KEY_IDS` with IDs dedicated to evaluation. Terminal run and document strategy metrics expose only `benchmark`, `other`, or `unclassified` when neither list is set.
