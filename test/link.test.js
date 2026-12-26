import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createConnection, createServer } from 'node:net';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { handshake, readLines } from '../src/link.js';
import { sandbox, until, alive } from './helpers.js';

test('readLines keeps UTF-8 split between chunks and stops at the size limit', () => {
  const stream = new PassThrough();
  const lines = [];
  let over = false;
  readLines(stream, (line) => lines.push(line), () => { over = true; }, () => 8);
  for (const byte of Buffer.from('ğ€\r\n\nab\n')) stream.write(Buffer.from([byte]));
  assert.deepEqual(lines, ['ğ€', 'ab']);
  stream.write('123456789');
  stream.write('\nx\n');
  assert.ok(over);
  assert.equal(lines.length, 2);
});

const addr = (name) => (process.platform === 'win32' ? `\\\\.\\pipe\\carpool-test-${process.pid}-${name}` : join(process.env.TMPDIR || '/tmp', `cp-${process.pid}-${name}`));

async function pair(t, hubSecret, clientSecret, tamper = () => {}) {
  const path = addr(`${hubSecret}${clientSecret}`);
  const results = [];
  const server = createServer((s) => {
    const result = handshake(s, hubSecret, path, 'hub');
    result.catch(() => {});
    results.push({ result });
  });
  await new Promise((done) => server.listen(path, done));
  t.after(() => server.close());
  const socket = createConnection(path);
  t.after(() => socket.destroy());
  tamper(socket);
  const client = handshake(socket, clientSecret, path, 'client');
  client.catch(() => {});
  await until(() => results.length === 1, 'connection');
  return [results[0].result, client, socket];
}

test('handshake: same key passes on both sides', async (t) => {
  const [hub, client] = await pair(t, 'k1', 'k1');
  await Promise.all([hub, client]);
});

test('handshake: a different key is refused by both sides', async (t) => {
  const [hub, client] = await pair(t, 'k2', 'k3');
  await assert.rejects(client, { code: 'EAUTH' });
  await assert.rejects(hub);
});

test('a pipe posing as the hub gets a nonce and nothing else', async (t) => {
  const box = sandbox(t);
  const { hubKey, address } = await import('../src/link.js');
  const first = box.client();
  await first.init();
  await box.info(first); // creates the key in the sandbox home
  first.close();
  await until(() => [...box.pids].every((p) => !alive(p)), 'hub gone');
  // Recreate the address the next shim will use, with the sandbox's home.
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  Object.assign(process.env, { HOME: box.dir, USERPROFILE: box.dir });
  assert.equal(homedir(), box.dir);
  const { loadKey } = await import('../src/link.js');
  const { realpathSync } = await import('node:fs');
  const { SERVER } = await import('./helpers.js');
  const cwd = realpathSync(box.dir);
  const path = address(loadKey(), hubKey({ command: process.execPath, args: [SERVER], cwd, env: [] }));
  if (process.platform !== 'win32') assert.equal(statSync(join(box.dir, '.mcp-carpool', 'key')).mode & 0o777, 0o600);
  Object.assign(process.env, saved);
  let got = '';
  const fake = createServer((s) => s.on('data', (d) => {
    got += d;
    s.write(`${JSON.stringify({ n: 'aa', mac: '0'.repeat(64) })}\n`);
  }).on('error', () => {}));
  await new Promise((done, reject) => fake.once('error', reject).listen(path, done));
  t.after(() => fake.close());
  const shim = box.client();
  shim.write({ id: 1, method: 'initialize', params: { secret: 'do-not-leak' } });
  await until(() => shim.code !== undefined, 'shim gives up');
  assert.notEqual(shim.code, 0);
  assert.equal(shim.stdout, '');
  assert.match(shim.stderr, /failed authentication/);
  assert.match(got, /^\{"n":"[0-9a-f]+"\}\n$/);
});

test('a line arriving in the same chunk as the last handshake step is not lost', async (t) => {
  const [hub, client] = await pair(t, 'k4', 'k4', (socket) => {
    const write = socket.write.bind(socket);
    socket.write = (data) => write(data.includes('"mac"') ? `${data}first message\n` : data);
  });
  const [{ onLine }] = await Promise.all([hub, client]);
  const got = [];
  await new Promise((done) => setTimeout(done, 100));
  onLine((line) => got.push(line));
  assert.deepEqual(got, ['first message']);
});
