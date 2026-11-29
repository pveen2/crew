#!/bin/zsh
# Builds Crew for iPhone and uploads it to TestFlight: `pnpm ios:testflight`.
#
# Needs (once, see apps/ios/README.md → TestFlight):
#   - a paid Apple Developer account, and the app "Crew" (bundle ID dev.crew.ios)
#     made in App Store Connect;
#   - your Apple ID added in Xcode (Settings → Accounts) as Account Holder or Admin:
#     it signs for distribution and uploads. An App Manager API key cannot use
#     Apple's cloud-managed distribution certificates;
#   - CREW_IOS_TEAM_ID, your team ID (Membership details), e.g. in .env.local.
#
# Every upload gets a new build number (the time, UTC), so TestFlight takes it;
# CREW_IOS_BUILD overrides it.
set -euo pipefail

# Resolve paths before cd: $0 may be relative to where this was started.
IOS="${0:A:h:h}"
REPO="${IOS:h:h}"
cd "$IOS"
# Read only our variable: .env.local is dotenv, not shell (a "$" in another value must not break this).
if [[ -z "${CREW_IOS_TEAM_ID:-}" && -f "$REPO/.env.local" ]]; then
  CREW_IOS_TEAM_ID=$(sed -nE 's/^[[:space:]]*(export[[:space:]]+)?CREW_IOS_TEAM_ID[[:space:]]*=[[:space:]]*["'\'']?([A-Za-z0-9]+)["'\'']?[[:space:]]*$/\2/p' "$REPO/.env.local" | tail -1)
fi

[[ -n "${CREW_IOS_TEAM_ID:-}" ]] || { echo "Missing CREW_IOS_TEAM_ID (see apps/ios/scripts/testflight.sh)." >&2; exit 1; }

# Use the selected Xcode; only when that is the Command Line Tools, fall back to Xcode.app.
if [[ -z "${DEVELOPER_DIR:-}" && "$(xcode-select -p 2>/dev/null)" == *CommandLineTools* ]]; then
  export DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer
fi
# Always higher than the last upload, whatever branch or clone this runs from.
BUILD="${CREW_IOS_BUILD:-$(date -u +%Y%m%d%H%M)}"
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT

xcodegen generate --quiet

echo "Building Crew (build $BUILD)…"
xcodebuild -project Crew.xcodeproj -scheme Crew -configuration Release \
  -destination 'generic/platform=iOS' -archivePath "$OUT/Crew.xcarchive" \
  DEVELOPMENT_TEAM="$CREW_IOS_TEAM_ID" CURRENT_PROJECT_VERSION="$BUILD" \
  CODE_SIGNING_ALLOWED=NO -quiet archive
# Signed at export, for distribution: a development signature would need a registered iPhone.

cat > "$OUT/ExportOptions.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key><string>app-store-connect</string>
  <key>destination</key><string>upload</string>
  <key>teamID</key><string>$CREW_IOS_TEAM_ID</string>
  <key>signingStyle</key><string>automatic</string>
  <key>manageAppVersionAndBuildNumber</key><false/>
</dict>
</plist>
PLIST

echo "Uploading to App Store Connect…"
xcodebuild -exportArchive -archivePath "$OUT/Crew.xcarchive" \
  -exportOptionsPlist "$OUT/ExportOptions.plist" -exportPath "$OUT/export" \
  -allowProvisioningUpdates -quiet

echo "Uploaded build $BUILD. It shows in TestFlight once Apple has processed it (usually 5–15 minutes)."
