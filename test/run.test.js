import { test } from 'node:test';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { BIN, SERVER, sandbox, until } from './helpers.js';

const { version } = createRequire(import.meta.url)('../package.json');

const ready = async (box, ...args) => {
  const client = box.client(...args);
  await client.init();
  return client;
};

test('20 clients at once share one hub and one server; colliding ids stay apart', async (t) => {
  const box = sandbox(t);
  const clients = Array.from({ length: 20 }, () => box.client());
  await Promise.all(clients.map((c) => c.init())); // also the start-up race
  const infos = await Promise.all(clients.map((c) => box.info(c)));
  assert.equal(new Set(infos.map((i) => i.pid)).size, 1);
  assert.equal(new Set(infos.map((i) => i.hub)).size, 1);
  const replies = await Promise.all(clients.flatMap((c, i) => [7, '7'].map((id) => c.request('tools/call', { name: 'echo', arguments: { value: `${i}:${typeof id}` } }, id))));
  replies.forEach((reply, n) => assert.equal(reply.result.content[0].text, JSON.stringify(`${n >> 1}:${n % 2 ? 'string' : 'number'}`)));
});

test('progress and cancel reach the right client', async (t) => {
  const box = sandbox(t);
  const [a, b] = [await ready(box), await ready(box)];
  await box.info(a);
  await Promise.all([a.tool('progress', { tag: 'a' }, { progressToken: 'p' }), b.tool('progress', { tag: 'b' }, { progressToken: 'p' })]);
  for (const [client, tag] of [[a, 'a'], [b, 'b']]) {
    const got = client.messages.filter((m) => m.method === 'notifications/progress');
    assert.deepEqual(got.map((m) => [m.params.progressToken, m.params.message]), Array(3).fill(['p', tag]));
  }
  a.write({ id: 50, method: 'tools/call', params: { name: 'sleep', arguments: { ms: 60000 } } });
  await until(async () => (await a.tool('calls')).running.length === 1, 'running');
  a.write({ method: 'notifications/cancelled', params: { requestId: 50 } });
  await until(async () => (await b.tool('calls')).cancelled.length === 1, 'cancelled');
});

test('subscriptions: only subscribers hear updates, the server is unsubscribed with the last one', async (t) => {
  const box = sandbox(t);
  const [a, b, c] = [await ready(box), await ready(box), await ready(box)];
  await box.info(a);
  await a.request('resources/subscribe', { uri: 'file:///x' });
  await b.request('resources/subscribe', { uri: 'file:///x' });
  await c.tool('update', { uri: 'file:///x' });
  for (const client of [a, b]) await client.wait((m) => m.method === 'notifications/resources/updated', 'update');
  await c.tool('calls');
  assert.equal(c.messages.filter((m) => m.method).length, 0);
  a.close();
  b.close();
  await until(async () => (await c.tool('calls')).calls.includes('resources/unsubscribe'), 'unsubscribe');
});

test('server requests go to the session that is busy', async (t) => {
  const box = sandbox(t);
  const [a, b] = [await ready(box), await ready(box)];
  await box.info(a);
  const answer = b.tool('ask', { method: 'sampling/createMessage' });
  const request = await b.wait((m) => m.method === 'sampling/createMessage', 'server request');
  b.write({ id: request.id, result: { ok: true } });
  assert.deepEqual(await answer, { result: { ok: true } });
  assert.equal(a.messages.filter((m) => m.method).length, 0);
});

test('2026-07-28 clients: no initialize, subscriptions/listen keeps its own id', async (t) => {
  const box = sandbox(t, { FIXTURE_MODERN: '1' });
  const [a, b] = [box.client(), box.client()];
  const meta = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' };
  assert.ok((await a.request('server/discover', { _meta: meta })).result.supportedVersions);
  assert.equal((await box.info(a)).pid, (await box.info(b)).pid);
  for (const [client, uri] of [[a, 'u:a'], [b, 'u:b']]) client.write({ id: 'listen', method: 'subscriptions/listen', params: { _meta: meta, notifications: { resourceSubscriptions: [uri] } } });
  for (const client of [a, b]) await client.wait((m) => m.method === 'notifications/subscriptions/acknowledged', 'ack');
  await a.tool('update', { uri: 'u:b' }, meta);
  const note = await b.wait((m) => m.method === 'notifications/resources/updated', 'update');
  assert.equal(note.params._meta['io.modelcontextprotocol/subscriptionId'], 'listen');
  assert.ok(!a.messages.some((m) => m.method === 'notifications/resources/updated'));
});

