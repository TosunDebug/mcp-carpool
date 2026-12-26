import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const BIN = fileURLToPath(new URL('../bin/mcp-carpool.js', import.meta.url));
export const SERVER = fileURLToPath(new URL('../fixtures/server.mjs', import.meta.url));
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

export async function until(check, what, ms = 60000) {
  const end = Date.now() + ms;
  while (!(await check())) {
    assert.ok(Date.now() < end, `timed out: ${what}`);
    await sleep(50);
  }
}

/** A private home folder, so every test has its own key, sockets and hubs. */
export function sandbox(t, extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'carpool-'));
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, MCP_CARPOOL_IDLE_MS: '400', ...extraEnv };
  const pids = new Set();
  const shims = [];
  const box = {
    dir, env, pids, shims,
    closers: [],
    client(args = [], { command = [process.execPath, SERVER], cwd = dir, env: more = {}, detached = false } = {}) {
      const client = rawClient(process.execPath, [BIN, 'run', ...args, '--', ...command], { cwd, env: { ...env, ...more }, detached });
      shims.push(client);
      return client;
    },
    /** pid and hub pid of the server behind a client, remembered for the leftover check. */
    async info(client) {
      const info = await client.tool('info');
      pids.add(info.pid).add(info.hub);
      return info;
    },
  };
  // Every test ends by proving that nothing it started is still running.
  t.after(async () => {
    for (const shim of shims) shim.close();
    for (const close of box.closers) await close();
    await until(() => shims.every((s) => s.code !== undefined) && [...pids].every((pid) => !alive(pid)), `leftover processes: ${[...pids].filter(alive)}`);
    // Windows refuses while a process still has the folder as its cwd, so this also catches leftovers.
    await until(() => { try { rmSync(dir, { recursive: true, force: true }); return true; } catch { return false; } }, `folder still in use: ${dir}`);
  });
  return box;
}

export function rawClient(file, args, options) {
  const child = spawn(file, args, { ...options, windowsHide: true, stdio: 'pipe' });
  const client = { child, messages: [], stderr: '', stdout: '', code: undefined };
  let rest = '';
  let next = 0;
  child.stdout.setEncoding('utf8').on('data', (text) => {
    client.stdout += text;
    const lines = (rest + text).split('\n');
    rest = lines.pop();
    for (const line of lines) client.messages.push(JSON.parse(line));
  });
  child.stderr.setEncoding('utf8').on('data', (text) => { client.stderr += text; });
  child.stdin.on('error', () => {});
  child.on('close', (code, signal) => { client.code = code ?? signal; });
  client.write = (msg) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
  client.wait = async (match, what = 'message') => {
    let found;
    await until(() => (found = client.messages.find(match)) || client.code !== undefined, what);
    assert.ok(found, `${what}: shim exited ${client.code}: ${client.stderr}`);
    return found;
  };
  client.request = (method, params, id = ++next) => {
    client.messages = client.messages.filter((m) => m.method !== undefined || m.id !== id);
    client.write({ id, method, params });
    return client.wait((m) => m.method === undefined && m.id === id, `${method} ${JSON.stringify(id)}`);
  };
  client.init = async (capabilities = {}) => {
    const reply = await client.request('initialize', { protocolVersion: '2025-11-25', capabilities, clientInfo: { name: 'test', version: '1' } });
    client.write({ method: 'notifications/initialized' });
    return reply;
  };
  client.tool = async (name, args, meta) => {
    const reply = await client.request('tools/call', { name, arguments: args, ...(meta && { _meta: meta }) });
    assert.ok(reply.result, JSON.stringify(reply));
    return JSON.parse(reply.result.content[0].text);
  };
  client.close = () => child.stdin.end();
  return client;
}

export const readText = (file) => readFileSync(file, 'utf8');
