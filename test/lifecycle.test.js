import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { alive, sandbox, sleep, until } from './helpers.js';

const ready = async (box, ...args) => {
  const client = box.client(...args);
  await client.init();
  return client;
};

test('a crashing server ends every shim non-zero with its stderr; the next one starts fresh', async (t) => {
  const box = sandbox(t);
  const [a, b] = [await ready(box), await ready(box)];
  const before = await box.info(a);
  a.write({ id: 9, method: 'tools/call', params: { name: 'crash' } });
  await until(() => a.code !== undefined && b.code !== undefined, 'shims exit');
  assert.deepEqual([a.code, b.code], [3, 3]);
  assert.match(a.stderr + b.stderr, /fixture: boom/);
  assert.notEqual((await box.info(await ready(box))).pid, before.pid);
});

test('a command that cannot start is reported on stderr, stdout stays empty', async (t) => {
  const box = sandbox(t);
  const gone = box.client([], { command: ['carpool-no-such-command'] });
  gone.write({ id: 1, method: 'initialize', params: {} });
  const dies = box.client([], { env: { FIXTURE_DIE: '1' } });
  dies.write({ id: 1, method: 'initialize', params: {} });
  await until(() => gone.code !== undefined && dies.code !== undefined, 'exit');
  assert.match(gone.stderr, /command not found: carpool-no-such-command/);
  assert.match(dies.stderr, /fixture: cannot start/);
  assert.equal(gone.code, 127);
  assert.equal(dies.code, 7);
  assert.equal(gone.stdout + dies.stdout, '');
});

test('killing the first shim with its whole tree leaves the hub and the others running', async (t) => {
  const box = sandbox(t);
  const a = await ready(box, [], { detached: process.platform !== 'win32' });
  const first = await box.info(a);
  const b = await ready(box);
  if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(a.child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
  else process.kill(-a.child.pid, 'SIGKILL');
  await until(() => a.code !== undefined, 'killed');
  await sleep(1000); // longer than the idle time: a client is still connected
  assert.deepEqual(await box.info(b), first);
});

test('a disconnecting client has its running request cancelled', async (t) => {
  const box = sandbox(t);
  const [a, b] = [await ready(box), await ready(box)];
  await box.info(a);
  a.write({ id: 1, method: 'tools/call', params: { name: 'sleep', arguments: { ms: 60000 } } });
  await until(async () => (await b.tool('calls')).running.length === 1, 'running');
  a.child.kill();
  await until(async () => (await b.tool('calls')).cancelled.length === 1, 'cancelled');
});

test('idle: hub and the whole server tree exit, but not before the idle time', async (t) => {
  const box = sandbox(t, { MCP_CARPOOL_IDLE_MS: '2000' });
  const a = await ready(box);
  const { pid, hub } = await box.info(a);
  const grandchild = await a.tool('grandchild');
  box.pids.add(grandchild);
  a.close();
  await until(() => a.code !== undefined, 'shim exit');
  assert.equal(a.code, 0);
  assert.ok(alive(hub) && alive(pid), 'still up right after the last client left');
  await until(() => ![hub, pid, grandchild].some(alive), 'tree gone');
});


// Windows only: elsewhere a detached grandchild leaves the process group on purpose.
test('a crashed server\'s orphan is still ended', { skip: process.platform !== 'win32' }, async (t) => {
  const box = sandbox(t);
  const a = await ready(box);
  await box.info(a);
  const orphan = await a.tool('grandchild', { detached: true });
  box.pids.add(orphan);
  a.write({ id: 9, method: 'tools/call', params: { name: 'crash' } });
  await until(() => a.code !== undefined && !alive(orphan), 'orphan gone');
});

test('a server that stops reading its stdin is ended after the time limit, with the reason', async (t) => {
  const box = sandbox(t, { MCP_CARPOOL_STALL_MS: '1500' });
  const [a, b] = [await ready(box), await ready(box)];
  const { pid } = await box.info(a);
  await a.tool('deaf');
  a.write({ id: 'big', method: 'tools/call', params: { name: 'echo', arguments: { value: 'x'.repeat(4e6) } } });
  await until(() => a.code !== undefined && b.code !== undefined && !alive(pid), 'stuck server ended', 30000);
  assert.deepEqual([a.code, b.code], [1, 1]);
  assert.match(a.stderr, /mcp-carpool: server did not read its waiting input within 2 s, ending it/);
});

// The shim's own pause: a client that stops reading stdout.
const stalled = async (box) => {
  const a = await ready(box);
  const info = await box.info(a);
  a.child.stdout.pause();
  a.write({ id: 'big', method: 'tools/call', params: { name: 'echo', arguments: { value: 'x'.repeat(8e6) } } });
  await sleep(1000);
  return { a, info };
};

test('a shim blocked on stdout ends when the client goes away', async (t) => {
  const box = sandbox(t);
  const { a } = await stalled(box);
  a.child.stdin.destroy();
  a.child.stdout.destroy();
  await until(() => a.code !== undefined, 'shim exit', 30000);
});

test('a shim blocked on stdout notices a dead hub once the client reads again', async (t) => {
  const box = sandbox(t);
  const { a, info } = await stalled(box);
  process.kill(info.hub);
  a.child.stdout.resume();
  await until(() => a.code !== undefined, 'shim exit', 30000);
  assert.equal(a.code, 1);
  try { process.kill(info.pid); } catch {} // the killed hub could not end its server
});
