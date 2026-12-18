# Dockerfile.lean - Production worker image (fly.worker.toml)
#
# Contents: Node 24 + the worker's production node_modules (pnpm deploy, pruned),
# poppler-utils (with poppler-data CMaps), Doppler (the DocSlurp Poppler fork, under /usr/lib/doppler, off PATH), cwebp (lossless WebP page images), pandoc, ffmpeg, ClamAV, bubblewrap, and a wheel-only Python venv
# with the base parsers (trafilatura, ebooklib, python-pptx,
# openpyxl, xlsx2csv, Pillow; PDFs use Poppler, the optional native-pdf engine or the sandboxed PDF provider). No LibreOffice or ML stacks: Docling and
# Unstructured come from sha256-pinned vendor bundles fetched on demand
# (worker/vendor-bundles.json, docs/worker-image.md). Runtime pip installs are off.
# No OCR engine: lean workers OCR through an extractor plugin's VM provider
# (DOCSLURP_OCR_MODE=vm), hosted mode, or not at all (docs/extraction/ocr.md).
#
# DOCSLURP_HOST_PARSERS (build arg, default local) chooses what the host carries:
#   local    every tool above (self-hosting, local sandboxes, development).
#   vm-only  a host for the remote VM parser sandbox (DOCSLURP_PARSER_SANDBOX=modal), which runs every parser in its own
#            image: no pandoc, ffmpeg, poppler-utils, poppler-data, fonts, cwebp, qpdf, bubblewrap, landrun or clamd. It
#            keeps what the host itself reads: the Python venv and Doppler (the runner resolves their paths on the host),
#            and clamscan, freshclam and the signature database (the scanner VMs are seeded from the host's signatures).
#            scripts/start-worker.sh refuses any other parser sandbox in this image (docs/worker-image.md).
#
# Every build stage starts from the same pinned base so the venv (which links
# /usr/bin/python3) and native addons match the runtime stage exactly.

# Build stage: compile TypeScript, then produce a self-contained production
# node_modules for the worker only (no pnpm store, no project-root deps).

FROM mirror.gcr.io/library/node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS builder
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY patches ./patches
COPY packages ./packages
COPY worker/package.json worker/tsconfig.json worker/LICENSE ./worker/
RUN \
    pnpm install --frozen-lockfile
COPY worker/src ./worker/src
# Optional trusted host source. Compile it in the same module graph as the worker.
COPY vendor-artifact[s]/worker-host/host-entr[y].ts ./worker/src/temporal/
COPY vendor-artifact[s]/worker-host/host-workflow[s].ts ./worker/src/temporal/
COPY vendor-artifact[s]/worker-host/host-activitie[s].ts ./worker/src/temporal/
COPY worker/scripts/copy-routing-assets.mjs ./worker/scripts/copy-routing-assets.mjs
COPY worker/scripts/bundle-chart-guest.mjs worker/scripts/chart-guest-bundle.mjs worker/scripts/chart-export-worker.mjs ./worker/scripts/
COPY scripts/lib/model-prices.json ./scripts/lib/model-prices.json
RUN pnpm --filter @docslurp/worker build
COPY scripts/prune-worker-node-modules.mjs ./scripts/prune-worker-node-modules.mjs
RUN \
    pnpm --filter @docslurp/worker deploy --prod --legacy /prod/worker \
    && node scripts/prune-worker-node-modules.mjs --dir /prod/worker --arch "$(node -p process.arch)"

