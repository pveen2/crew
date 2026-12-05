// Native messaging for extensions in the browser tab: how 1Password's extension talks to the
// 1Password app on this Mac (`chrome.runtime.connectNative('com.1password.1password')`).
//
// electron-chrome-extensions has its own, which replaces this one's handlers here. Its version
// reads each chunk of the host's output as one whole message and counts characters instead of
// bytes, so a long or non-ASCII message (a vault list) is cut or lost, takes any host name the
// extension gives as part of a file path, and leaves the host running when the extension goes.
//
// As in Chrome (https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging):
// - The host is found by name in the browsers' NativeMessagingHosts folders, and only runs when
//   its manifest lists the extension in `allowed_origins`.
// - It is started with the extension's origin as its argument and messages go both ways as JSON,
//   each after its length in bytes (32-bit, this Mac's byte order: little-endian). A message
//   from the host is at most 1 MB.
// - The host stops when the extension disconnects, or when the page or worker that connected goes.
//
// 1Password's helper also checks who started it (the code signature of this app): it answers an
// unsigned or unknown app with BrowserVerificationFailed, until the owner adds Crew in 1Password →
// Settings → Browser.

const { spawn } = require('node:child_process');
const { readFile, stat } = require('node:fs/promises');
const { homedir } = require('node:os');
const { isAbsolute, join } = require('node:path');

const MAX_FROM_HOST = 1024 * 1024;
/** Chrome's rule for host names: dot-separated lowercase words. Also keeps a name out of the path. */
const HOST_NAME = /^[a-z0-9_]+(\.[a-z0-9_]+)*$/;

