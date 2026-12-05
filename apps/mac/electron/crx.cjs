// Chrome extension packages (CRX3), as the Chrome Web Store serves them.
//
// A CRX3 file is "Cr24", the format version (3), the header's length, a protobuf header with the
// publisher's key and signature, and then a plain ZIP of the extension. `openCrx` checks the
// signature of the key whose ID is the extension's own, so a file that is not that extension, or
// was changed on the way, is refused, and returns the ZIP with that key (base64) for the
// manifest's "key": Electron derives the extension's ID from it, and 1Password's desktop app only
// talks to an extension with 1Password's own ID.
//
// Format: https://chromium.googlesource.com/chromium/src/+/main/components/crx_file/crx3.proto

const { createHash, verify } = require('node:crypto');

/** Reads protobuf fields (wire types 0 and 2 only, which is all CRX3 uses): [{ field, value }]. */
function fields(buf) {
  const out = [];
  let i = 0;
  const varint = () => {
    let n = 0;
    let shift = 0;
    for (;;) {
      if (i >= buf.length) throw new Error('truncated header');
      const b = buf[i++];
      n += (b & 0x7f) * 2 ** shift;
      if (!(b & 0x80)) return n;
      shift += 7;
      if (shift > 49) throw new Error('bad varint');
    }
  };
  while (i < buf.length) {
    const tag = varint();
    const field = Math.floor(tag / 8);
    const wire = tag % 8;
    if (wire === 0) out.push({ field, value: varint() });
    else if (wire === 2) {
      const len = varint();
      if (i + len > buf.length) throw new Error('truncated header');
      out.push({ field, value: buf.subarray(i, i + len) });
      i += len;
    } else throw new Error(`unexpected wire type ${wire}`);
  }
  return out;
}

/** Chrome's extension ID for a public key (DER): the first 16 bytes of its SHA-256, as letters a–p. */
function extensionId(publicKey) {
  const hex = createHash('sha256').update(publicKey).digest('hex').slice(0, 32);
  return [...hex].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('');
}

/**
 * Checks a CRX3 file against the extension it should be. Returns { zip, key } (the ZIP archive and
 * the extension's public key, base64), or throws.
 */
function openCrx(buf, expectedId) {
  if (buf.length < 12 || buf.subarray(0, 4).toString('latin1') !== 'Cr24') throw new Error('Not a Chrome extension package.');
  if (buf.readUInt32LE(4) !== 3) throw new Error(`Unsupported package version ${buf.readUInt32LE(4)}.`);
  const headerLen = buf.readUInt32LE(8);
  if (12 + headerLen > buf.length) throw new Error('The package is cut short.');
  const header = fields(buf.subarray(12, 12 + headerLen));
  const zip = buf.subarray(12 + headerLen);
  const signedData = header.find((f) => f.field === 10000)?.value;
  if (!Buffer.isBuffer(signedData)) throw new Error('The package is not signed.');
  const crxId = fields(signedData).find((f) => f.field === 1)?.value;
  // The signed header names the extension (its ID as 16 raw bytes); it must be the one asked for.
  if (!Buffer.isBuffer(crxId) || [...crxId.toString('hex')].map((c) => String.fromCharCode(97 + parseInt(c, 16))).join('') !== expectedId) {
    throw new Error('The package is a different extension.');
  }
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32LE(signedData.length);
  const signed = Buffer.concat([Buffer.from('CRX3 SignedData\x00', 'latin1'), prefix, signedData, zip]);
  // Proofs: 2 = RSA, 3 = ECDSA, each { 1: public key, 2: signature }. The Web Store adds its own;
  // the one that counts is the publisher's, whose key gives the extension's ID.
  for (const proof of header.filter((f) => f.field === 2 || f.field === 3)) {
    const parts = fields(proof.value);
    const publicKey = parts.find((p) => p.field === 1)?.value;
    const signature = parts.find((p) => p.field === 2)?.value;
    if (!Buffer.isBuffer(publicKey) || !Buffer.isBuffer(signature) || extensionId(publicKey) !== expectedId) continue;
    const ok = verify('sha256', signed, { key: publicKey, format: 'der', type: 'spki' }, signature);
    if (!ok) throw new Error('The package signature does not match.');
    return { zip, key: publicKey.toString('base64') };
  }
  throw new Error('The package is not signed by its publisher.');
}

module.exports = { openCrx, extensionId };
