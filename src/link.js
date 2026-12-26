// What shim and hub share: home folder, key, socket address, mutual HMAC handshake, line framing.
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
export const MAX_LINE = 64 * 1024 * 1024;
export const HANDSHAKE_MS = 5000;

const sha = (text) => createHash('sha256').update(text).digest('hex');

export function home() {
  const dir = join(homedir(), '.mcp-carpool');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function loadKey() {
  const file = join(home(), 'key');
  try { return readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  // link() publishes the finished file atomically and fails if someone else won.
  const temp = `${file}.${process.pid}`;
  writeFileSync(temp, randomBytes(32).toString('hex'), { mode: 0o600 });
  try { linkSync(temp, file); } catch (e) { if (e.code !== 'EEXIST') throw e; }
  unlinkSync(temp);
  return readFileSync(file, 'utf8');
}

export function hubKey({ command, args, cwd, env }) {
  return sha(JSON.stringify([VERSION, command, args, cwd, [...env].sort(([a], [b]) => (a < b ? -1 : 1))]));
}

export function address(secret, key) {
  const name = sha(`${secret}\n${key}`).slice(0, 24);
  if (process.platform === 'win32') return `\\\\.\\pipe\\mcp-carpool-${name}`;
  let dir = join(home(), 's');
  // sun_path is 104 bytes on macOS.
  if (Buffer.byteLength(join(dir, `${name}.sock`)) > 100) dir = join(process.platform === 'darwin' ? '/tmp' : tmpdir(), `mcp-carpool-${process.getuid()}`);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.uid !== process.getuid()) throw new Error(`unsafe socket directory: ${dir}`);
  chmodSync(dir, 0o700);
  return join(dir, `${name}.sock`);
}

/** Splits on the newline byte, so UTF-8 sequences cut between chunks survive. */
export function readLines(stream, onLine, onTooLong, max = () => MAX_LINE) {
  let parts = [];
  let size = 0;
  let dead = false;
  stream.on('data', (chunk) => {
    let from = 0;
    while (!dead) {
      const nl = chunk.indexOf(10, from);
      const piece = chunk.subarray(from, nl < 0 ? chunk.length : nl);
      size += piece.length;
      if (size > max()) { dead = true; parts = []; return onTooLong(); }
      parts.push(piece);
      if (nl < 0) return;
      const line = Buffer.concat(parts).toString('utf8').replace(/\r$/, '');
      parts = [];
      size = 0;
      from = nl + 1;
      if (line) onLine(line);
    }
  });
}

const mac = (secret, ...fields) => createHmac('sha256', secret).update(fields.join('\n')).digest('hex');
const same = (a, b) => typeof a === 'string' && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const parse = (line) => { try { return JSON.parse(line) ?? {}; } catch { return {}; } };

/**
 * Client says nonce, hub proves it knows the key, then the client proves it.
 * Resolves with { onLine(fn) } once authenticated; nothing else is written before that.
 * A wrong proof rejects with code EAUTH.
 */
export function handshake(socket, secret, addr, side) {
  return new Promise((resolve, reject) => {
    const mine = randomBytes(24).toString('hex');
    let theirs;
    let handler;
    const early = []; // lines that came with the handshake, before anyone listens
    let authed = false;
    const bad = (message, code) => {
      clearTimeout(timer);
      socket.destroy();
      reject(Object.assign(new Error(message), { code }));
    };
    const timer = setTimeout(() => bad('handshake timed out', 'ETIMEOUT'), HANDSHAKE_MS);
    const done = () => {
      authed = true;
      clearTimeout(timer);
      resolve({ onLine: (fn) => { handler = fn; early.splice(0).forEach(fn); } });
    };
    socket.on('error', () => {});
    socket.once('close', () => bad('connection closed', 'ECLOSED'));
    readLines(socket, (line) => {
      if (authed) return handler ? handler(line) : early.push(line);
      const msg = parse(line);
      if (side === 'client') {
        if (!same(msg.mac, mac(secret, 'hub', addr, mine, msg.n))) return bad('hub failed authentication', 'EAUTH');
        socket.write(`${JSON.stringify({ mac: mac(secret, 'client', addr, msg.n, mine) })}\n`);
        return done();
      }
      if (theirs === undefined) {
        theirs = String(msg.n);
        return socket.write(`${JSON.stringify({ n: mine, mac: mac(secret, 'hub', addr, theirs, mine) })}\n`);
      }
      if (!same(msg.mac, mac(secret, 'client', addr, mine, theirs))) return bad('wrong key', 'EAUTH');
      done();
    }, () => bad('line too long', 'ELINE'), () => (authed ? MAX_LINE + 2 : 1024));
    if (side === 'client') socket.write(`${JSON.stringify({ n: mine })}\n`);
  });
}
