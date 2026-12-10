#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# The worker host entrypoint is operator-provided: this repository ships the worker library and its checks, not a host
# program. Point DOCSLURP_WORKER_ENTRYPOINT at the host script, or stage one at the default path below.
DEFAULT_WORKER_ENTRYPOINT="${ROOT_DIR}/vendor-artifacts/operator-config/worker-host.mjs"
WORKER_ENTRYPOINT="${DOCSLURP_WORKER_ENTRYPOINT:-${DEFAULT_WORKER_ENTRYPOINT}}"
# V8 flags must be CLI arguments because Node rejects them in NODE_OPTIONS.
WORKER_NODE_FLAGS=(--enable-experimental-regexp-engine-on-excessive-backtracks --regexp-backtracks-before-fallback=10000)
VENV="${DOCSLURP_WORKER_VENV:-${ROOT_DIR}/.venv}"
INSTALL_ON_STARTUP="${DOCSLURP_WORKER_INSTALL_HEAVY_DEPS_ON_STARTUP:-true}"
REQUIREMENTS_MODE="${DOCSLURP_WORKER_REQUIREMENTS_MODE:-auto}"
LOCKED_STARTUP_REQUIREMENTS="${ROOT_DIR}/worker/requirements.lock.txt"
LOCKED_FALLBACK_REQUIREMENTS="${ROOT_DIR}/worker/requirements-fallback.lock.txt"
READY_MARKER="${DOCSLURP_WORKER_STARTUP_SENTINEL:-${VENV}/.docslurp-heavy-ready}"
CLAMAV_ENABLED="${DOCSLURP_CLAMAV_ENABLED:-true}"
CLAMAV_MANAGE_DAEMON="${DOCSLURP_CLAMAV_MANAGE_DAEMON:-}"
CLAMAV_REQUIRE_DAEMON="${DOCSLURP_CLAMAV_REQUIRE_DAEMON:-}"
# true = always run freshclam, false = never, if-stale = only when the newest
# signature file is older than DOCSLURP_CLAMAV_UPDATE_IF_OLDER_THAN_HOURS.
# A 125-machine fleet running freshclam on every start gets rate-limited by the
# ClamAV CDN; bake signatures into the image and/or set a private mirror.
CLAMAV_UPDATE_ON_STARTUP="${DOCSLURP_CLAMAV_UPDATE_ON_STARTUP:-if-stale}"
CLAMAV_UPDATE_IF_OLDER_THAN_HOURS="${DOCSLURP_CLAMAV_UPDATE_IF_OLDER_THAN_HOURS:-12}"
CLAMAV_PRIVATE_MIRROR="${DOCSLURP_CLAMAV_PRIVATE_MIRROR:-}"
CLAMAV_FAIL_OPEN_ON_STALE_DB="${DOCSLURP_CLAMAV_FAIL_OPEN_ON_STALE_DB:-}"
CLAMAV_MAX_DB_AGE_HOURS="${DOCSLURP_CLAMAV_MAX_DB_AGE_HOURS:-24}"
CLAMAV_DB_DIR="${DOCSLURP_CLAMAV_DB_DIR:-/var/lib/clamav}"
CLAMAV_RUN_DIR="${DOCSLURP_CLAMAV_RUN_DIR:-/run/clamav}"
CLAMAV_LOG_DIR="${DOCSLURP_CLAMAV_LOG_DIR:-/var/log/clamav}"
CLAMAV_CLAMD_CONF="${DOCSLURP_CLAMAV_CLAMD_CONF:-/etc/clamav/clamd.conf}"
CLAMAV_FRESHCLAM_CONF="${DOCSLURP_CLAMAV_FRESHCLAM_CONF:-/etc/clamav/freshclam.conf}"
CLAMD_PID=""
FRESHCLAM_PID=""
WORKER_PID=""
CLAMD_BIN="${DOCSLURP_CLAMD_BIN:-}"

