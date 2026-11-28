#!/usr/bin/env bash
# Install Doppler (https://github.com/DocSlurp/doppler, GPL-2.0-or-later), the PDF extractor, at the version pinned in
# worker/doppler.json: the fork's utilities (pdftotext, pdfinfo, pdftoppm, pdfimages, pdfpagecount, ...), its library, and
# the doppler-md / pdftomarkdown converter. PDF text for development, tests and evals comes from Doppler's pdftomarkdown,
# never from stock pdftotext.
#
#   bash scripts/install-doppler.sh                  # per-user install, no sudo; prints the DOCSLURP_DOPPLER_BIN_DIR line
#   bash scripts/install-doppler.sh --install-deps   # the same, installing the build dependencies first (may use sudo)
#   bash scripts/install-doppler.sh --docker         # wrapper scripts that run the tools in an offline container
#   bash scripts/install-doppler.sh --check          # verify the install runs and converts a PDF
#   bash scripts/install-doppler.sh --system         # /usr/lib/doppler (sudo): where the worker looks by default
#
# Everything downloaded is verified against the sha256 in the pin before it is unpacked or built. Run with --help for
# every option. Doppler runs only as separate executables; nothing here links it into DocSlurp.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PIN="${DOCSLURP_DOPPLER_PIN:-$ROOT_DIR/worker/doppler.json}"
SYSTEM_PREFIX=/usr/lib/doppler
RUST_MIN=1.88
RUST_TOOLCHAIN="${DOCSLURP_DOPPLER_RUST_TOOLCHAIN:-1.100.0}"
DOCKER="${DOCSLURP_DOPPLER_DOCKER:-docker}"
UTILITIES=(pdftotext pdftohtml pdfinfo pdfimages pdftoppm pdfseparate pdfunite pdfpagecount)
CONVERTERS=(doppler-md pdftomarkdown)
OPTIONAL_TOOLS=(pdfregions pdfpagefacts pdffonts pdfdetach pdfattach pdftops pdftocairo pdfsig)

usage() {
  cat <<'EOF'
Usage: bash scripts/install-doppler.sh [where] [how] [options]

Where (default: a per-user directory, no sudo):
  (default)          ${XDG_DATA_HOME:-~/.local/share}/docslurp/doppler/<commit7>, with a stable "current" link beside it
  --prefix DIR       install into DIR (DIR/bin, DIR/lib)
  --system           install into /usr/lib/doppler with sudo, where the worker looks when DOCSLURP_DOPPLER_BIN_DIR is unset

How (default: the pinned prebuilt binaries for this platform when the pin lists them, else a build from source):
  --from-source      build the C++ utilities and the Rust converter from the pinned source tarball
  --prebuilt         use the pinned prebuilt binaries; fail when the pin has none for this platform
  --docker           write wrapper scripts (same tool names) that run each tool in an offline, read-only container
  --image NAME       with --docker: use this image instead of the pinned or locally built one

Options:
  --install-deps     install the build dependencies with apt, dnf, pacman or Homebrew (sudo on Linux unless root) and, when
                     no Rust >= 1.88 is found, a toolchain with rustup. Without it the command is printed, never run.
  --utilities-only   C++ utilities only (no doppler-md / pdftomarkdown, no Rust): what the worker test job needs
  --check            verify an install: the tools run, they load the fork's library, and a small PDF converts
  --print-target     print this platform's target name (linux-x86_64, linux-aarch64, macos-arm64, ...) and exit
  --pin FILE         read another pin file (default worker/doppler.json; also DOCSLURP_DOPPLER_PIN)
  -h, --help         this text

Environment: DOCSLURP_DOPPLER_STAGE (where a source build is staged and reused), DOCSLURP_DOPPLER_CARGO (the cargo
command, for example "cargo +1.99.0"), DOCSLURP_DOPPLER_RUST_TOOLCHAIN (the rustup toolchain --install-deps installs),
DOCSLURP_DOPPLER_DOCKER (the container CLI, default docker).
EOF
}

die() { echo "install-doppler: $*" >&2; exit 1; }
usage_error() { echo "install-doppler: $*" >&2; echo "Run with --help for usage." >&2; exit 2; }
note() { echo "install-doppler: $*" >&2; }

