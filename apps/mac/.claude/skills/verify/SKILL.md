---
name: verify
description: Run the Mac app's renderer in a browser against an isolated local conductor, to see a UI change working.
---

# Verify a Mac app (renderer) change

The renderer runs in a plain browser against a throwaway conductor; no Electron needed.

```bash
S=<scratch dir>; mkdir -p $S/crewhome
# Isolated conductor: own data dir, token must be >= 32 chars.
CREW_HOME=$S/crewhome CREW_PORT=4317 CREW_TOKEN=verifytoken0123456789abcdef0123456789 \
  CREW_LAZY=1 CREW_TEAM_DIR=$PWD/crew node apps/conductor/src/main.ts > $S/conductor.log 2>&1 &
echo $! > $S/conductor.pid
(cd apps/mac && npx vite > $S/vite.log 2>&1 & echo $! > $S/vite.pid)   # renderer on 127.0.0.1:5317
```

Open `http://localhost:5317/?conductor=http://127.0.0.1:4317&token=verifytoken0123456789abcdef0123456789`.

- Opens on `#new` (new-thread composer). Typing + Enter starts a real thread on the test
  conductor; the agents are not signed in, so the turn fails at once, but the thread view
  and its composer render, which is enough for composer/thread UI checks.
- Drag and drop: dispatch synthetic `dragover`/`drop` `DragEvent`s with a `DataTransfer`
  holding a canvas-made PNG `File`. `dropEffect` reads `none` on synthetic events; ignore it.
- Afterwards: `kill $(cat $S/conductor.pid) $(cat $S/vite.pid)`. Not `pkill -f`: it would also
  stop a conductor another checkout is running.
