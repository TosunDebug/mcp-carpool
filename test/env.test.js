// Codex starts an MCP server with only these variables: openai/codex@f8cc658,
// codex-rs/rmcp-client/src/utils.rs and codex-rs/protocol/src/shell_environment.rs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { SERVER, alive, sandbox, until } from './helpers.js';

const WIN = process.platform === 'win32';
const ALLOWED = WIN
  ? ['PATH', 'PATHEXT', 'SHELL', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'USERNAME', 'USERDOMAIN', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
    'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'PROGRAMDATA', 'LOCALAPPDATA', 'APPDATA', 'TEMP', 'TMP', 'TMPDIR', 'POWERSHELL', 'PWSH']
  : ['HOME', 'LOGNAME', 'PATH', 'SHELL', 'USER', '__CF_USER_TEXT_ENCODING', 'LANG', 'LC_ALL', 'TERM', 'TMPDIR', 'TZ'];

test('shim, hub and server work with only the variables Codex passes on', async (t) => {
  const box = sandbox(t);
  for (const name of Object.keys(box.env)) {
    // The idle time is a test knob, not something a real session has.
    if (!ALLOWED.includes(WIN ? name.toUpperCase() : name) && name !== 'MCP_CARPOOL_IDLE_MS') delete box.env[name];
  }
  let command = [process.execPath, SERVER];
  if (WIN) { // also the PATH + PATHEXT + ComSpec route that npx takes
    copyFileSync(SERVER, join(box.dir, 'server.mjs'));
    writeFileSync(join(box.dir, 'fake-npx.cmd'), `@ECHO OFF\r\n"${process.execPath}" "%~dp0server.mjs" %*\r\n`);
    const path = Object.keys(box.env).find((k) => k.toUpperCase() === 'PATH');
    box.env[path] = `${box.dir}${delimiter}${box.env[path]}`;
    command = ['fake-npx'];
  }
  const [a, b] = [box.client([], { command }), box.client([], { command })];
  await Promise.all([a.init(), b.init()]);
  const info = await box.info(a);
  assert.equal((await box.info(b)).pid, info.pid);
  const grandchild = await a.tool('grandchild');
  box.pids.add(grandchild);
  a.close();
  b.close();
  await until(() => ![info.hub, info.pid, grandchild].some(alive), 'tree gone');
});
