// Cloudflare Access for a conductor on a server. The renderer is a file://
// page, so the browser would never send Cloudflare's CF_Authorization cookie
// along with its requests. Instead the person signs in in their own browser
// (password managers and passkeys work there): the conductor's
// /auth/app-login, behind Access, sends the login back to a one-off listener
// on 127.0.0.1, and the main process adds it as the cf-access-token header to
// every request for the conductor's host. The login is kept in
// ~/.crew/access.json (mode 600) until it expires.

const { session, shell } = require('electron');
const { createServer } = require('node:http');
const { randomBytes } = require('node:crypto');
const { existsSync, mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');

const SIGN_IN_TIMEOUT = 5 * 60_000;
let crewHome = null;
let token = null;
let hookedHost = null;
let tokenHost = null; // the host `token` belongs to: never sent to another server
let signingIn = null; // { host, promise, cancel, superseded } of the browser sign-in under way
let declinedUntil = 0;
let lastSignIn = { jwt: null, at: 0 };

function storeFile() {
  return join(crewHome, 'access.json');
}

function isRemote(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !['127.0.0.1', 'localhost', '::1'].includes(u.hostname);
  } catch {
    return false;
  }
}

function expiresAt(jwt) {
  try {
    return JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8')).exp * 1000;
  } catch {
    return 0;
  }
}

const fresh = (jwt) => Boolean(jwt) && expiresAt(jwt) > Date.now() + 60_000;

function readStored(host) {
  try {
    const all = existsSync(storeFile()) ? JSON.parse(readFileSync(storeFile(), 'utf8')) : {};
    return fresh(all[host]) ? all[host] : null;
  } catch {
    return null;
  }
}

function writeStored(host, jwt) {
  let all = {};
  try {
    if (existsSync(storeFile())) all = JSON.parse(readFileSync(storeFile(), 'utf8'));
  } catch {}
  all[host] = jwt;
  mkdirSync(crewHome, { recursive: true });
  writeFileSync(storeFile(), JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });
}

const DONE_PAGE = `<!doctype html><meta charset="utf-8"><title>Crew</title>
<body style="font:16px -apple-system,system-ui,sans-serif;display:grid;place-items:center;height:90vh;color:#222">
<div style="text-align:center"><h2>Signed in to Crew</h2><p>You can close this tab and go back to the app.</p></div>`;

/** Opens the sign-in in the default browser and waits for the login to come back to 127.0.0.1. */
function signIn(origin) {
  const state = randomBytes(24).toString('base64url');
  let cancel = () => {};
  let done = false;
  const promise = new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      if (done) {
        res.writeHead(410, { 'content-type': 'text/plain' }).end('This sign-in was replaced. Go back to the Crew app.');
        return;
      }
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      const jwt = url.searchParams.get('token') ?? '';
      if (url.pathname !== '/callback' || url.searchParams.get('state') !== state || !fresh(jwt)) {
        res.writeHead(400, { 'content-type': 'text/plain' }).end('This sign-in link is not valid. Start again from the Crew app.');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }).end(DONE_PAGE);
      finish(null, jwt);
    });
    const timer = setTimeout(() => finish(new Error('Sign-in timed out')), SIGN_IN_TIMEOUT);
    function finish(err, jwt) {
      if (done) return;
      done = true;
      clearTimeout(timer);
      server.close();
      server.closeAllConnections();
      if (err) reject(err);
      else resolve(jwt);
    }
    // A newer sign-in, a switch or a sign-out: stop listening, so the old tab cannot finish.
    cancel = () => finish(new Error('Sign-in replaced'));
    server.on('error', (err) => finish(err));
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      console.log(`[access] opening browser sign-in for ${origin} (callback port ${port})`);
      shell.openExternal(`${origin}/auth/app-login?port=${port}&state=${state}`).catch((err) => console.error('[access] could not open the browser:', err.message));
    });
  });
  return { promise, cancel: () => cancel() };
}

/** Ends the sign-in under way, if any: its tab can no longer bring a login back. */
function dropSignIn() {
  if (!signingIn) return;
  signingIn.superseded = true;
  signingIn.cancel();
  signingIn = null;
}

