import os from 'node:os';
import { VERSION } from './link.js';
import { locations, readConfig, parseEntries } from './clients.js';
import { identify, keepsState, carpoolRole, SAFE_NAME } from './servers.js';
import { listProcesses, group } from './processes.js';

const SHIM_BYTES = 20 * 1024 * 1024; // measured private memory of one shim, so savings are not overstated

// Package name -> config entry name, for matching processes (all) and suggesting a command (own).
// "on" leaves project files alone, so only the user's own files are suggested from.
function configuredServers(io) {
  const all = new Map();
  const own = new Map();
  for (const { file, format, project } of locations(io).sort((a, b) => a.project - b.project)) {
    let entries = [];
    try { entries = parseEntries(readConfig(file).text, format); } catch { continue; }
    for (const e of entries) {
      if (e.url || e.problem) continue;
      let argv = [e.command.value, ...(e.args?.items.map((i) => i.value) ?? [])];
      if (carpoolRole(argv) === 'shim') argv = argv.slice(argv.indexOf('--') + 1);
      const name = identify(argv);
      if (!name || all.has(name)) continue;
      all.set(name, e.name);
      if (!project) own.set(name, e.name);
    }
  }
  return { all, own };
}

export function report(processes, configured, now, platform, own = configured) {
  const { servers, shared } = group(processes, configured);
  const age = (r) => (r.started ? Math.max(0, Math.round((now - r.started) / 1000)) : null);
  const candidates = [];
  const rows = servers.map((r) => {
    const configName = configured.get(r.name) ?? configured.get(r.alias) ?? null;
    const status = keepsState(r.name, configName) ? 'keeps state' : 'not known to keep state';
    const saving = status !== 'keeps state' && r.copies > 1 ? Math.max(0, Math.round(r.memory - r.memory / r.copies - r.copies * SHIM_BYTES)) : 0;
    const target = own.get(r.name) ?? own.get(r.alias);
    if (saving > 0 && target && SAFE_NAME.test(target)) candidates.push({ target, saving });
    return { name: r.name, copies: r.copies, memoryBytes: r.memory, oldestSeconds: age(r), status, configName, estimatedSavingBytes: saving };
  }).sort((a, b) => b.memoryBytes - a.memoryBytes);
  const best = candidates.sort((a, b) => b.saving - a.saving)[0];
  return {
    memoryMeasure: platform === 'win32' ? 'private memory (PrivatePageCount)' : 'resident set size (RSS)',
    servers: rows,
    shared: shared.map((r) => ({ name: r.name, processes: r.copies, sessions: r.sessions, memoryBytes: r.memory, oldestSeconds: age(r) })),
    totalCopies: rows.reduce((n, r) => n + r.copies, 0),
    totalMemoryBytes: rows.reduce((n, r) => n + r.memoryBytes, 0),
    estimatedSavingBytes: rows.reduce((n, r) => n + r.estimatedSavingBytes, 0),
    suggestion: best ? `npx mcp-carpool@${VERSION} on ${best.target}` : null,
  };
}

const size = (b) => (b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GB` : `${Math.round(b / 1024 ** 2)} MB`);
const duration = (s) => {
  if (s === null) return '?';
  const [d, h, m] = [Math.floor(s / 86400), Math.floor(s / 3600) % 24, Math.floor(s / 60) % 60];
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${m}m`;
};
const table = (rows) => {
  const widths = rows[0].map((_, i) => Math.max(...rows.map((r) => String(r[i]).length)));
  return rows.map((r) => r.map((v, i) => String(v).padEnd(widths[i])).join('  ').trimEnd()).join('\n');
};

function render(data) {
  const out = [];
  if (!data.servers.length && !data.shared.length) return 'No MCP server processes found under any agent app.\n';
  if (data.servers.length) {
    out.push(table([['SERVER', 'COPIES', 'MEMORY', 'OLDEST', 'STATUS'],
      ...data.servers.map((r) => [r.name, r.copies, size(r.memoryBytes), duration(r.oldestSeconds), r.status])]));
    out.push(`\nTotal: ${data.totalCopies} copies, ${size(data.totalMemoryBytes)}`);
    out.push(`Possible saving (estimate): ${size(data.estimatedSavingBytes)}, if the servers not known to keep state are shared and their sessions use the same folder`);
  }
  if (data.shared.length) {
    out.push(`\nShared through mcp-carpool:\n${table([['SERVER', 'PROCESSES', 'SESSIONS', 'MEMORY', 'OLDEST'],
      ...data.shared.map((r) => [r.name, r.processes, r.sessions, size(r.memoryBytes), duration(r.oldestSeconds)])])}`);
  }
  out.push(`\nMemory is ${data.memoryMeasure}, child processes included.`);
  if (data.suggestion) out.push(`\nIf ${data.suggestion.split(' ').at(-1)} does not keep anything between calls, try: ${data.suggestion}`);
  else if (data.servers.length) out.push('\nNo server to suggest: none of those not known to keep state runs more than once and is listed in a user config file.');
  return `${out.join('\n')}\n`;
}

export async function scan(argv, io) {
  if (argv.some((a) => a !== '--json')) {
    io.stderr.write('usage: mcp-carpool [--json]\n');
    return 2;
  }
  const context = { homedir: io.homedir ?? os.homedir(), cwd: io.cwd ?? process.cwd(), env: io.env ?? process.env };
  const platform = io.platform ?? process.platform;
  let processes;
  try {
    processes = (io.listProcesses ?? listProcesses)(platform);
  } catch (error) {
    io.stderr.write(`Could not read the process list (${error.code ?? 'command failed'}).\n`);
    return 1;
  }
  const { all, own } = configuredServers(context);
  const data = report(processes, all, Date.now(), platform, own);
  io.stdout.write(argv.includes('--json') ? `${JSON.stringify(data, null, 2)}\n` : render(data));
  return 0;
}