# Base Python parsers: wheel-only venv built against the runtime image's python3.
FROM mirror.gcr.io/library/node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS python-venv
COPY scripts/configure-debian-build-snapshot.sh /tmp/configure-debian-build-snapshot.sh
RUN sh /tmp/configure-debian-build-snapshot.sh && rm /tmp/configure-debian-build-snapshot.sh \
 && apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends python3 python3-venv \
    && rm -rf /var/lib/apt/lists/*
COPY worker/requirements-base.txt worker/requirements-base.lock.txt /tmp/req/
COPY scripts/build-worker-venv.sh /tmp/build-worker-venv.sh
RUN bash /tmp/build-worker-venv.sh /app/.venv /tmp/req/requirements-base.lock.txt /tmp/req/requirements-base.txt

# Optional private native PDF engine: pinned by vendor-artifacts/native-pdf/manifest.json,
# tarball supplied in the build context (gitignored). Absent tarball = no-op (Poppler path).
# DOCSLURP_NATIVE_PDF=1 requires it (missing or unloadable binding fails the build).
# Installed in its own stage so the tarball itself never lands in an image layer.
FROM mirror.gcr.io/library/node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS native-pdf
ARG DOCSLURP_NATIVE_PDF=
WORKDIR /app
COPY scripts/install-native-pdf.mjs ./scripts/install-native-pdf.mjs
COPY vendor-artifact[s]/native-pdf/ ./vendor-artifacts/native-pdf/
RUN mkdir -p vendor-artifacts/native-pdf \
    && node scripts/install-native-pdf.mjs --optional \
    && rm -f vendor-artifacts/native-pdf/*.tgz

# Optional native-pdf runtime assets, default off. With neither flag set this stage
# leaves /opt/native-pdf empty, so the default image does not grow. Sources and
# every file are sha256-pinned in scripts/fetch-native-pdf-assets.mjs.
#   DOCSLURP_NATIVE_PDF_OCR_MODELS=1  PP-OCRv6 small OCR models (~30 MB, Apache-2.0)
#   DOCSLURP_NATIVE_PDF_CJK_FONTS=1   Noto CJK fallback fonts (~54 MB, OFL-1.1)
FROM mirror.gcr.io/library/node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS native-pdf-assets
ARG DOCSLURP_NATIVE_PDF_OCR_MODELS=
ARG DOCSLURP_NATIVE_PDF_CJK_FONTS=
COPY scripts/fetch-native-pdf-assets.mjs /tmp/fetch-native-pdf-assets.mjs
RUN node /tmp/fetch-native-pdf-assets.mjs --out /opt/native-pdf \
      --ocr-models="${DOCSLURP_NATIVE_PDF_OCR_MODELS}" --cjk-fonts="${DOCSLURP_NATIVE_PDF_CJK_FONTS}"

# landrun (Landlock sandbox provider, MIT, pinned by worker/sandbox-tools.json), built from its pinned commit with a fixed Go
# toolchain (the v0.1.17 release binary was built with Go 1.26.5, which carries standard-library CVEs). The checkout must be
# exactly the pinned commit, and module downloads are verified against the repository's go.sum. Static (CGO_ENABLED=0).
# A vm-only host has no local sandbox provider: the stage then leaves /out empty and builds nothing.
FROM mirror.gcr.io/library/golang:1.27.5-trixie@sha256:0927a69e8e51ee2a7c8a9eebd81faf0dc9b363f3192a7e84f8c9b41635565f3c AS landrun
ARG TARGETARCH=amd64
ARG DOCSLURP_HOST_PARSERS=local
COPY worker/sandbox-tools.json /tmp/sandbox-tools.json
RUN set -e; \
    mkdir -p /out/usr/local/bin; \
    if [ "$DOCSLURP_HOST_PARSERS" = vm-only ]; then exit 0; fi; \
    commit="$(sed -n 's/.*"commit": "\([0-9a-f]\{40\}\)".*/\1/p' /tmp/sandbox-tools.json)"; \
    test -n "$commit"; \
    git clone -q --filter=blob:none https://github.com/Zouuup/landrun /src/landrun; \
    cd /src/landrun && git checkout -q "$commit" && test "$(git rev-parse HEAD)" = "$commit"; \
    CGO_ENABLED=0 GOOS=linux GOARCH="$TARGETARCH" GOFLAGS=-mod=readonly go build -trimpath -ldflags="-s -w" -o /out/usr/local/bin/landrun ./cmd/landrun; \
    /out/usr/local/bin/landrun --version

