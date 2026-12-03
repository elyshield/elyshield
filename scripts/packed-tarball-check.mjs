#!/usr/bin/env node
/**
 * Prove the packed tarball works once installed, not just in the source tree.
 *
 * `npm pack` + `npm i <tgz>` is the closest thing to `npx elyshield-mcp` without
 * publishing: it resolves dependencies from npm, runs the same bin, and is what
 * catches a bundle that still imports a workspace package. The earlier release
 * shipped with six tools whose schemas were invalid; nothing in the pack pipeline
 * would have noticed.
 */
import { spawnSync } from 'node:child_process';

const BIN = '/tmp/pkgtest/node_modules/elyshield-mcp/dist/server.js';

const send = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'packed', version: '1' } } },
  { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
].map((m) => JSON.stringify(m)).join('\n') + '\n';

const r = spawnSync('node', [BIN], { input: send, timeout: 120_000, encoding: 'utf8' });
const lines = (r.stdout || '').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });
const init = lines.find((l) => l?.id === 1);
const toolsMsg = lines.find((l) => l?.id === 2);

let fails = 0;
const check = (name, ok, detail = '') => {
  if (!ok) fails++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? '  — ' + detail : ''}`);
};

check('packed binary starts', Boolean(init?.result?.serverInfo), JSON.stringify(init?.result?.serverInfo));
check('reports version 0.2.0', init?.result?.serverInfo?.version === '0.2.0', init?.result?.serverInfo?.version);

const tools = toolsMsg?.result?.tools ?? [];
check('advertises 7 tools', tools.length === 7, `${tools.length}`);

const JSON_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);
const bad = [];
for (const t of tools) {
  if (!t.annotations) bad.push(`${t.name}: no annotations`);
  for (const [k, v] of Object.entries(t.inputSchema?.properties ?? {})) {
    if (v.type && !JSON_TYPES.has(v.type)) bad.push(`${t.name}.${k}: type ${v.type}`);
    if (v.def) bad.push(`${t.name}.${k}: zod def leaked`);
  }
}
check('every schema is valid JSON Schema', bad.length === 0, bad.slice(0, 4).join(' | '));

check('stderr is empty', !(r.stderr || '').trim(), (r.stderr || '').slice(0, 120));
check('exits cleanly', r.status === 0, `status ${r.status}`);

console.log(fails === 0 ? '\nPACKED: PASS ✓' : `\nPACKED: FAIL ✗ (${fails})`);
process.exit(fails === 0 ? 0 : 1);
