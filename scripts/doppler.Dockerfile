# Doppler (https://github.com/DocSlurp/doppler, GPL-2.0-or-later) for local development, as an image: the pinned source
# (worker/doppler.json, sha256-verified) built by scripts/install-doppler.sh. `bash scripts/install-doppler.sh --docker`
# builds it as docslurp-doppler:<commit7> and writes wrappers that run its tools offline; when the pin names a published
# image (it does since v0.1.0), the wrappers use that one instead and this file is only the fallback. The build context holds only scripts/install-doppler.sh and worker/doppler.json.
# This is not the worker image (worker/Dockerfile.lean, worker/Dockerfile.full), which builds Doppler itself.
FROM mirror.gcr.io/library/node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7 AS build
COPY scripts/install-doppler.sh /src/scripts/install-doppler.sh
COPY worker/doppler.json /src/worker/doppler.json
RUN bash /src/scripts/install-doppler.sh --from-source --install-deps --prefix /usr/lib/doppler \
    && rm -rf /var/lib/apt/lists/*

FROM mirror.gcr.io/library/node:24.24.0-trixie-slim@sha256:dba4ec110a0d6a2f5c030319586a231e634325e344b80577e25f9cbf303aa6f7
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      libfreetype6 libfontconfig1 libjpeg62-turbo libopenjp2-7 libpng16-16t64 libtiff6 liblcms2-2 zlib1g libcairo2 \
      poppler-data \
    && rm -rf /var/lib/apt/lists/*
COPY --from=build /usr/lib/doppler/ /usr/lib/doppler/
ENV PATH=/usr/lib/doppler/bin:$PATH
RUN pdftotext -v && pdftomarkdown --help >/dev/null && pdfpagecount -v
LABEL org.opencontainers.image.source="https://github.com/DocSlurp/doppler" \
      org.opencontainers.image.licenses="GPL-2.0-or-later"
USER node