# Doppler (DocSlurp/doppler, GPL-2.0-or-later), the default PDF extractor: the Poppler fork's command-line utilities and the
# doppler-md / pdftomarkdown converter, installed under /usr/lib/doppler, off PATH: every other host PDF tool stays Debian's
# poppler-utils. They run only as separate executables in the parser sandbox, and only in customer-owned local PDF mode
# (DOCSLURP_PDF_MODE=local); a VM deployment runs Doppler in its VM. Installed from the prebuilt release tarball pinned in
# worker/doppler.json (binaries.<target>, sha256-verified before unpacking): built from the same pinned commit, statically
# linked except glibc, so this image compiles no C++ or Rust. The tarball's COPYING, COPYING3, SOURCE (the corresponding
# source of this exact build) and THIRD-PARTY-NOTICES (the statically linked libraries) ship beside the tools.
# The stage name is kept: CI's real-tool page-count job builds this target.
FROM mirror.gcr.io/library/node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS doppler-utils
ARG TARGETARCH=amd64
COPY worker/doppler.json /tmp/doppler.json
RUN node -e ' \
      const fs = require("node:fs"); const crypto = require("node:crypto"); \
      const target = { amd64: "linux-x86_64", arm64: "linux-aarch64" }[process.argv[1]]; \
      const pin = target && JSON.parse(fs.readFileSync("/tmp/doppler.json", "utf8")).binaries?.[target]; \
      if (!pin) { console.error("worker/doppler.json pins no prebuilt Doppler for " + process.argv[1]); process.exit(1); } \
      fetch(pin.url).then((r) => { if (!r.ok) throw new Error("doppler binaries download failed: " + r.status); return r.arrayBuffer(); }).then((buf) => { \
        const data = Buffer.from(buf); \
        const sum = crypto.createHash("sha256").update(data).digest("hex"); \
        if (sum !== pin.sha256) throw new Error("doppler binaries sha256 mismatch: " + sum); \
        fs.writeFileSync("/tmp/doppler.tar.gz", data); \
        fs.writeFileSync("/tmp/doppler.prefix", pin.prefix); \
      }).catch((e) => { console.error(e.message); process.exit(1); });' "${TARGETARCH}" \
    && mkdir -p /tmp/doppler && tar -xzf /tmp/doppler.tar.gz -C /tmp/doppler --no-same-owner \
    && top="/tmp/doppler/$(cat /tmp/doppler.prefix)" && test -d "$top/bin" \
    && install -d -m 0755 /out/usr/lib/doppler/bin /out/usr/lib/doppler/share/doc/doppler \
    && install -m 0755 "$top"/bin/* /out/usr/lib/doppler/bin/ \
    && for doc in COPYING COPYING3 SOURCE THIRD-PARTY-NOTICES AUTHORS README; do install -m 0644 "$top/$doc" /out/usr/lib/doppler/share/doc/doppler/; done \
    && grep -q "$(node -p 'require("/tmp/doppler.json").commit')" /out/usr/lib/doppler/share/doc/doppler/SOURCE \
    && for tool in pdftotext pdftohtml pdfinfo pdfimages pdftoppm pdfseparate pdfunite pdfpagecount doppler-md pdftomarkdown; do test -x "/out/usr/lib/doppler/bin/$tool"; done \
    && /out/usr/lib/doppler/bin/pdftotext -v && /out/usr/lib/doppler/bin/pdfpagecount -v \
    && rm -rf /tmp/doppler /tmp/doppler.tar.gz /tmp/doppler.prefix

# ClamAV signatures, baked when DOCSLURP_BAKE_CLAMAV_SIGNATURES=true so starting machines do not each hit the ClamAV
# CDN. DOCSLURP_CLAMAV_BAKE_ID (any value that changes per release, e.g. the build time) re-runs only this stage: without
# it the builder reused a cached download, the baked set was already older than the worker's refresh threshold, and
# every machine ran freshclam at boot. Copied in near the end of the runtime stage, so a fresh set leaves earlier layers cached.
FROM mirror.gcr.io/library/node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS clamav-signatures
ARG DOCSLURP_BAKE_CLAMAV_SIGNATURES=false
ARG DOCSLURP_CLAMAV_BAKE_ID=
COPY scripts/configure-debian-build-snapshot.sh /tmp/configure-debian-build-snapshot.sh
RUN mkdir -p /out/clamav && if [ "${DOCSLURP_BAKE_CLAMAV_SIGNATURES}" = "true" ]; then \
      sh /tmp/configure-debian-build-snapshot.sh && apt-get update \
      && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates clamav-freshclam \
      && chown clamav /out/clamav && echo "bake id: ${DOCSLURP_CLAMAV_BAKE_ID:-none}" \
      && (freshclam --stdout --datadir=/out/clamav --config-file=/etc/clamav/freshclam.conf || echo "warning: freshclam bake failed; workers will refresh on start"); \
    fi

# Production stage: runtime only (no TypeScript toolchain, pnpm store or devDeps)
FROM mirror.gcr.io/library/node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7
# Node's bundled npm 11.19.1 carries undici 6.28.0 and brace-expansion 5.0.9 (Trivy HIGH); npm 11.21.2 bundles the fixed
# versions. Installed from its registry tarball, checked against the pinned sha512 first. Nothing at runtime runs npm.
RUN node -e ' \
      const fs = require("node:fs"); const crypto = require("node:crypto"); \
      fetch("https://registry.npmjs.org/npm/-/npm-11.21.2.tgz").then((r) => { if (!r.ok) throw new Error("npm download failed: " + r.status); return r.arrayBuffer(); }).then((buf) => { \
        const data = Buffer.from(buf); \
        const sum = "sha512-" + crypto.createHash("sha512").update(data).digest("base64"); \
        if (sum !== "sha512-7HPApk+AflMUavSseL1Pm6CnYqMIHk53x+KmuhqmTDqPkjPMgxIpTPcTqsE91EKNw4gFBJV9fnXiSdGm1DXq9A==") throw new Error("npm integrity mismatch: " + sum); \
        fs.writeFileSync("/tmp/npm-11.21.2.tgz", data); \
      }).catch((e) => { console.error(e.message); process.exit(1); });' \
    && npm install -g --no-audit --no-fund /tmp/npm-11.21.2.tgz && rm -f /tmp/npm-11.21.2.tgz && test "$(npm -v)" = 11.21.2
ENV ONNXRUNTIME_NODE_INSTALL_CUDA=skip
WORKDIR /app

# System dependencies first: they change least often, so this layer is reused.
# DOCSLURP_HOST_PARSERS (see the header): local installs the host parsers; vm-only only what the host itself runs.
ARG DOCSLURP_HOST_PARSERS=local
COPY scripts/configure-debian-build-snapshot.sh /tmp/configure-debian-build-snapshot.sh
RUN case "$DOCSLURP_HOST_PARSERS" in local|vm-only) ;; *) echo "DOCSLURP_HOST_PARSERS must be local or vm-only, not '$DOCSLURP_HOST_PARSERS'" >&2; exit 1 ;; esac \
 && host_parsers="" \
 # qpdf: quarantine decrypts empty-user-password PDFs in the parser VM before scanning them (runner.decryptPdfForScan).
 # Pinned: a parser image's startup probe reports qpdf and the host refuses an image without it (parser-vm-contract.mjs),
 # so a vm-only build never qualifies as a parser image.
 && if [ "$DOCSLURP_HOST_PARSERS" = local ]; then host_parsers=" \
       bubblewrap \
       clamav-daemon \
       clamdscan \
       ffmpeg \
       fonts-droid-fallback \
       fonts-liberation \
       fonts-noto-core \
       fonts-urw-base35 \
       pandoc \
       poppler-data \
       poppler-utils \
       webp \
       qpdf=12.2.0-1 \
       libqpdf30=12.2.0-1"; fi \
 && sh /tmp/configure-debian-build-snapshot.sh && rm /tmp/configure-debian-build-snapshot.sh \
 && apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get upgrade -y \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
       bash \
       ca-certificates \
       clamav \
       clamav-freshclam \
       libfontconfig1 \
       libfreetype6 \
       libjpeg62-turbo \
       liblcms2-2 \
       libopenjp2-7 \
       libpng16-16t64 \
       libtiff6 \
       zlib1g \
       python3 \
       $host_parsers \
    && if [ "$DOCSLURP_HOST_PARSERS" = local ]; then qpdf --version; fi \
    && rm -rf /var/lib/apt/lists/* /usr/share/doc/* /usr/share/man/* /usr/share/info/* \
    && rm -rf /opt/yarn-* /usr/local/bin/yarn /usr/local/bin/yarnpkg

RUN groupadd --system --gid 10001 docslurp \
    && useradd --system --uid 10001 --gid docslurp --home-dir /home/docslurp --create-home --shell /usr/sbin/nologin docslurp \
    && usermod -a -G clamav docslurp \
    && if [ -f /etc/clamav/clamd.conf ]; then \
      sed -ri 's/^#?User .*/User docslurp/' /etc/clamav/clamd.conf \
      && sed -ri 's|^#?LocalSocket .*|LocalSocket /tmp/clamav/clamd.ctl|' /etc/clamav/clamd.conf \
      && sed -ri 's/^#?LocalSocketGroup .*/LocalSocketGroup docslurp/' /etc/clamav/clamd.conf \
      && sed -ri 's|^#?PidFile .*|PidFile /tmp/clamav/clamd.pid|' /etc/clamav/clamd.conf; \
    fi \
    && sed -ri 's/^#?DatabaseOwner .*/DatabaseOwner docslurp/' /etc/clamav/freshclam.conf \
    && mkdir -p /tmp/docslurp-parser-sandbox /tmp/clamav /var/log/clamav /var/lib/clamav /home/docslurp/.cache/docslurp/vendor-bundles \
    && chown -R docslurp:docslurp /home/docslurp /tmp/docslurp-parser-sandbox /tmp/clamav /var/log/clamav /var/lib/clamav

