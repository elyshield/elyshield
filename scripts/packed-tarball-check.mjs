#!/usr/bin/env node
/**
 * Prove the packed tarball works once installed, not just in the source tree.
 *
 * `npm pack` + `npm i <tgz>` is the closest thing to `npx elyshield-mcp` without
 * publishing: it resolves dependencies from the registry, runs the shipped bin,
 * and catches a bundle that still imports a workspace package. The 0.1.4 release
 * shipped six tools whose schemas were invalid and nothing in the pipeline
 * noticed, because every check ran against the source tree.
 *
 * Self-contained on purpose: packs into a throwaway dir, installs there, removes
 * it afterwards. A check that depends on a directory someone else created passes
 * once and rots.
 */
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pkgDir = process.env.ELYSHIELD_MCP_DIR ?? path.join(here, '..', 'packages', 'mcp');
const EXPECTED_TOOLS = ['elyshield_encrypt_file', 'elyshield_decrypt_file', 'elyshield_send_message',
  'elyshield_decrypt_message', 'elyshield_public_key', 'elyshield_verify_seal', 'elyshield_sign_x402'];

let fails = 0;
const check = (name, ok, detail = '') => {
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

const stage = mkdtempSync(path.join(tmpdir(), 'elyshield-pack-'));
try {
  const packed = JSON.parse(execFileSync('npm', ['pack', '--json'], { cwd: pkgDir, encoding: 'utf8' }))[0];
  const tgz = path.join(pkgDir, packed.filename);
  check('packed a tarball', packed.entryCount > 0, `${packed.entryCount} files, ${(packed.size / 1024).toFixed(1)} kB`);

  const shipped = packed.files.map((f) => f.path).sort();
  check('ships only runtime files', shipped.every((f) => !f.startsWith('src/')), shipped.join(' '));

  execFileSync('npm', ['init', '-y'], { cwd: stage, stdio: 'ignore' });
  execFileSync('npm', ['install', tgz, '--no-audit', '--no-fund'], { cwd: stage, stdio: 'ignore' });
  check('tarball installs from a clean directory', readdirSync(path.join(stage, 'node_modules', 'elyshield-mcp')).length > 0);

  const bin = path.join(stage, 'node_modules', 'elyshield-mcp', 'dist', 'server.js');
  const req = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'packed', version: '1' } } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ].map((m) => JSON.stringify(m)).join('\n') + '\n';

  const r = spawnSync('node', [bin], { input: req, encoding: 'utf8', timeout: 120_000 });
  const lines = (r.stdout || '').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });
  const init = lines.find((l) => l?.id === 1)?.result?.serverInfo;
  const tools = lines.find((l) => l?.id === 2)?.result?.tools ?? [];

  check('installed binary answers initialize', Boolean(init), JSON.stringify(init));
  check('announces the tarball version', init?.version === packed.version, `${init?.version} vs ${packed.version}`);

  const names = tools.map((t) => t.name).sort();
  check('advertises every expected tool', names.join() === [...EXPECTED_TOOLS].sort().join(), `${names.length} tools`);

  const JSON_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);
  const bad = [];
  for (const t of tools) {
    if (!t.annotations) bad.push(`${t.name}: no annotations`);
    for (const [k, v] of Object.entries(t.inputSchema?.properties ?? {})) {
      if (v.type && !JSON_TYPES.has(v.type)) bad.push(`${t.name}.${k}: type ${v.type}`);
      if (v.def) bad.push(`${t.name}.${k}: zod def leaked`);
    }
  }
  check('every shipped schema is valid JSON Schema', bad.length === 0, bad.slice(0, 4).join(' | '));
  check('no stderr from the shipped binary', !(r.stderr || '').trim(), (r.stderr || '').slice(0, 120));
  check('exits cleanly on EOF', r.status === 0, `status ${r.status}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
  for (const f of readdirSync(pkgDir).filter((f) => f.startsWith('elyshield-mcp-') && f.endsWith('.tgz'))) {
    rmSync(path.join(pkgDir, f), { force: true });
  }
}

console.log(fails === 0 ? '\nPACKED: PASS ✓' : `\nPACKED: FAIL ✗ (${fails})`);
process.exit(fails === 0 ? 0 : 1);
