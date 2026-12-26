import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer, victims, which } from '../src/proc.js';

// rows are [pid, parent pid, creation time]
const pids = (map) => [...map.keys()].sort((a, b) => a - b);

test('a dead root whose PID was reused does not expose the new owner\'s children', () => {
  const table = [
    [100, 1, 900], // new owner of the root's PID, born after the root exited
    [200, 100, 950], // its child
    [201, 200, 960],
    [300, 100, 500], // our orphan, born while the root was alive
    [301, 300, 990], // its child, born after the root exited: still ours
  ];
  assert.deepEqual(pids(victims(table, 100, 400, 800)), [300, 301]);
});

test('children of an earlier owner of the PID, or older than their parent, are left alone', () => {
  const table = [[300, 100, 399], [301, 100, 500], [302, 301, 450], [process.pid, 100, 500]];
  assert.deepEqual(pids(victims(table, 100, 400, Infinity)), [301]);
});

test('an earlier sighting counts only while PID and creation time still match', () => {
  const table = [[300, 7, 500], [301, 7, 999]];
  assert.deepEqual(pids(victims(table, 100, 400, 800, new Map([[300, 500], [301, 500], [302, 500]]))), [300]);
});

test('which: a dotted name without extension gets PATHEXT, a bare name never matches the extensionless script', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'carpool-which-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const file of ['server.v2.cmd', 'npx', 'npx.cmd', 'plain.cmd']) writeFileSync(join(dir, file), '');
  const env = { PATH: dir, PATHEXT: '.exe;.cmd' };
  assert.equal(which('server.v2', dir, env), join(dir, 'server.v2.cmd'));
  assert.equal(which('plain.cmd', dir, env), join(dir, 'plain.cmd'));
  assert.equal(which('npx', dir, env), join(dir, 'npx.cmd'));
  assert.equal(which('missing.v2', dir, env), null);
});

test('a .cmd server starts through the system cmd.exe even without ComSpec', { skip: process.platform !== 'win32' }, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'carpool-cmd-'));
  const safe = process.env.NoDefaultCurrentDirectoryInExePath; // some shells set it, hiding the problem
  delete process.env.NoDefaultCurrentDirectoryInExePath;
  t.after(() => { if (safe !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = safe; rmSync(dir, { recursive: true, force: true }); });
  copyFileSync(process.execPath, join(dir, 'cmd.exe')); // planted in the working directory
  mkdirSync(join(dir, 'bin'));
  writeFileSync(join(dir, 'bin', 'srv.cmd'), '@echo ran\r\n');
  const env = { SystemRoot: process.env.SystemRoot, PATH: join(dir, 'bin'), PATHEXT: '.CMD' };
  const child = startServer('srv', [], dir, env);
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  await new Promise((done) => child.on('close', done));
  assert.match(out, /ran/);
});