# One rule for "development" in this script and the worker (packages/shared/src/runtime-environment.ts; a parity test
# in worker/src/lib/unsafe-overrides.test.ts runs both over odd values): trim ASCII whitespace from both ends and
# lower-case ASCII letters only, then NODE_ENV development, test or empty is development and any other value is not.
# A DOCSLURP_PROFILE or DOCSLURP_SERVICE_PROFILE containing "service" is never development; no other profile value
# (dev, selfhost) makes a non-development NODE_ENV development (the worker refuses dev outside development at startup).
normalize_env_setting() {
  local LC_ALL=C
  local value="$1" ws=$' \t\n\v\f\r'
  value="${value#"${value%%[!${ws}]*}"}"
  value="${value%"${value##*[!${ws}]}"}"
  printf '%s' "${value,,}"
}

is_development_env() {
  local node_env profile legacy_profile
  node_env="$(normalize_env_setting "${NODE_ENV:-}")"
  profile="$(normalize_env_setting "${DOCSLURP_PROFILE:-}")"
  legacy_profile="$(normalize_env_setting "${DOCSLURP_SERVICE_PROFILE:-}")"
  [[ "${profile}" != *service* ]] && [[ "${legacy_profile}" != *service* ]] \
    && [[ -z "${node_env}" || "${node_env}" == "development" || "${node_env}" == "test" ]]
}

# The parser sandbox provider the worker will select, by worker/src/sandbox/registry.ts resolveSandboxProviderId: the
# configured one, else modal outside development and a local provider in development. Outside development the worker
# accepts only modal (sandbox/policy.ts); this script never relaxes that, it only decides which checks to run here.
resolve_parser_sandbox_provider() {
  local configured
  configured="$(normalize_env_setting "${DOCSLURP_PARSER_SANDBOX:-}")"
  if [[ -n "${configured}" ]]; then
    printf '%s' "${configured}"
  elif is_development_env; then
    printf 'local-default'
  else
    printf 'modal'
  fi
}
if [[ "${1:-}" == "--environment-class" ]]; then
  # Prints how this script classifies the environment, for the parity test; starts nothing.
  if is_development_env; then echo development; else echo deployed; fi
  exit 0
fi
if [[ "${1:-}" == "--parser-sandbox-provider" ]]; then
  # Prints the provider this script resolves, for the parity test with registry.ts; starts nothing.
  resolve_parser_sandbox_provider
  echo
  exit 0
fi

# Development-only fail-open default: true in development, the safe value anywhere else.
default_bool_for_env() {
  local deployed_value="$1"
  local development_value="$2"

  if is_development_env; then
    echo "${development_value}"
  else
    echo "${deployed_value}"
  fi
}

if [[ -z "${CLAMAV_MANAGE_DAEMON}" ]]; then
  CLAMAV_MANAGE_DAEMON="false"
fi

if [[ -z "${CLAMAV_REQUIRE_DAEMON}" ]]; then
  CLAMAV_REQUIRE_DAEMON="false"
fi

# Development-only settings that weaken untrusted-file protection (#398; the worker's own check is
# worker/src/lib/unsafe-overrides.ts). Outside development or test any of them set as below stops startup here, before
# ClamAV or the worker: the four fail-open flags set to anything but an explicit off value, QUARANTINE_ENABLED set to
# anything but an on value, and DOCSLURP_PARSER_SANDBOX=none.
UNSAFE_OVERRIDES=(
  DOCSLURP_PARSER_SANDBOX_ALLOW_UNISOLATED
  DOCSLURP_SANDBOX_ALLOW_UNFILTERED_SOCKETS
  QUARANTINE_FAIL_OPEN_ON_TOOL_MISSING
  DOCSLURP_CLAMAV_FAIL_OPEN_ON_STALE_DB
)

refuse_unsafe_overrides() {
  is_development_env && return 0
  local name value refused=()
  for name in "${UNSAFE_OVERRIDES[@]}"; do
    value="$(normalize_env_setting "${!name:-}")"
    case "${value}" in
      ""|0|false|no|off) ;;
      *) refused+=("${name}") ;;
    esac
  done
  value="$(normalize_env_setting "${QUARANTINE_ENABLED:-}")"
  case "${value}" in
    ""|1|true|yes|on) ;;
    *) refused+=(QUARANTINE_ENABLED) ;;
  esac
  value="$(normalize_env_setting "${DOCSLURP_CLAMAV_ENABLED:-}")"
  case "${value}" in
    ""|1|true|yes|on) ;;
    *) refused+=(DOCSLURP_CLAMAV_ENABLED) ;;
  esac
  value="$(normalize_env_setting "${DOCSLURP_CLAMAV_MAX_DB_AGE_HOURS:-}")"
  # ASCII digits only, whatever the locale: [0-9] matches other scripts' digits under UTF-8 collation.
  if [[ -n "${value}" ]] && ! LC_ALL=C bash -c '[[ "$1" =~ ^([1-9]|[1-9][0-9]|1[0-5][0-9]|16[0-8])$ ]]' _ "${value}"; then
    refused+=(DOCSLURP_CLAMAV_MAX_DB_AGE_HOURS)
  fi
  value="$(normalize_env_setting "${DOCSLURP_PARSER_SANDBOX:-}")"
  if [[ "${value}" == "none" ]]; then
    refused+=(DOCSLURP_PARSER_SANDBOX)
  fi
  if (( ${#refused[@]} > 0 )); then
    echo "[worker-start] error: ${refused[*]} weaken untrusted-file protection as set and are allowed only in development or test (NODE_ENV=${NODE_ENV:-unset}); unset them. Refusing to start." >&2
    exit 1
  fi
}

refuse_unsafe_overrides
if [[ "${DOCSLURP_WORKER_HOST:-external}" != "external" ]]; then
  echo "DOCSLURP_WORKER_HOST must be external" >&2
  exit 1
fi
if [[ "$WORKER_ENTRYPOINT" != /* || "$WORKER_ENTRYPOINT" == -* ]]; then
  echo "[worker-start] error: DOCSLURP_WORKER_ENTRYPOINT must be an absolute path (got '${WORKER_ENTRYPOINT}')." >&2
  exit 1
fi
if [[ ! -f "$WORKER_ENTRYPOINT" || -L "$WORKER_ENTRYPOINT" ]]; then
  echo "[worker-start] error: Hosted worker startup requires a worker host entrypoint; none found at ${WORKER_ENTRYPOINT} (or it is a symlink)." >&2
  echo "[worker-start] Provide one by setting DOCSLURP_WORKER_ENTRYPOINT to the absolute path of your worker host script, or by staging it at ${DEFAULT_WORKER_ENTRYPOINT} in the build context (see docs/worker-image.md)." >&2
  exit 1
fi
CLAMAV_ENABLED="$(normalize_env_setting "${CLAMAV_ENABLED}")"
CLAMAV_MAX_DB_AGE_HOURS="$(normalize_env_setting "${CLAMAV_MAX_DB_AGE_HOURS}")"

PARSER_SANDBOX_PROVIDER="$(resolve_parser_sandbox_provider)"

# What the image carries (worker/Dockerfile.lean DOCSLURP_HOST_PARSERS). A vm-only image has no host parsers, so it runs only
# with the remote VM parser sandbox; any other provider would find its tools missing, so it is refused here.
HOST_PARSERS="$(normalize_env_setting "${DOCSLURP_HOST_PARSERS:-local}")"
case "${HOST_PARSERS}" in
  local|"") HOST_PARSERS=local ;;
  vm-only)
    if [[ "${PARSER_SANDBOX_PROVIDER}" != "modal" ]]; then
      echo "[worker-start] error: this image has no host parsers (DOCSLURP_HOST_PARSERS=vm-only) and runs only with the remote VM parser sandbox (DOCSLURP_PARSER_SANDBOX=modal), not '${PARSER_SANDBOX_PROVIDER}'. Refusing to start." >&2
      exit 1
    fi
    ;;
  *)
    echo "[worker-start] error: DOCSLURP_HOST_PARSERS must be local or vm-only, not '${HOST_PARSERS}'. Refusing to start." >&2
    exit 1
    ;;
esac

# Stale or missing signatures stop startup unless a developer explicitly opts in (only reachable in development).
if [[ -z "${CLAMAV_FAIL_OPEN_ON_STALE_DB}" ]]; then
  CLAMAV_FAIL_OPEN_ON_STALE_DB="false"
fi

bool_env() {
  local value="${1:-}"
  local fallback="${2:-false}"
  local normalized="${value,,}"

  if [[ -z "${normalized}" ]]; then
    normalized="${fallback,,}"
  fi

  case "${normalized}" in
    1|true|yes|on) return 0 ;;
    0|false|no|off) return 1 ;;
    *) [[ "${fallback,,}" == "true" ]] ;;
  esac
}

clamav_warn_or_exit() {
  local message="$1"
  local fail_open="${2:-false}"

  if bool_env "${fail_open}" false; then
    echo "[worker-start] warning: ${message}" >&2
    return 0
  fi

  echo "[worker-start] error: ${message}" >&2
  exit 1
}

clamav_cleanup() {
  trap '' TERM INT
  local pid
  for pid in "${WORKER_PID}" "${FRESHCLAM_PID}" "${CLAMD_PID}"; do
    if [[ -n "${pid}" ]]; then
      kill "${pid}" >/dev/null 2>&1 || true
      wait "${pid}" 2>/dev/null || true
    fi
  done
}

trap clamav_cleanup EXIT

requirements_hash() {
  if command -v sha256sum >/dev/null 2>&1; then
    cat "$@" | sha256sum | awk '{print $1}'
    return
  fi

  cat "$@" | shasum -a 256 | awk '{print $1}'
}

supports_locked_requirements() {
  [[ "$(uname -s)" == "Linux" && "$(uname -m)" == "x86_64" ]]
}

resolve_default_requirements() {
  local loose_file="$1"
  local locked_file="$2"

  case "${REQUIREMENTS_MODE}" in
    locked)
      if [[ ! -f "${locked_file}" ]]; then
        echo "Expected locked requirements file at ${locked_file}, but it does not exist." >&2
        exit 1
      fi
      printf '%s\n' "${locked_file}"
      ;;
    loose)
      printf '%s\n' "${loose_file}"
      ;;
    auto)
      if supports_locked_requirements && [[ -f "${locked_file}" ]]; then
        printf '%s\n' "${locked_file}"
      else
        printf '%s\n' "${loose_file}"
      fi
      ;;
    *)
      echo "Unsupported DOCSLURP_WORKER_REQUIREMENTS_MODE=${REQUIREMENTS_MODE}. Use auto, locked, or loose." >&2
      exit 1
      ;;
  esac
}

STARTUP_REQUIREMENTS="${DOCSLURP_WORKER_STARTUP_REQUIREMENTS:-$(resolve_default_requirements "${ROOT_DIR}/worker/requirements.txt" "${LOCKED_STARTUP_REQUIREMENTS}")}"
FALLBACK_REQUIREMENTS="${DOCSLURP_WORKER_STARTUP_FALLBACK_REQUIREMENTS:-$(resolve_default_requirements "${ROOT_DIR}/worker/requirements-fallback.txt" "${LOCKED_FALLBACK_REQUIREMENTS}")}"

detect_memory_limit_mb() {
  local candidate raw
  for candidate in /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory/memory.limit_in_bytes; do
    if [[ ! -r "${candidate}" ]]; then
      continue
    fi

    raw="$(tr -d '\n' < "${candidate}")"
    if [[ -z "${raw}" || "${raw}" == "max" || ! "${raw}" =~ ^[0-9]+$ ]]; then
      continue
    fi

    if (( raw <= 0 || raw > 9000000000000000 )); then
      continue
    fi

    echo $(( raw / 1024 / 1024 ))
    return 0
  done

  if [[ -r /proc/meminfo ]]; then
    raw="$(awk '/^MemTotal:/ { print $2; exit }' /proc/meminfo)"
    if [[ -n "${raw}" && "${raw}" =~ ^[0-9]+$ && "${raw}" -gt 0 ]]; then
      echo $(( raw / 1024 ))
      return 0
    fi
  fi

  return 1
}

configure_runtime_memory_budgets() {
  local memory_limit_mb=""
  local node_old_space_mb=""

  if memory_limit_mb="$(detect_memory_limit_mb 2>/dev/null)"; then
    if [[ -z "${WORKER_NODE_MAX_OLD_SPACE_MB:-}" ]]; then
      node_old_space_mb=$(( memory_limit_mb * 35 / 100 ))
      if (( node_old_space_mb < 768 )); then
        node_old_space_mb=768
      fi
      if (( node_old_space_mb > 1536 )); then
        node_old_space_mb=1536
      fi
      export WORKER_NODE_MAX_OLD_SPACE_MB="${node_old_space_mb}"
    fi

    if [[ -z "${WORKER_COMMAND_MAX_RSS_MB:-}" ]]; then
      local command_rss_budget_mb=$(( memory_limit_mb * 60 / 100 ))
      if (( command_rss_budget_mb < 1024 )); then
        command_rss_budget_mb=1024
      fi
      export WORKER_COMMAND_MAX_RSS_MB="${command_rss_budget_mb}"
    fi
  fi

  if [[ -n "${WORKER_NODE_MAX_OLD_SPACE_MB:-}" && "${NODE_OPTIONS:-}" != *"--max-old-space-size="* ]]; then
    export NODE_OPTIONS="${NODE_OPTIONS:-} --max-old-space-size=${WORKER_NODE_MAX_OLD_SPACE_MB}"
    NODE_OPTIONS="${NODE_OPTIONS#" "}"
  fi

  echo "[worker-start] memory_limit_mb=${memory_limit_mb:-unknown} node_old_space_mb=${WORKER_NODE_MAX_OLD_SPACE_MB:-auto} command_rss_budget_mb=${WORKER_COMMAND_MAX_RSS_MB:-unbounded}"
}

ensure_clamav_dir() {
  local dir="$1"

  if [[ -d "${dir}" ]]; then
    return 0
  fi

  if mkdir -p "${dir}" 2>/dev/null; then
    return 0
  fi

  clamav_warn_or_exit \
    "ClamAV directory ${dir} is missing and cannot be created by user $(id -un); rebuild the worker image so the directory is created before USER switches to docslurp" \
    "$(default_bool_for_env false true)"
  return 1
}

require_clamav_writable_dir() {
  local dir="$1"
  local purpose="$2"

  if [[ ! -d "${dir}" ]]; then
    clamav_warn_or_exit "ClamAV ${purpose} directory ${dir} is unavailable" "$(default_bool_for_env false true)"
    return 1
  fi

  if [[ ! -w "${dir}" ]]; then
    clamav_warn_or_exit "ClamAV ${purpose} directory ${dir} is not writable by user $(id -un)" "$(default_bool_for_env false true)"
    return 1
  fi
}

prepare_clamav_runtime() {
  local prepared=true

  ensure_clamav_dir "${CLAMAV_DB_DIR}" || prepared=false
  ensure_clamav_dir "${CLAMAV_RUN_DIR}" || prepared=false
  ensure_clamav_dir "${CLAMAV_LOG_DIR}" || prepared=false

  if [[ "${prepared}" != "true" ]]; then
    return 1
  fi

  if [[ "$(id -u)" == "0" ]] && id clamav >/dev/null 2>&1; then
    chown -R clamav:clamav "${CLAMAV_DB_DIR}" "${CLAMAV_RUN_DIR}" "${CLAMAV_LOG_DIR}" >/dev/null 2>&1 || true
  fi

  if [[ "${CLAMAV_UPDATE_ON_STARTUP,,}" != "false" ]]; then
    require_clamav_writable_dir "${CLAMAV_DB_DIR}" "signature database" || prepared=false
    require_clamav_writable_dir "${CLAMAV_LOG_DIR}" "log" || prepared=false
  fi

  if bool_env "${CLAMAV_MANAGE_DAEMON}" false; then
    require_clamav_writable_dir "${CLAMAV_RUN_DIR}" "daemon socket" || prepared=false
    require_clamav_writable_dir "${CLAMAV_LOG_DIR}" "log" || prepared=false
  fi

  [[ "${prepared}" == "true" ]]
}

latest_clamav_signature_epoch() {
  # Image copies change mtimes without updating definitions. Ask the trusted
  # scanner for the same signature-header timestamp the parser VM checks.
  # This reads operator-supplied definitions only, never customer files.
  local version latest now
  version="$(TZ=UTC run_clamav_command timeout 15s clamscan --database "${CLAMAV_DB_DIR}" --version 2>/dev/null)" || { echo 0; return; }
  local format='^ClamAV [0-9.]+/[0-9]+/(Sun|Mon|Tue|Wed|Thu|Fri|Sat) (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)  ?[0-9]{1,2} [0-9]{2}:[0-9]{2}:[0-9]{2} [0-9]{4}$'
  if [[ ${#version} -gt 512 || ! "${version}" =~ ${format} ]]; then
    echo 0; return
  fi
  latest="$(date -u -d "${version#*/*/}" +%s 2>/dev/null)" || { echo 0; return; }
  now="$(date +%s)"
  if [[ ! "${latest}" =~ ^[0-9]+$ ]] || (( latest > now + 3600 )); then
    echo 0; return
  fi
  echo "${latest}"
}

verify_clamav_signature_freshness() {
  local latest age_seconds age_hours
  latest="$(latest_clamav_signature_epoch)"

  if [[ -z "${latest}" || "${latest}" == "0" ]]; then
    clamav_warn_or_exit "ClamAV signature database is missing under ${CLAMAV_DB_DIR}" "${CLAMAV_FAIL_OPEN_ON_STALE_DB}"
    return
  fi

  age_seconds=$(( $(date +%s) - latest ))
  if (( age_seconds < 0 )); then
    age_seconds=0
  fi
  age_hours=$(( age_seconds / 3600 ))

  # Written so that an arithmetic error (a limit that is not a number) reads as stale, never as fresh.
  if ! (( age_seconds <= CLAMAV_MAX_DB_AGE_HOURS * 3600 )); then
    clamav_warn_or_exit \
      "ClamAV signature database is stale (${age_hours}h old, max ${CLAMAV_MAX_DB_AGE_HOURS}h)" \
      "${CLAMAV_FAIL_OPEN_ON_STALE_DB}"
    return
  fi

  echo "[worker-start] clamav signatures age_hours=${age_hours} max_age_hours=${CLAMAV_MAX_DB_AGE_HOURS}"
}

run_clamav_command() {
  # Antivirus processes do not need database, object-store or AI credentials.
  env -i PATH="${PATH}" HOME="${HOME:-/tmp}" LANG="${LANG:-C.UTF-8}" TZ="${TZ:-UTC}" "$@"
}

clamav_signature_age_hours() {
  local latest
  latest="$(latest_clamav_signature_epoch)"
  if [[ -z "${latest}" || "${latest}" == "0" ]]; then
    echo 999999
    return
  fi
  echo $(( ( $(date +%s) - latest ) / 3600 ))
}

clamav_update_wanted() {
  case "${CLAMAV_UPDATE_ON_STARTUP,,}" in
    if-stale|stale|auto)
      local age_hours
      age_hours="$(clamav_signature_age_hours)"
      if (( age_hours < CLAMAV_UPDATE_IF_OLDER_THAN_HOURS )); then
        echo "[worker-start] clamav signatures age_hours=${age_hours} < ${CLAMAV_UPDATE_IF_OLDER_THAN_HOURS}; skipping freshclam"
        return 1
      fi
      return 0
      ;;
    *)
      bool_env "${CLAMAV_UPDATE_ON_STARTUP}" true
      ;;
  esac
}

