#!/usr/bin/env node
/**
 * Publish elyshield-mcp to npm.
 *
 * Runs the checks that matter before a release, because the failure modes here
 * are quiet: a tarball missing its bundle installs fine and then crashes on the
 * user's machine, and a stale dist publishes old code under a new version.
 *
 *   node scripts/publish-mcp.mjs           verify only, no publish
 *   node scripts/publish-mcp.mjs --publish actually publish
 *   node scripts/publish-mcp.mjs --publish --tag beta   publish under a tag
 *
 * What it will not do for you: `npm login`. Run that yourself first.
 */

import { execSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const root = process.cwd();
const pkgDir = join(root, 'packages/mcp');

const args = process.argv.slice(2);
const doPublish = args.includes('--publish');
const tagIndex = args.indexOf('--tag');
const tag = tagIndex >= 0 ? args[tagIndex + 1] : null;

const run = (cmd, opts = {}) =>
  execSync(cmd, { cwd: opts.cwd ?? root, stdio: opts.quiet ? 'pipe' : 'inherit', ...opts });

function ok(m) { console.log(`  ✓ ${m}`); }
function warn(m) { console.log(`  ⚠  ${m}`); }
function fail(m) { console.error(`\n  ✗ ${m}\n`); process.exit(1); }

console.log('\n=== 1. prerequisites ===');
try {
  const who = execSync('npm whoami', { stdio: 'pipe' }).toString().trim();
  ok(`logged in as ${who}`);
} catch {
  fail('not logged in to npm. Run `npm login` first, then re-run this.');
}

const pkg = JSON.parse(readFileSync(join(pkgDir, 'package.json'), 'utf8'));
ok(`package: ${pkg.name}@${pkg.version}`);
if (pkg.private === true) fail('package.json has "private": true — npm will refuse to publish.');

// The version must not already exist; npm rejects it and the error is unhelpful.
try {
  const existing = execSync(`npm view ${pkg.name}@${pkg.version} version`, { stdio: 'pipe' })
    .toString().trim();
  if (existing) fail(`${pkg.name}@${pkg.version} is already published. Bump the version.`);
} catch {
  ok('version is not yet published');
}

console.log('\n=== 2. no workspace references leak into the published package ===');
// A `file:` dependency cannot be resolved from the registry. If one survives,
// `npx` installs a package that crashes immediately.
const deps = { ...(pkg.dependencies ?? {}) };
const fileDeps = Object.entries(deps).filter(([, v]) => String(v).startsWith('file:'));
if (fileDeps.length) {
  fail(
    `unresolvable dependencies: ${fileDeps.map(([k]) => k).join(', ')}\n` +
    `    These are workspace links. Either bundle them (see tsup.config.ts\n` +
    `    noExternal) or publish them separately and pin a version.`,
  );
}
ok('no file: dependencies');

console.log('\n=== 3. build ===');
run('npm run mcp:build');
ok('core + mcp built');

const distFile = join(pkgDir, 'dist/server.js');
if (!existsSync(distFile)) fail('dist/server.js missing after build.');
const bundle = readFileSync(distFile, 'utf8');
ok(`dist/server.js present (${(bundle.length / 1024).toFixed(0)} kB)`);

console.log('\n=== 4. bundle is self-contained ===');
if (/from\s+["']@elyshield\/core["']/.test(bundle)) {
  fail(
    'the bundle still imports @elyshield/core, which is a workspace package and\n' +
    '    is not on npm. Set noExternal in tsup.config.ts so it is inlined.',
  );
}
ok('@elyshield/core inlined, not imported');
for (const b of ['crypto', 'zod', '@modelcontextprotocol/sdk']) {
  if (new RegExp(`from\\s+["']${b}`).test(bundle)) ok(`external kept: ${b}`);
}
if (!bundle.startsWith('#!/usr/bin/env node')) {
  fail('the shebang is missing, so `npx elyshield-mcp` will not execute.');
}
ok('shebang present');

console.log('\n=== 5. the built server actually runs ===');
try {
  const out = execSync(
    `printf '%s\\n' ` +
    `'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"v","version":"1"}}}' ` +
    `'{"jsonrpc":"2.0","method":"notifications/initialized"}' ` +
    `'{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' ` +
    `| timeout 20 node dist/server.js`,
    { cwd: pkgDir, shell: '/bin/bash', stdio: 'pipe' },
  ).toString();

  const lines = out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } });
  const init = lines.find((l) => l?.id === 1);
  const tools = lines.find((l) => l?.id === 2);
  if (!init) fail('the server did not answer initialize.');
  ok(`initialize ok — ${init.result.serverInfo.name} ${init.result.serverInfo.version}`);
  const list = tools?.result?.tools ?? [];
  if (list.length === 0) fail('tools/list returned nothing.');
  ok(`tools/list returned ${list.length} tools`);

  // A count alone let a broken release through: every inputSchema was invalid
  // JSON Schema and the only check was "more than zero tools". Validate the shape
  // a client actually parses, which is what scripts/mcp-contract-test.mjs does in
  // full — this is the cheap version of it, run at publish time.
  const JSON_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);
  const problems = [];
  for (const t of list) {
    if (!t.annotations) problems.push(`${t.name}: no annotations`);
    const walk = (s, where) => {
      if (!s || typeof s !== 'object') return;
      if ('def' in s) problems.push(`${where}: zod "def" leaked`);
      if (s.type && !JSON_TYPES.has(s.type)) problems.push(`${where}: type "${s.type}" is not JSON Schema`);
      for (const [k, v] of Object.entries(s.properties ?? {})) walk(v, `${where}.${k}`);
      for (const key of ['items', 'additionalProperties']) if (s[key] && typeof s[key] === 'object') walk(s[key], `${where}.${key}`);
      for (const key of ['anyOf', 'oneOf', 'allOf']) if (Array.isArray(s[key])) s[key].forEach((x, i) => walk(x, `${where}.${key}[${i}]`));
    };
    walk(t.inputSchema, t.name);
    if (!t.inputSchema || t.inputSchema.type !== 'object') problems.push(`${t.name}: inputSchema is not an object schema`);
  }
  if (problems.length) fail(`tool schemas are malformed:\n    ${problems.slice(0, 8).join('\n    ')}`);
  ok('every advertised inputSchema is valid JSON Schema');
} catch (e) {
  fail(`the built server did not run:\n${e.message}`);
}

