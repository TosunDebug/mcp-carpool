// Reads the process table (never signals anything) and groups MCP servers running under agent apps.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { POWERSHELL } from './proc.js';
import { identify, looksLikeMcp, carpoolRole, tokenize, baseName } from './servers.js';

const WINDOWS_QUERY = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,PrivatePageCount,@{n='Created';e={if($_.CreationDate){$_.CreationDate.ToUniversalTime().ToString('o')}}} | ConvertTo-Json -Compress";

export function parseWindows(json) {
  return [JSON.parse(json)].flat().map((p) => ({
    pid: p.ProcessId,
    ppid: p.ParentProcessId,
    name: p.Name ?? '',
    command: p.CommandLine ?? '',
    memory: Number(p.PrivatePageCount) || 0,
    started: Date.parse(p.Created) || null,
  }));
}

export function parsePs(text, now) {
  return text.split('\n').flatMap((line) => {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s+(.*)$/.exec(line);
    if (!m) return [];
    const [, pid, ppid, rss, d = 0, h = 0, min, s, command] = m;
    return [{
      pid: +pid, ppid: +ppid, name: baseName(command.split(' ')[0]), command,
      memory: rss * 1024, started: now - (((+d * 24 + +h) * 60 + +min) * 60 + +s) * 1000,
    }];
  });
}

// Never by bare name: an empty or relative PATH entry would run a "ps" from the working folder.
const ps = () => ['/bin', '/usr/bin', ...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute)]
  .map((dir) => join(dir, 'ps')).find((file) => existsSync(file)) ?? '/bin/ps';

export function listProcesses(platform) {
  const options = { encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'] };
  return platform === 'win32'
    ? parseWindows(execFileSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_QUERY], options))
    : parsePs(execFileSync(ps(), ['-A', '-ww', '-o', 'pid=,ppid=,rss=,etime=,args='], options), Date.now());
}

export function isAgent({ name, command }) {
  if (/^(claude|codex|cursor|code|code - insiders|windsurf|chatgpt|gemini)(\.exe)?$/i.test(name)) return true;
  if (/\/(Claude|Cursor|Visual Studio Code[^/]*|Windsurf|ChatGPT|Codex)\.app\//.test(command)) return true;
  return /^node(\.exe)?$/i.test(name) && /[\\/](@anthropic-ai[\\/]claude-code|@google[\\/]gemini-cli|@openai[\\/]codex)[\\/]|[\\/]bin[\\/](claude|codex|gemini)(\s|$)/.test(command);
}

// The two names npm bins are usually given: @scope/name as scope-name or name.
const isBinOf = (bin, pkg) => [pkg.slice(1).replace('/', '-'), pkg.split('/')[1]].includes(bin);

// configured: Map of package name to the config entry name that starts it.
export function group(processes, configured = new Map()) {
  const byPid = new Map(processes.map((p) => [p.pid, { ...p, argv: tokenize(p.command) }]));
  const all = [...byPid.values()];
  const children = new Map();
  for (const p of all) {
    const parent = byPid.get(p.ppid);
    // A parent younger than its child is a reused PID, not a parent.
    if (!parent || parent === p || (parent.started && p.started && parent.started > p.started)) continue;
    p.parent = parent;
    if (!children.has(parent.pid)) children.set(parent.pid, []);
    children.get(parent.pid).push(p);
  }
  for (const p of all) {
    p.agent = isAgent(p);
    p.role = p.agent ? null : carpoolRole(p.argv);
    const name = p.agent || p.role ? null : identify(p.argv);
    p.server = name && !/mcp-carpool/.test(name) && (configured.has(name) || looksLikeMcp(name, p.argv)) ? name : null;
  }
  const ancestors = (p) => {
    const list = [];
    for (let c = p.parent; c && c !== p && !list.includes(c); c = c.parent) list.push(c);
    return list;
  };
  const tree = (root) => {
    const seen = new Set([root]);
    for (const p of seen) for (const c of children.get(p.pid) ?? []) if (!c.agent && !c.role) seen.add(c);
    return [...seen];
  };

  // The topmost server process below the agent stands for the whole cmd -> npx -> node chain.
  const roots = new Set();
  for (const p of all) {
    if (!p.server) continue;
    let root = p;
    let underAgent = false;
    for (const c of ancestors(p)) {
      if (c.role) break;
      if (c.agent) { underAgent = true; break; }
      if (c.server) root = c;
    }
    if (underAgent) roots.add(root);
  }

  const rows = new Map();
  const add = (map, name, memory, started) => {
    const row = map.get(name) ?? { name, copies: 0, memory: 0, started: null };
    row.memory += memory;
    if (started && (!row.started || started < row.started)) row.started = started;
    map.set(name, row);
    return row;
  };
  const sum = (list) => list.reduce((total, p) => total + p.memory, 0);
  for (const root of roots) {
    const members = tree(root);
    // A bare `playwright-mcp` that runs the package @playwright/mcp underneath is that server.
    const pkg = members.find((p) => p.server?.startsWith('@') && isBinOf(root.server, p.server))?.server;
    const row = add(rows, pkg ?? root.server, sum(members), root.started);
    if (pkg) row.alias = root.server;
    row.copies++;
  }

  const shared = new Map();
  for (const p of all) {
    if (p.role === 'shim') {
      const name = identify(p.argv.slice(p.argv.indexOf('--') + 1)) ?? 'unknown';
      const row = add(shared, name, p.memory, p.started);
      row.sessions = (row.sessions ?? 0) + 1;
    } else if (p.role === 'hub') {
      const below = tree(p);
      // Windows gives a detached hub a console host child, which is not the server.
      const name = below.slice(1).filter((c) => !/^conhost/i.test(c.name)).map((c) => c.server ?? identify(c.argv)).find(Boolean) ?? 'unknown';
      add(shared, name, sum(below), p.started).copies++;
    }
  }
  return { servers: [...rows.values()], shared: [...shared.values()].map((r) => ({ ...r, sessions: r.sessions ?? 0 })) };
}
