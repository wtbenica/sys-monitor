#!/usr/bin/env bash
# Builds the extension zip into dist/ (or the folder given) and verifies it.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT_DIR="${1:-${ROOT_DIR}/dist}"

for cmd in jq gnome-extensions unzip; do
    command -v "$cmd" >/dev/null 2>&1 || { echo "ERROR: required command not found: $cmd" >&2; exit 1; }
done

UUID="$(jq -r '.uuid' "${ROOT_DIR}/metadata.json")"
DOMAIN="$(jq -r '."gettext-domain" // .uuid' "${ROOT_DIR}/metadata.json")"
mkdir -p "${OUT_DIR}"

gnome-extensions pack "${ROOT_DIR}" --force --out-dir "${OUT_DIR}" \
    --podir="${ROOT_DIR}/po" --gettext-domain="${DOMAIN}" \
    --extra-source=icons \
    --extra-source=stylesheet-light.css \
    --extra-source=stylesheet-dark.css >/dev/null

bash "${ROOT_DIR}/scripts/verify-zip.sh" "${OUT_DIR}/${UUID}.shell-extension.zip"