console.log('\n=== 6. the packed tarball installs and runs ===');
// Publishing is irreversible for a version number, so the thing that gets
// uploaded is installed and exercised here rather than trusted from `dist`.
try {
  const tgz = execSync('npm pack --json', { cwd: pkgDir, stdio: 'pipe' }).toString();
  const file = JSON.parse(tgz)[0].filename;
  const stage = '/tmp/elyshield-pack-check';
  execSync(`rm -rf ${stage} && mkdir -p ${stage} && cd ${stage} && npm init -y >/dev/null 2>&1`, { shell: '/bin/bash', stdio: 'pipe' });
  execSync(`cd ${stage} && npm install ${join(pkgDir, file)} --no-audit --no-fund`, { shell: '/bin/bash', stdio: 'pipe' });
  const out = execSync(
    `printf '%s\\n' ` +
    `'{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"packed","version":"1"}}}' ` +
    `'{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}' ` +
    `| timeout 30 node ${stage}/node_modules/elyshield-mcp/dist/server.js`,
    { shell: '/bin/bash', stdio: 'pipe' },
  ).toString();
  const listed = out.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } })
    .find((l) => l?.id === 2)?.result?.tools ?? [];
  if (listed.length !== list.length) fail(`the packed tarball advertises ${listed.length} tools, the source build ${list.length}.`);
  ok(`packed tarball installs and advertises ${listed.length} tools`);
  execSync(`rm -f ${join(pkgDir, file)}`, { stdio: 'pipe' });
} catch (e) {
  fail(`the packed tarball did not run:\n${e.message}`);
}

console.log('\n=== 7. tarball contents ===');
const packOut = execSync('npm pack --dry-run --json', { cwd: pkgDir, stdio: 'pipe' }).toString();
const info = JSON.parse(packOut)[0];
const names = info.files.map((f) => f.path);
ok(`${info.entryCount} files, ${(info.size / 1024).toFixed(1)} kB packed`);
names.forEach((n) => console.log(`      ${n}`));

for (const required of ['dist/server.js', 'package.json', 'README.md', 'LICENSE']) {
  if (!names.includes(required)) warn(`missing from the tarball: ${required}`);
}
if (names.some((n) => n.startsWith('src/'))) warn('source files are being shipped — check the files field.');

if (!doPublish) {
  console.log('\n  All checks passed. Nothing was published.\n');
  console.log(`  To publish:\n    node scripts/publish-mcp.mjs --publish${tag ? ` --tag ${tag}` : ''}\n`);
  process.exit(0);
}

console.log('\n=== 8. publish ===');
const tagArg = tag ? ` --tag ${tag}` : '';
run(`npm publish --access public${tagArg}`, { cwd: pkgDir });

console.log('\n  Published. Verify with:\n');
console.log(`    npm view ${pkg.name} version`);
console.log(`    npx -y ${pkg.name}\n`);
