import { test } from 'node:test';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { on, off } from '../src/toggle.js';

const { version } = createRequire(import.meta.url)('../package.json');

const fixture = (f) => fs.readFileSync(new URL(`../fixtures/config/${f}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carpool-toggle-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const root = path.join(dir, 'tool');
  for (const [file, text] of [
    [path.join(root, 'package.json'), '{"version":"9.9.9","bin":{"mcp-carpool":"bin/mcp-carpool.js"}}'],
    [path.join(root, 'bin', 'mcp-carpool.js'), ''],
    [path.join(root, 'src', 'a.js'), ''],
    [path.join(root, 'src', 'cli.js'), ''],
    [path.join(home, '.claude.json'), '\uFEFF' + fixture('claude.json').replace(/\n/g, '\r\n')],
    [path.join(home, '.codex', 'config.toml'), fixture('codex.toml')],
  ]) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  }
  const out = [];
  const stream = { write: (s) => out.push(s) };
  const io = { stdout: stream, stderr: stream, env: {}, homedir: home, cwd: dir, platform: process.platform, root };
  const claude = path.join(home, '.claude.json');
  const codex = path.join(home, '.codex', 'config.toml');
  return { dir, home, io, claude, codex, read: (f) => fs.readFileSync(f), output: () => out.join(''), installed: path.join(home, '.mcp-carpool', '9.9.9') };
}

test('on then off restores every matching file byte for byte', async (t) => {
  const s = setup(t);
  const before = [s.read(s.claude), s.read(s.codex)];
  assert.equal(await on(['ctx'], s.io), 0);
  assert.ok(fs.existsSync(path.join(s.installed, 'bin', 'mcp-carpool.js')));
  assert.ok(fs.existsSync(path.join(s.installed, 'package.json')));
  const user = JSON.parse(s.read(s.claude).toString().slice(1)).mcpServers.ctx;
  assert.equal(user.command, 'node');
  assert.deepEqual(user.args, [path.join(s.installed, 'bin', 'mcp-carpool.js'), 'run', '--env', 'API_KEY', '--env', 'OTHER', '--', 'npx', '-y', '@upstash/context7-mcp']);
  assert.match(s.output(), /defined 3 times/);
  assert.match(s.output(), /started from now on/);
  assert.equal(await on(['ctx'], s.io), 0);
  assert.match(s.output(), /Already on/);
  assert.equal(await off(['ctx'], s.io), 0);
  assert.deepEqual([s.read(s.claude), s.read(s.codex)], before);
  assert.equal(await off(['ctx'], s.io), 0);
  assert.doesNotMatch(s.output(), /SECRET/);
  assert.deepEqual(fs.readdirSync(s.home).filter((f) => f.endsWith('.tmp')), []);
});

test('--client narrows, and a package name works as the server name', async (t) => {
  const s = setup(t);
  const before = s.read(s.claude);
  const codex = s.read(s.codex);
  assert.equal(await on(['@upstash/context7-mcp', '--client', 'codex'], s.io), 0);
  assert.equal(await off(['@upstash/context7-mcp', '--client', 'codex'], s.io), 0);
  assert.deepEqual(s.read(s.codex), codex);
  assert.equal(await on(['ctx', '--client', 'codex', '--any-folder'], s.io), 0);
  assert.match(s.read(s.codex).toString(), /"run", "--any-folder", "--env", "TOKEN", "--env", "API_KEY", "--", "npx",/);
  assert.deepEqual(s.read(s.claude), before);
});

test('--dry-run writes nothing', async (t) => {
  const s = setup(t);
  const before = s.read(s.claude);
  assert.equal(await on(['ctx', '--dry-run'], s.io), 0);
  assert.deepEqual(s.read(s.claude), before);
  assert.ok(!fs.existsSync(path.join(s.home, '.mcp-carpool')));
});

test('refuses stateful and remote servers; --force overrides stateful only', async (t) => {
  const s = setup(t);
  const before = s.read(s.claude);
  assert.equal(await on(['browser'], s.io), 1);
  assert.match(s.output(), /keeps state/);
  assert.equal(await on(['remote', '--force'], s.io), 1);
  assert.match(s.output(), /not started once per session/);
  assert.deepEqual(s.read(s.claude), before);
  assert.equal(await on(['browser', '--force'], s.io), 0);
});

test('unsupported TOML is left alone and the manual line holds no argument', async (t) => {
  const s = setup(t);
  const before = s.read(s.codex);
  assert.equal(await on(['table'], s.io), 1);
  assert.match(s.output(), /by hand[\s\S]*command = "node"/);
  assert.doesNotMatch(s.output(), /t-mcp|SECRET/);
  assert.deepEqual(s.read(s.codex), before);
});

test('a concurrent write is kept and the edit is redone on top of it', async (t) => {
  const s = setup(t);
  let writes = 0;
  s.io.beforeRename = (file) => {
    if (writes++ === 0) fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"numStartups": 12', '"numStartups": 13'));
  };
  assert.equal(await on(['multi'], s.io), 0);
  const json = JSON.parse(s.read(s.claude).toString().slice(1));
  assert.equal(json.numStartups, 13);
  assert.equal(json.mcpServers.multi.command, 'node');
});

test('a symlinked config stays a link', async (t) => {
  const s = setup(t);
  const target = path.join(s.dir, 'real.json');
  fs.renameSync(s.claude, target);
  try { fs.symlinkSync(target, s.claude, 'file'); } catch { return t.skip('no symlink permission'); }
  assert.equal(await on(['multi'], s.io), 0);
  assert.ok(fs.lstatSync(s.claude).isSymbolicLink());
  assert.match(fs.readFileSync(target, 'utf8'), /mcp-carpool/);
});

test('unknown name and bad usage', async (t) => {
  const s = setup(t);
  assert.equal(await on(['nope'], s.io), 1);
  assert.equal(await on([], s.io), 2);
  assert.equal(await off(['ctx', '--force'], s.io), 2);
});

test('--file, .mcp.json and .cursor/mcp.json: on then off is byte identical', async (t) => {
  const s = setup(t);
  const server = '{\n  "mcpServers": {\n    "p": { "command": "npx", "args": ["-y", "p-mcp"], "env": { "K": "SECRET" } }\n  }\n}\n';
  const files = [path.join(s.dir, '.mcp.json'), path.join(s.dir, '.cursor', 'mcp.json'), path.join(s.home, '.cursor', 'mcp.json')];
  fs.mkdirSync(path.join(s.dir, '.cursor'));
  fs.mkdirSync(path.join(s.home, '.cursor'));
  const texts = [server, server.replace(/\n/g, '\r\n'), server.trimEnd()];
  files.forEach((f, i) => fs.writeFileSync(f, texts[i]));
  const contents = () => files.map((f) => fs.readFileSync(f, 'utf8'));
  for (const [i, file] of files.entries()) {
    assert.equal(await on(['p', '--file', file], s.io), 0);
    contents().forEach((text, j) => (j === i ? assert.match(text, /mcp-carpool/) : assert.equal(text, texts[j])));
    assert.equal(await off(['p', '--file', file], s.io), 0);
    assert.deepEqual(contents(), texts);
  }
});

test('CODEX_HOME: on and off edit the file there', async (t) => {
  const s = setup(t);
  const moved = path.join(s.dir, 'cx', 'config.toml');
  fs.mkdirSync(path.dirname(moved));
  fs.renameSync(s.codex, moved);
  s.io.env = { CODEX_HOME: path.dirname(moved) };
  const before = s.read(moved);
  assert.equal(await on(['ctx', '--client', 'codex'], s.io), 0);
  assert.match(s.read(moved).toString(), /mcp-carpool/);
  assert.equal(await off(['ctx', '--client', 'codex'], s.io), 0);
  assert.deepEqual(s.read(moved), before);
});

const PROJECT = '{\n  "mcpServers": {\n    "p": { "command": "npx", "args": ["-y", "p-mcp"] },\n    "ctx": { "command": "npx", "args": ["-y", "@upstash/context7-mcp"] }\n  }\n}\n';

test('on changes a project file only when --file names it; off works without', async (t) => {
  const s = setup(t);
  const files = [path.join(s.dir, '.mcp.json'), path.join(s.dir, '.cursor', 'mcp.json')];
  fs.mkdirSync(path.join(s.dir, '.cursor'));
  for (const f of files) fs.writeFileSync(f, PROJECT);
  assert.equal(await on(['p'], s.io), 1);
  assert.match(s.output(), /shared with your team/);
  assert.ok(s.output().includes(`npx mcp-carpool@${version} on p --file .mcp.json\n`));
  assert.match(s.output(), /on p --file \.cursor\/mcp\.json\n/);
  assert.doesNotMatch(s.output(), /Turned on|Do not commit/);
  for (const f of files) assert.equal(fs.readFileSync(f, 'utf8'), PROJECT);
  assert.ok(!fs.existsSync(path.join(s.home, '.mcp-carpool')));

  // the same name in a user file is still handled
  assert.equal(await on(['ctx'], s.io), 0);
  assert.match(s.output(), /Turned on: ctx \[claude, user\]/);
  assert.match(s.output(), /Skipped: ctx \[claude, user\] in .*\.mcp\.json/);
  for (const f of files) assert.equal(fs.readFileSync(f, 'utf8'), PROJECT);

  assert.equal(await on(['p', '--file', '.mcp.json', '--dry-run'], s.io), 0);
  assert.doesNotMatch(s.output(), /Do not commit/);
  assert.equal(await on(['p', '--file', '.mcp.json'], s.io), 0);
  assert.match(s.output(), /Do not commit .*\.mcp\.json: it now contains a path that only works on this computer\./);
  assert.equal(await off(['p'], s.io), 0);
  assert.equal(fs.readFileSync(files[0], 'utf8'), PROJECT);
});

test('the manual instructions point at a shim that is really installed', async (t) => {
  const s = setup(t);
  const shim = path.join(s.installed, 'bin', 'mcp-carpool.js');
  assert.equal(await on(['table', '--dry-run'], s.io), 1);
  assert.ok(!fs.existsSync(shim));
  assert.equal(await on(['table'], s.io), 1);
  assert.ok(fs.existsSync(shim));
});

test('control characters in names, paths and scopes are not printed', async (t) => {
  const s = setup(t);
  const evil = 'x\u001b[2J\n\u009by';
  const server = { command: 'npx', args: ['-y', 'x-mcp'] };
  fs.writeFileSync(s.claude, JSON.stringify({ mcpServers: { [evil]: server, table: { command: 1 } }, projects: { [evil]: { mcpServers: { [evil]: server } } } }));
  assert.equal(await on(['nope'], s.io), 1);
  assert.equal(await on([evil], s.io), 0);
  assert.equal(await off([evil], s.io), 0);
  assert.doesNotMatch(s.output().replace(/\n/g, ''), /\p{Cc}/u);
  assert.doesNotMatch(s.output(), /^y/m);
});

test('an entry that vanishes before the write is not reported as turned on', async (t) => {
  const s = setup(t);
  s.io.beforeRename = () => fs.writeFileSync(s.codex, 'model = "x"\n');
  assert.equal(await on(['ctx'], s.io), 1);
  assert.doesNotMatch(s.output(), /Turned on: ctx \[codex/);
  assert.match(s.output(), /Not changed: ctx \[codex/);
  assert.match(s.output(), /Turned on: ctx \[claude/);
});

test('on --any-folder on a shared entry without it fails and writes nothing', async (t) => {
  const s = setup(t);
  assert.equal(await on(['multi'], s.io), 0);
  const before = s.read(s.claude);
  assert.equal(await on(['multi', '--any-folder'], s.io), 1);
  assert.match(s.output(), /Already on without --any-folder: multi \[claude, user\] in .*\. Run "off" first, then "on" with --any-folder\./);
  assert.deepEqual(s.read(s.claude), before);
});

test('an entry shared with --any-folder stays "Already on" and says so', async (t) => {
  const s = setup(t);
  assert.equal(await on(['multi', '--any-folder'], s.io), 0);
  assert.equal(await on(['multi', '--any-folder'], s.io), 0);
  assert.equal(await on(['multi'], s.io), 0);
  assert.equal(s.output().match(/^Already on: .*\(--any-folder\)$/gm)?.length, 2);
});

test('manual steps for an envFile entry name the env flags and keep --any-folder', async (t) => {
  const s = setup(t);
  fs.writeFileSync(path.join(s.dir, '.mcp.json'), '{"mcpServers":{"filed":{"command":"npx","args":["x"],"envFile":".env"}}}');
  assert.equal(await on(['filed', '--file', '.mcp.json', '--any-folder', '--dry-run'], s.io), 1);
  assert.match(s.output(), /"run", "--any-folder", "--", "<your current command>"/);
  assert.ok(s.output().includes('  Add "--env", "<NAME>" before "--" for every variable in the env file, or projects with different values will share one process.\n'));
});

test('--file matches a path written in another letter case', { skip: process.platform !== 'win32' }, async (t) => {
  const s = setup(t);
  assert.equal(await on(['multi', '--file', s.claude.toUpperCase()], s.io), 0);
});

test('on --env adds inherited isolation names in JSON and TOML and restores both exactly', async (t) => {
  const s = setup(t);
  const originals = [s.read(s.claude), s.read(s.codex)];
  s.io.env.REGION = 'value-must-stay-private';
  const args = ['ctx', '--env', 'REGION', '--env', 'OTHER', '--env', 'REGION'];
  assert.equal(await on([...args, '--dry-run'], s.io), 0, s.output());
  assert.deepEqual([s.read(s.claude), s.read(s.codex)], originals);
  assert.equal(fs.existsSync(s.installed), false);
  assert.equal(await on(args, s.io), 0);
  const user = JSON.parse(s.read(s.claude).toString().slice(1)).mcpServers.ctx;
  assert.deepEqual(user.args.slice(2, user.args.indexOf('--')), ['--env', 'API_KEY', '--env', 'OTHER', '--env', 'REGION']);
  assert.match(s.read(s.codex).toString(), /"--env", "TOKEN", "--env", "API_KEY", "--env", "REGION", "--env", "OTHER", "--"/);
  const after = [s.read(s.claude), s.read(s.codex)];
  assert.equal(await on(args, s.io), 0);
  assert.equal(await on(['ctx', '--env', 'NEW_SCOPE'], s.io), 1);
  assert.match(s.output(), /Already on without --env/);
  assert.deepEqual([s.read(s.claude), s.read(s.codex)], after);
  assert.doesNotMatch(s.output() + after.join(''), /value-must-stay-private/);
  assert.equal(await off(['ctx'], s.io), 0);
  assert.deepEqual([s.read(s.claude), s.read(s.codex)], originals);
});

test('invalid on --env names fail before installation without echoing assignments', async (t) => {
  const s = setup(t);
  const before = s.read(s.claude);
  for (const name of ['KEY=value-must-stay-private', '9A', 'two words', '', 'A\n', '--']) {
    assert.equal(await on(['ctx', '--env=' + name], s.io), 2);
  }
  assert.doesNotMatch(s.output(), /value-must-stay-private/);
  assert.deepEqual(s.read(s.claude), before);
  assert.equal(fs.existsSync(s.installed), false);
});

test('on --refresh updates only the installed path, preserves scopes, and off restores the original bytes', async (t) => {
  const s = setup(t);
  const originals = [s.read(s.claude), s.read(s.codex)];
  const args = ['ctx', '--refresh'];
  assert.equal(await on(args, s.io), 1);
  assert.deepEqual([s.read(s.claude), s.read(s.codex)], originals);
  assert.equal(await on(['ctx', '--any-folder', '--env', 'REGION'], s.io), 0);
  const before = [s.read(s.claude), s.read(s.codex)];
  const pkg = path.join(s.io.root, 'package.json');
  fs.writeFileSync(pkg, fs.readFileSync(pkg, 'utf8').replace('9.9.9', '10.0.0'));
  const dest = path.join(s.home, '.mcp-carpool', '10.0.0', 'bin', 'mcp-carpool.js');
  for (const option of ['--any-folder', '--force', '--env=REGION']) {
    assert.equal(await on([...args, option], s.io), 2);
  }
  assert.equal(await on([...args, '--dry-run'], s.io), 0);
  assert.deepEqual([s.read(s.claude), s.read(s.codex)], before);
  assert.equal(fs.existsSync(dest), false);
  assert.equal(await on(args, s.io), 0);
  assert.equal(fs.existsSync(dest), true);
  const after = before.map((b) => Buffer.from(b.toString().replaceAll('9.9.9', '10.0.0')));
  assert.deepEqual([s.read(s.claude), s.read(s.codex)], after);
  assert.equal(await on(args, s.io), 0);
  assert.deepEqual([s.read(s.claude), s.read(s.codex)], after);
  assert.equal(await off(['ctx'], s.io), 0);
  assert.deepEqual([s.read(s.claude), s.read(s.codex)], originals);
});

test('refresh repairs an incomplete installation of the same version without rewriting the config', async (t) => {
  const s = setup(t);
  assert.equal(await on(['ctx'], s.io), 0);
  const original = s.read(s.codex);
  const missing = path.join(s.installed, 'src', 'a.js');
  fs.unlinkSync(missing);
  assert.equal(await on(['ctx', '--refresh', '--dry-run'], s.io), 0);
  assert.equal(fs.existsSync(missing), false);
  assert.equal(await on(['ctx', '--refresh'], s.io), 0);
  assert.equal(fs.existsSync(missing), true);
  assert.deepEqual(s.read(s.codex), original);
});

test('status is read-only and distinguishes installed, older and missing shims', async t => {
  const { status } = await import('../src/toggle.js');
  const s = setup(t);
  const inspect = (extra = {}, code = 0) => {
    let json = '';
    const io = { ...s.io, ...extra, stdout: { write: line => { json += line; } } };
    assert.equal(status(['--client', 'claude', '--json'], io), code);
    assert.doesNotMatch(json, /SECRET-VALUE|API_KEY|\.claude\.json|context7|npx|home\\/);
    return JSON.parse(json).entries.filter(e => e.server === 'ctx');
  };
  const initial = s.read(s.claude);
  assert.ok(inspect().every(e => e.state === 'direct'));
  assert.deepEqual(s.read(s.claude), initial);
  assert.equal(fs.existsSync(s.installed), false);
  assert.equal(await on(['ctx'], s.io), 0);
  const wrapped = s.read(s.claude);
  const manifest = path.join(s.installed, 'package.json');
  const bytes = s.read(manifest);
  fs.unlinkSync(manifest);
  assert.ok(inspect({}, 1).every(e => e.state === 'missing'));
  assert.equal(fs.existsSync(manifest), false);
  fs.writeFileSync(manifest, bytes);
  const access = fs.accessSync;
  try {
    fs.accessSync = (file, mode) => {
      if (file === manifest && mode === fs.constants.R_OK) {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      }
      return access(file, mode);
    };
    assert.ok(inspect({}, 1).every(e => e.state === 'unreadable'));
  } finally {
    fs.accessSync = access;
  }
  const rows = inspect();
  assert.ok(rows.length > 0);
  assert.ok(rows.every(e => e.state === 'current'));
  assert.ok(inspect({ root: undefined }).every(e => e.state === 'other-version'));
  fs.unlinkSync(path.join(s.installed, 'bin', 'mcp-carpool.js'));
  assert.ok(inspect({}, 1).every(e => e.state === 'missing'));
  assert.deepEqual(s.read(s.claude), wrapped);
  assert.equal(fs.existsSync(path.join(s.installed, 'bin', 'mcp-carpool.js')), false);
});

test('status refuses ambiguous input and fails visibly on unreadable configurations', async t => {
  const { status } = await import('../src/toggle.js');
  const s = setup(t);
  assert.equal(status(['--client', 'anything'], s.io), 2);
  assert.equal(status(['--force'], s.io), 2);
  fs.writeFileSync(s.claude, '{invalid PRIVATE-CONTENT');
  let result = '';
  const code = status(['--client', 'claude', '--json'], { ...s.io, stdout: { write: x => { result += x; } } });
  assert.equal(code, 1);
  assert.doesNotMatch(result + s.output(), /PRIVATE-CONTENT/);
  assert.equal(JSON.parse(result).errors.length, 1);
});

test('status filters TOML and hides commands, URLs, paths and environment values', async t => {
  const { status } = await import('../src/toggle.js');
  const s = setup(t);
  let json = '';
  const before = s.read(s.codex);
  assert.equal(status(['--client', 'codex', '--json'], { ...s.io, stdout: { write: x => { json += x; } } }), 0);
  assert.doesNotMatch(json, /SECRET-VALUE|API_KEY|example.com|q-mcp|context7|npx|config.toml/);
  const { entries } = JSON.parse(json);
  assert.ok(entries.every(e => e.client === 'codex'));
  assert.ok(entries.some(e => e.server === 'remote' && e.state === 'remote'));
  assert.ok(entries.some(e => e.server === 'ctx' && e.state === 'direct'));
  assert.deepEqual(s.read(s.codex), before);
});
