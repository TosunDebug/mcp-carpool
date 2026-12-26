// Windows only: what stopTree does when the process list cannot be read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { processTable, startServer, stopTree } from '../src/proc.js';
import { listProcesses } from '../src/processes.js';
import { SERVER, alive, sandbox, until } from './helpers.js';

const skip = process.platform !== 'win32';

// The same shape npx has: cmd.exe -> node (server) -> grandchild.
async function tree(t, args) {
  const box = sandbox(t);
  copyFileSync(SERVER, join(box.dir, 'server.mjs'));
  writeFileSync(join(box.dir, 'srv.cmd'), `@"${process.execPath}" "%~dp0server.mjs"\r\n`);
  const started = Date.now();
  const child = startServer('.\\srv.cmd', [], box.dir, process.env);
  const replies = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const tool = async (name, params) => {
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: params } })}\n`);
    return JSON.parse(JSON.parse((await replies.next()).value).result.content[0].text);
  };
  const pids = [(await tool('info')).pid, await tool('grandchild', args)];
  pids.forEach((pid) => box.pids.add(pid));
  box.closers.push(() => [child.pid, ...pids].forEach((pid) => { try { process.kill(pid); } catch {} }));
  return { child, started, pids: [child.pid, ...pids] };
}

// The real list on the calls named in `good`, a failed read on every other one.
function reader(...good) {
  let call = 0;
  return () => (good.includes(++call) ? processTable() : Promise.resolve(null));
}

const gone = (pids) => until(() => !pids.some(alive), `still running: ${pids.filter(alive)}`, 10000);

test('no process list at all: the whole tree is still ended', { skip }, async (t) => {
  const { child, started, pids } = await tree(t);
  await stopTree(child, started, 500, reader());
  await gone(pids);
});

test('only the second list fails: the whole tree is still ended', { skip }, async (t) => {
  const { child, started, pids } = await tree(t);
  await stopTree(child, started, 500, reader(1));
  await gone(pids);
});

test('the root is gone and one list read fails: it is read again', { skip }, async (t) => {
  const { child, started, pids } = await tree(t);
  child.kill(); // cmd.exe only: the server and its child stay
  await until(() => child.signalCode !== null || child.exitCode !== null, 'root exit');
  await stopTree(child, started, 500, reader(2));
  await gone(pids);
});

test('the root is gone and no list can be read: it says so', { skip }, async (t) => {
  const { child, started } = await tree(t);
  child.kill();
  await until(() => child.exitCode !== null || child.signalCode !== null, 'root exit');
  await assert.rejects(stopTree(child, started, 500, reader()), /could not end every process of server \(pid \d+\)/);
});

// Codex passes no PSModulePath, and searching the default one took 18-30 s on a CI runner.
test('the process list uses the system modules only', { skip }, async (t) => {
  const box = sandbox(t);
  mkdirSync(join(box.dir, 'CimCmdlets'));
  writeFileSync(join(box.dir, 'CimCmdlets', 'CimCmdlets.psm1'), 'function Get-CimInstance {}\n');
  const old = process.env.PSModulePath;
  process.env.PSModulePath = box.dir;
  t.after(() => { if (old === undefined) delete process.env.PSModulePath; else process.env.PSModulePath = old; });
  assert.ok((await processTable())?.some(([pid]) => pid === process.pid), 'tree query');
  assert.ok(listProcesses('win32').some((p) => p.pid === process.pid), 'scan query');
});