# One clamd per machine serves all 8 slots. Without concurrent reloads clamd
# briefly pauses scans on signature reload instead of doubling its ~1.2 GB RSS.
# Signatures are baked late, from the clamav-signatures stage (see the end of this file).
RUN if [ ! -f /etc/clamav/clamd.conf ]; then :; \
    elif grep -q '^#\?ConcurrentDatabaseReload' /etc/clamav/clamd.conf; then \
      sed -ri 's/^#?ConcurrentDatabaseReload .*/ConcurrentDatabaseReload no/' /etc/clamav/clamd.conf; \
    else echo 'ConcurrentDatabaseReload no' >> /etc/clamav/clamd.conf; fi \
    && true

COPY LICENSE THIRD_PARTY_NOTICES.md ./
COPY LICENSES ./LICENSES
COPY --from=landrun /out/ /
# Doppler under /usr/lib/doppler (inside the sandbox's read-only /usr), off PATH: pdftomarkdown runs the fork's pdftotext from
# beside itself, and every other host PDF tool stays Debian's poppler-utils.
COPY --from=doppler-utils /out/usr/lib/doppler/ /usr/lib/doppler/
ENV DOCSLURP_DOPPLER_BIN_DIR=/usr/lib/doppler/bin
ENV DOCSLURP_DOPPLER_REQUIRED=1
RUN /usr/lib/doppler/bin/pdftotext -v && test -x /usr/lib/doppler/bin/pdftomarkdown \
    && /usr/lib/doppler/bin/pdfpagecount -v && command -v prlimit && ! command -v pdftomarkdown \
    && if [ "$DOCSLURP_HOST_PARSERS" = local ]; then test "$(command -v pdftotext)" = /usr/bin/pdftotext; \
    else ! command -v pdftotext && ! command -v pandoc && ! command -v ffmpeg && ! command -v bwrap && ! command -v landrun; fi
