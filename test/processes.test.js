// The real process list of this machine, on every operating system.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { listProcesses } from '../src/processes.js';

function findsItself() {
  const before = Date.now() - process.uptime() * 1000;
  const me = listProcesses(process.platform).find((p) => p.pid === process.pid);
  assert.ok(me, 'own pid is listed');
  assert.equal(me.ppid, process.ppid);
  assert.ok(Math.abs(me.started - before) < 5000, `started ${me.started}, expected about ${before}`);
  assert.ok(me.memory > 0);
}

test('the real list has this process, its parent and its start time', findsItself);

test('a program planted in the working directory is not run instead of the system one', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'carpool-ps-'));
  const cwd = process.cwd();
  const path = process.env.PATH;
  // Some shells set this, which would hide the problem.
  const safe = process.env.NoDefaultCurrentDirectoryInExePath;
  delete process.env.NoDefaultCurrentDirectoryInExePath;
  t.after(() => { process.chdir(cwd); process.env.PATH = path; if (safe !== undefined) process.env.NoDefaultCurrentDirectoryInExePath = safe; rmSync(dir, { recursive: true, force: true }); });
  if (process.platform === 'win32') copyFileSync(process.execPath, join(dir, 'powershell.exe'));
  else {
    writeFileSync(join(dir, 'ps'), '#!/bin/sh\nexit 0\n');
    chmodSync(join(dir, 'ps'), 0o755);
    process.env.PATH = `${delimiter}${path}`; // an empty entry means the working directory
  }
  process.chdir(dir);
  findsItself();
});