test('dual-era client: refused discover, then initialize on the same server process', async (t) => {
  const box = sandbox(t);
  const a = box.client();
  assert.equal((await a.request('server/discover', { _meta: {} })).error.code, -32601);
  await a.init();
  const b = box.client();
  assert.equal((await b.request('server/discover', { _meta: {} })).error.code, -32601);
  await b.init();
  assert.equal((await box.info(a)).pid, (await box.info(b)).pid);
  assert.deepEqual((await a.tool('calls')).calls.filter((m) => m !== 'tools/call'), ['server/discover', 'initialize', 'notifications/initialized']);
});

test('what makes a separate server: args, folder, --env values; --any-folder ignores the folder', async (t) => {
  const box = sandbox(t);
  const other = join(box.dir, 'other');
  mkdirSync(other);
  const pid = async (args, options) => (await box.info(await ready(box, args, options))).pid;
  const base = await pid();
  assert.notEqual(await pid([], { cwd: other }), base);
  assert.notEqual(await pid([], { command: [process.execPath, SERVER, 'x'] }), base);
  const one = await pid(['--env', 'FIXTURE_VALUE'], { env: { FIXTURE_VALUE: '1' } });
  assert.notEqual(await pid(['--env', 'FIXTURE_VALUE'], { env: { FIXTURE_VALUE: '2' } }), one);
  assert.equal(await pid(['--env', 'FIXTURE_VALUE'], { env: { FIXTURE_VALUE: '1' } }), one);
  assert.equal(await pid(['--any-folder'], { cwd: other }), await pid(['--any-folder']));
});

test('large messages and UTF-8 cut across chunks survive both directions', async (t) => {
  const box = sandbox(t);
  const a = await ready(box);
  await box.info(a);
  const big = 'ğ€😀'.repeat(600000); // ~5 MB
  assert.equal(await a.tool('echo', { value: big }), big);
  const bytes = Buffer.from(`${JSON.stringify({ jsonrpc: '2.0', id: 'u', method: 'tools/call', params: { name: 'echo', arguments: { value: 'şğı€😀' } } })}\n`);
  for (const byte of bytes) {
    a.child.stdin.write(Buffer.from([byte]));
    await new Promise(setImmediate);
  }
  assert.equal((await a.wait((m) => m.id === 'u')).result.content[0].text, '"şğı€😀"');
});

test('echo | shim: answers to what was already sent arrive before exit', async (t) => {
  const box = sandbox(t);
  const input = [
    { id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {} } },
    { method: 'notifications/initialized' },
    { id: 2, method: 'tools/call', params: { name: 'info' } },
  ].map((m) => `${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`).join('');
  const piped = box.client();
  piped.child.stdin.end(input);
  await until(() => piped.code !== undefined, 'exit');
  assert.equal(piped.code, 0, piped.stderr);
  assert.deepEqual(piped.messages.map((m) => m.id), [1, 2]);
  const info = JSON.parse(piped.messages[1].result.content[0].text);
  box.pids.add(info.pid).add(info.hub);
});

test('command line: usage errors exit 2 and keep stdout clean', () => {
  for (const args of [['run'], ['run', 'node'], ['run', '--env', '--', 'node'], ['run', '--nope', '--', 'node'], ['constructor']]) {
    const out = spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', windowsHide: true });
    assert.equal(out.status, 2, args.join(' '));
    assert.equal(out.stdout, '');
    assert.match(out.stderr, args[0] === 'run' ? /Usage: mcp-carpool run/ : /mcp-carpool run /);
  }
  assert.equal(spawnSync(process.execPath, [BIN, '--version'], { encoding: 'utf8', windowsHide: true }).stdout, `${version}\n`);
});