# Python base parsers (root-owned, read-only for the worker user).
COPY --from=python-venv /app/.venv /app/.venv
# Production node_modules, then compiled output (changes most often, so last).
COPY --from=builder /prod/worker/package.json ./worker/package.json
COPY --from=builder /prod/worker/node_modules ./worker/node_modules
COPY --from=native-pdf /app/vendor-artifacts ./vendor-artifacts
# Optional extractor plugins a deployment stages into the build context; the worker loads only the ones
# DOCSLURP_EXTRACTOR_PLUGINS names (docs/extraction/extractor-plugins.md). Absent by default.
COPY vendor-artifact[s]/extractor-plugin[s] ./vendor-artifacts/extractor-plugins/
# Optional operator config file a deployment stages into the build context (docs/self-host/operator-config.md); read only
# when DOCSLURP_OPERATOR_CONFIG names it, and a set but missing file refuses startup. Absent by default.
COPY vendor-artifact[s]/operator-confi[g] ./vendor-artifacts/operator-config/
COPY --from=native-pdf-assets /opt/native-pdf /opt/native-pdf
COPY worker/LICENSE ./worker/LICENSE
COPY worker/scripts ./worker/scripts
# Allowlist + lock for Python provisioning (worker/src/tools/python-deps.ts) and the
# vendor bundle trust root (worker/src/tools/vendor-bundles.ts).
COPY worker/requirements*.txt worker/vendor-bundles.json worker/ocr-models.json ./worker/
COPY worker/security ./worker/security
COPY scripts/check-worker-prerequisites.mjs ./scripts/check-worker-prerequisites.mjs
COPY scripts/start-worker.sh ./scripts/start-worker.sh
COPY --from=builder /app/worker/dist ./worker/dist
# The host validates VM OCR receipts against these pins; it needs the manifest, not model weights.
RUN node --input-type=module -e 'import { pinnedOcrModels } from "./worker/dist/ocr/models.js"; if (!pinnedOcrModels().size) throw new Error("OCR model pins missing");'
RUN rm -rf ./worker/scripts/__pycache__ \
    && chmod +x ./worker/scripts/parser-sandbox.sh ./scripts/start-worker.sh \
    && if [ "$DOCSLURP_HOST_PARSERS" = vm-only ]; then profile=vm-host; else profile=lean; fi \
    && PYTHON_VENV=/app/.venv node scripts/check-worker-prerequisites.mjs --profile="$profile"

