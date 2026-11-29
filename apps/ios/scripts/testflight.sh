#!/bin/zsh
# Builds Crew for iPhone and uploads it to TestFlight: `pnpm ios:testflight`.
#
# Needs (once, see apps/ios/README.md → TestFlight):
#   - a paid Apple Developer account, and the app "Crew" (bundle ID dev.crew.ios)
#     made in App Store Connect;
#   - an App Store Connect API key (Users and Access → Integrations → Team Keys,
#     role App Manager), as these variables, e.g. in .env.local:
#       CREW_IOS_TEAM_ID      your team ID (Membership details)
#       CREW_ASC_KEY_ID       the key's ID
#       CREW_ASC_ISSUER_ID    the issuer ID above the list of keys
#       CREW_ASC_KEY_PATH     the downloaded AuthKey_<id>.p8 (keep it out of git)
#
# Every upload gets a new build number (the commit count), so TestFlight takes it.
set -euo pipefail

# Resolve paths before cd: $0 may be relative to where this was started.
IOS="${0:A:h:h}"
REPO="${IOS:h:h}"
cd "$IOS"
[[ -f "$REPO/.env.local" ]] && set -a && source "$REPO/.env.local" && set +a

for v in CREW_IOS_TEAM_ID CREW_ASC_KEY_ID CREW_ASC_ISSUER_ID CREW_ASC_KEY_PATH; do
  [[ -n "${(P)v:-}" ]] || { echo "Missing $v (see apps/ios/scripts/testflight.sh)." >&2; exit 1; }
done
[[ -f "$CREW_ASC_KEY_PATH" ]] || { echo "No API key at $CREW_ASC_KEY_PATH." >&2; exit 1; }

export DEVELOPER_DIR="${DEVELOPER_DIR:-/Applications/Xcode.app/Contents/Developer}"
BUILD=$(git -C "$REPO" rev-list --count HEAD)
OUT="$(mktemp -d)"
AUTH=(-allowProvisioningUpdates
  -authenticationKeyPath "$CREW_ASC_KEY_PATH"
  -authenticationKeyID "$CREW_ASC_KEY_ID"
  -authenticationKeyIssuerID "$CREW_ASC_ISSUER_ID")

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
  "${AUTH[@]}" -quiet

rm -rf "$OUT"
echo "Uploaded build $BUILD. It shows in TestFlight once Apple has processed it (usually 5–15 minutes)."
