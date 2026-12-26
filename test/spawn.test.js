import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { SERVER, sandbox } from './helpers.js';

const ARGS = ['two words', 'a&echo>pwned', '%PATH%', '%', 'q"uote', 'a"&echo>pwned', '^caret^', '!bang!', '(x)|<y>', 'trail\\', 'back\\"slash', 'şğ€', ''];

test('arguments arrive unchanged', async (t) => {
  const box = sandbox(t);
  const a = box.client([], { command: [process.execPath, SERVER, ...ARGS] });
  await a.init();
  assert.deepEqual((await box.info(a)).argv, ARGS);
});

test('a .cmd launcher found on PATH gets the same arguments, nothing is injected', { skip: process.platform !== 'win32' }, async (t) => {
  const box = sandbox(t);
  const bin = join(box.dir, 'my tools & more');
  mkdirSync(bin);
  copyFileSync(SERVER, join(bin, 'server.mjs'));
  writeFileSync(join(bin, 'fake-npx.cmd'), `@ECHO OFF\r\n"${process.execPath}" "%~dp0server.mjs" %*\r\n`);
  const path = Object.keys(box.env).find((k) => k.toUpperCase() === 'PATH');
  const a = box.client([], { command: ['fake-npx', ...ARGS], env: { [path]: `${bin}${delimiter}${box.env[path]}` } });
  await a.init();
  assert.deepEqual((await box.info(a)).argv, ARGS);
  assert.ok(!existsSync(join(box.dir, 'pwned')));
});
