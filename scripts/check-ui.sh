#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
pass_count=0
fail_count=0

pass() {
    echo "PASS: $1"
    pass_count=$((pass_count + 1))
}

fail() {
    echo "ERROR: $1" >&2
    fail_count=$((fail_count + 1))
}

require_pattern() {
    local file="$1"
    local pattern="$2"
    local label="$3"
    if grep -Eq "$pattern" "$file"; then
        pass "$label"
    else
        fail "$label"
    fi
}

require_file() {
    local file="$1"
    local label="$2"
    if [[ -f "$file" ]]; then
        pass "$label"
    else
        fail "$label"
    fi
}

echo "==> UI static checks"

SCHEMA="$ROOT_DIR/schemas/org.gnome.shell.extensions.sysmon.gschema.xml"

for file in extension.js prefs.js stylesheet.css stylesheet-light.css stylesheet-dark.css metadata.json; do
    require_file "$ROOT_DIR/$file" "Source file $file"
done
for icon in cpu disk download gpu ram swap upload monitor-activity uptime; do
    require_file "$ROOT_DIR/icons/${icon}-symbolic.svg" "Bundled icon icons/${icon}-symbolic.svg"
done

require_pattern "$ROOT_DIR/metadata.json" '"49"' "Metadata supports GNOME 49"
require_pattern "$ROOT_DIR/metadata.json" '"50"' "Metadata supports GNOME 50"

# Popup uses stock GNOME menu items, not a custom surface.
require_pattern "$ROOT_DIR/extension.js" 'PopupMenu\.PopupBaseMenuItem' "Popup is built from stock menu items"
if grep -Eq 'sysmon-popup-surface|sysmon-glass|sysmon-theme-' "$ROOT_DIR/extension.js" "$ROOT_DIR/stylesheet.css"; then
    fail "Popup does not use a custom surface or theme"
else
    pass "Popup does not use a custom surface or theme"
fi

# Panel items must grow with the panel font instead of using fixed sizes.
if grep -Eq 'set_width\((8|14|34|52)\)' "$ROOT_DIR/extension.js"; then
    fail "Panel text has no fixed widths"
else
    pass "Panel text has no fixed widths"
fi
require_pattern "$ROOT_DIR/extension.js" 'EllipsizeMode\.NONE' "Panel text never ellipsizes"
require_pattern "$ROOT_DIR/extension.js" 'getPanelIconSize' "Panel icons are sized from the text"
require_pattern "$ROOT_DIR/stylesheet.css" 'sysmon-panel-value \{ min-width: [0-9.]+em' "Panel values use an em minimum width"
if grep -Eq 'font-(size|family):' <(sed -n '/Panel indicator/,/Popup:/p' "$ROOT_DIR/stylesheet.css"); then
    fail "Panel text inherits the panel font"
else
    pass "Panel text inherits the panel font"
fi

# Per-item panel settings.
for key in panel-show-values panel-show-dividers panel-threshold-colors monochrome-mode network-units temperature-unit; do
    require_pattern "$SCHEMA" "name=\"${key}\"" "Setting ${key} is defined"
done
for item in cpu gpu ram swap disk network; do
    require_pattern "$SCHEMA" "name=\"panel-${item}-display\"" "Setting panel-${item}-display is defined"
    require_pattern "$ROOT_DIR/prefs.js" "display\\('${item}'\\)" "Preferences expose panel-${item}-display"
done
for item in cpu gpu ram swap disk; do
    require_pattern "$SCHEMA" "name=\"panel-${item}-bar\"" "Setting panel-${item}-bar is defined"
    require_pattern "$ROOT_DIR/prefs.js" "bar\\('${item}'" "Preferences expose panel-${item}-bar"
done
require_pattern "$ROOT_DIR/prefs.js" "panel-show-dividers" "Preferences expose dividers"
require_pattern "$ROOT_DIR/prefs.js" "panel-show-values" "Preferences expose values"

# Lifecycle.
require_pattern "$ROOT_DIR/extension.js" 'for \(const indicator of this\._indicators\)' "Indicators are destroyed on disable"
require_pattern "$ROOT_DIR/extension.js" 'disable\(\)' "Extension disable lifecycle exists"

echo ""
echo "UI static checks: ${pass_count} passed, ${fail_count} failed"
if ((fail_count > 0)); then
    exit 1
fi
