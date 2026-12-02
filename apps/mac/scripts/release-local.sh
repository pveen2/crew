#!/bin/zsh
# Releases the Mac app from this Mac, signed and notarized, exactly as
# .github/workflows/release-mac.yml does: `pnpm release:mac:local`.
# For when GitHub has no macOS runner free and the release job never starts.
#
# Releases what is merged: this checkout must be clean and at origin/main.
# It picks the next patch version after the highest v* tag, tags it, builds,
# uploads to a draft GitHub release and publishes it, so installed apps update.
# A queued GitHub release run for the same commit is cancelled, so the merge
# is not released twice.
#
# Needs `gh` signed in, and in ~/.config/crew-signing (or $CREW_SIGNING_DIR):
#   crew-devid.p12      the Developer ID Application certificate with its key
#   p12-password.txt    its password
#   AuthKey_<KEYID>.p8  the App Store Connect API key (its id is in the name)
#   issuer.txt          the App Store Connect issuer id
set -euo pipefail

REPO="${0:A:h:h:h:h}"
MAC="$REPO/apps/mac"
KEYS="${CREW_SIGNING_DIR:-$HOME/.config/crew-signing}"

die() { echo "$*" >&2; exit 1; }

for f in crew-devid.p12 p12-password.txt issuer.txt; do
  [[ -f "$KEYS/$f" ]] || die "Missing $KEYS/$f (see apps/mac/scripts/release-local.sh)."
done
p8=("$KEYS"/AuthKey_*.p8(N))
(( ${#p8} == 1 )) || die "Expected one AuthKey_<KEYID>.p8 in $KEYS."
key_id="${${p8[1]:t:r}#AuthKey_}"

cd "$REPO"
git fetch --quiet --tags origin main
[[ -z "$(git status --porcelain)" ]] || die "Commit or discard your changes first: this releases origin/main as it is."
sha=$(git rev-parse HEAD)
[[ "$sha" == "$(git rev-parse origin/main)" ]] || die "Check out origin/main first (git checkout --detach origin/main): this releases what is merged."

# Same version rule as the workflow.
if existing=$(git tag --points-at HEAD --list 'v[0-9]*.[0-9]*.[0-9]*' | head -n1) && [[ -n "$existing" ]] \
   && gh release view "$existing" --json isDraft -q .isDraft 2>/dev/null | grep -qx false; then
  die "origin/main is already released as $existing."
fi
latest=$(git tag --list 'v[0-9]*.[0-9]*.[0-9]*' --sort=-v:refname | head -n1)
latest="${latest:-v0.0.0}"
IFS=. read -r major minor patch <<< "${latest#v}"
if [[ -n "${existing:-}" ]]; then
  tag="$existing"   # tagged by an earlier attempt that never published
else
  tag="v$major.$minor.$((patch + 1))"
fi
version="${tag#v}"

# A run still waiting for a runner would release this commit again.
gh run list --workflow release-mac.yml --commit "$sha" --json databaseId,status \
  -q '.[] | select(.status != "completed") | .databaseId' | while read -r id; do
  echo "Cancelling GitHub release run $id for this commit…"
  gh run cancel "$id" >/dev/null || true
done

echo "Releasing Crew $version from ${sha:0:7}…"
pnpm install --frozen-lockfile
pnpm typecheck

cd "$MAC"
trap 'git -C "$MAC" checkout -- package.json' EXIT
npm pkg set version="$version"
pnpm build && pnpm bundle:main && pnpm build:runtime
rm -rf release

if [[ -z "${existing:-}" ]]; then
  git tag "$tag" "$sha"
  git push origin "$tag"
fi
gh release view "$tag" >/dev/null 2>&1 || gh release create "$tag" --draft --verify-tag --title "$version" --generate-notes

GH_TOKEN="$(gh auth token)" \
CSC_LINK="$KEYS/crew-devid.p12" \
CSC_KEY_PASSWORD="$(<"$KEYS/p12-password.txt")" \
APPLE_API_KEY="${p8[1]}" \
APPLE_API_KEY_ID="$key_id" \
APPLE_API_ISSUER="$(<"$KEYS/issuer.txt")" \
  pnpm exec electron-builder --mac --publish always -c.publish.releaseType=draft -c.mac.notarize=true -c.extraMetadata.crewSigned=true

spctl -a -t exec release/mac-arm64/Crew.app || die "Gatekeeper rejects the build; the release stays a draft."

gh release edit "$tag" --draft=false --latest
echo "Released Crew $version: $(gh release view "$tag" --json url -q .url)"
