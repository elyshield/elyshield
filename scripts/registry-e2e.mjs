#!/usr/bin/env node
/**
 * Acceptance test against the package npm actually serves.
 *
 * `npx -y elyshield-mcp@<ver>` is the exact path a user takes, so the code under
 * test is the code that was published — not the source tree, not a local build.
 * The core library is imported for one thing only (minting keyfiles, which the
 * server deliberately does not expose as a tool); every assertion goes through
 * the JSON-RPC surface.
 *
 * Run: node scripts/registry-e2e.mjs [version]
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const PKG = process.env.ELYSHIELD_MCP_PKG ?? `elyshield-mcp@${process.argv[2] ?? '0.2.0'}`;

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

const core = await import(path.join(root, 'packages', 'core', 'dist', 'index.js'));

function client(command, args) {
  const child = spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let buf = '', nextId = 1, stderr = '';
  child.stderr.on('data', (d) => { stderr += d; });
  child.stdin.on('error', () => {});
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
  return {
    call,
    tool: (name, a) => call('tools/call', { name, arguments: a }).then((r) => JSON.parse(r.content[0].text)),
    raw: (name, a) => call('tools/call', { name, arguments: a }),
    kill: () => child.kill(),
    stderr: () => stderr,
  };
}

const kf = async (kp, pass) => JSON.stringify(await core.wrapKeyfile(kp, pass, { t: 1, m: 1024, p: 1 }));

console.log(`Package under test: ${PKG}\n`);
const rpc = client('npx', ['--yes', PKG]);
try {
  const init = await rpc.call('initialize', {
    protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'registry-e2e', version: '1' },
  });
  const version = PKG.split('@').pop();
  check('installs and starts from the registry', Boolean(init?.serverInfo), init?.serverInfo?.name);
  check('reports the published version', init?.serverInfo?.version === version, init?.serverInfo?.version);

  const tools = (await rpc.call('tools/list', {})).tools;
  check('advertises 7 tools', tools.length === 7, tools.map((t) => t.name).join(' '));
  check('every tool has annotations', tools.every((t) => t.annotations));
  check(
    'no zod internals in any schema',
    !JSON.stringify(tools).includes('"def"'),
  );

  const alice = core.ephemeralIdentity();
  const bob = core.ephemeralIdentity();
  const aliceKf = await kf(alice, 'alice-reg-pass');
  const bobKf = await kf(bob, 'bob-reg-pass');

  const alicePub = (await rpc.tool('elyshield_public_key', { keyfile_json: aliceKf, passphrase: 'alice-reg-pass' })).public_key;
  const bobPub = (await rpc.tool('elyshield_public_key', { keyfile_json: bobKf, passphrase: 'bob-reg-pass' })).public_key;
  check('public_key tool returns shareable keys', alicePub.length > 100 && bobPub.length > 100 && alicePub !== bobPub);

  const body = Buffer.from('registry e2e — round trip ✓', 'utf8');
  const enc = await rpc.tool('elyshield_encrypt_file', {
    data_base64: body.toString('base64'), filename: 'registry.txt',
    keyfile_json: aliceKf, passphrase: 'alice-reg-pass',
  });
  const container = Buffer.from(enc.container_b64url, 'base64url');
  check('container has the ELYSD magic', container.subarray(0, 5).toString() === 'ELYSD');
  check('plaintext absent from container', !container.includes(body.subarray(0, 8)));

  const dec = await rpc.tool('elyshield_decrypt_file', {
    container_b64url: enc.container_b64url, keyfile_json: aliceKf, passphrase: 'alice-reg-pass',
  });
  check('decrypts byte-exact', Buffer.from(dec.data_b64, 'base64url').equals(body));
  check('recovers the filename', dec.filename === 'registry.txt', dec.filename);

  const forBob = await rpc.tool('elyshield_encrypt_file', {
    data_base64: Buffer.from('for bob').toString('base64'), filename: 'bob.txt',
    keyfile_json: aliceKf, passphrase: 'alice-reg-pass', recipient_public_key: bobPub,
  });
  check('recipient sealing is advertised', forBob.sealed_for_someone_else === true);
  const bobOk = await rpc.tool('elyshield_decrypt_file', {
    container_b64url: forBob.container_b64url, keyfile_json: bobKf, passphrase: 'bob-reg-pass',
    signer_public_key: forBob.signer_public_key,
  });
  check('recipient opens with signer_public_key', Buffer.from(bobOk.data_b64, 'base64url').toString() === 'for bob');

  const aliceFails = await rpc.raw('elyshield_decrypt_file', {
    container_b64url: forBob.container_b64url, keyfile_json: aliceKf, passphrase: 'alice-reg-pass',
    signer_public_key: forBob.signer_public_key,
  }).then(() => null, (e) => e.message);
  check('non-recipient is refused', Boolean(aliceFails), (aliceFails ?? 'accepted').slice(0, 50));

  const msg = await rpc.tool('elyshield_send_message', {
    text: 'registry message', keyfile_json: aliceKf, passphrase: 'alice-reg-pass', recipient_public_key: bobPub,
  });
  check('recipient-only message embeds no secret', msg.embed_secret_key === false, msg.mode);
  const bobReads = await rpc.tool('elyshield_decrypt_message', {
    url: msg.url, keyfile_json: bobKf, passphrase: 'bob-reg-pass',
  });
  check('recipient reads the message', bobReads.text === 'registry message');

  const x402 = await rpc.tool('elyshield_sign_x402', {
    payload_base64: Buffer.from('{"amount":"1"}').toString('base64'),
    keyfile_json: aliceKf, passphrase: 'alice-reg-pass',
  });
  check('sign_x402 self-verifies', x402.verified === true);

  const tooBig = await rpc.raw('elyshield_encrypt_file', {
    data_base64: Buffer.alloc(17 * 1024 * 1024, 1).toString('base64'), filename: 'big.bin',
  }).then(() => null, (e) => e.message);
  check('oversized payload is refused, not silently dropped', /exceeds/i.test(tooBig ?? ''), (tooBig ?? 'accepted').slice(0, 45));

  check('no stderr noise', !rpc.stderr().trim(), rpc.stderr().slice(0, 100));
} catch (e) {
  check('suite ran to completion', false, e.message);
} finally {
  rpc.kill();
}

const failed = results.filter((r) => !r.ok);
console.log(failed.length === 0
  ? `\nREGISTRY: PASS ✓ (${results.length}/${results.length})`
  : `\nREGISTRY: FAIL ✗ (${results.length - failed.length}/${results.length})`);
process.exit(failed.length === 0 ? 0 : 1);
