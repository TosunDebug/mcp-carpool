// The shim: the thin process the MCP client starts. stdout carries protocol lines only.
import { spawn } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { fileURLToPath } from 'node:url';
import { address, handshake, home, hubKey, loadKey, readLines } from './link.js';

const BIN = fileURLToPath(new URL('../bin/mcp-carpool.js', import.meta.url));
const CONNECT_MS = 30000;
const DRAIN_MS = 10000;
export const USAGE = 'Usage: mcp-carpool run [--env NAME]... [--any-folder] -- <command> [args...]';

export function parseRun(argv) {
  const env = new Set();
  let anyFolder = false;
  let i = 0;
  for (; i < argv.length && argv[i] !== '--'; i++) {
    if (argv[i] === '--any-folder') anyFolder = true;
    else if (argv[i] === '--env' && argv[i + 1] && argv[i + 1] !== '--') env.add(argv[++i]);
    else return null;
  }
  const [command, ...args] = argv.slice(i + 1);
  return command ? { command, args, env: [...env], anyFolder } : null;
}

const open = (addr) => new Promise((done, reject) => {
  const socket = createConnection(addr, () => { socket.off('error', reject); done(socket); });
  socket.once('error', reject);
});

// The launcher exits immediately; the hub it starts is no longer in our process tree.
const launch = (config) => new Promise((done, reject) => {
  spawn(process.execPath, [BIN, '__hub', 'launch'], {
    cwd: home(), detached: true, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, MCP_CARPOOL_HUB: JSON.stringify(config) },
  }).on('error', reject).on('exit', done);
});

async function connect(config) {
  const secret = loadKey();
  const addr = address(secret, hubKey(config));
  const deadline = Date.now() + CONNECT_MS;
  let launched = 0;
  for (;;) {
    try {
      const socket = await open(addr);
      return { socket, link: await handshake(socket, secret, addr, 'client') };
    } catch (e) {
      if (e.code === 'EAUTH' || Date.now() > deadline) throw e;
    }
    if (Date.now() - launched > 3000) {
      await launch(config);
      launched = Date.now();
    }
    await new Promise((done) => setTimeout(done, 50));
  }
}

export async function run(argv) {
  const options = parseRun(argv);
  if (!options) {
    process.stderr.write(`${USAGE}\n`);
    return 2;
  }
  const runCwd = realpathSync(process.cwd());
  const { socket, link } = await connect({
    command: options.command,
    args: options.args,
    cwd: options.anyFolder ? null : runCwd,
    runCwd,
    env: options.env.map((name) => [name, process.env[name] ?? null]),
  });

  return new Promise((done) => {
    const pending = new Set(); // requests still owed an answer
    let inputOver = false;
    let timer;
    let code = 1; // the hub vanishing without a word is a failure
    const finish = (status) => { code = status; socket.destroy(); };
    const maybeFinish = () => { if (inputOver && !pending.size) finish(0); };
    const track = (line, fn) => {
      try { for (const msg of [JSON.parse(line)].flat()) fn(msg); } catch {}
    };

    link.onLine((line) => {
      const body = line.slice(1);
      if (line[0] === 'o') {
        if (!process.stdout.write(`${body}\n`) && !socket.isPaused()) { // one wait per pause
          socket.pause();
          process.stdout.once('drain', () => socket.resume());
        }
        track(body, (m) => { if (m.method === undefined) pending.delete(JSON.stringify(m.id)); });
        maybeFinish();
      } else if (line[0] === 'e') {
        process.stderr.write(JSON.parse(body));
      } else if (line[0] === 'x') {
        finish(Number(body) || 1);
      }
    });
    socket.once('close', () => {
      clearTimeout(timer);
      process.stdin.destroy();
      done(code);
    });
    process.stdout.on('error', () => finish(1));

    readLines(process.stdin, (line) => {
      track(line, (m) => {
        if (m.method === 'notifications/cancelled') pending.delete(JSON.stringify(m.params?.requestId));
        else if (m.method && m.id !== undefined && m.method !== 'subscriptions/listen') pending.add(JSON.stringify(m.id));
      });
      if (!socket.write(`${line}\n`) && !process.stdin.isPaused()) {
        process.stdin.pause();
        socket.once('drain', () => process.stdin.resume());
      }
    }, () => {
      process.stderr.write('mcp-carpool: message over the size limit\n');
      finish(1);
    });
    const end = () => {
      if (inputOver) return;
      inputOver = true;
      timer = setTimeout(finish, DRAIN_MS, 0);
      maybeFinish();
    };
    process.stdin.on('end', end).on('error', end);
  });
}