freshclam_config_file() {
  if [[ -z "${CLAMAV_PRIVATE_MIRROR}" ]]; then
    echo "${CLAMAV_FRESHCLAM_CONF}"
    return
  fi
  # A shared mirror (e.g. cvdupdate behind object storage) serves the fleet; the
  # public CDN is then hit once per update, not once per machine start.
  local conf="${CLAMAV_RUN_DIR}/freshclam.mirror.conf"
  grep -Ev '^[[:space:]]*(DatabaseMirror|PrivateMirror|ScriptedUpdates)[[:space:]]' "${CLAMAV_FRESHCLAM_CONF}" > "${conf}"
  printf 'PrivateMirror %s\nScriptedUpdates no\n' "${CLAMAV_PRIVATE_MIRROR}" >> "${conf}"
  echo "${conf}"
}

run_freshclam_update() {
  if ! clamav_update_wanted; then
    return
  fi

  if ! command -v freshclam >/dev/null 2>&1; then
    clamav_warn_or_exit "freshclam is unavailable" "$(default_bool_for_env false true)"
    return
  fi

  echo "[worker-start] refreshing ClamAV signatures mirror=${CLAMAV_PRIVATE_MIRROR:-default}"
  if ! run_clamav_command freshclam --stdout --config-file="$(freshclam_config_file)"; then
    # A failed refresh (mirror cool-down, 429) is fine while the existing
    # signatures are within DOCSLURP_CLAMAV_MAX_DB_AGE_HOURS; the freshness
    # check below still fails closed when they are not.
    if (( $(clamav_signature_age_hours) <= CLAMAV_MAX_DB_AGE_HOURS )); then
      echo "[worker-start] warning: freshclam failed; continuing with existing signatures" >&2
      return
    fi
    clamav_warn_or_exit "freshclam failed to update signatures" "$(default_bool_for_env false true)"
  fi
}

