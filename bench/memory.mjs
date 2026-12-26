// Memory and start-up cost of N MCP clients on one stdio server, directly and through mcp-carpool.
//   node bench/memory.mjs [--clients 5] [--rounds 6] -- npx -y @modelcontextprotocol/server-everything
// Memory is the sum over every process each mode starts (shims and hub included):
// private memory on Windows, resident set size elsewhere. No dependencies.
import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { listProcesses } from '../src/processes.js';
import { startServer, stopTree } from '../src/proc.js';

const { values, positionals: [command, ...args] } = parseArgs({
  allowPositionals: true,
  options: { clients: { type: 'string', default: '5' }, rounds: { type: 'string', default: '6' } },
});
const clients = Number(values.clients);
const rounds = Number(values.rounds);
if (!command || !(clients >= 1) || !(rounds >= 1)) {
  console.error('usage: node bench/memory.mjs [--clients N] [--rounds N] -- <server command...>');
  process.exit(2);
}

// A private copy of the tool, so its hub is recognisable in the process table, and a private
// home for its key and sockets. Both modes get the same environment.
const work = mkdtempSync(join(tmpdir(), 'carpool-bench-'));
for (const part of ['package.json', 'bin', 'src']) cpSync(fileURLToPath(new URL(`../${part}`, import.meta.url)), join(work, part), { recursive: true });
const env = { ...process.env, HOME: work, USERPROFILE: work, MCP_CARPOOL_IDLE_MS: '1000' };
if (process.platform !== 'win32') env.npm_config_cache ??= join(homedir(), '.npm'); // keep the real npm cache

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// Starts one client and resolves once tools/list is answered.
async function open(mode, started) {
  const at = Date.now();
  const t0 = performance.now();
  const child = mode === 'direct'
    ? startServer(command, args, work, env)
    : spawn(process.execPath, [join(work, 'bin', 'mcp-carpool.js'), 'run', '--', command, ...args], { cwd: work, env, windowsHide: true });
  const client = { child, at };
  started.push(client);
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', (text) => { stderr = (stderr + text).slice(-2000); });
  child.stdin.on('error', () => {});
  const waiting = new Map();
  createInterface({ input: child.stdout }).on('line', (line) => {
    let message;
    try { message = JSON.parse(line); } catch { return; }
    if (message.method === undefined) waiting.get(message.id)?.(message);
  });
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  const request = (id, method, params) => new Promise((done, fail) => {
    const give = (why) => fail(new Error(`${mode}: ${method} ${why}: ${stderr}`));
    const timer = setTimeout(give, 180000, 'timed out');
    child.once('exit', (code) => give(`failed, exit ${code}`));
    waiting.set(id, (message) => { clearTimeout(timer); if (message.error) give(message.error.message); else done(); });
    send({ id, method, params });
  });
  await request(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'bench', version: '1' } });
  send({ method: 'notifications/initialized' });
  await request(2, 'tools/list', {});
  client.ms = performance.now() - t0;
  return client;
}

// Every process at or below the given ones.
function trees(table, roots) {
  const found = new Set(table.filter((p) => roots.includes(p.pid)));
  for (const parent of found) {
    for (const p of table) if (p.ppid === parent.pid && !(p.started < parent.started)) found.add(p);
  }
  return [...found];
}

async function measure(mode) {
  const started = [];
  let processes = [];
  try {
    await open(mode, started); // the cold start
    await Promise.all(Array.from({ length: clients - 1 }, () => open(mode, started)));
    await sleep(3000); // let start-up memory settle
    const table = listProcesses(process.platform);
    const hubs = mode === 'direct' ? [] : table.filter((p) => p.command.includes(work) && p.command.includes('__hub')).map((p) => p.pid);
    if (mode !== 'direct' && hubs.length !== 1) throw new Error(`expected one hub, saw ${hubs.length}`);
    processes = trees(table, [...started.map((c) => c.child.pid), ...hubs]);
    return {
      memory: processes.reduce((sum, p) => sum + p.memory, 0) / 1024 ** 2,
      count: processes.length,
      first: started[0].ms,
      later: started.slice(1).map((c) => c.ms),
    };
  } finally {
    // Only processes this run started are ever signalled.
    if (mode === 'direct') await Promise.all(started.map((c) => stopTree(c.child, c.at)));
    else for (const c of started) c.child.stdin.end();
    for (let i = 0; i < 300 && processes.some((p) => alive(p.pid)); i++) await sleep(100);
    const left = processes.filter((p) => alive(p.pid));
    if (left.length) console.error(`still running after ${mode}: ${left.map((p) => p.pid).join(' ')}`);
  }
}

const median = (list) => {
  const s = [...list].sort((a, b) => a - b);
  return (s[Math.floor((s.length - 1) / 2)] + s[Math.ceil((s.length - 1) / 2)]) / 2;
};
const spread = (list, unit) => (list.length ? `${Math.round(median(list))} ${unit} (${Math.round(Math.min(...list))}-${Math.round(Math.max(...list))})` : '-');

try {
  console.log(`node ${process.version}, ${process.platform}, clients=${clients}, rounds=${rounds}: ${[command, ...args].join(' ')}`);
  console.log(`memory: ${process.platform === 'win32' ? 'private memory (PrivatePageCount)' : 'resident set size (RSS)'}`);
  await measure('direct'); // not counted: fills package caches
  const results = { direct: [], carpool: [] };
  for (let round = 0; round < rounds; round++) {
    for (const mode of round % 2 ? ['carpool', 'direct'] : ['direct', 'carpool']) {
      const r = await measure(mode);
      results[mode].push(r);
      console.log(`round ${round + 1} ${mode}: ${Math.round(r.memory)} MB in ${r.count} processes, first ${Math.round(r.first)} ms${r.later.length ? `, later ${Math.round(median(r.later))} ms` : ''}`);
    }
  }
  console.log('\nmedian (min-max)');
  for (const [mode, list] of Object.entries(results)) {
    console.log(`${mode.padEnd(8)} memory ${spread(list.map((r) => r.memory), 'MB')}; processes ${median(list.map((r) => r.count))}; first client ${spread(list.map((r) => r.first), 'ms')}; later clients ${spread(list.flatMap((r) => r.later), 'ms')}`);
  }
  console.log(`difference carpool - direct: ${Math.round(median(results.carpool.map((r) => r.memory)) - median(results.direct.map((r) => r.memory)))} MB`);
} finally {
  try { rmSync(work, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 }); } catch { console.error(`could not remove ${work}`); }
}
