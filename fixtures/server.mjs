// Dependency-free MCP server for tests, both protocol eras.
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const SUB = 'io.modelcontextprotocol/subscriptionId';
const write = (msg) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`);
const running = new Map();
const asked = new Map();
const cancelled = [];
const listens = new Map();
const calls = [];
let asks = 0;

if (process.env.FIXTURE_DIE) { process.stderr.write('fixture: cannot start\n'); process.exit(7); }

const input = createInterface({ input: process.stdin });
input.on('line', (line) => {
  const { id, method, params = {}, result, error } = JSON.parse(line);
  if (method === undefined) return asked.get(id)?.({ result, error });
  calls.push(method);
  const reply = (value) => write({ id, result: value });
  const token = params._meta?.progressToken;
  if (method === 'initialize') {
    return reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {}, resources: { subscribe: true } }, serverInfo: { name: 'fixture', version: '1' } });
  }
  if (method === 'server/discover') {
    return process.env.FIXTURE_MODERN ? reply({ supportedVersions: ['2026-07-28'] }) : write({ id, error: { code: -32601, message: 'Method not found' } });
  }
  if (method === 'notifications/cancelled') {
    cancelled.push(params.requestId);
    clearTimeout(running.get(params.requestId));
    return listens.delete(params.requestId);
  }
  if (method === 'subscriptions/listen') {
    listens.set(id, params.notifications);
    return write({ method: 'notifications/subscriptions/acknowledged', params: { _meta: { [SUB]: id }, notifications: params.notifications } });
  }
  if (method === 'resources/subscribe' || method === 'resources/unsubscribe') return reply({});
  if (method !== 'tools/call') return id === undefined ? undefined : reply({});

  const args = params.arguments ?? {};
  const text = (value) => reply({ content: [{ type: 'text', text: JSON.stringify(value) }] });
  switch (params.name) {
    case 'info': return text({ pid: process.pid, hub: process.ppid, argv: process.argv.slice(2), cwd: process.cwd(), value: process.env.FIXTURE_VALUE ?? null });
    case 'echo': return text(args.value);
    case 'deaf': // stays alive and never reads again
      setInterval(() => {}, 1000);
      text('deaf');
      return setImmediate(() => input.pause());
    case 'calls': return text({ calls, cancelled, running: [...running.keys()] });
    case 'sleep':
      return running.set(id, setTimeout(() => { running.delete(id); text('slept'); }, args.ms));
    case 'progress':
      for (let i = 1; i <= 3; i++) write({ method: 'notifications/progress', params: { progressToken: token, progress: i, message: args.tag } });
      return text(args.tag);
    case 'crash': process.stderr.write('fixture: boom\n'); return process.exit(3);
    case 'grandchild': {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, detached: Boolean(args.detached) });
      return text(child.pid);
    }
    case 'update':
      for (const [sub, filter] of listens) {
        if (filter.resourceSubscriptions?.includes(args.uri)) write({ method: 'notifications/resources/updated', params: { _meta: { [SUB]: sub }, uri: args.uri } });
      }
      if (!params._meta?.['io.modelcontextprotocol/protocolVersion']) write({ method: 'notifications/resources/updated', params: { uri: args.uri } });
      return text('updated');
    case 'ask': {
      const ask = `s${++asks}`;
      asked.set(ask, text);
      return write({ id: ask, method: args.method, params: {} });
    }
    default: return write({ id, error: { code: -32602, message: 'unknown tool' } });
  }
});