# No OCR engine, package, binary or language data is installed or linked: no native addon embeds Tesseract, Leptonica
# or PaddleOCR (worker/src/__tests__/no-tesseract.test.ts and scripts/scan-ocr-engines.mjs check this). OCR runs only
# in the configured boundary (docs/extraction/ocr.md).
ENV HOME=/home/docslurp
ENV PYTHON_VENV=/app/.venv
ENV DOCSLURP_CLAMAV_RUN_DIR=/tmp/clamav
ENV DOCSLURP_PARSER_SANDBOX_WRITABLE_PATHS=
ENV DOCSLURP_DEPLOYMENT_PROFILE=lean
# What this host carries (local or vm-only, the build arg above); scripts/start-worker.sh reads it.
ENV DOCSLURP_HOST_PARSERS=${DOCSLURP_HOST_PARSERS}
ENV DOCSLURP_WORKER_IMAGE=worker-lean
ENV DOCSLURP_ALLOCATED_VCPU=1
ENV DOCSLURP_ALLOCATED_MEMORY_GB=1
# The base parsers are baked into /app/.venv; anything else comes from a vendor
# bundle. /app is root-owned and the worker runs as `docslurp`, so a runtime pip
# install could never succeed here: keep it off so optional extractors fail fast.
ENV DOCSLURP_PYTHON_LAZY_INSTALL=false
# Vendor bundles stay off until DOCSLURP_VENDOR_BUNDLE_BASE_URL is set; they
# unpack under the writable DOCSLURP_VENDOR_BUNDLE_DIR (or /data when mounted).
ENV DOCSLURP_VENDOR_BUNDLE_DIR=/home/docslurp/.cache/docslurp/vendor-bundles