start_clamav_updater() {
  # FreshClam owns periodic checks and retries. Keep a long-lived worker from
  # aging beyond the scan policy between restarts; an external updater may opt out.
  if ! bool_env "${DOCSLURP_CLAMAV_MANAGE_UPDATER:-$(default_bool_for_env true false)}" false ||
      ! bool_env "${CLAMAV_UPDATE_ON_STARTUP}" true; then
    return
  fi
  if (( BASH_VERSINFO[0] < 5 || (BASH_VERSINFO[0] == 5 && BASH_VERSINFO[1] < 1) )); then
    echo "[worker-start] error: managed ClamAV updater requires Bash 5.1 or newer" >&2
    return 1
  fi
  # Queue shutdown until the new child has an owned PID, then honor it.
  local pending_signal=""
  trap 'pending_signal=TERM' TERM
  trap 'pending_signal=INT' INT
  env -i PATH="${PATH}" HOME="${HOME:-${CLAMAV_RUN_DIR}}" LANG="${LANG:-C.UTF-8}" TZ="${TZ:-UTC}" \
    freshclam --daemon --foreground --checks=12 --stdout \
    --config-file="$(freshclam_config_file)" &
  FRESHCLAM_PID="$!"
  trap - TERM INT
  case "${pending_signal}" in
    TERM) exit 143 ;;
    INT) exit 130 ;;
  esac
}

