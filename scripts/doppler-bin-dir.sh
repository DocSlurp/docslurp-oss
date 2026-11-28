#!/usr/bin/env bash
# Print the directory holding Doppler's executables (pdftomarkdown, pdftotext, pdfpagecount, ...), for scripts and evals:
#
#   DOPPLER_BIN="$(bash scripts/doppler-bin-dir.sh)" || exit 1
#   "$DOPPLER_BIN/pdftomarkdown" file.pdf
#
# Lookup: DOCSLURP_DOPPLER_BIN_DIR, else the per-user install scripts/install-doppler.sh makes
# (${XDG_DATA_HOME:-~/.local/share}/docslurp/doppler/current/bin), else /usr/lib/doppler/bin (worker images, --system).
# PATH is never searched: a pdftotext there is stock Poppler, which is not a substitute. Fails with the install command
# when no pdftomarkdown is found. scripts/lib/doppler-bin-dir.mjs is the same lookup for Node.
set -euo pipefail

fail() {
  echo "doppler-bin-dir: $1" >&2
  echo "Install the pinned Doppler with: bash scripts/install-doppler.sh (stock pdftotext is not a substitute)" >&2
  exit 1
}

if [[ -n "${DOCSLURP_DOPPLER_BIN_DIR:-}" ]]; then
  dir="${DOCSLURP_DOPPLER_BIN_DIR%/}"
  [[ -x "$dir/pdftomarkdown" ]] || fail "DOCSLURP_DOPPLER_BIN_DIR=$dir has no executable pdftomarkdown"
  echo "$dir"; exit 0
fi
user_dir="${XDG_DATA_HOME:-$HOME/.local/share}/docslurp/doppler/current/bin"
for dir in "$user_dir" /usr/lib/doppler/bin; do
  if [[ -x "$dir/pdftomarkdown" ]]; then echo "$dir"; exit 0; fi
done
fail "no Doppler pdftomarkdown in $user_dir or /usr/lib/doppler/bin, and DOCSLURP_DOPPLER_BIN_DIR is not set"