/** Where Chromium browsers on macOS look for host manifests; apps like 1Password write one for each. */
function manifestDirs(userData) {
  const support = join(homedir(), 'Library', 'Application Support');
  return [
    join(userData, 'NativeMessagingHosts'),
    '/Library/Google/Chrome/NativeMessagingHosts',
    join(support, 'Google', 'Chrome', 'NativeMessagingHosts'),
    join(support, 'Chromium', 'NativeMessagingHosts'),
    join(support, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts'),
    join(support, 'Microsoft Edge', 'NativeMessagingHosts'),
    join(support, 'Arc', 'User Data', 'NativeMessagingHosts'),
  ];
}

/** The host's manifest, if one allows this extension; otherwise null. */
async function findHost(name, extensionId, userData) {
  if (typeof name !== 'string' || !HOST_NAME.test(name)) return null;
  const origin = `chrome-extension://${extensionId}/`;
  for (const dir of manifestDirs(userData)) {
    let config;
    try {
      config = JSON.parse(await readFile(join(dir, `${name}.json`), 'utf8'));
    } catch {
      continue;
    }
    if (!config || config.name !== name || config.type !== 'stdio' || typeof config.path !== 'string' || !isAbsolute(config.path)) continue;
    if (!Array.isArray(config.allowed_origins) || !config.allowed_origins.includes(origin)) continue;
    try {
      if (!(await stat(config.path)).isFile()) continue;
    } catch {
      continue;
    }
    return config;
  }
  return null;
}

/** Splits the host's output into messages; calls `onMessage` for each, `onError` once on bad output. */
function reader(onMessage, onError) {
  let buf = Buffer.alloc(0);
  return (chunk) => {
    buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
    while (buf.length >= 4) {
      const len = buf.readUInt32LE(0);
      if (len > MAX_FROM_HOST) return onError(new Error(`message of ${len} bytes is over the 1 MB limit`));
      if (buf.length < 4 + len) return;
      const body = buf.subarray(4, 4 + len);
      buf = buf.subarray(4 + len);
      let message;
      try {
        message = JSON.parse(body.toString('utf8'));
      } catch {
        return onError(new Error('message is not JSON'));
      }
      onMessage(message);
    }
  };
}

function frame(message) {
  const body = Buffer.from(JSON.stringify(message) ?? 'null', 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length);
  return Buffer.concat([head, body]);
}

/**
 * Starts a host for an extension. `onMessage` gets each message, `onClose` is called once when the
 * host is gone (or never started). Returns { send, close }; messages sent before it is running wait.
 */
function startHost({ name, extensionId, userData, onMessage, onClose, log }) {
  let child = null;
  let closed = false;
  const queue = [];
  const close = () => {
    if (closed) return;
    closed = true;
    queue.length = 0;
    if (child && child.exitCode === null) child.kill('SIGTERM');
    onClose();
  };
  void findHost(name, extensionId, userData).then(
    (config) => {
      if (closed) return;
      if (!config) {
        log(`no native messaging host "${name}" for ${extensionId}`);
        return close();
      }
      child = spawn(config.path, [`chrome-extension://${extensionId}/`], { stdio: ['pipe', 'pipe', 'pipe'], shell: false });
      child.stdout.on(
        'data',
        reader(
          (m) => !closed && onMessage(m),
          (err) => {
            log(`native messaging host "${name}": ${err.message}`);
            close();
          },
        ),
      );
      child.stderr.on('data', () => {}); // Chrome logs it; nothing reads it here.
      child.stdin.on('error', () => close());
      child.on('error', (err) => {
        log(`native messaging host "${name}": ${err.message}`);
        close();
      });
      child.on('exit', close);
      for (const m of queue.splice(0)) child.stdin.write(frame(m));
    },
    () => close(),
  );
  return {
    send(message) {
      if (closed) return;
      if (child) child.stdin.write(frame(message));
      else queue.push(message);
    },
    close,
  };
}

/**
 * Replaces electron-chrome-extensions' runtime.connectNative, disconnectNative and
 * sendNativeMessage with the ones here. Same channels as its preload uses:
 * `crx-native-msg-<id>` both ways, `crx-native-msg-<id>-disconnect` when the host is gone.
 */
function installNativeMessaging(extensions, { userData, log = (m) => console.error(`[crew] ${m}`) }) {
  const router = extensions?.ctx?.router;
  if (!router || typeof router.handle !== 'function') throw new Error('electron-chrome-extensions changed: no router to register native messaging on');
  /** connectionId → { host, extensionId } */
  const ports = new Map();

  /** Calls `cb` once when the page or service worker that connected goes away. */
  const whenGone = (sender, cb) => {
    if (typeof sender.once === 'function' && typeof sender.getType === 'function') {
      sender.once('destroyed', cb);
      return () => sender.off('destroyed', cb);
    }
    // A service worker: it stops when idle and starts again later as a new version of itself.
    const ses = extensions.ctx.session;
    const versionId = sender.versionId;
    const onStatus = ({ runningStatus, versionId: v }) => {
      if (v === versionId && (runningStatus === 'stopping' || runningStatus === 'stopped')) cb();
    };
    ses.serviceWorkers.on('running-status-changed', onStatus);
    return () => ses.serviceWorkers.off('running-status-changed', onStatus);
  };

  const connectNative = (event, connectionId, application) => {
    const { sender, extension } = event;
    if (typeof connectionId !== 'string' || !connectionId || ports.has(connectionId)) return;
    const channel = `crx-native-msg-${connectionId}`;
    const fromExtension = (_e, message) => port.host.send(message);
    const port = { extensionId: extension.id, host: null, forget: () => {} };
    // As in Chrome, an open port keeps the extension's service worker running: idle, it would be
    // stopped, and 1Password would lose its link to the app (and lock) every half minute.
    let task = null;
    try {
      task = typeof sender.startTask === 'function' ? sender.startTask() : null;
    } catch {}
    port.host = startHost({
      name: application,
      extensionId: extension.id,
      userData,
      log,
      onMessage: (message) => {
        if (!isGone(sender)) sender.send(channel, message);
      },
      onClose: () => {
        ports.delete(connectionId);
        port.forget();
        try {
          task?.end();
        } catch {}
        sender.ipc?.off(channel, fromExtension);
        if (!isGone(sender)) sender.send(`${channel}-disconnect`);
      },
    });
    sender.ipc.on(channel, fromExtension);
    port.forget = whenGone(sender, () => port.host.close());
    ports.set(connectionId, port);
  };

  const disconnectNative = (event, connectionId) => {
    const port = ports.get(connectionId);
    if (port && port.extensionId === event.extension.id) port.host.close();
  };

  const sendNativeMessage = (event, application, message) =>
    new Promise((resolve) => {
      let done = false;
      const finish = (answer) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        host.close();
        resolve(answer);
      };
      const host = startHost({ name: application, extensionId: event.extension.id, userData, log, onMessage: finish, onClose: () => finish(undefined) });
      const timer = setTimeout(() => finish(undefined), 60_000);
      host.send(message);
    });

  router.handle('runtime.connectNative', connectNative, { permission: 'nativeMessaging' });
  router.handle('runtime.disconnectNative', disconnectNative, { permission: 'nativeMessaging' });
  router.handle('runtime.sendNativeMessage', sendNativeMessage, { permission: 'nativeMessaging' });

  return {
    /** Stops every host (an extension removed, or the app quitting). */
    closeAll(extensionId) {
      for (const port of [...ports.values()]) if (!extensionId || port.extensionId === extensionId) port.host.close();
    },
  };
}

function isGone(sender) {
  try {
    return typeof sender.isDestroyed === 'function' ? sender.isDestroyed() : false;
  } catch {
    return true;
  }
}

module.exports = { installNativeMessaging, reader, frame, findHost, HOST_NAME };