stop_worker() {
  # Once draining, further shutdown signals coalesce instead of orphaning a child.
  trap '' TERM INT
  if [[ -n "${WORKER_PID}" ]]; then
    kill -"${1:-TERM}" "${WORKER_PID}" 2>/dev/null || true
    wait "${WORKER_PID}" 2>/dev/null || true
    WORKER_PID=""
  fi
}

run_worker_with_updater() {
  # Queue shutdown across fork/PID capture, preserving owned child cleanup.
  local pending_signal="" exited="" status=0
  trap 'pending_signal=TERM' TERM
  trap 'pending_signal=INT' INT
  node "${WORKER_NODE_FLAGS[@]}" "$WORKER_ENTRYPOINT" &
  WORKER_PID="$!"
  trap 'stop_worker TERM; exit 143' TERM
  trap 'stop_worker INT; exit 130' INT
  case "${pending_signal}" in
    TERM) stop_worker TERM; return 143 ;;
    INT) stop_worker INT; return 130 ;;
  esac
  wait -n -p exited "${WORKER_PID}" "${FRESHCLAM_PID}" || status="$?"
  if [[ "${exited:-}" != "${WORKER_PID}" ]]; then
    echo "[worker-start] error: ClamAV updater exited; stopping worker" >&2
    stop_worker TERM
    return 1
  fi
  WORKER_PID=""
  return "${status}"
}

