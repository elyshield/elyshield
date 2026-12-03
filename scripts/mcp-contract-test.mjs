#!/usr/bin/env node
/**
 * Contract test for the MCP server's advertised tool list.
 *
 * `tools/list` is the only thing a client reads before deciding what to call, so a
 * malformed inputSchema is a total outage dressed up as a working server: the
 * Anthropic tool mapper and every ajv-based host reject the whole array, and the
 * user sees one tool (or none) while the code looks fine. This test exists
 * because that shipped: zod objects were spread raw into `properties`, producing
 * `{"type":"optional"}` for every optional field, and the publish check only
 * counted tools.
 *
 * No dependency on a schema library — the checks below are the parts of JSON
 * Schema that hosts actually enforce. Anything stricter belongs in a real
 * validator, but these catch the class of bug that broke the release.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const serverPath = process.env.ELYSHIELD_MCP_BIN ?? path.join(here, '..', 'packages', 'mcp', 'dist', 'server.js');

const results = [];
const check = (name, ok, detail = '') => {
  results.push({ name, ok });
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
      msg.error ? slot.reject(new Error(JSON.stringify(msg.error))) : slot.resolve(msg.result);
    }
  });
  const call = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    pending.set(id, { resolve, reject });
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => { if (pending.delete(id)) reject(new Error(`timeout: ${method}`)); }, 120_000);
  });
  return { call, kill: () => child.kill(), stderr: () => stderr };
}

const JSON_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);

/** Walk a schema and report anything a strict client would refuse. */
function inspectSchema(schema, where, problems) {
  if (schema === null || typeof schema !== 'object' || Array.isArray(schema)) {
    problems.push(`${where}: schema must be an object`);
    return;
  }
  if ('$schema' in schema) problems.push(`${where}: nested $schema must not be emitted`);
  if ('def' in schema) problems.push(`${where}: zod internal "def" leaked into the wire schema`);
  const t = schema.type;
  if (t !== undefined) {
    const list = Array.isArray(t) ? t : [t];
    for (const ty of list) if (!JSON_TYPES.has(ty)) problems.push(`${where}: invalid type "${ty}"`);
  }
  if (schema.properties !== undefined) {
    if (schema.properties === null || typeof schema.properties !== 'object' || Array.isArray(schema.properties)) {
      problems.push(`${where}.properties: must be an object`);
    } else {
      for (const [k, v] of Object.entries(schema.properties)) inspectSchema(v, `${where}.${k}`, problems);
    }
  }
  for (const key of ['items', 'additionalProperties']) {
    if (schema[key] && typeof schema[key] === 'object' && !Array.isArray(schema[key])) {
      inspectSchema(schema[key], `${where}.${key}`, problems);
    }
  }
  for (const key of ['anyOf', 'oneOf', 'allOf']) {
    if (Array.isArray(schema[key])) schema[key].forEach((s, i) => inspectSchema(s, `${where}.${key}[${i}]`, problems));
  }
}

const rpc = client();
try {
  const init = await rpc.call('initialize', {
    protocolVersion: '2024-11-05',
    capabilities: {},
    clientInfo: { name: 'contract-test', version: '1' },
  });
  check('initialize answers', Boolean(init?.serverInfo?.name), `${init?.serverInfo?.name} ${init?.serverInfo?.version}`);

  const { tools } = await rpc.call('tools/list', {});
  check('tools/list returns the seven tools', tools.length === 7, tools.map((t) => t.name).join(' '));

  const names = new Set();
  const problems = [];
  for (const tool of tools) {
    if (names.has(tool.name)) problems.push(`${tool.name}: duplicate tool name`);
    names.add(tool.name);
    if (!tool.description || tool.description.length < 40) problems.push(`${tool.name}: description too thin`);
    if (!tool.annotations) problems.push(`${tool.name}: missing annotations`);
    inspectSchema(tool.inputSchema, tool.name, problems);
    const required = tool.inputSchema.required ?? [];
    for (const r of required) {
      if (!tool.inputSchema.properties?.[r]) problems.push(`${tool.name}: required "${r}" is not in properties`);
    }
  }
  check('every inputSchema is valid JSON Schema', problems.length === 0, problems.slice(0, 6).join(' | '));

  const encrypt = tools.find((t) => t.name === 'elyshield_encrypt_file');
  const keyfileProp = encrypt?.inputSchema.properties.keyfile_json;
  check(
    'keyfile_json advertised as a plain string',
    keyfileProp?.type === 'string' && keyfileProp?.description?.length > 0,
    JSON.stringify(keyfileProp)?.slice(0, 90),
  );
  check(
    'no optional field carries a non-JSON type',
    tools.every((t) =>
      Object.values(t.inputSchema.properties ?? {}).every((p) => p.type === undefined || JSON_TYPES.has(p.type)),
    ),
  );

  // Argument validation must actually reject bad input rather than coercing it.
  const bad = await rpc
    .call('tools/call', { name: 'elyshield_encrypt_file', arguments: { data_base64: 123, filename: 'a.txt' } })
    .then(() => null, (e) => e.message);
  check('non-string data_base64 is rejected', Boolean(bad), (bad ?? 'accepted').slice(0, 80));

  const missing = await rpc
    .call('tools/call', { name: 'elyshield_encrypt_file', arguments: { filename: 'a.txt' } })
    .then(() => null, (e) => e.message);
  check('missing required field is rejected', Boolean(missing), (missing ?? 'accepted').slice(0, 80));

  /* ------------------------------------------------- docs drift */
  // /mcp renders a hand-written copy of this list. It has drifted before, and a
  // page that advertises the wrong inputs is worse than no page, so the copy is
  // read out of the source file and compared here rather than trusted.
  const pageSource = readFileSync(path.join(here, '..', 'src', 'app', 'mcp', 'mcp-client.tsx'), 'utf8');
  const pageNames = [...pageSource.matchAll(/^\s*name: '(elyshield_[a-z0-9_]+)',/gm)].map((m) => m[1]);
  const advertised = tools.map((t) => t.name);
  const pageMatchesServer =
    pageNames.length === advertised.length && pageNames.every((n, i) => n === advertised[i]);
  check(
    '/mcp lists the same tools, in the same order',
    pageMatchesServer,
    pageMatchesServer ? `${pageNames.length} entries` : `page: ${pageNames.join(',')} | server: ${advertised.join(',')}`,
  );

  const pageToolCount = /\[\s*'TOOLS',\s*'(\d+)'\s*\]/.exec(pageSource)?.[1];
  check('/mcp advertises the right tool count', Number(pageToolCount) === advertised.length, `page says ${pageToolCount}`);
} finally {
  rpc.kill();
}

const failed = results.filter((r) => !r.ok);
console.log(
  failed.length === 0
    ? `\nCONTRACT: PASS ✓ (${results.length}/${results.length})`
    : `\nCONTRACT: FAIL ✗ (${results.length - failed.length}/${results.length})`,
);
process.exit(failed.length === 0 ? 0 : 1);
