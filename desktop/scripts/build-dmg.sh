#!/usr/bin/env bash
set -euo pipefail

# Build a styled, Retina drag-to-Applications Knowns DMG and its .sha256 checksum.
# Works headlessly in GitHub Actions CI and locally on macOS (no Finder AppleScript).
#
# Usage:
#   desktop/scripts/build-dmg.sh <path-to-Knowns.app> [output-dmg-path]
#
# When [output-dmg-path] is omitted, derives a Tauri/updater-compatible filename:
#   Knowns_<version>_aarch64.dmg  (Apple Silicon)
#   Knowns_<version>_x64.dmg      (Intel)
# placed in the sibling `../dmg/` directory for `.../bundle/macos/Knowns.app`,
# or `desktop/dist/` otherwise.
#
# Signing (optional): APPLE_SIGNING_IDENTITY="Developer ID Application: ..." signs the DMG; the app must already be signed
# with it (tauri build does that). Notarization + stapling of the app (when Tauri did not) and the DMG then needs either
#   NOTARY_PROFILE                              a keychain profile from `xcrun notarytool store-credentials`, or
#   APPLE_ID + APPLE_PASSWORD + APPLE_TEAM_ID   an app-specific password (the same names Tauri reads)

if [[ $# -lt 1 ]]; then
  echo "Usage: $0 <path-to-Knowns.app> [output-dmg-path]" >&2
  exit 1
fi

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
APP_PATH="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"

if [[ ! -d "$APP_PATH" ]]; then
  echo "Error: app bundle not found at $APP_PATH" >&2
  exit 1
fi

detect_version() {
  local plist="$APP_PATH/Contents/Info.plist"
  if [[ -f "$plist" ]] && [[ -x /usr/libexec/PlistBuddy ]]; then
    local v
    v="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$plist" 2>/dev/null || true)"
    if [[ -n "$v" ]]; then
      echo "${v#v}"
      return
    fi
  fi
  echo "0.1.0"
}

detect_arch() {
  local bin=""
  local exec_name=""
  local plist="$APP_PATH/Contents/Info.plist"
  if [[ -f "$plist" ]] && [[ -x /usr/libexec/PlistBuddy ]]; then
    exec_name="$(/usr/libexec/PlistBuddy -c 'Print :CFBundleExecutable' "$plist" 2>/dev/null || true)"
  fi
  if [[ -n "$exec_name" && -f "$APP_PATH/Contents/MacOS/$exec_name" ]]; then
    bin="$APP_PATH/Contents/MacOS/$exec_name"
  else
    bin="$(find "$APP_PATH/Contents/MacOS" -maxdepth 1 -type f -perm +111 2>/dev/null | head -n 1 || true)"
  fi

  local archs=""
  if [[ -n "$bin" ]] && command -v lipo >/dev/null 2>&1; then
    archs="$(lipo -archs "$bin" 2>/dev/null || true)"
  fi

  if [[ "$archs" == *"arm64"* && "$archs" == *"x86_64"* ]]; then
    echo "universal"
  elif [[ "$archs" == *"arm64"* ]]; then
    echo "aarch64"
  elif [[ "$archs" == *"x86_64"* ]]; then
    echo "x64"
  else
    case "$(uname -m)" in
      arm64|aarch64) echo "aarch64" ;;
      x86_64) echo "x64" ;;
      *) echo "$(uname -m)" ;;
    esac
  fi
}