wait_for_clamd() {
  local retries="${1:-30}"
  local attempt

  if ! command -v clamdscan >/dev/null 2>&1; then
    return 1
  fi

  for (( attempt = 1; attempt <= retries; attempt += 1 )); do
    if run_clamav_command clamdscan --config-file="${CLAMAV_CLAMD_CONF}" --ping=1 >/dev/null 2>&1; then
      return 0
    fi

    sleep 1
  done

  return 1
}

ensure_clamd_ready() {
  if ! bool_env "${CLAMAV_REQUIRE_DAEMON}" false && ! bool_env "${CLAMAV_MANAGE_DAEMON}" false; then
    return
  fi

  if bool_env "${CLAMAV_MANAGE_DAEMON}" false; then
    if [[ -z "${CLAMD_BIN}" ]]; then
      CLAMD_BIN="$(command -v clamd || true)"
    fi
    if [[ -z "${CLAMD_BIN}" && -x /usr/sbin/clamd ]]; then
      CLAMD_BIN="/usr/sbin/clamd"
    fi
    if [[ -z "${CLAMD_BIN}" ]]; then
      clamav_warn_or_exit "clamd binary is unavailable" false
      return
    fi

    echo "[worker-start] starting clamd"
    run_clamav_command "${CLAMD_BIN}" --foreground=true --config-file="${CLAMAV_CLAMD_CONF}" &
    CLAMD_PID="$!"
  fi

  if wait_for_clamd "${DOCSLURP_CLAMAV_READY_TIMEOUT_SECONDS:-180}"; then
    echo "[worker-start] clamd is ready"
    return
  fi

  clamav_warn_or_exit "clamd did not become ready via clamdscan --ping" false
}

