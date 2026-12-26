import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { BIN, sandbox } from './helpers.js';

test('cli: help, version, scan, on/off and unknown commands', (t) => {
  const box = sandbox(t);
  delete box.env.CLAUDE_CONFIG_DIR;
  delete box.env.CODEX_HOME;
  const cli = (...args) => spawnSync(process.execPath, [BIN, ...args], { cwd: box.dir, env: box.env, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  const help = cli('--help');
  assert.equal(help.status, 0);
  for (const word of ['--json', ' on ', ' off ', ' run ', '--help', '--version']) assert.ok(help.stdout.includes(word), word);
  assert.match(cli('--version').stdout, /^\d+\.\d+\.\d+\n$/);
  for (const args of [[], ['--json']]) assert.equal(cli(...args).status, 0, String(args));
  assert.ok(Array.isArray(JSON.parse(cli('--json').stdout).servers));
  for (const command of ['on', 'off']) {
    assert.equal(cli(command).status, 2);
    assert.match(cli(command, 'nope').stderr, /No server named/);
  }
  const unknown = cli('nope');
  assert.deepEqual([unknown.status, unknown.stdout], [2, '']);
});
