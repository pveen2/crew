#!/bin/bash
# Installed as /usr/local/sbin/crew-update (root-owned) and run by
# crew-update.timer. Pulls Crew itself from GitHub: changes are typechecked,
# then the conductor restarts once no agent is working (or after 30 minutes).
# The team is not pulled here: the conductor fetches it into its clone and runs
# a snapshot of each new commit, without a restart (CREW_TEAM_AUTO_UPDATE=1 in
# .env.local). The clone's own checkout is never moved, so `git status` there
# says it is behind; that is expected.
# This copy in the repo is not what runs: an agent could edit the checkout,
# so root only runs the copy in /usr/local/sbin. Update that by hand.
set -euo pipefail
exec 9>/run/crew-update.lock
flock -n 9 || exit 0

APP=/home/crew/crew-app
as_crew() { runuser -u crew -- bash -lc "$*"; }
log() { echo "[crew-update] $*"; }

# Crew itself.
as_crew "git -C '$APP' fetch -q origin main"
OLD=$(as_crew "git -C '$APP' rev-parse HEAD")
NEW=$(as_crew "git -C '$APP' rev-parse origin/main")
[ "$OLD" = "$NEW" ] && exit 0

log "crew ${OLD:0:7} -> ${NEW:0:7}"
as_crew "cd '$APP' && git reset -q --hard origin/main"
# The web app the conductor serves for phones is apps/mac/dist: build it too.
if ! as_crew "cd '$APP' && { git diff --quiet '$OLD' HEAD -- pnpm-lock.yaml || pnpm install --frozen-lockfile --reporter=silent; } && pnpm -s typecheck && pnpm -s --filter @crew/mac build >/dev/null"; then
  log "install, typecheck or build failed on ${NEW:0:7}; staying on ${OLD:0:7}"
  as_crew "cd '$APP' && git reset -q --hard '$OLD' && pnpm install --frozen-lockfile --reporter=silent && pnpm -s --filter @crew/mac build >/dev/null" || true
  exit 1
fi
if [ "$(as_crew "git -C '$APP' diff --quiet '$OLD' HEAD -- deploy/update.sh && echo same")" != same ]; then
  log "deploy/update.sh changed in the repo; install it by hand (see docs/server-briefing.md)"
fi

# Wait until no agent turn is running (max 30 min), then restart. Read from the
# database (read-only): the API needs a Cloudflare Access login.
DB=/home/crew/.crew/crew.db
for _ in $(seq 1 180); do
  RUNNING=$(sqlite3 -readonly -cmd ".timeout 5000" "$DB" "SELECT count(*) FROM turns WHERE status = 'running'" 2>/dev/null || echo 0)
  [ "${RUNNING:-0}" = 0 ] && break
  sleep 10
done
systemctl restart crew-conductor
log "restarted on ${NEW:0:7}"
