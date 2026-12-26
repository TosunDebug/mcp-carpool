// The official SDK client against real servers, through the shim.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CreateMessageRequestSchema, ListRootsRequestSchema, ResourceUpdatedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { BIN, sandbox, until } from './helpers.js';

const require = createRequire(import.meta.url);
const entry = (name) => {
  const root = join(dirname(require.resolve('@modelcontextprotocol/sdk/client/index.js')).split(`${join('@modelcontextprotocol', 'sdk')}`)[0], '@modelcontextprotocol', name);
  return join(root, require(join(root, 'package.json')).bin[`mcp-${name}`]);
};

async function connect(t, box, server, capabilities = {}) {
  const client = new Client({ name: 'carpool-test', version: '1' }, { capabilities });
  if (capabilities.roots) client.setRequestHandler(ListRootsRequestSchema, () => ({ roots: [] }));
  if (capabilities.sampling) {
    client.setRequestHandler(CreateMessageRequestSchema, () => ({ model: 'm', role: 'assistant', content: { type: 'text', text: `sampled by ${client.tag}` } }));
  }
  const transport = new StdioClientTransport({ command: process.execPath, args: [BIN, 'run', '--env', 'MEMORY_FILE_PATH', '--', process.execPath, server], cwd: box.dir, env: box.env, stderr: 'pipe' });
  transport.stderr.resume();
  box.closers.push(() => client.close());
  await client.connect(transport);
  return client;
}

test('server-everything: two SDK clients, progress, subscription, sampling, long call', async (t) => {
  const box = sandbox(t);
  const server = entry('server-everything');
  const caps = { sampling: {} };
  const [a, b] = [await connect(t, box, server, caps), await connect(t, box, server, caps)];
  a.tag = 'a';
  b.tag = 'b';
  assert.equal((await a.getServerVersion()).name, (await b.getServerVersion()).name);
  const names = (await a.listTools()).tools.map((tool) => tool.name);
  assert.deepEqual((await b.listTools()).tools.map((tool) => tool.name), names);
  const echo = names.find((n) => n === 'echo');
  const [ra, rb] = await Promise.all([a.callTool({ name: echo, arguments: { message: 'from a' } }), b.callTool({ name: echo, arguments: { message: 'from b' } })]);
  assert.match(ra.content[0].text, /from a/);
  assert.match(rb.content[0].text, /from b/);

  const long = names.find((n) => /long.?running/i.test(n));
  assert.ok(long, names.join(' '));
  const seen = { a: 0, b: 0 };
  await Promise.all([['a', a], ['b', b]].map(([tag, c]) => c.callTool({ name: long, arguments: { duration: 1, steps: 3 } }, undefined, { onprogress: () => { seen[tag]++; } })));
  // Not 3: the SDK itself drops a progress note that arrives in the same chunk as the result.
  assert.ok(seen.a >= 2 && seen.b >= 2, JSON.stringify(seen));

  const sampling = names.find((n) => /sampling/i.test(n) && !/async/i.test(n));
  assert.ok(sampling, names.join(' '));
  const sampled = await b.callTool({ name: sampling, arguments: { prompt: 'hi' } });
  assert.match(JSON.stringify(sampled), /sampled by b/);

  const updates = { a: 0, b: 0 };
  a.setNotificationHandler(ResourceUpdatedNotificationSchema, () => { updates.a++; });
  b.setNotificationHandler(ResourceUpdatedNotificationSchema, () => { updates.b++; });
  const { uri } = (await a.listResources()).resources[0];
  await a.subscribeResource({ uri });
  const toggle = names.find((n) => /subscri/i.test(n));
  assert.ok(toggle, names.join(' '));
  await a.callTool({ name: toggle, arguments: {} });
  await until(() => updates.a > 0, 'resource update');
  assert.equal(updates.b, 0);
  await a.callTool({ name: toggle, arguments: {} });
});

test('server-memory: two SDK clients see one graph held by one process', async (t) => {
  const box = sandbox(t);
  box.env.MEMORY_FILE_PATH = join(box.dir, 'memory.jsonl');
  const server = entry('server-memory');
  const [a, b] = [await connect(t, box, server), await connect(t, box, server)];
  await a.callTool({ name: 'create_entities', arguments: { entities: [{ name: 'araç', entityType: 'car', observations: ['paylaşımlı'] }] } });
  const graph = await b.callTool({ name: 'read_graph', arguments: {} });
  assert.match(graph.content[0].text, /paylaşımlı/);
});
