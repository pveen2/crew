#!/bin/zsh
# Releases the Mac app from this Mac, signed and notarized, as
# .github/workflows/release-mac.yml does: `pnpm release:mac:local`.
# For when GitHub has no macOS runner free and the release job never starts.
#
# Releases origin/main as it is, built in a fresh checkout (so nothing local,
# ignored files included, ends up in the app). It picks the next patch version
# after the highest v* tag, tags it, builds, uploads to a draft GitHub release,
# checks both apps with Gatekeeper and publishes, so installed apps update.
# Unfinished GitHub release runs for the same commit, including the one the
# tag push starts, are cancelled, so the merge is released once, from here.
#
# Needs `gh` signed in, and in ~/.config/crew-signing (or $CREW_SIGNING_DIR):
#   crew-devid.p12      the Developer ID Application certificate with its key
#   p12-password.txt    its password
#   AuthKey_<KEYID>.p8  the App Store Connect API key (its id is in the name)
#   issuer.txt          the App Store Connect issuer id
set -euo pipefail

REPO="${0:A:h:h:h:h}"
KEYS="${${CREW_SIGNING_DIR:-$HOME/.config/crew-signing}:A}"

die() { echo "$*" >&2; exit 1; }

for f in crew-devid.p12 p12-password.txt issuer.txt; do
  [[ -f "$KEYS/$f" ]] || die "Missing $KEYS/$f (see apps/mac/scripts/release-local.sh)."
done
p8=("$KEYS"/AuthKey_*.p8(N))
(( ${#p8} == 1 )) || die "Expected one AuthKey_<KEYID>.p8 in $KEYS."
key_id="${${p8[1]:t:r}#AuthKey_}"

# One release at a time from this Mac.
LOCK="$KEYS/.release.lock"
mkdir "$LOCK" 2>/dev/null || die "Another release is running (if not, remove $LOCK)."
WORK=$(mktemp -d)
cleanup() {
  git -C "$REPO" worktree remove --force "$WORK/src" >/dev/null 2>&1 || true
  rm -rf "$WORK"
  rmdir "$LOCK" 2>/dev/null || true
}
trap cleanup EXIT
trap 'exit 130' INT TERM

cd "$REPO"
# Release tags follow GitHub: --force drops stale local ones.
git fetch --quiet --force --tags origin main
sha=$(git rev-parse origin/main)
versions() { git tag --list 'v[0-9]*.[0-9]*.[0-9]*' "$@" --sort=-v:refname; }

# Reuse a tag an earlier attempt left on this commit, unless it was published.
tag=""
for t in $(versions --points-at "$sha"); do
  if [[ "$(gh release view "$t" --json isDraft -q .isDraft 2>/dev/null)" == false ]]; then
    die "origin/main (${sha:0:7}) is already released as $t."
  fi
  [[ -n "$tag" ]] || tag="$t"
done
if [[ -z "$tag" ]]; then
  latest=$(versions | head -n1)
  latest="${latest:-v0.0.0}"
  IFS=. read -r major minor patch <<< "${latest#v}"
  tag="v$major.$minor.$((patch + 1))"
fi
version="${tag#v}"

# Cancels every unfinished release run for this commit and waits until they stop.
# Fails if one can't be cancelled: that run would release this commit too.
cancel_runs() {
  local id ids tries
  for tries in {1..30}; do
    ids=$(gh run list --workflow release-mac.yml --commit "$sha" --limit 200 --json databaseId,status \
      -q '.[] | select(.status != "completed") | .databaseId')
    [[ -z "$ids" ]] && return 0
    for id in ${(f)ids}; do
      echo "Cancelling GitHub release run $id for this commit…"
      gh run cancel "$id" >/dev/null 2>&1 || true
    done
    sleep 4
  done
  die "Could not stop GitHub release runs for ${sha:0:7}; cancel them on GitHub and run this again."
}

echo "Releasing Crew $version from ${sha:0:7}…"
cancel_runs

git worktree add --quiet --detach "$WORK/src" "$sha"
cd "$WORK/src"
pnpm install --frozen-lockfile
pnpm typecheck

cd apps/mac
npm pkg set version="$version"
pnpm build
pnpm bundle:main
pnpm build:runtime

# Tags the commit on GitHub directly, so no local tag can point elsewhere.
# Pushed every time: a rerun after a failed push still gets it there.
git push origin "${sha}:refs/tags/${tag}" || die "Could not push $tag for ${sha:0:7} (taken by another commit?)."
# The tag push starts the release workflow. Wait until GitHub shows that run,
# then stop it, so only this Mac uploads to the release.
tag_runs() { gh run list --workflow release-mac.yml --branch "$tag" --limit 50 --json "$1" -q "$2"; }
for i in {1..60}; do
  [[ -n "$(tag_runs databaseId '.[].databaseId')" ]] && break
  (( i < 60 )) || die "GitHub hasn't shown the release run for $tag yet. Run this again: it picks up $tag."
  sleep 3
done
cancel_runs
gh release view "$tag" >/dev/null 2>&1 || gh release create "$tag" --draft --verify-tag --title "$version" --generate-notes

GH_TOKEN="$(gh auth token)" \
CSC_LINK="$KEYS/crew-devid.p12" \
CSC_KEY_PASSWORD="$(<"$KEYS/p12-password.txt")" \
APPLE_API_KEY="${p8[1]}" \
APPLE_API_KEY_ID="$key_id" \
APPLE_API_ISSUER="$(<"$KEYS/issuer.txt")" \
  pnpm exec electron-builder --mac --publish always -c.publish.releaseType=draft -c.mac.notarize=true -c.extraMetadata.crewSigned=true

# Nothing else may have touched the draft while this built.
cancel_runs
[[ -z "$(tag_runs conclusion '.[] | select(.conclusion == "success") | .conclusion')" ]] \
  || die "GitHub's release run for $tag also finished; check the release by hand."
for app in release/mac-arm64/Crew.app release/mac/Crew.app; do
  spctl -a -t exec "$app" || die "Gatekeeper rejects $app; $tag stays a draft."
done

# A newer merge may have been released meanwhile; then this one isn't the latest.
newest=$( { gh release list --exclude-drafts --limit 200 --json tagName -q '.[].tagName'; echo "$tag"; } \
  | grep -E '^v[0-9]+\.[0-9]+\.[0-9]+$' | sort -V | tail -n1)
if [[ "$newest" == "$tag" ]]; then
  gh release edit "$tag" --draft=false --latest
else
  gh release edit "$tag" --draft=false --latest=false
fi
echo "Released Crew $version: $(gh release view "$tag" --json url -q .url)"
