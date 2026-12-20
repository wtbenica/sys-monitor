#!/usr/bin/env bash
# Fails when a translatable string in the source is missing from, or fuzzy in,
# any po/*.po file. Mirrors the i18n-validate target used by text-clock.
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
for cmd in xgettext msgmerge msgattrib; do
    command -v "$cmd" >/dev/null 2>&1 || { echo "ERROR: $cmd is required (install gettext)" >&2; exit 1; }
done

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

cd "$ROOT_DIR"
xgettext --from-code=UTF-8 --language=JavaScript --keyword=_ -o "$TMP_DIR/source.pot" \
    extension.js prefs.js extensionLegacy.js prefsLegacy.js

failed=0
shopt -s nullglob
for po in po/*.po; do
    lang="$(basename "$po" .po)"
    msgmerge --quiet --no-fuzzy-matching -o "$TMP_DIR/merged.po" "$po" "$TMP_DIR/source.pot"
    missing="$(msgattrib --no-wrap --untranslated --no-obsolete "$TMP_DIR/merged.po" | grep '^msgid "' | grep -v '^msgid ""$' || true)"
    fuzzy="$(msgattrib --no-wrap --only-fuzzy --no-obsolete "$TMP_DIR/merged.po" | grep '^msgid "' | grep -v '^msgid ""$' || true)"
    if [[ -n "$missing" ]]; then
        echo "ERROR: $lang has untranslated strings:" >&2
        sed 's/^msgid /  /' <<< "$missing" >&2
        failed=1
    fi
    if [[ -n "$fuzzy" ]]; then
        echo "ERROR: $lang has fuzzy translations:" >&2
        sed 's/^msgid /  /' <<< "$fuzzy" >&2
        failed=1
    fi
done
[[ $failed -eq 0 ]] || exit 1
echo "All translations are complete."
