// Tests for the pieces of browser extensions that run without Electron: checking a Chrome Web
// Store package (crx.cjs) and native messaging's framing (native-messaging.cjs).
// Run: pnpm --filter @crew/mac test

const assert = require('node:assert/strict');
const { createHash, generateKeyPairSync, sign } = require('node:crypto');
const { test } = require('node:test');
const { extensionId, openCrx } = require('./crx.cjs');
const { HOST_NAME, frame, reader } = require('./native-messaging.cjs');

// ---- a CRX3 package, built the way the Web Store signs one ----

function varint(n) {
  const out = [];
  while (n > 0x7f) {
    out.push((n & 0x7f) | 0x80);
    n = Math.floor(n / 128);
  }
  out.push(n);
  return Buffer.from(out);
}
const field = (num, bytes) => Buffer.concat([varint(num * 8 + 2), varint(bytes.length), bytes]);

function makeCrx({ zip = Buffer.from('PK fake zip'), key = generateKeyPairSync('rsa', { modulusLength: 2048 }), idKey } = {}) {
  const publicKey = key.publicKey.export({ type: 'spki', format: 'der' });
  // The ID the package claims: its own key's, unless a test says otherwise.
  const idSource = idKey ? idKey.publicKey.export({ type: 'spki', format: 'der' }) : publicKey;
  const crxId = createHash('sha256').update(idSource).digest().subarray(0, 16);
  const signedData = field(1, crxId);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(signedData.length);
  const signature = sign('sha256', Buffer.concat([Buffer.from('CRX3 SignedData\x00', 'latin1'), len, signedData, zip]), key.privateKey);
  const header = Buffer.concat([field(2, Buffer.concat([field(1, publicKey), field(2, signature)])), field(10000, signedData)]);
  const head = Buffer.alloc(12);
  head.write('Cr24', 0, 'latin1');
  head.writeUInt32LE(3, 4);
  head.writeUInt32LE(header.length, 8);
  return { crx: Buffer.concat([head, header, zip]), id: extensionId(publicKey), publicKey, zip };
}

test('extensionId matches Chrome for 1Password\'s key', () => {
  // 1Password's public key, from its Chrome Web Store package; Chrome gives it this ID.
  const key = Buffer.from(
    'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAnHpaUll4uWujpAdbIXOQY2WE6hk8PllsYsnoUaj5qHXwv4IB6A9pONqGaTL2KL20u6E6XVhncY6Ae6SQSBQqiIkgjPsiG0NDNsDlju/kzBnfimKFC/bpzOrqFqbhswQHifnet5uHlpG97whTzLO3ka0M5aqB9V9mD/0qVXvNgAVVnSTULH254YqpeCcAhmsKiFZSL6OrOZmCp8kZ/OeOUK9iYWYylL7VcOXVrZf10EPrlaCNXzVk7K35dPuQ7svhA0Pgju3kngB4RLa5Iojhw3IT+B5+m8pisjOSd1oKMrRmhGs7rDhF5IEtAiVxqVp7uOOMPQj3vrbMDAzf7vqLtQIDAQAB',
    'base64',
  );
  assert.equal(extensionId(key), 'aeblfdkhhhdcdjpifhhbdiojplfjncoa');
});

test('openCrx returns the archive and key of a package signed by its publisher', () => {
  const { crx, id, publicKey, zip } = makeCrx();
  const opened = openCrx(crx, id);
  assert.deepEqual(opened.zip, zip);
  assert.equal(opened.key, publicKey.toString('base64'));
});

test('openCrx refuses a changed archive', () => {
  const { crx, id } = makeCrx();
  crx[crx.length - 1] ^= 1;
  assert.throws(() => openCrx(crx, id), /signature does not match/);
});

test('openCrx refuses another extension', () => {
  const { crx } = makeCrx();
  assert.throws(() => openCrx(crx, 'a'.repeat(32)), /different extension/);
});

test('openCrx refuses a package that claims an ID its key does not have', () => {
  // Signed with one key, claiming the ID of another (the one we asked for).
  const victim = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const { crx } = makeCrx({ idKey: victim });
  const wanted = extensionId(victim.publicKey.export({ type: 'spki', format: 'der' }));
  assert.throws(() => openCrx(crx, wanted), /not signed by its publisher/);
});

test('openCrx refuses what is not a CRX3', () => {
  assert.throws(() => openCrx(Buffer.from('PK\x03\x04 a zip'), 'a'.repeat(32)), /Not a Chrome extension/);
  const { crx, id } = makeCrx();
  crx.writeUInt32LE(2, 4);
  assert.throws(() => openCrx(crx, id), /Unsupported package version/);
  assert.throws(() => openCrx(makeCrx().crx.subarray(0, 40), id), /cut short/);
});

// ---- native messaging ----

test('reader joins messages split across chunks and splits ones that share a chunk', () => {
  const got = [];
  const read = reader((m) => got.push(m), (err) => assert.fail(err));
  const a = frame({ name: 'vault', items: ['é', '日本'] });
  const b = frame({ ok: true });
  const all = Buffer.concat([a, b]);
  // Byte by byte: lengths are bytes, not characters.
  for (let i = 0; i < all.length; i++) read(all.subarray(i, i + 1));
  read(Buffer.concat([b, b]));
  assert.deepEqual(got, [{ name: 'vault', items: ['é', '日本'] }, { ok: true }, { ok: true }, { ok: true }]);
});

test('reader stops at a message over 1 MB', () => {
  let error = null;
  const read = reader(() => assert.fail('no message expected'), (err) => (error = err));
  const head = Buffer.alloc(4);
  head.writeUInt32LE(1024 * 1024 + 1);
  read(head);
  assert.match(error.message, /over the 1 MB limit/);
});

test('frame writes the length in bytes', () => {
  const f = frame({ s: '€' });
  assert.equal(f.readUInt32LE(0), Buffer.byteLength('{"s":"€"}'));
});

test('host names are Chrome\'s: no paths', () => {
  assert.ok(HOST_NAME.test('com.1password.1password'));
  for (const bad of ['../evil', 'com/evil', 'Com.Upper', '', '.x', 'x.', 'a..b']) assert.ok(!HOST_NAME.test(bad), bad);
});
