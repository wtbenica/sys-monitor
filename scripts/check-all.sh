#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_DIR=""

cleanup() {
    if [[ -n "${TMP_DIR}" && -d "${TMP_DIR}" ]]; then
        rm -rf "${TMP_DIR}"
    fi
}
trap cleanup EXIT

need_cmd() {
    if ! command -v "$1" >/dev/null 2>&1; then
        echo "ERROR: required command not found: $1" >&2
        exit 1
    fi
}

run_step() {
    local label="$1"
    shift
    echo "==> ${label}"
    "$@"
}

need_cmd node
need_cmd jq
need_cmd glib-compile-schemas
need_cmd gnome-extensions
need_cmd unzip
need_cmd bash
need_cmd msgfmt

run_step "Build translations" "${ROOT_DIR}/scripts/build-locale.sh"

run_step "Syntax check: extension.js" node --check "${ROOT_DIR}/extension.js"
run_step "Syntax check: prefs.js" node --check "${ROOT_DIR}/prefs.js"

run_step "Schema validation" glib-compile-schemas --strict --dry-run "${ROOT_DIR}/schemas"
run_step "Metadata JSON validation" jq empty "${ROOT_DIR}/metadata.json"
run_step "UI static checks" bash "${ROOT_DIR}/scripts/check-ui.sh"
run_step "Translation completeness" bash "${ROOT_DIR}/scripts/check-i18n.sh"
run_step "Installer and packaging syntax validation" bash -n \
    "${ROOT_DIR}/scripts/build-locale.sh" \
    "${ROOT_DIR}/scripts/check-i18n.sh" \
    "${ROOT_DIR}/scripts/pack.sh" \
    "${ROOT_DIR}/scripts/install.sh" \
    "${ROOT_DIR}/scripts/verify-zip.sh"

TMP_DIR="$(mktemp -d)"
run_step "Pack and verify" "${ROOT_DIR}/scripts/pack.sh" "${TMP_DIR}"

echo "==> All checks completed."
