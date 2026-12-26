// One detached process per shared server command. Started through a launcher that exits at once,
// so killing a client's process tree does not reach it.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, rmdirSync, statSync, unlinkSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MAX_LINE, address, handshake, home, hubKey, loadKey, readLines } from './link.js';
import { createMux } from './mux.js';
import { startServer, stopTree } from './proc.js';

const BIN = fileURLToPath(new URL('../bin/mcp-carpool.js', import.meta.url));
const MAX_BACKLOG = 4 * MAX_LINE;
const STALL_MS = 60000; // how long a full server stdin may hold up every client

export function main(mode) {
  if (mode === 'serve') return serve();
  spawn(process.execPath, [BIN, '__hub', 'serve'], { cwd: home(), detached: true, stdio: 'ignore', windowsHide: true }).unref();
}

function listen(server, addr) {
  return new Promise((done, reject) => {
    server.once('error', reject);
    server.listen(addr, () => { server.off('error', reject); done(); });
  });
}

const answers = (addr) => new Promise((done) => {
  const probe = createConnection(addr, () => { probe.destroy(); done(true); });
  probe.on('error', () => done(false));
});

// A Unix socket file outlives a killed hub. The lock keeps two new hubs from unlinking each other.
async function takeOver(server, addr) {
  const lock = `${addr}.lock`;
  try { if (Date.now() - statSync(lock).mtimeMs > 10000) rmdirSync(lock); } catch {}
  mkdirSync(lock);
  try {
    if (await answers(addr)) throw new Error('another hub is running');
    unlinkSync(addr);
    await listen(server, addr);
  } finally {
    rmdirSync(lock);
  }
}

async function serve() {
  const config = JSON.parse(process.env.MCP_CARPOOL_HUB);
  delete process.env.MCP_CARPOOL_HUB;
  const idleMs = Number(process.env.MCP_CARPOOL_IDLE_MS) || 60000;
  const stallMs = Number(process.env.MCP_CARPOOL_STALL_MS) || STALL_MS;
  const secret = loadKey();
  const addr = address(secret, hubKey(config));
  const clients = new Map(); // cid -> socket
  const stopping = new Set();
  const paused = new Map(); // full server stdin -> its time limit
  let lanes = 0;
  let next = 0;
  let idle;
  let closing = false;

  const frame = (cid, text) => {
    const socket = clients.get(cid);
    if (!socket?.writable) return;
    socket.write(`${text}\n`);
    if (socket.writableLength > MAX_BACKLOG) socket.destroy(); // a client that stopped reading
  };

  const mux = createMux({
    anyFolder: config.cwd === null,
    send: (cid, msg) => frame(cid, `o${JSON.stringify(msg)}`),
    drop(cid, code) {
      frame(cid, `x${code}`);
      clients.get(cid)?.end();
      clients.delete(cid);
      arm();
    },
    connect(onMessage, onExit) {
      const stderr = (text) => { for (const cid of clients.keys()) frame(cid, `e${JSON.stringify(text)}`); };
      const started = Date.now();
      let child;
      let over = false;
      const finish = (code) => {
        if (over) return;
        over = true;
        lanes--;
        stop(); // whatever the server left behind
        onExit(code || 1);
        arm();
      };
      const stop = () => {
        const job = stopTree(child, started).catch((e) => report(e.message)).finally(() => stopping.delete(job));
        stopping.add(job);
      };
      lanes++;
      try {
        child = startServer(config.command, config.args, config.runCwd, process.env);
      } catch (e) {
        queueMicrotask(() => { stderr(`mcp-carpool: ${e.message}\n`); lanes--; onExit(127); arm(); });
        return { send() {}, close() {} };
      }
      child.on('error', (e) => {
        stderr(`mcp-carpool: ${e.code === 'ENOENT' ? `command not found: ${config.command}` : e.message}\n`);
        finish(127);
      });
      child.stdin.on('error', () => {});
      child.stderr.setEncoding('utf8').on('data', stderr);
      readLines(child.stdout, (line) => {
        let msg;
        try { msg = JSON.parse(line); } catch { return stderr(`${line}\n`); } // not protocol: keep it off stdout
        for (const one of [msg].flat()) onMessage(one);
      }, () => { stderr('mcp-carpool: server message over the size limit\n'); finish(1); });
      // 'close' waits for the last output; a grandchild holding the pipe must not delay it forever.
      child.on('close', finish);
      child.on('close', () => resume(child.stdin)); // lets paused clients go
      child.on('exit', (code) => setTimeout(finish, 1000, code).unref());
      return {
        send(msg) {
          if (child.stdin.writable && !child.stdin.write(`${JSON.stringify(msg)}\n`) && !paused.has(child.stdin)) {
            // Paused sockets hide a client that left, so this cannot wait forever.
            paused.set(child.stdin, setTimeout(() => {
              stderr(`mcp-carpool: server did not read its waiting input within ${Math.round(stallMs / 1000)} s, ending it\n`);
              resume(child.stdin);
              finish(1);
            }, stallMs));
            for (const socket of clients.values()) socket.pause();
            child.stdin.once('drain', () => resume(child.stdin));
          }
        },
        close() {
          if (over) return;
          over = true;
          lanes--;
          stop();
        },
      };
    },
  });

  // Nobody may be connected any more, and the hub has no output of its own.
  function report(message) {
    for (const cid of clients.keys()) frame(cid, `e${JSON.stringify(`mcp-carpool: ${message}\n`)}`);
    try { appendFileSync(join(home(), 'hub.log'), `${new Date().toISOString()} ${message}\n`); } catch {}
  }

  function resume(stdin) {
    clearTimeout(paused.get(stdin));
    if (paused.delete(stdin) && !paused.size) for (const socket of clients.values()) socket.resume();
  }

  const server = createServer(async (socket) => {
    clearTimeout(idle);
    let link;
    try { link = await handshake(socket, secret, addr, 'hub'); } catch { return arm(); }
    if (socket.destroyed || closing) return socket.destroy();
    const cid = ++next;
    clients.set(cid, socket);
    mux.join(cid);
    link.onLine((line) => {
      let msg;
      try { msg = JSON.parse(line); } catch { return; }
      for (const one of [msg].flat()) mux.fromClient(cid, one);
    });
    socket.once('close', () => {
      clients.delete(cid);
      mux.leave(cid);
      arm();
    });
    if (paused.size) socket.pause();
  });

  // After the last client leaves: at once if no server process is left, else after the idle time.
  function arm(delay = !next ? Math.max(idleMs, 15000) : lanes ? idleMs : 0) {
    clearTimeout(idle);
    if (!clients.size) idle = setTimeout(shutdown, delay);
  }

  async function shutdown() {
    if (closing || clients.size) return;
    closing = true;
    const flushed = new Promise((done) => { server.close(done); setTimeout(done, 2000).unref(); });
    mux.stop();
    await Promise.all([flushed, ...stopping]);
    process.exit(0);
  }

  try {
    await listen(server, addr);
  } catch (e) {
    if (e.code !== 'EADDRINUSE' || process.platform === 'win32') return; // another hub won
    try { await takeOver(server, addr); } catch { return; }
  }
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => { clients.clear(); shutdown(); });
  arm(); // the shim that launched us is still connecting
}