# Empty unless the matching build flag above was set (the worker ignores empty values).
ARG DOCSLURP_NATIVE_PDF=
ARG DOCSLURP_NATIVE_PDF_OCR_MODELS=
ARG DOCSLURP_NATIVE_PDF_CJK_FONTS=
ENV DOCSLURP_NATIVE_PDF_INSTALLED=${DOCSLURP_NATIVE_PDF:+1}

# Provenance of the third-party native components (Doppler; the native PDF engine when installed): license texts and
# PROVENANCE.json under /usr/share/licenses/<name>/, and an SPDX document. A component without a public repository
# and pinned commit fails the build.
COPY scripts/write-component-provenance.mjs ./scripts/write-component-provenance.mjs
COPY worker/doppler.json ./worker/doppler.json
RUN node scripts/write-component-provenance.mjs \
      --doppler worker/doppler.json --doppler-prefix /usr/lib/doppler --doppler-prebuilt \
      --engine-manifest /app/vendor-artifacts/native-pdf/manifest.json
LABEL io.docslurp.doppler.source="https://github.com/DocSlurp/doppler" \
      io.docslurp.doppler.commit="07d093f514f5e0b8da1616b1c831beed4705e656" \
      io.docslurp.doppler.license="GPL-2.0-or-later" \
      io.docslurp.doppler.corresponding-source="https://github.com/DocSlurp/doppler/tree/07d093f514f5e0b8da1616b1c831beed4705e656" \
      io.docslurp.sbom.native-components="/usr/share/doc/docslurp/sbom/native-components.spdx.json"
ENV NATIVE_PDF_OCR_MODEL_DIR=${DOCSLURP_NATIVE_PDF_OCR_MODELS:+/opt/native-pdf/ocr-models}
ENV NATIVE_PDF_FONTS_DIR=${DOCSLURP_NATIVE_PDF_CJK_FONTS:+/opt/native-pdf/fonts}

# Baked ClamAV signatures (empty unless DOCSLURP_BAKE_CLAMAV_SIGNATURES=true), late so a fresh set rebuilds little.
COPY --from=clamav-signatures --chown=docslurp:docslurp /out/clamav/ /var/lib/clamav/

# Release version of this image (set by .github/workflows/worker-images.yml; empty for
# local builds). The Modal parser sandbox defaults to worker-full:<this version>.
ARG DOCSLURP_VERSION=
ENV DOCSLURP_VERSION=${DOCSLURP_VERSION}

# Temporal Build ID for this image (worker/src/temporal/worker-versioning.ts).
# Last, so a new SHA does not invalidate earlier layers.
ARG DOCSLURP_GIT_SHA=
ENV DOCSLURP_GIT_SHA=${DOCSLURP_GIT_SHA}

# Published images run with the deployed posture (#398): development-only fail-open settings, disabled quarantine and
# the unisolated `none` parser sandbox are refused, and ClamAV problems stop startup. An unset NODE_ENV would count as
# development. Run a local development container with `-e NODE_ENV=development`.
ENV NODE_ENV=production
USER docslurp

CMD ["bash", "-lc", "DOCSLURP_WORKER_INSTALL_HEAVY_DEPS_ON_STARTUP=false /app/scripts/start-worker.sh"]
