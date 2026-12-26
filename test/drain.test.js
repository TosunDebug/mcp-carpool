// Backpressure must not pile up one listener per message.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readText, sandbox, sleep, until } from './helpers.js';

// Answers every request; 'flood' sends many lines in one write, 'stall' stops reading for a moment.
const SERVER = `
import { createInterface } from 'node:readline';
const line = (msg) => JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\\n';
const seen = [];
createInterface({ input: process.stdin }).on('line', (text) => {
  const { id, method, params } = JSON.parse(text);
  if (method === 'n/data') return seen.push(params.i);
  if (id === undefined) return;
  if (method === 'flood') process.stdout.write(Array.from({ length: 500 }, (_, i) => line({ method: 'n/data', params: { i, pad: 'x'.repeat(4096) } })).join(''));
  if (method === 'stall') { process.stdin.pause(); setTimeout(() => process.stdin.resume(), 500); }
  process.stdout.write(line({ id, result: method === 'seen' ? seen : {} }));
});
`;
// A stdout that reports "full" and drains later, as a late reader's does on Linux and macOS.
// Simulated because Windows writes to a stdout pipe synchronously and never reports it.
const SLOW_STDOUT = `data:text/javascript,${encodeURIComponent(`
if (process.argv[2] === 'run') {
  const write = process.stdout.write.bind(process.stdout);
  process.stdout.write = (text) => { write(text); setImmediate(() => process.stdout.emit('drain')); return false; };
}`)}`;
const all = Array.from({ length: 500 }, (_, i) => i);

async function setup(t, preload) {
  const box = sandbox(t);
  const server = join(box.dir, 'server.mjs');
  const warnings = join(box.dir, 'warnings.txt'); // the shim and the detached hub both write here
  writeFileSync(server, SERVER);
  box.env.NODE_OPTIONS = `${preload ? `--import=${preload} ` : ''}--redirect-warnings="${warnings.replaceAll('\\', '/')}"`;
  const client = box.client([], { command: [process.execPath, server] });
  await client.init();
  const check = () => assert.doesNotMatch(existsSync(warnings) ? readText(warnings) : '', /MaxListenersExceededWarning/);
  return { client, check };
}

test('a client that reads late gets every message in order, without listener warnings', async (t) => {
  const { client, check } = await setup(t, SLOW_STDOUT);
  client.child.stdout.pause();
  client.write({ id: 'f', method: 'flood' });
  await sleep(1000);
  client.child.stdout.resume();
  await client.wait((m) => m.id === 'f', 'flood');
  assert.deepEqual(client.messages.filter((m) => m.method === 'n/data').map((m) => m.params.i), all);
  check();
});

test('a server that reads late gets every message in order, without listener warnings', async (t) => {
  const { client, check } = await setup(t);
  client.write({ id: 's', method: 'stall' });
  await client.wait((m) => m.id === 's', 'stall');
  for (const i of all) client.write({ method: 'n/data', params: { i, pad: 'x'.repeat(4096) } });
  assert.deepEqual((await client.request('seen')).result, all);
  check();
});