bootstrap_clamav() {
  if ! bool_env "${CLAMAV_ENABLED}" true; then
    return
  fi

  # Outside development every preparation failure has already stopped startup; in development it warned, so skip the
  # rest of the ClamAV bootstrap and start the worker (return 0: a bare return would trip set -e).
  prepare_clamav_runtime || return 0
  run_freshclam_update
  verify_clamav_signature_freshness
  ensure_clamd_ready
  start_clamav_updater
}

bootstrap_deferred_python() {
  local expected_hash
  local current_hash=""

  if [[ ! -f "${STARTUP_REQUIREMENTS}" ]]; then
    echo "[worker-start] worker requirements file not found: ${STARTUP_REQUIREMENTS}" >&2
    exit 1
  fi

  if [[ ! -f "${FALLBACK_REQUIREMENTS}" ]]; then
    echo "[worker-start] worker fallback requirements file not found: ${FALLBACK_REQUIREMENTS}" >&2
    exit 1
  fi

  expected_hash="$(requirements_hash "${STARTUP_REQUIREMENTS}" "${FALLBACK_REQUIREMENTS}")"
  if [[ -f "${READY_MARKER}" ]]; then
    current_hash="$(tr -d '\n' < "${READY_MARKER}")"
  fi

  if [[ "${current_hash}" == "${expected_hash}" ]]; then
    echo "[worker-start] deferred Python deps already present (${expected_hash})."
    return
  fi

  # The image's venv is root-owned (council W #1: a parser must not rewrite it). Deferred installs need a venv this user
  # owns: point DOCSLURP_WORKER_VENV at one. Without it the heavy parsers stay unavailable, loudly.
  if [[ ! -w "${VENV}" ]]; then
    echo "[worker-start] WARNING: ${VENV} is not writable by $(id -un); deferred Python deps NOT installed. Set DOCSLURP_WORKER_VENV to a writable venv to install them." >&2
    return
  fi

  echo "[worker-start] installing deferred Python deps from ${STARTUP_REQUIREMENTS} (mode=${REQUIREMENTS_MODE})"
  DOCSLURP_ROOT_DIR="${ROOT_DIR}" \
  DOCSLURP_WORKER_VENV="${VENV}" \
  DOCSLURP_WORKER_REQUIREMENTS_FILE="${STARTUP_REQUIREMENTS}" \
  DOCSLURP_WORKER_FALLBACK_REQUIREMENTS_FILE="${FALLBACK_REQUIREMENTS}" \
  bash "${ROOT_DIR}/scripts/setup-worker-python-venv.sh"

  mkdir -p "$(dirname "${READY_MARKER}")"
  printf '%s\n' "${expected_hash}" > "${READY_MARKER}"
}