WHERE="" PREFIX="" HOW="" IMAGE="" INSTALL_DEPS=0 UTILITIES_ONLY=0 ACTION=install
set_where() { [[ -z "$WHERE" || "$WHERE" == "$1" ]] || usage_error "--prefix and --system are mutually exclusive"; WHERE="$1"; }
set_how() { [[ -z "$HOW" || "$HOW" == "$1" ]] || usage_error "choose one of --from-source, --prebuilt and --docker"; HOW="$1"; }
while [[ $# -gt 0 ]]; do
  case "$1" in
    --prefix) [[ $# -ge 2 && -n "$2" ]] || usage_error "--prefix needs a directory"; set_where prefix; PREFIX="$2"; shift ;;
    --prefix=*) set_where prefix; PREFIX="${1#--prefix=}"; [[ -n "$PREFIX" ]] || usage_error "--prefix needs a directory" ;;
    --system) set_where system ;;
    --from-source) set_how source ;;
    --prebuilt) set_how prebuilt ;;
    --docker) set_how docker ;;
    --image) [[ $# -ge 2 && -n "$2" ]] || usage_error "--image needs an image name"; IMAGE="$2"; shift ;;
    --image=*) IMAGE="${1#--image=}" ;;
    --install-deps) INSTALL_DEPS=1 ;;
    --utilities-only) UTILITIES_ONLY=1 ;;
    --check) ACTION=check ;;
    --print-target) ACTION=target ;;
    --pin) [[ $# -ge 2 && -n "$2" ]] || usage_error "--pin needs a file"; PIN="$2"; shift ;;
    --pin=*) PIN="${1#--pin=}" ;;
    -h|--help) usage; exit 0 ;;
    *) usage_error "unknown argument: $1" ;;
  esac
  shift
done
[[ -z "$IMAGE" || "$HOW" == docker ]] || usage_error "--image only applies with --docker"
[[ "$UTILITIES_ONLY" == 0 || "$HOW" != docker ]] || usage_error "--utilities-only does not apply with --docker"

# --- platform -------------------------------------------------------------------------------------------------------
OS="$(uname -s)"
target() {
  local os arch
  case "$OS" in Linux) os=linux ;; Darwin) os=macos ;; *) os="$(printf '%s' "$OS" | tr '[:upper:]' '[:lower:]')" ;; esac
  case "$(uname -m)" in
    x86_64|amd64) arch=x86_64 ;;
    arm64|aarch64) if [[ "$os" == macos ]]; then arch=arm64; else arch=aarch64; fi ;;
    *) arch="$(uname -m)" ;;
  esac
  echo "$os-$arch"
}
TARGET="$(target)"
if [[ "$ACTION" == target ]]; then echo "$TARGET"; exit 0; fi

cpus() { getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 2; }
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1
  elif command -v shasum >/dev/null 2>&1; then shasum -a 256 "$1" | cut -d' ' -f1
  else openssl dgst -sha256 -r "$1" | cut -d' ' -f1; fi
}
as_root() { if [[ "$(id -u)" == 0 ]]; then "$@"; else sudo "$@"; fi; }
version_ge() { # version_ge 1.99.0 1.88
  local a b i x y
  IFS=. read -r -a a <<< "$1"; IFS=. read -r -a b <<< "$2"
  for i in 0 1 2; do
    x="${a[$i]:-0}"; y="${b[$i]:-0}"; x="${x%%[^0-9]*}"; y="${y%%[^0-9]*}"
    if (( ${x:-0} > ${y:-0} )); then return 0; fi
    if (( ${x:-0} < ${y:-0} )); then return 1; fi
  done
  return 0
}

# --- pin ------------------------------------------------------------------------------------------------------------
command -v node >/dev/null 2>&1 || die "node is required to read $PIN (this repository needs Node.js anyway)"
[[ -f "$PIN" ]] || die "pin file not found: $PIN"
# One string value from the pin by path; empty when absent.
pin() {
  node -e 'const pin = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
    const value = process.argv.slice(2).reduce((v, k) => (v == null ? undefined : v[k]), pin);
    if (typeof value === "string") console.log(value);' "$PIN" "$@"
}
COMMIT="$(pin commit)"
[[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]] || die "$PIN: commit must be a 40-character hex commit id"
SHORT="${COMMIT:0:7}"
SRC_URL="$(pin source url)"; SRC_SHA256="$(pin source sha256)"; SRC_PREFIX="$(pin source prefix)"
BIN_URL="$(pin binaries "$TARGET" url)"; BIN_SHA256="$(pin binaries "$TARGET" sha256)"; BIN_PREFIX="$(pin binaries "$TARGET" prefix)"
PIN_IMAGE="$(pin image)"

