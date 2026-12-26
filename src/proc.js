// Starting the real server and taking down its whole process tree.
import { execFile, spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import { delimiter, extname, join, resolve } from 'node:path';

const WIN = process.platform === 'win32';
const SYSTEM32 = join(process.env.SystemRoot || 'C:\\Windows', 'System32');
export const POWERSHELL = join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe');
// Only the system's own modules. Codex passes no PSModulePath, and searching the default one for
// Get-CimInstance can then take longer than the time limit.
export const powershellArgs = (script) => ['-NoProfile', '-NonInteractive', '-Command', `$env:PSModulePath = "$PSHOME\\Modules"; ${script}`];
const META = /([()\][%!^"`<>&|;, *?])/g;

/** PATH lookup with PATHEXT; the current directory is not searched. */
export function which(command, cwd, env = process.env) {
  // As given only when it has a dot: npm ships an extensionless sh script next to npx.cmd.
  const pathExts = (env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';');
  const exts = extname(command) ? ['', ...pathExts] : pathExts;
  const dirs = /[\\/]/.test(command) ? [''] : (env.PATH || '').split(delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const file = resolve(cwd, dir ? join(dir, command + ext) : command + ext);
      if (existsSync(file) && statSync(file).isFile()) return file;
    }
  }
  return null;
}

// Quoted for the C runtime, then caret-escaped twice: cmd parses the line once, and once more
// when the batch file expands %*.
function cmdArg(arg) {
  if (/[\r\n]/.test(arg)) throw new Error('arguments with line breaks cannot be passed to a .cmd file');
  const quoted = `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, '$1$1')}"`;
  return quoted.replace(META, '^$1').replace(META, '^$1');
}

export function startServer(command, args, cwd, env) {
  const child = launch(command, args, cwd, env);
  // Once the exit is seen the PID may be reused, so stopTree needs to know when that was.
  child.once('exit', () => { child.exitedMs = Date.now(); });
  return child;
}

function launch(command, args, cwd, env) {
  const options = { cwd, env, windowsHide: true, stdio: 'pipe' };
  if (!WIN) return spawn(command, args, { ...options, detached: true }); // own process group
  const file = which(command, cwd, env);
  if (!file) throw Object.assign(new Error(`command not found: ${command}`), { code: 'ENOENT' });
  if (!/\.(cmd|bat)$/i.test(file)) return spawn(file, args, options);
  const line = [file.replace(META, '^$1'), ...args.map(cmdArg)].join(' ');
  // Never by bare name: that would find a cmd.exe planted in the server's folder.
  return spawn(env.ComSpec || join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe'), ['/d', '/s', '/c', `"${line}"`], { ...options, windowsVerbatimArguments: true });
}

// [pid, parent pid, creation time in .NET ticks]; null when the list could not be read, which is
// not the same as "no children". A readable list always has this process in it.
export function processTable() {
  const script = 'Get-CimInstance Win32_Process | ForEach-Object { if ($_.CreationDate) { "{0} {1} {2}" -f $_.ProcessId, $_.ParentProcessId, $_.CreationDate.ToUniversalTime().Ticks } }';
  return new Promise((done) => {
    execFile(POWERSHELL, powershellArgs(script), { windowsHide: true, timeout: 30000, maxBuffer: 1e7 },
      (err, out) => {
        const rows = err ? [] : out.trim().split(/\r?\n/).map((l) => l.split(' ').map(Number));
        done(rows.some(([pid]) => pid === process.pid) ? rows : null);
      });
  });
}

// The fallback without a list. Only for a root that still runs: we hold it, so its PID is not reused.
const taskkill = (pid) => new Promise((done) => {
  execFile(join(SYSTEM32, 'taskkill.exe'), ['/T', '/F', '/PID', String(pid)], { windowsHide: true, timeout: 30000 }, (err, out, errors) => {
    if (!err) return done(true);
    // It also fails for a root that was already exiting because its child had just been ended, so
    // ask the processes it names (the first number on each line, in any language).
    const named = errors.split('\n').flatMap((line) => line.match(/\d+/) ?? []).map(Number);
    setTimeout(() => done(out.length > 0 && named.length > 0 && !named.some((id) => kill(id, 0))), 500);
  });
});

// Works even when the root is gone: orphans keep its pid as their parent pid. Its own children were
// born between `since` and `until` (its exit); later ones belong to whoever got the pid next.
function descendants(table, root, since, until) {
  const found = new Map();
  const queue = [[root, since, until]];
  while (queue.length) {
    const [parent, born, died] = queue.pop();
    for (const [pid, ppid, ticks] of table) {
      if (ppid !== parent || ticks < born || ticks > died || found.has(pid) || pid === process.pid) continue;
      found.set(pid, ticks);
      queue.push([pid, ticks, Infinity]); // a child is never older than its parent: guards against pid reuse
    }
  }
  return found;
}

/** What to end, judged on one table. An earlier sighting counts while pid and birth still match. */
export function victims(table, root, since, until, before = new Map()) {
  const found = descendants(table, root, since, until);
  for (const [pid, ticks] of before) if (table.some((p) => p[0] === pid && p[2] === ticks)) found.set(pid, ticks);
  return found;
}

const ticksAt = (ms) => ms * 10000 + 621355968000000000;
const CLOCK_MS = 50; // creation times come from a clock that may lag Date.now() by a timer tick

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
const kill = (pid, signal) => { try { process.kill(pid, signal); return true; } catch { return false; } };

/** Closes stdin, gives the server a moment, then ends everything it started. Rejects when it cannot tell what that was. */
export async function stopTree(child, startedMs, graceMs = 2000, readTable = processTable) {
  if (!child.pid) return;
  const running = () => child.exitCode === null && child.signalCode === null;
  const exited = () => (running() ? Promise.race([new Promise((done) => child.once('exit', done)), sleep(graceMs)]) : null);
  if (!WIN) {
    child.stdin.end();
    await exited();
    if (!kill(-child.pid, 'SIGTERM')) return;
    for (let i = 0; i < 20 && kill(-child.pid, 0); i++) await sleep(100);
    kill(-child.pid, 'SIGKILL');
    return;
  }
  const since = ticksAt(startedMs - CLOCK_MS);
  // Read after the table is in: an exit seen meanwhile bounds it. An unknown exit time matches nothing.
  const until = () => (running() ? Infinity : ticksAt(child.exitedMs ?? 0));
  let before;
  let ended = false;
  if (running()) {
    const table = await readTable();
    if (table) before = victims(table, child.pid, since, until());
    // Closing stdin could end a link of a tree nobody has seen and hide what is below it.
    else if (running()) ended = await taskkill(child.pid);
  }
  child.stdin.end();
  await exited();
  let table = await readTable();
  if (!table && !running()) table = await readTable(); // nothing but the list can find orphans
  if (!table && running()) ended = await taskkill(child.pid);
  const doomed = table ? victims(table, child.pid, since, until(), before) : new Map();
  if (running()) child.kill();
  for (const pid of doomed.keys()) kill(pid);
  if (!table && !ended) throw new Error(`could not end every process of server (pid ${child.pid}): the process list could not be read`);
}
