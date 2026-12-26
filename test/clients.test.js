import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { locations, parseEntries, wrap, unwrap } from '../src/clients.js';

const fixture = (f) => fs.readFileSync(new URL(`../fixtures/config/${f}`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const prefix = ['C:\\u\\.mcp-carpool\\0.1.0\\bin\\mcp-carpool.js', 'run', '--env', 'API_KEY', '--'];

for (const [format, file, names] of [
  ['json', 'claude.json', ['ctx', 'multi', 'noargs', 'emptyargs', 'browser']],
  ['toml', 'codex.toml', ['ctx', 'quoted name', 'noargs']],
]) {
  for (const eol of ['\n', '\r\n']) {
    test(`${format} ${JSON.stringify(eol)}: wrap then unwrap is byte identical`, () => {
      const text = fixture(file).replace(/\n/g, eol);
      for (const name of names) {
        const find = (t) => parseEntries(t, format).find((e) => e.name === name);
        const before = find(text);
        assert.equal(before.problem, null, name);
        const on = wrap(text, before, prefix, format);
        const e = find(on);
        assert.equal(e.command.value, 'node', name);
        assert.deepEqual(e.args.items.map((i) => i.value),
          [...prefix, before.command.value, ...(before.args?.items.map((i) => i.value) ?? [])]);
        assert.equal(unwrap(on, e, format), text, name);
      }
    });
  }
}

test('json: project scope, env names, url', () => {
  const all = parseEntries(fixture('claude.json'), 'json');
  assert.deepEqual(all.filter((e) => e.name === 'ctx').map((e) => e.scope), ['user', 'project C:/work/a']);
  assert.deepEqual(all[0].envNames, ['API_KEY', 'OTHER']);
  assert.equal(all.find((e) => e.name === 'remote').url, true);
});

test('json: unwrap still works after the host reformats the file', () => {
  const text = JSON.stringify(JSON.parse(fixture('claude.json')), null, 2);
  const find = (t) => parseEntries(t, 'json').find((e) => e.name === 'multi');
  const on = JSON.stringify(JSON.parse(wrap(text, find(text), prefix, 'json')), null, 2);
  assert.equal(unwrap(on, find(on), 'json'), text);
});

test('toml: env names, fake table inside a string, unsupported forms', () => {
  const all = parseEntries(fixture('codex.toml'), 'toml');
  const by = Object.fromEntries(all.map((e) => [e.name, e]));
  assert.equal(by.fake, undefined);
  assert.deepEqual(by.ctx.envNames, ['TOKEN', 'API_KEY']);
  assert.deepEqual(by['quoted name'].envNames, ['K']);
  assert.ok(by.inline.problem);
  assert.ok(by.table.problem);
  assert.equal(by.remote.url, true);
  for (const bad of ['mcp_servers.d.command = "x"\n', 'mcp_servers = { d = { command = "x" } }\n',
    '[mcp_servers.d]\ncommand = "x"\nargs = [1]\n', '[mcp_servers.d]\ncommand="a"\n[mcp_servers.d]\ncommand="b"\n']) {
    assert.ok(parseEntries(bad, 'toml')[0].problem, bad);
  }
});

test('unreadable syntax throws without echoing file content', () => {
  for (const [t, f] of [['{"a": SECRET}', 'json'], ['x = "SECRET\n', 'toml']]) {
    assert.throws(() => parseEntries(t, f), (e) => !e.message.includes('SECRET'));
  }
});

test('CLAUDE_CONFIG_DIR and CODEX_HOME move the user files', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carpool-loc-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const files = ['home/.claude.json', 'home/.codex/config.toml', 'claude/.claude.json', 'codex/config.toml'].map((f) => path.join(dir, f));
  for (const file of files) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '');
  }
  const found = (env) => locations({ homedir: path.join(dir, 'home'), cwd: dir, env }).map((l) => l.file);
  assert.deepEqual(found({}), files.slice(0, 2));
  assert.deepEqual(found({ CLAUDE_CONFIG_DIR: path.join(dir, 'claude'), CODEX_HOME: path.join(dir, 'codex') }), files.slice(2));
});

test('off still works after a formatter spreads the array and adds trailing commas and comments', () => {
  const spread = (items, note = '') => `[\n${items.map((v) => `  ${JSON.stringify(v)},${note}`).join('\n')}\n]`;
  const spaced = (items) => `[\n${items.map((v) => `  ${JSON.stringify(v)} # why, though\n  ,`).join('\n')}\n]`;
  for (const format of [spread, (items) => spread(items, ' # a, b'), spaced]) {
    for (const eol of ['\n', '\r\n']) {
      for (const original of [[], ['-y']]) {
        const before = `[mcp_servers.s]\ncommand = "npx"\nargs = ${JSON.stringify(original)}\n`.replace(/\n/g, eol);
        const reformatted = `[mcp_servers.s]\ncommand = "node"\nargs = ${format([...prefix, 'npx', ...original])}\n`.replace(/\n/g, eol);
        const off = unwrap(reformatted, parseEntries(reformatted, 'toml')[0], 'toml');
        const e = parseEntries(off, 'toml')[0];
        assert.deepEqual([e.command.value, ...e.args.items.map((i) => i.value)], ['npx', ...original], `${off}\nwas ${before}`);
      }
    }
  }
  // One item and a comma on one line, JSON with line breaks.
  const toml = `[mcp_servers.s]\ncommand = "node"\nargs = [${[...prefix, 'npx'].map((v) => JSON.stringify(v)).join(', ')}, ]\n`;
  assert.match(unwrap(toml, parseEntries(toml, 'toml')[0], 'toml'), /args = \[ *\]/);
  const json = JSON.stringify({ mcpServers: { s: { command: 'node', args: [...prefix, 'npx'] } } }, null, 2);
  assert.deepEqual(JSON.parse(unwrap(json, parseEntries(json, 'json')[0], 'json')).mcpServers.s, { command: 'npx', args: [] });
});

test('the home folder written in another letter case is one user file', { skip: process.platform !== 'win32' }, (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'carpool-case-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, '.cursor'));
  fs.writeFileSync(path.join(dir, '.cursor', 'mcp.json'), '{}');
  const found = locations({ homedir: dir, cwd: dir.toUpperCase(), env: {} });
  assert.deepEqual(found.map((l) => l.project), [false]);
});
