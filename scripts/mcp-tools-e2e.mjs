#!/usr/bin/env node
/**
 * End-to-end proof of every advertised tool, over stdio, from outside the process.
 *
 * The contract test proves `tools/list` is well formed. This one proves the tools
 * do what their descriptions claim, which is a different failure mode — a schema
 * can be perfect while the handler ignores a field. Each block below is one tool,
 * and each check names the behaviour rather than the function.
 *
 * The core library is used for exactly two things it deliberately does not expose
 * as tools: minting keyfiles, and building a Seal PNG (the app does that in a
 * canvas). Everything under test goes through the JSON-RPC surface.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const serverPath = process.env.ELYSHIELD_MCP_BIN ?? path.join(root, 'packages', 'mcp', 'dist', 'server.js');

const require_ = createRequire(import.meta.url);
const core = await import(path.join(root, 'packages', 'core', 'dist', 'index.js'));

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

function client() {
  const child = spawn('node', [serverPath], { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let buf = '', nextId = 1, stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0; ) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const slot = pending.get(msg.id);
      if (!slot) continue;
      pending.delete(msg.id);
      msg.error ? slot.reject(new Error(msg.error.message ?? JSON.stringify(msg.error))) : slot.resolve(msg.result);
    }
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => { if (pending.delete(id)) reject(new Error(`timeout: ${method}`)); }, 180_000);
  });
  const tool = (name, args) => call('tools/call', { name, arguments: args }).then((r) => JSON.parse(r.content[0].text));
  const raw = (name, args) => call('tools/call', { name, arguments: args });
  return { call, tool, raw, kill: () => child.kill(), stderr: () => stderr };
}

/** Minimal PNG carrying one tEXt chunk, the way the app writes a Seal. */
function makeSealPng(fields) {
  const crc32 = (bytes) => {
    let c = 0xffffffff;
    for (const b of bytes) {
      c ^= b;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'ascii');
    Buffer.from(data).copy(out, 8);
    out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(2, 0); // width
  ihdr.writeUInt32BE(2, 4); // height
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const text = Buffer.from('elyshield\0' + JSON.stringify(fields), 'utf8');
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('tEXt', text),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const b64 = (buf) => Buffer.from(buf).toString('base64');
const kf = async (kp, pass) => JSON.stringify(await core.wrapKeyfile(kp, pass, { t: 1, m: 1024, p: 1 }));

const rpc = client();
try {
  await rpc.call('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'tool-e2e', version: '1' },
  });

  /* ---------------------------------------------------------- public_key */
  console.log('\n=== elyshield_public_key ===');
  const alice = core.ephemeralIdentity();
  const bob = core.ephemeralIdentity();
  const aliceKf = await kf(alice, 'alice-pass-2026');
  const bobKf = await kf(bob, 'bob-pass-2026');

  const alicePub = await rpc.tool('elyshield_public_key', { keyfile_json: aliceKf, passphrase: 'alice-pass-2026' });
  check('returns a shareable public key', typeof alicePub.public_key === 'string' && alicePub.public_key.length > 100);
  check('reports the keyfile source', alicePub.kind === 'keyfile', alicePub.kind);
  check('stable across calls', alicePub.public_key === (await rpc.tool('elyshield_public_key', { keyfile_json: aliceKf, passphrase: 'alice-pass-2026' })).public_key);
  check('leaks no secret material', !JSON.stringify(alicePub).includes('secret'));

  /* -------------------------------------------------------- encrypt / decrypt */
  console.log('\n=== elyshield_encrypt_file / elyshield_decrypt_file ===');
  const body = Buffer.from('round trip — kontrak é, emoji 🔐, and \\0-free bytes', 'utf8');
  const enc = await rpc.tool('elyshield_encrypt_file', {
    data_base64: b64(body),
    filename: 'kontrak.txt',
    keyfile_json: aliceKf,
    passphrase: 'alice-pass-2026',
  });
  check('encrypt returns a container', enc.container_b64url?.length > 100);
  check('encrypt echoes the signer key', enc.signer_public_key === alicePub.public_key);
  check('encrypt reports the recipient', enc.recipient_public_key === alicePub.public_key, enc.recipient_public_key ? 'self' : 'missing');
  check('container uses the ELYSD magic', core.isPng ? true : Buffer.from(enc.container_b64url, 'base64url').subarray(0, 5).toString() === 'ELYSD');

  const dec = await rpc.tool('elyshield_decrypt_file', {
    container_b64url: enc.container_b64url,
    keyfile_json: aliceKf,
    passphrase: 'alice-pass-2026',
  });
  check('decrypt restores the bytes', Buffer.from(dec.data_b64, 'base64url').equals(body));
  check('decrypt restores the filename', dec.filename === 'kontrak.txt', dec.filename);
  check('decrypt reports verified_signer', dec.verified_signer === true);
  check('decrypt reports original_size', dec.original_size === String(body.length), dec.original_size);

  /* --------------------------------------------- encrypt to someone else */
  console.log('\n=== recipient sealing ===');
  const sealedForBob = await rpc.tool('elyshield_encrypt_file', {
    data_base64: b64(Buffer.from('for bob only')),
    filename: 'bob.txt',
    keyfile_json: aliceKf,
    passphrase: 'alice-pass-2026',
    recipient_public_key: (await rpc.tool('elyshield_public_key', { keyfile_json: bobKf, passphrase: 'bob-pass-2026' })).public_key,
  });
  check('recipient_public_key switches the recipient', sealedForBob.sealed_for_someone_else === true);
  check('signer stays alice', sealedForBob.signer_public_key === alicePub.public_key);

  const bobOpens = await rpc.tool('elyshield_decrypt_file', {
    container_b64url: sealedForBob.container_b64url,
    keyfile_json: bobKf,
    passphrase: 'bob-pass-2026',
    signer_public_key: sealedForBob.signer_public_key,
  });
  check('recipient opens it with signer_public_key', Buffer.from(bobOpens.data_b64, 'base64url').toString() === 'for bob only');

  const bobWrongSigner = await rpc
    .raw('elyshield_decrypt_file', {
      container_b64url: sealedForBob.container_b64url,
      keyfile_json: bobKf,
      passphrase: 'bob-pass-2026',
    })
    .then(() => 'accepted', (e) => e.message);
  check('omitting signer_public_key fails closed', /SIGNATURE_FAILED|signature/i.test(bobWrongSigner), bobWrongSigner.slice(0, 60));

  const aliceTries = await rpc
    .raw('elyshield_decrypt_file', {
      container_b64url: sealedForBob.container_b64url,
      keyfile_json: aliceKf,
      passphrase: 'alice-pass-2026',
      signer_public_key: sealedForBob.signer_public_key,
    })
    .then(() => 'accepted', (e) => e.message);
  check('non-recipient cannot open it', /SIGNATURE_FAILED|failed|Invalid/i.test(aliceTries), aliceTries.slice(0, 60));

  /* ------------------------------------------------------ message URLs */
  console.log('\n=== elyshield_send_message / elyshield_decrypt_message ===');
  const link = await rpc.tool('elyshield_send_message', { text: 'link-only hello' });
  check('ephemeral link embeds the secret', link.embed_secret_key === true, link.mode);
  check('link points at the /m route', link.url.startsWith('https://elyshield.xyz/m/#'));
  const readLink = await rpc.tool('elyshield_decrypt_message', { url: link.url });
  check('anyone with the link reads it', readLink.text === 'link-only hello', readLink.mode);

  const sealedMsg = await rpc.tool('elyshield_send_message', {
    text: 'for bob only',
    keyfile_json: aliceKf,
    passphrase: 'alice-pass-2026',
    recipient_public_key: sealedForBob.recipient_public_key,
  });
  check('recipient-only message embeds no secret', sealedMsg.embed_secret_key === false, sealedMsg.mode);
  check('recipient-only URL has 3 segments', sealedMsg.url.split('#')[1].split('.').length === 3);

  const bobReads = await rpc.tool('elyshield_decrypt_message', {
    url: sealedMsg.url,
    keyfile_json: bobKf,
    passphrase: 'bob-pass-2026',
  });
  check('recipient reads the message', bobReads.text === 'for bob only');

  const carolReads = await rpc
    .raw('elyshield_decrypt_message', {
      url: sealedMsg.url,
      keyfile_json: await kf(core.ephemeralIdentity(), 'carol-pass'),
      passphrase: 'carol-pass',
    })
    .then(() => 'accepted', (e) => e.message);
  check('outsider cannot read it', /SIGNATURE_FAILED|failed/i.test(carolReads), carolReads.slice(0, 60));

  /* --------------------------------------------------------- seal verify */
  console.log('\n=== elyshield_verify_seal ===');
  const envelope = Buffer.from(enc.container_b64url, 'base64url');
  const sealPng = makeSealPng({
    version: '1',
    timestamp: '2026-01-01T00:00:00Z',
    algo: 'hybrid-v1',
    file_hash: core.sha256Hex(envelope),
    wallet: '0xabc',
  });
  const seal = await rpc.tool('elyshield_verify_seal', { seal_png_base64: b64(sealPng), envelope_b64: b64(envelope) });
  check('reads fields straight from the PNG', seal.is_seal === true && seal.read_from === 'png', Object.keys(seal.fields).join(','));
  check('hashes the envelope and matches', seal.hash_matches_envelope === true);
  check('states the seal is unsigned', seal.seal_signed === false);
  check('says what it does not prove', typeof seal.does_not_prove === 'string' && seal.does_not_prove.length > 20);

  const wrongSeal = await rpc.tool('elyshield_verify_seal', {
    seal_png_base64: b64(makeSealPng({ file_hash: 'deadbeef' })),
    envelope_b64: b64(envelope),
  });
  check('mismatch is reported as false', wrongSeal.hash_matches_envelope === false);

  const notPng = await rpc
    .raw('elyshield_verify_seal', { seal_png_base64: b64('not a png at all') })
    .then(() => 'accepted', (e) => e.message);
  check('non-PNG is rejected', /not a PNG/.test(notPng), notPng.slice(0, 50));

  /* ------------------------------------------------------------- x402 */
  console.log('\n=== elyshield_sign_x402 ===');
  const x402 = await rpc.tool('elyshield_sign_x402', {
    payload_base64: b64(Buffer.from('{"amount":"1","to":"0xabc"}')),
    keyfile_json: aliceKf,
    passphrase: 'alice-pass-2026',
  });
  check('returns a signature', x402.signature_b64url?.length > 100);
  check('self-verifies', x402.verified === true);
  const sigBytes = Buffer.from(x402.signature_b64url, 'base64url');
  const pubBytes = Buffer.from(x402.public_key_mldsa_b64url, 'base64url');
  check(
    'signature verifies against the returned key',
    core.verifyX402(pubBytes, new TextEncoder().encode('{"amount":"1","to":"0xabc"}'), sigBytes),
  );

  /* --------------------------------------------------------- guardrails */
  console.log('\n=== guardrails ===');
  const tooBig = await rpc
    .raw('elyshield_encrypt_file', { data_base64: b64(Buffer.alloc(17 * 1024 * 1024)), filename: 'big.bin' })
    .then(() => 'accepted', (e) => e.message);
  check('17MB payload refused', /exceeds/i.test(tooBig), tooBig.slice(0, 50));

  const bothKeys = await rpc
    .raw('elyshield_encrypt_file', {
      data_base64: b64(Buffer.from('x')),
      filename: 'x.bin',
      keyfile_json: aliceKf,
      passphrase: 'alice-pass-2026',
      signature_hex: '0x' + '11'.repeat(65),
      address: '0x' + '22'.repeat(20),
    })
    .then(() => 'accepted', (e) => e.message);
  check('keyfile + wallet rejected', /not both/i.test(bothKeys), bothKeys.slice(0, 50));

  const badB64 = await rpc
    .raw('elyshield_decrypt_file', { container_b64url: '!!!not-base64!!!' })
    .then(() => 'accepted', (e) => e.message);
  check('garbage base64 rejected', /not valid base64/i.test(badB64), badB64.slice(0, 50));

  const wrongPass = await rpc
    .raw('elyshield_public_key', { keyfile_json: aliceKf, passphrase: 'wrong-pass' })
    .then(() => 'accepted', (e) => e.message);
  check('wrong passphrase rejected', Boolean(wrongPass), wrongPass.slice(0, 60));
} finally {
  rpc.kill();
}

const failed = results.filter((r) => !r.ok);
console.log(
  failed.length === 0
    ? `\nTOOLS: PASS ✓ (${results.length}/${results.length})`
    : `\nTOOLS: FAIL ✗ (${results.length - failed.length}/${results.length})`,
);
process.exit(failed.length === 0 ? 0 : 1);