if [[ "${INSTALL_ON_STARTUP}" != "false" ]]; then
  bootstrap_deferred_python
fi

profile="${DOCSLURP_DEPLOYMENT_PROFILE:-heavy}"
if [[ "${HOST_PARSERS}" == "vm-only" ]]; then
  prerequisites=(--profile=vm-host)
elif [[ "${profile}" == "lean" ]]; then
  prerequisites=(--profile=lean)
else
  prerequisites=(--profile=full)
fi
# A local provider is probed here and runs the real parser binaries inside it (sandbox/probe-cli.ts). The remote provider
# skips those binary checks (its tools live in the VM image), so the probe here would only repeat, in a second process
# and VM, the probe the worker runs before it polls (sandbox/startup.ts initializeParserSandbox, which fails closed and
# which every parser command also goes through). Its time is the worker's boot time, so it runs once, in the worker.
if [[ "${PARSER_SANDBOX_PROVIDER}" == "modal" ]]; then
  echo "[worker-start] parser sandbox provider=modal: probed by the worker before it polls"
else
  prerequisites+=(--sandbox)
fi
node "${ROOT_DIR}/scripts/check-worker-prerequisites.mjs" "${prerequisites[@]}"

bootstrap_clamav

configure_runtime_memory_budgets

if [[ -n "${FRESHCLAM_PID}" ]]; then
  run_worker_with_updater
else
  exec node "${WORKER_NODE_FLAGS[@]}" "$WORKER_ENTRYPOINT"
fi