if [[ $# -ge 2 && -n "$2" ]]; then
  OUT_DMG="$2"
else
  APP_VERSION="$(detect_version)"
  APP_ARCH="$(detect_arch)"
  APP_PARENT="$(dirname "$APP_PATH")"
  if [[ "$(basename "$APP_PARENT")" == "macos" ]]; then
    DEFAULT_OUT_DIR="$(dirname "$APP_PARENT")/dmg"
  else
    DEFAULT_OUT_DIR="$SCRIPT_DIR/../dist"
  fi
  OUT_DMG="$DEFAULT_OUT_DIR/Knowns_${APP_VERSION}_${APP_ARCH}.dmg"
fi

OUT_DIR="$(dirname "$OUT_DMG")"
mkdir -p "$OUT_DIR"
OUT_DMG="$(cd "$OUT_DIR" && pwd)/$(basename "$OUT_DMG")"

BG_PNG="$SCRIPT_DIR/dmg-assets/background.png"
VOL_ICON=""
for candidate in \
  "$APP_PATH/Contents/Resources/icon.icns" \
  "$APP_PATH/Contents/Resources/AppIcon.icns" \
  "$SCRIPT_DIR/../src-tauri/icons/icon.icns"; do
  if [[ -f "$candidate" ]]; then
    VOL_ICON="$candidate"
    break
  fi
done

rm -f "$OUT_DMG" "$OUT_DMG.sha256"

DMGBUILD_CMD=()
if command -v dmgbuild >/dev/null 2>&1; then
  DMGBUILD_CMD=(dmgbuild)
elif command -v uvx >/dev/null 2>&1; then
  DMGBUILD_CMD=(uvx --from dmgbuild dmgbuild)
elif python3 -c "import dmgbuild" >/dev/null 2>&1; then
  DMGBUILD_CMD=(python3 -m dmgbuild)
else
  echo "Error: dmgbuild not found. Install with 'uv tool install dmgbuild' or 'pip install dmgbuild'." >&2
  exit 1
fi

DEFINES=(
  -D "app=$APP_PATH"
  -D "width=660"
  -D "height=400"
  -D "icon_size=120"
  -D "app_x=175"
  -D "app_y=203"
  -D "apps_x=485"
  -D "apps_y=203"
)

if [[ -f "$BG_PNG" ]]; then
  DEFINES+=(-D "background=$BG_PNG")
fi
if [[ -n "$VOL_ICON" ]]; then
  DEFINES+=(-D "volicon=$VOL_ICON")
fi

if [[ -z "${APPLE_SIGNING_IDENTITY:-}" ]] && command -v codesign >/dev/null 2>&1; then
  echo "Ad-hoc deep signing unsigned preview bundle -> $APP_PATH"
  codesign --force --deep --sign - "$APP_PATH"
fi
if command -v codesign >/dev/null 2>&1; then
  codesign --verify --deep --strict "$APP_PATH"
fi

NOTARY_AUTH=()
if [[ -n "${APPLE_SIGNING_IDENTITY:-}" ]]; then
  if [[ -n "${NOTARY_PROFILE:-}" ]]; then
    NOTARY_AUTH=(--keychain-profile "$NOTARY_PROFILE")
  elif [[ -n "${APPLE_ID:-}" && -n "${APPLE_PASSWORD:-}" && -n "${APPLE_TEAM_ID:-}" ]]; then
    NOTARY_AUTH=(--apple-id "$APPLE_ID" --password "$APPLE_PASSWORD" --team-id "$APPLE_TEAM_ID")
  elif [[ -n "${APPLE_ID:-}${APPLE_PASSWORD:-}" ]]; then
    echo "Error: notarization needs all of APPLE_ID, APPLE_PASSWORD and APPLE_TEAM_ID" >&2
    exit 1
  else
    echo "Warning: no notarization credentials; the DMG is signed but not notarized" >&2
  fi
fi

# notarize <upload: .zip or .dmg> <bundle or DMG to staple>
notarize() {
  local result id status
  echo "Notarizing $(basename "$2") (this takes a few minutes)"
  # notarytool also exits 0 for a rejected submission: read the status
  result="$(xcrun notarytool submit "$1" "${NOTARY_AUTH[@]}" --wait --timeout 30m --output-format json)" || true
  id="$(plutil -extract id raw -o - - <<<"$result" 2>/dev/null || true)"
  status="$(plutil -extract status raw -o - - <<<"$result" 2>/dev/null || true)"
  if [[ "$status" != "Accepted" ]]; then
    echo "Error: notarization of $(basename "$2") failed: ${status:-no answer from notarytool}" >&2
    if [[ -n "$id" ]]; then xcrun notarytool log "$id" "${NOTARY_AUTH[@]}" >&2 || true; fi
    return 1
  fi
  xcrun stapler staple "$2"
  xcrun stapler validate "$2"
}

# The app's own ticket travels inside the DMG, so the installed app also opens offline.
if [[ ${#NOTARY_AUTH[@]} -gt 0 ]] && ! xcrun stapler validate -q "$APP_PATH" >/dev/null 2>&1; then
  ZIP_DIR="$(mktemp -d)"
  ditto -c -k --keepParent "$APP_PATH" "$ZIP_DIR/Knowns.zip"
  notarize "$ZIP_DIR/Knowns.zip" "$APP_PATH"
  rm -rf "$ZIP_DIR"
fi

echo "Building styled Retina DMG -> $OUT_DMG"
"${DMGBUILD_CMD[@]}" -s "$SCRIPT_DIR/dmg-settings.py" "${DEFINES[@]}" "Knowns" "$OUT_DMG"

if [[ -n "${APPLE_SIGNING_IDENTITY:-}" ]]; then
  echo "Signing DMG with identity: $APPLE_SIGNING_IDENTITY"
  codesign --force --sign "$APPLE_SIGNING_IDENTITY" --timestamp "$OUT_DMG"
  if [[ ${#NOTARY_AUTH[@]} -gt 0 ]]; then
    notarize "$OUT_DMG" "$OUT_DMG"
  fi
fi

# Write standard shasum-compatible .sha256 file beside the DMG (last: signing and stapling change the file)
(
  cd "$(dirname "$OUT_DMG")"
  shasum -a 256 "$(basename "$OUT_DMG")" > "$(basename "$OUT_DMG").sha256"
)

echo "Done:"
ls -lh "$OUT_DMG" "$OUT_DMG.sha256"
cat "$OUT_DMG.sha256"