function hook(origin) {
  const host = new URL(origin).host;
  if (hookedHost === host) return;
  hookedHost = host;
  session.defaultSession.webRequest.onBeforeSendHeaders({ urls: [`https://${host}/*`, `wss://${host}/*`] }, (details, callback) => {
    // The pattern matches any port: send the login only to the exact host it is for.
    if (token && tokenHost === host && new URL(details.url).host === host) details.requestHeaders['cf-access-token'] = token;
    callback({ requestHeaders: details.requestHeaders });
  });
}

/**
 * Makes sure requests to a remote conductor carry a valid Access login,
 * signing in through the browser when there is none (or it is about to
 * expire). False when sign-in failed or timed out; the app then waits a
 * little before asking again.
 */
async function ensureAccess(conductorUrl, home) {
  if (!isRemote(conductorUrl)) return true;
  crewHome = home;
  const origin = new URL(conductorUrl).origin;
  const host = new URL(origin).host;
  if (tokenHost !== host) {
    // Another server than before (switched on the Team screen): its login stays with it.
    token = null;
    tokenHost = host;
    declinedUntil = 0;
  }
  hook(origin);
  if (fresh(token)) return true;
  const stored = readStored(host);
  if (stored) {
    token = stored;
    return true;
  }
  if (Date.now() < declinedUntil) return false;
  if (signingIn?.host !== host) {
    dropSignIn();
    const entry = { host, ...signIn(origin), superseded: false };
    signingIn = entry;
    entry.promise.finally(() => signingIn === entry && (signingIn = null)).catch(() => {});
  }
  const entry = signingIn;
  try {
    const jwt = await entry.promise;
    // Another server, a newer sign-in or a sign-out came in meanwhile: this login is stale.
    if (tokenHost !== host || entry.superseded) return false;
    token = jwt;
    lastSignIn = { jwt, at: Date.now() };
    writeStored(host, jwt);
    return true;
  } catch (err) {
    console.error('[access] sign-in failed:', err.message);
    if (tokenHost === host && !entry.superseded) declinedUntil = Date.now() + 30_000;
    return false;
  }
}

/**
 * Forgets the login without ending the browser's Access session: the server
 * turned it away, so the next ensureAccess signs in again. A sign-in already
 * running is kept; a login it brought back in the last minute is too, so
 * requests that failed together do not each start a new one.
 */
function forgetAccess(conductorUrl, home) {
  if (!isRemote(conductorUrl) || signingIn?.host === new URL(conductorUrl).host) return;
  if (token && token === lastSignIn.jwt && Date.now() - lastSignIn.at < 60_000) return;
  crewHome = home;
  const host = new URL(conductorUrl).host;
  token = null;
  try {
    if (existsSync(storeFile())) {
      const all = JSON.parse(readFileSync(storeFile(), 'utf8'));
      delete all[host];
      writeFileSync(storeFile(), JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });
    }
  } catch {}
}

/** Who a login is for (the email in the Access JWT), or null. */
function loginEmail(jwt) {
  try {
    return String(JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8')).email ?? '').toLowerCase() || null;
  } catch {
    return null;
  }
}

/** The current Access login, for requests the main process makes itself. */
const accessToken = () => token;

/**
 * Signs out of a server: forgets the login here and ends the Access session in
 * the browser (Cloudflare's logout page), so the next sign-in asks who you are.
 */
async function signOut(conductorUrl, home) {
  if (!isRemote(conductorUrl)) return;
  crewHome = home;
  const origin = new URL(conductorUrl).origin;
  const host = new URL(origin).host;
  token = null;
  dropSignIn();
  try {
    if (existsSync(storeFile())) {
      const all = JSON.parse(readFileSync(storeFile(), 'utf8'));
      delete all[host];
      writeFileSync(storeFile(), JSON.stringify(all, null, 2) + '\n', { mode: 0o600 });
    }
  } catch {}
  await shell.openExternal(`${origin}/cdn-cgi/access/logout`).catch((err) => console.error('[access] could not open the browser:', err.message));
}

/**
 * Crew switched to another conductor (or this Mac): forget the current login
 * in memory (it stays saved for its own server) and end any sign-in under way.
 */
function resetAccess() {
  dropSignIn();
  token = null;
  tokenHost = null;
  declinedUntil = 0;
}

module.exports = { ensureAccess, accessToken, forgetAccess, loginEmail, resetAccess, signOut };