# --- where ----------------------------------------------------------------------------------------------------------
USER_BASE="${XDG_DATA_HOME:-$HOME/.local/share}/docslurp/doppler"
CURRENT_LINK=""
case "$WHERE" in
  system) PREFIX="$SYSTEM_PREFIX" ;;
  prefix)
    [[ "$PREFIX" == /* ]] || PREFIX="$PWD/$PREFIX"
    PREFIX="${PREFIX%/}"
    case "$PREFIX" in ""|/usr|/usr/local|/bin|/lib|/etc|/opt|"$HOME") die "refusing to install into $PREFIX/: choose a directory of its own" ;; esac ;;
  *) PREFIX="$USER_BASE/$SHORT"; CURRENT_LINK="$USER_BASE/current" ;;
esac

required_tools() { if [[ "$UTILITIES_ONLY" == 1 ]]; then echo "${UTILITIES[@]}"; else echo "${UTILITIES[@]}" "${CONVERTERS[@]}"; fi; }
marker_value() { if [[ -f "$1/.doppler-install" ]]; then sed -n "s/^$2=//p" "$1/.doppler-install" | head -n 1; fi; }
is_script() { [[ "$(head -c 2 "$1" 2>/dev/null)" == '#!' ]]; }

# --- check ----------------------------------------------------------------------------------------------------------
# A one-page PDF saying "Hello from Doppler", with a correct cross-reference table.
write_tiny_pdf() {
  local LC_ALL=C body xref="" n=0 obj off stream='BT /F1 18 Tf 72 720 Td (Hello from Doppler) Tj ET'
  local objects=(
    '<< /Type /Catalog /Pages 2 0 R >>'
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>'
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>'
    "<< /Length ${#stream} >>"$'\nstream\n'"$stream"$'\nendstream'
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'
  )
  body=$'%PDF-1.4\n'
  for obj in "${objects[@]}"; do
    n=$((n + 1)); printf -v off '%010d' "${#body}"
    xref+="$off 00000 n "$'\n'; body+="$n 0 obj"$'\n'"$obj"$'\nendobj\n'
  done
  printf '%sxref\n0 %d\n0000000000 65535 f \n%strailer\n<< /Size %d /Root 1 0 R >>\nstartxref\n%d\n%%%%EOF\n' \
    "$body" "$((n + 1))" "$xref" "$((n + 1))" "${#body}" > "$1"
}

# No LD_LIBRARY_PATH, no PDFTOTEXT override and an unrelated working directory: the install must stand on its own.
run_clean() { (cd / && env -u LD_LIBRARY_PATH -u DYLD_LIBRARY_PATH -u PDFTOTEXT "$@"); }

# check_install PREFIX: prints why and returns 1 when the install there is not usable.
check_install() {
  local prefix="$1" bin="$1/bin" tool out scratch status=0 real lib installed
  local fix="run: bash scripts/install-doppler.sh"
  [[ -d "$bin" ]] || { echo "Doppler is not installed in $prefix (no $bin); $fix" >&2; return 1; }
  for tool in $(required_tools); do
    [[ -x "$bin/$tool" ]] || { echo "the Doppler install in $prefix is incomplete: $bin/$tool is missing; $fix" >&2; return 1; }
  done
  installed="$(marker_value "$prefix" commit)"
  if [[ -n "$installed" && "$installed" != "$COMMIT" ]]; then
    echo "Doppler in $prefix is ${installed:0:7}, but the pin is $SHORT; $fix" >&2; return 1
  fi
  out="$(run_clean "$bin/pdftotext" -v 2>&1)" || { echo "$bin/pdftotext -v does not run: ${out:0:400}" >&2; return 1; }
  out="$(run_clean "$bin/pdfpagecount" -v 2>&1)" || { echo "$bin/pdfpagecount -v does not run: ${out:0:400}" >&2; return 1; }
  if [[ "$OS" == Linux ]] && ! is_script "$bin/pdftotext" && command -v ldd >/dev/null 2>&1; then
    real="$(cd "$prefix" && pwd -P)"
    lib="$(run_clean ldd "$bin/pdftotext" 2>/dev/null | awk '$1 ~ /^libpoppler\.so/ { print $3 }' | head -n 1)"
    if [[ -n "$lib" ]]; then
      case "$(cd "$(dirname "$lib")" 2>/dev/null && pwd -P)/" in
        "$real"/*) ;;
        *) echo "$bin/pdftotext loads $lib, not the fork's library under $real/lib; reinstall: $fix" >&2; return 1 ;;
      esac
    fi
  fi
  scratch="$(mktemp -d "${TMPDIR:-/tmp}/doppler-check.XXXXXX")"
  write_tiny_pdf "$scratch/hello.pdf"
  if [[ "$UTILITIES_ONLY" == 1 ]]; then
    tool=pdftotext
    out="$(run_clean "$bin/pdftotext" "$scratch/hello.pdf" - 2>&1)" || status=$?
  else
    tool=pdftomarkdown
    if ! run_clean "$bin/pdftomarkdown" --help >/dev/null 2>&1; then
      rm -rf -- "$scratch"; echo "$bin/pdftomarkdown --help does not run; $fix" >&2; return 1
    fi
    out="$(run_clean "$bin/pdftomarkdown" "$scratch/hello.pdf" 2>&1)" || status=$?
  fi
  rm -rf -- "$scratch"
  if [[ "$status" != 0 || "$out" != *"Hello from Doppler"* ]]; then
    echo "$bin/$tool did not convert a one-page PDF (exit $status): ${out:0:400}" >&2; return 1
  fi
}

if [[ "$ACTION" == check ]]; then
  if [[ -z "$WHERE" ]]; then
    # Same lookup as scripts/doppler-bin-dir.sh: the environment, the per-user install, the system install. Never PATH.
    if [[ -n "${DOCSLURP_DOPPLER_BIN_DIR:-}" ]]; then PREFIX="$(dirname "${DOCSLURP_DOPPLER_BIN_DIR%/}")"
    elif [[ -d "$USER_BASE/current/bin" ]]; then PREFIX="$USER_BASE/current"
    elif [[ -d "$SYSTEM_PREFIX/bin" ]]; then PREFIX="$SYSTEM_PREFIX"
    else PREFIX="$USER_BASE/current"; fi
  fi
  check_install "$PREFIX" || exit 1
  echo "Doppler $SHORT in $PREFIX works: $(required_tools | wc -w | tr -d ' ') tools present, a PDF converts"
  exit 0
fi

# --- download -------------------------------------------------------------------------------------------------------
WORK=""
cleanup() { if [[ -n "$WORK" ]]; then rm -rf -- "$WORK"; fi; }
trap cleanup EXIT
work_dir() { if [[ -z "$WORK" ]]; then WORK="$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/doppler-install.XXXXXX")"; fi; }

# curl when there is one, else Node (a fresh container has Node for the pin but no curl yet).
download() {
  if command -v curl >/dev/null 2>&1; then curl -fsSL --retry 3 -o "$2" "$1"; return; fi
  node -e 'const fs = require("fs"); const [url, dest] = process.argv.slice(1);
    (async () => {
      if (url.startsWith("file:")) return fs.copyFileSync(new URL(url), dest);
      const response = await fetch(url);
      if (!response.ok) throw new Error("HTTP " + response.status);
      fs.writeFileSync(dest, Buffer.from(await response.arrayBuffer()));
    })().catch((error) => { console.error(String(error.message || error)); process.exit(1); });' "$1" "$2"
}

# fetch_verified URL SHA256 DEST: nothing is unpacked or built before the digest matches the pin.
fetch_verified() {
  local url="$1" want="$2" dest="$3" got
  [[ "$want" =~ ^[0-9a-f]{64}$ ]] || die "$PIN: no sha256 pinned for $url; refusing an unverified download"
  download "$url" "$dest" || die "download failed: $url"
  got="$(sha256_of "$dest")"
  if [[ "$got" != "$want" ]]; then
    rm -f -- "$dest"
    die "sha256 mismatch for $url: expected $want, got $got; nothing was installed"
  fi
}

# --- build dependencies ---------------------------------------------------------------------------------------------
package_manager() {
  if [[ "$OS" == Darwin ]]; then
    if command -v brew >/dev/null 2>&1; then echo brew; else echo none; fi
  elif command -v apt-get >/dev/null 2>&1; then echo apt
  elif command -v dnf >/dev/null 2>&1; then echo dnf
  elif command -v pacman >/dev/null 2>&1; then echo pacman
  elif command -v brew >/dev/null 2>&1; then echo brew
  else echo none; fi
}
# The package list for one package manager. Cairo (for pdfregions) and Rust are left out of --utilities-only builds,
# which then match the worker images' utilities recipe.
dep_packages() {
  local full=$((1 - UTILITIES_ONLY))
  case "$1" in
    apt)
      echo build-essential cmake ninja-build pkg-config ca-certificates curl libfreetype-dev libfontconfig-dev libjpeg-dev \
        libopenjp2-7-dev libpng-dev libtiff-dev liblcms2-dev zlib1g-dev libboost-dev poppler-data util-linux
      if [[ "$full" == 1 ]]; then echo libcairo2-dev rustup; fi ;;
    dnf)
      echo gcc-c++ make cmake ninja-build pkgconf-pkg-config ca-certificates curl tar gzip freetype-devel fontconfig-devel \
        libjpeg-turbo-devel openjpeg2-devel libpng-devel libtiff-devel lcms2-devel zlib-devel boost-devel poppler-data util-linux
      if [[ "$full" == 1 ]]; then echo cairo-devel glibc-static rust cargo; fi ;;
    pacman)
      echo base-devel cmake ninja pkgconf curl freetype2 fontconfig libjpeg-turbo openjpeg2 libpng libtiff lcms2 zlib \
        boost poppler-data util-linux
      if [[ "$full" == 1 ]]; then echo cairo rust; fi ;;
    brew)
      echo cmake ninja pkgconf freetype fontconfig jpeg-turbo openjpeg libpng libtiff little-cms2 boost
      if [[ "$full" == 1 ]]; then echo cairo rust; fi ;;
  esac
}
deps_command() {
  local packages; packages="$(dep_packages "$1" | tr '\n' ' ')"; packages="${packages% }"
  case "$1" in
    apt) echo "sudo apt-get update && sudo apt-get install -y --no-install-recommends $packages" ;;
    dnf) echo "sudo dnf install -y $packages" ;;
    pacman) echo "sudo pacman -S --needed $packages" ;;
    brew) echo "brew install $packages" ;;
    *) echo "install a C++ toolchain, CMake, Ninja, pkg-config, curl, Boost headers, the FreeType, Fontconfig, libjpeg, OpenJPEG, libpng, libtiff, Little CMS, zlib and Cairo development packages, and Rust >= $RUST_MIN (https://rustup.rs)" ;;
  esac
}
install_deps() {
  local manager="$1" packages; packages="$(dep_packages "$manager")"
  # shellcheck disable=SC2086 # the package list is split on purpose
  case "$manager" in
    apt) as_root env DEBIAN_FRONTEND=noninteractive apt-get update -o Acquire::Retries=2
         as_root env DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends $packages ;;
    dnf) as_root dnf install -y $packages ;;
    pacman) as_root pacman -S --needed --noconfirm $packages ;;
    brew) brew install $packages ;;
    *) die "no supported package manager (apt, dnf, pacman, Homebrew): $(deps_command none)" ;;
  esac
}
missing_build_deps() {
  local missing="" tool
  for tool in cmake ninja pkg-config c++ tar; do command -v "$tool" >/dev/null 2>&1 || missing+=" $tool"; done
  if command -v pkg-config >/dev/null 2>&1; then
    for tool in freetype2 fontconfig libjpeg libopenjp2 libpng libtiff-4 lcms2 zlib; do
      pkg-config --exists "$tool" 2>/dev/null || missing+=" $tool(dev)"
    done
  fi
  echo "${missing# }"
}

CARGO_CMD=()
cargo_new_enough() { local v; v="$("$@" --version 2>/dev/null | awk '{ print $2 }')"; [[ -n "$v" ]] && version_ge "$v" "$RUST_MIN"; }
# Find a cargo >= RUST_MIN: DOCSLURP_DOPPLER_CARGO, cargo on PATH, then any installed rustup toolchain.
resolve_cargo() {
  local toolchain
  if [[ -d "$HOME/.cargo/bin" && ":$PATH:" != *":$HOME/.cargo/bin:"* ]]; then PATH="$PATH:$HOME/.cargo/bin"; fi
  if [[ -n "${DOCSLURP_DOPPLER_CARGO:-}" ]]; then
    read -r -a CARGO_CMD <<< "$DOCSLURP_DOPPLER_CARGO"
    cargo_new_enough "${CARGO_CMD[@]}" || die "DOCSLURP_DOPPLER_CARGO ($DOCSLURP_DOPPLER_CARGO) is not a cargo >= $RUST_MIN"
    return 0
  fi
  if cargo_new_enough cargo; then CARGO_CMD=(cargo); return 0; fi
  if command -v rustup >/dev/null 2>&1; then
    for toolchain in $(rustup toolchain list 2>/dev/null | awk '{ print $1 }' | sort -r); do
      if cargo_new_enough rustup run "$toolchain" cargo; then CARGO_CMD=(rustup run "$toolchain" cargo); return 0; fi
    done
  fi
  return 1
}

# --- build from source ----------------------------------------------------------------------------------------------
STAGE_SUFFIX=""; if [[ "$UTILITIES_ONLY" == 1 ]]; then STAGE_SUFFIX="-utilities"; fi
STAGE="${DOCSLURP_DOPPLER_STAGE:-${XDG_CACHE_HOME:-$HOME/.cache}/docslurp/doppler-$COMMIT$STAGE_SUFFIX}"
staged() {
  local tool
  [[ "$(marker_value "$STAGE" commit)" == "$COMMIT" && "$(marker_value "$STAGE" mode)" == source ]] || return 1
  for tool in $(required_tools); do [[ -x "$STAGE/bin/$tool" ]] || return 1; done
}
write_marker() { printf 'commit=%s\nmode=%s\ntarget=%s\n' "$COMMIT" "$2" "$TARGET" > "$1/.doppler-install"; }

build_from_source() {
  local manager missing rpath datadir src tool linker_flags=()
  manager="$(package_manager)"
  work_dir
  # Verify the pinned source first: a tampered tarball stops here, before any package is installed or line compiled.
  fetch_verified "$SRC_URL" "$SRC_SHA256" "$WORK/src.tar.gz"
  if [[ "$INSTALL_DEPS" == 1 ]]; then
    install_deps "$manager"
  else
    missing="$(missing_build_deps)"
    if [[ -n "$missing" ]]; then
      echo "install-doppler: build dependencies are missing: $missing" >&2
      echo "Install them with:" >&2
      echo "  $(deps_command "$manager")" >&2
      echo "or rerun with --install-deps to have this script run that command, or with --docker to use a container." >&2
      exit 3
    fi
  fi
  if [[ "$UTILITIES_ONLY" == 0 ]] && ! resolve_cargo; then
    if [[ "$INSTALL_DEPS" == 1 ]] && command -v rustup >/dev/null 2>&1; then
      # A distro-packaged rustup can report a self-update error after installing the toolchain; the check below decides.
      rustup toolchain install "$RUST_TOOLCHAIN" --profile minimal --no-self-update || true
      CARGO_CMD=(rustup run "$RUST_TOOLCHAIN" cargo)
      cargo_new_enough "${CARGO_CMD[@]}" || die "rustup toolchain $RUST_TOOLCHAIN did not provide cargo >= $RUST_MIN"
    else
      echo "install-doppler: no Rust >= $RUST_MIN found (doppler-md and pdftomarkdown need it)." >&2
      echo "Install one with rustup (https://rustup.rs, then 'rustup toolchain install $RUST_TOOLCHAIN'), point" >&2
      echo "DOCSLURP_DOPPLER_CARGO at a newer cargo (for example \"cargo +$RUST_TOOLCHAIN\"), rerun with --install-deps, or use --docker." >&2
      exit 3
    fi
  fi

  tar -xzf "$WORK/src.tar.gz" -C "$WORK"
  src="$WORK/$SRC_PREFIX"
  [[ -f "$src/CMakeLists.txt" ]] || die "the source tarball has no $SRC_PREFIX/CMakeLists.txt (check source.prefix in $PIN)"
  # The utilities find the fork's library relative to themselves, so the install is relocatable and a distro Poppler with
  # the same soname is never loaded instead. On Linux this is DT_RPATH, which LD_LIBRARY_PATH cannot override.
  if [[ "$OS" == Darwin ]]; then
    rpath='@loader_path/../lib'; datadir="$(brew --prefix 2>/dev/null || echo /usr/local)/share/poppler"
  else
    # shellcheck disable=SC2016 # $ORIGIN is for the dynamic loader, not the shell
    rpath='$ORIGIN/../lib'; datadir=/usr/share/poppler
    linker_flags=("-DCMAKE_EXE_LINKER_FLAGS=-Wl,--disable-new-dtags" "-DCMAKE_SHARED_LINKER_FLAGS=-Wl,--disable-new-dtags")
  fi
  rm -rf -- "$STAGE" && mkdir -p "$STAGE"
  cmake -S "$src" -B "$WORK/build" -G Ninja -DCMAKE_BUILD_TYPE=Release \
    -DCMAKE_INSTALL_PREFIX="$STAGE" -DCMAKE_INSTALL_LIBDIR=lib -DCMAKE_INSTALL_RPATH="$rpath" -DPOPPLER_DATADIR="$datadir" \
    ${linker_flags[@]+"${linker_flags[@]}"} \
    -DENABLE_QT5=OFF -DENABLE_QT6=OFF -DENABLE_GLIB=OFF -DENABLE_GOBJECT_INTROSPECTION=OFF \
    -DENABLE_CPP=OFF -DENABLE_NSS3=OFF -DENABLE_GPGME=OFF -DENABLE_LIBCURL=OFF \
    -DENABLE_BROTLI=OFF -DENABLE_HARFBUZZ=OFF -DBUILD_GTK_TESTS=OFF -DBUILD_MANUAL_TESTS=OFF \
    -DBUILD_CPP_TESTS=OFF -DENABLE_UNSTABLE_API_ABI_HEADERS=OFF -DRUN_GPERF_IF_PRESENT=OFF \
    || die "CMake could not configure Doppler; build dependencies: $(deps_command "$manager")"
  cmake --build "$WORK/build" -j"$(cpus)"
  cmake --install "$WORK/build" >/dev/null
  rm -rf -- "$STAGE/include" "$STAGE/lib/pkgconfig" "$STAGE/lib/cmake" "$STAGE/share/man"
  if [[ "$UTILITIES_ONLY" == 0 ]]; then
    # From the crate's directory, so cargo reads its .cargo/config.toml.
    (cd "$src/docslurp/doppler-md" && CARGO_TARGET_DIR="$WORK/cargo-target" "${CARGO_CMD[@]}" build --release --locked)
    for tool in "${CONVERTERS[@]}"; do cp "$WORK/cargo-target/release/$tool" "$STAGE/bin/$tool"; chmod 0755 "$STAGE/bin/$tool"; done
  fi
  mkdir -p "$STAGE/share/doc/doppler"
  cp "$src/COPYING" "$src/COPYING3" "$STAGE/share/doc/doppler/"
  printf 'Doppler (GPL-2.0-or-later). Corresponding source: https://github.com/DocSlurp/doppler/tree/%s (tarball: %s)\n' \
    "$COMMIT" "$SRC_URL" > "$STAGE/share/doc/doppler/SOURCE"
  write_marker "$STAGE" source
  for tool in $(required_tools); do [[ -x "$STAGE/bin/$tool" ]] || die "the build did not produce $tool"; done
}

# --- prebuilt binaries ----------------------------------------------------------------------------------------------
unpack_prebuilt() {
  local top
  work_dir
  fetch_verified "$BIN_URL" "$BIN_SHA256" "$WORK/bin.tar.gz"
  mkdir "$WORK/unpack"
  tar -xzf "$WORK/bin.tar.gz" -C "$WORK/unpack"
  if [[ -n "$BIN_PREFIX" ]]; then
    top="$WORK/unpack/$BIN_PREFIX"
  else
    # One top folder holding bin/ (and lib/).
    top="$(find "$WORK/unpack" -mindepth 1 -maxdepth 1 | head -n 2)"
    [[ "$(printf '%s\n' "$top" | wc -l | tr -d ' ')" == 1 && -d "$top" ]] || die "the prebuilt tarball must have exactly one top folder"
  fi
  [[ -d "$top/bin" ]] || die "the prebuilt tarball has no bin/ in its top folder"
  STAGE="$top"
  write_marker "$STAGE" prebuilt
}

# --- docker wrappers ------------------------------------------------------------------------------------------------
docker_image() {
  command -v "$DOCKER" >/dev/null 2>&1 || die "--docker needs the $DOCKER command"
  if [[ -n "$IMAGE" ]]; then return 0; fi
  if [[ -n "$PIN_IMAGE" ]]; then
    IMAGE="$PIN_IMAGE"
    "$DOCKER" image inspect "$IMAGE" >/dev/null 2>&1 || "$DOCKER" pull "$IMAGE"
    return 0
  fi
  # No published image in the pin yet: build one from the pinned source with scripts/doppler.Dockerfile.
  IMAGE="docslurp-doppler:$SHORT"
  if "$DOCKER" image inspect "$IMAGE" >/dev/null 2>&1; then note "using the local image $IMAGE"; return 0; fi
  work_dir
  mkdir -p "$WORK/context/scripts" "$WORK/context/worker"
  cp "$SCRIPT_DIR/install-doppler.sh" "$WORK/context/scripts/"
  cp "$PIN" "$WORK/context/worker/doppler.json"
  note "building $IMAGE from the pinned source (a few minutes, once per pin)"
  "$DOCKER" build -f "$SCRIPT_DIR/doppler.Dockerfile" -t "$IMAGE" "$WORK/context"
}

write_docker_wrappers() {
  local tool
  work_dir
  STAGE="$WORK/docker-stage"
  mkdir -p "$STAGE/bin" "$STAGE/libexec"
  cat > "$STAGE/libexec/doppler-docker" <<EOF
#!/usr/bin/env bash
# Written by scripts/install-doppler.sh --docker. Runs one Doppler tool (named by the link this was started through) in a
# container: no network, read-only root, no capabilities, as the calling user. Every argument naming an existing file is
# mounted through its directory, read-only; nothing else of the host is visible. Output goes to stdout only: arguments that
# name output files or directories (pdftotext OUT.txt, pdftoppm ROOT, --images-dir, --page-facts) are not supported.
set -euo pipefail
IMAGE=$(printf '%q' "$IMAGE")
DOCKER="\${DOCSLURP_DOPPLER_DOCKER:-$(printf '%q' "$DOCKER")}"
EOF
  cat >> "$STAGE/libexec/doppler-docker" <<'EOF'
tool="$(basename "$0")"
args=() mounts=() dirs=()
for arg in "$@"; do
  if [[ "$arg" != -* && -f "$arg" ]]; then
    dir="$(cd "$(dirname "$arg")" && pwd -P)"
    [[ "$dir" != *,* ]] || { echo "$tool (docker): a directory with a comma in its name cannot be mounted: $dir" >&2; exit 2; }
    index=-1
    for i in ${dirs[@]+"${!dirs[@]}"}; do if [[ "${dirs[$i]}" == "$dir" ]]; then index="$i"; fi; done
    if [[ "$index" == -1 ]]; then
      index="${#dirs[@]}"; dirs+=("$dir")
      mounts+=(--mount "type=bind,source=$dir,target=/in/$index,readonly")
    fi
    args+=("/in/$index/$(basename "$arg")")
  else
    args+=("$arg")
  fi
done
exec "$DOCKER" run --rm -i --network none --read-only --cap-drop ALL --security-opt no-new-privileges \
  --pids-limit 256 --user "$(id -u):$(id -g)" --tmpfs /tmp:rw,noexec,nosuid,size=256m -e HOME=/tmp -w /tmp \
  ${mounts[@]+"${mounts[@]}"} --entrypoint "$tool" "$IMAGE" ${args[@]+"${args[@]}"}
EOF
  chmod 0755 "$STAGE/libexec/doppler-docker"
  for tool in "${UTILITIES[@]}" "${CONVERTERS[@]}" "${OPTIONAL_TOOLS[@]}"; do ln -s ../libexec/doppler-docker "$STAGE/bin/$tool"; done
  printf 'commit=%s\nmode=docker\ntarget=%s\nimage=%s\n' "$COMMIT" "$TARGET" "$IMAGE" > "$STAGE/.doppler-install"
}

# --- install --------------------------------------------------------------------------------------------------------
if [[ -z "$HOW" ]]; then
  if [[ -n "$BIN_URL" && "$UTILITIES_ONLY" == 0 ]]; then HOW=prebuilt; else HOW=source; fi
fi
if [[ "$HOW" == prebuilt && -z "$BIN_URL" ]]; then
  die "$PIN lists no prebuilt Doppler for $TARGET; use --from-source (the default without one) or --docker"
fi

in_prefix() { if [[ "$WHERE" == system ]]; then as_root "$@"; else "$@"; fi; }
copy_into_prefix() {
  local tool
  in_prefix mkdir -p "$PREFIX/bin"
  # Remove our own tool names first: a docker install leaves links there, and cp would write through them.
  for tool in "${UTILITIES[@]}" "${CONVERTERS[@]}" "${OPTIONAL_TOOLS[@]}"; do in_prefix rm -f -- "$PREFIX/bin/$tool"; done
  in_prefix cp -a "$STAGE/." "$PREFIX/"
}

already_installed() {
  [[ "$(marker_value "$PREFIX" commit)" == "$COMMIT" && "$(marker_value "$PREFIX" mode)" == "$HOW" ]] || return 1
  [[ "$HOW" != docker || "$(marker_value "$PREFIX" image)" == "${IMAGE:-${PIN_IMAGE:-docslurp-doppler:$SHORT}}" ]] || return 1
  check_install "$PREFIX" 2>/dev/null
}

if already_installed; then
  echo "Doppler $SHORT is already installed in $PREFIX ($HOW)"
else
  case "$HOW" in
    source) if staged; then echo "Doppler $SHORT: using the staged build in $STAGE"; else build_from_source; fi ;;
    prebuilt) unpack_prebuilt ;;
    docker) docker_image; write_docker_wrappers ;;
  esac
  copy_into_prefix
  check_install "$PREFIX" || die "the new install in $PREFIX failed its check"
  echo "Doppler $SHORT installed in $PREFIX ($HOW)"
fi

if [[ -n "$CURRENT_LINK" ]]; then
  ln -sfn "$SHORT" "$CURRENT_LINK"
  BIN_DIR="$CURRENT_LINK/bin"
else
  BIN_DIR="$PREFIX/bin"
fi

if [[ "$OS" == Linux ]]; then
  if ! command -v prlimit >/dev/null 2>&1; then
    [[ "$WHERE" != system ]] || die "prlimit (util-linux) is required for the PDF page count"
    note "prlimit (util-linux) is not on PATH: the worker's PDF page count needs it; install util-linux"
  fi
else
  note "the worker's local PDF mode needs Linux (prlimit and the parser sandbox). On $OS this install serves the command"
  note "line, scripts and evals; run the worker itself in a Linux container or VM."
fi

if [[ "$WHERE" == system ]]; then
  echo "Doppler is under $PREFIX (off PATH), where the worker looks by default; pdfpagecount and prlimit are available"
else
  if [[ "$HOW" == docker ]]; then
    echo "These are container wrappers (image $(marker_value "$PREFIX" image)) for the command line, scripts and evals."
    echo "The worker's sandboxed local PDF mode needs a native install."
  fi
  echo "Doppler stays off PATH. Add this line to .env (scripts/doppler-bin-dir.sh finds a per-user install without it):"
  echo "DOCSLURP_DOPPLER_BIN_DIR=$BIN_DIR"
fi
