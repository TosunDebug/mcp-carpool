import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMux } from '../src/mux.js';

const SUB = 'io.modelcontextprotocol/subscriptionId';

function rig(opts = {}) {
  const lanes = [], out = {}, dropped = [], joined = new Set();
  const mux = createMux({
    ...opts,
    connect(onMessage, onExit) {
      const lane = { sent: [], closed: false, say: onMessage, exit: onExit };
      lanes.push(lane);
      return { send: (m) => lane.sent.push(m), close: () => { lane.closed = true; } };
    },
    send: (cid, m) => (out[cid] ??= []).push(m),
    drop: (cid, code) => dropped.push([cid, code]),
  });
  const req = (cid, id, method, params = {}) => mux.fromClient(cid, { jsonrpc: '2.0', id, method, params });
  const note = (cid, method, params) => mux.fromClient(cid, { jsonrpc: '2.0', method, params });
  const last = (cid) => out[cid]?.at(-1);
  const sent = (n = 0) => lanes[n].sent.at(-1);
  // join + full initialize handshake
  const init = (cid, params = { protocolVersion: '2025-11-25', capabilities: {} }) => {
    if (!joined.has(cid)) mux.join(cid);
    joined.add(cid);
    req(cid, 0, 'initialize', { ...params, clientInfo: { name: `c${cid}` } });
    for (const lane of lanes) {
      for (const m of lane.sent) if (m.method === 'initialize' && !m.done) { m.done = true; lane.say({ jsonrpc: '2.0', id: m.id, result: { capabilities: {} } }); }
    }
    note(cid, 'notifications/initialized');
  };
  init.join = (cid) => { mux.join(cid); joined.add(cid); };
  return { mux, lanes, out, dropped, req, note, last, sent, init };
}

test('same initialize params share a lane, cached reply gets own id; differing params get a new lane', () => {
  const r = rig();
  r.init(1); r.init(2);
  assert.equal(r.lanes.length, 1);
  assert.equal(r.lanes[0].sent.filter((m) => m.method === 'initialize').length, 1);
  assert.equal(r.lanes[0].sent.filter((m) => m.method === 'notifications/initialized').length, 1);
  assert.deepEqual(r.last(2), { jsonrpc: '2.0', id: 0, result: { capabilities: {} } });
  r.init(3, { protocolVersion: '2025-11-25', capabilities: { sampling: {} } });
  assert.equal(r.lanes.length, 2);
});

test('clients waiting on a pending initialize all get the answer', () => {
  const r = rig();
  r.mux.join(1); r.mux.join(2);
  r.req(1, 'a', 'initialize'); r.req(2, 7, 'initialize');
  r.mux.leave(1); // the one that started it may leave; nothing is cancelled
  assert.equal(r.lanes[0].sent.length, 1);
  r.lanes[0].say({ jsonrpc: '2.0', id: r.sent().id, result: { x: 1 } });
  assert.equal(r.last(2).id, 7);
});

test('colliding ids and string/number ids stay apart', () => {
  const r = rig();
  r.init(1); r.init(2);
  r.req(1, 1, 'a'); const a = r.sent().id;
  r.req(1, '1', 'b'); const b = r.sent().id;
  r.req(2, 1, 'c'); const c = r.sent().id;
  assert.equal(new Set([a, b, c]).size, 3);
  for (const id of [c, b, a]) r.lanes[0].say({ jsonrpc: '2.0', id, result: { id } });
  assert.deepEqual(r.out[1].slice(1).map((m) => m.id), ['1', 1]);
  assert.equal(r.last(2).id, 1);
  assert.equal(r.last(2).result.id, c);
});

test('cancel translates requestId and drops the late answer', () => {
  const r = rig();
  r.init(1); r.init(2);
  r.req(1, 5, 'x'); const hub = r.sent().id;
  r.note(2, 'notifications/cancelled', { requestId: 5 }); // not its request
  assert.equal(r.sent().method, 'x');
  r.note(1, 'notifications/cancelled', { requestId: 5 });
  assert.equal(r.sent().params.requestId, hub);
  const n = r.out[1].length;
  r.lanes[0].say({ jsonrpc: '2.0', id: hub, result: {} });
  assert.equal(r.out[1].length, n);
});

test('progress tokens are unique toward the server and restored', () => {
  const r = rig();
  r.init(1); r.init(2);
  r.req(1, 1, 'x', { _meta: { progressToken: 'p' } }); const a = r.sent().params._meta.progressToken;
  r.req(2, 1, 'x', { _meta: { progressToken: 'p' } }); const b = r.sent().params._meta.progressToken;
  assert.notEqual(a, b);
  r.lanes[0].say({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: b, progress: 1 } });
  assert.equal(r.last(2).params.progressToken, 'p');
  assert.equal(r.out[1].length, 1);
});

test('a task keeps its progress token and owns its status notifications', () => {
  const r = rig();
  r.init(1); r.init(2);
  r.req(2, 1, 'tools/call', { task: {}, _meta: { progressToken: 9 } });
  const { id } = r.sent();
  r.lanes[0].say({ jsonrpc: '2.0', id, result: { task: { taskId: 't1' } } });
  r.lanes[0].say({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: id, progress: 1 } });
  assert.equal(r.last(2).params.progressToken, 9);
  r.lanes[0].say({ jsonrpc: '2.0', method: 'notifications/tasks/status', params: { taskId: 't1' } });
  assert.equal(r.last(2).method, 'notifications/tasks/status');
  assert.equal(r.out[1].length, 1);
});

test('resource subscriptions: only subscribers, unsubscribe with the last one', () => {
  const r = rig();
  r.init(1); r.init(2); r.init(3);
  r.req(1, 1, 'resources/subscribe', { uri: 'u' });
  r.req(2, 1, 'resources/subscribe', { uri: 'u' });
  r.lanes[0].say({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri: 'u' } });
  assert.equal(r.last(1).params.uri, 'u');
  assert.equal(r.last(2).params.uri, 'u');
  assert.equal(r.out[3].length, 1);
  const before = r.lanes[0].sent.length;
  r.req(1, 2, 'resources/unsubscribe', { uri: 'u' });
  assert.equal(r.lanes[0].sent.length, before);
  assert.deepEqual(r.last(1).result, {});
  r.mux.leave(2);
  assert.equal(r.sent().method, 'resources/unsubscribe');
});

test('list_changed goes to all; log goes to the only busy client else all', () => {
  const r = rig();
  r.init(1); r.init(2);
  r.lanes[0].say({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' });
  assert.equal(r.last(1).method, r.last(2).method);
  r.req(2, 1, 'x');
  r.lanes[0].say({ jsonrpc: '2.0', method: 'notifications/message', params: { data: 'only2' } });
  assert.equal(r.last(2).params.data, 'only2');
  assert.notEqual(r.last(1).params?.data, 'only2');
});

test('server requests: ping by hub, single busy client, roots any, ambiguous is an error', () => {
  const r = rig();
  r.init(1); r.init(2);
  const say = (id, method, params) => r.lanes[0].say({ jsonrpc: '2.0', id, method, params });
  say('s0', 'ping');
  assert.deepEqual(r.sent(), { jsonrpc: '2.0', id: 's0', result: {} });
  say('s1', 'sampling/createMessage');
  assert.ok(r.sent().error, 'nobody busy, two clients');
  r.req(2, 1, 'x');
  say('s2', 'sampling/createMessage');
  assert.equal(r.last(2).id, 's2');
  r.mux.fromClient(1, { jsonrpc: '2.0', id: 's2', result: { from: 1 } });
  assert.notEqual(r.sent().id, 's2', 'only the asked client may answer');
  r.mux.fromClient(2, { jsonrpc: '2.0', id: 's2', result: { from: 2 } });
  assert.equal(r.sent().result.from, 2);
  r.req(1, 1, 'x');
  say('s3', 'elicitation/create');
  assert.ok(r.sent().error);
  say('s4', 'roots/list');
  assert.ok(r.out[1].concat(r.out[2]).some((m) => m.id === 's4'));
});

test('leaving cancels running requests, answers pending server requests, ignores late replies', () => {
  const r = rig();
  r.init(1); r.init(2);
  r.req(1, 1, 'x'); const hub = r.sent().id;
  r.lanes[0].say({ jsonrpc: '2.0', id: 's1', method: 'sampling/createMessage' });
  r.mux.leave(1);
  assert.ok(r.lanes[0].sent.some((m) => m.method === 'notifications/cancelled' && m.params.requestId === hub));
  assert.ok(r.lanes[0].sent.some((m) => m.id === 's1' && m.error));
  const n = r.out[1].length;
  r.lanes[0].say({ jsonrpc: '2.0', id: hub, result: {} });
  assert.equal(r.out[1].length, n);
});

test('--any-folder removes the roots capability', () => {
  const r = rig({ anyFolder: true });
  r.init(1, { capabilities: { roots: {}, sampling: {} } });
  assert.deepEqual(r.lanes[0].sent[0].params.capabilities, { sampling: {} });
});

test('dual-era probe: the refused server process is reused for initialize, the refusal is cached', () => {
  const r = rig();
  r.init.join(1);
  r.req(1, 'd', 'server/discover', { _meta: {} });
  r.lanes[0].say({ jsonrpc: '2.0', id: r.sent().id, error: { code: -32601, message: 'no' } });
  assert.equal(r.last(1).id, 'd');
  r.init(1);
  assert.equal(r.lanes.length, 1);
  r.init.join(2);
  r.req(2, 9, 'server/discover');
  assert.deepEqual(r.last(2), { jsonrpc: '2.0', id: 9, error: { code: -32601, message: 'no' } });
  r.init(2);
  assert.equal(r.lanes.length, 1);
});

test('modern era: one lane, subscription ids routed and restored', () => {
  const r = rig();
  r.mux.join(1); r.mux.join(2);
  r.req(1, 1, 'subscriptions/listen', { notifications: {} }); const a = r.sent().id;
  r.req(2, 1, 'subscriptions/listen', { notifications: {} }); const b = r.sent().id;
  assert.equal(r.lanes.length, 1);
  const say = (m) => r.lanes[0].say({ jsonrpc: '2.0', ...m });
  say({ method: 'notifications/subscriptions/acknowledged', params: { _meta: { [SUB]: b } } });
  assert.equal(r.last(2).params._meta[SUB], 1);
  assert.equal(r.out[1], undefined);
  say({ method: 'notifications/cancelled', params: { requestId: a } });
  assert.equal(r.last(1).params.requestId, 1);
  say({ id: b, result: { _meta: { [SUB]: b } } });
  assert.equal(r.last(2).result._meta[SUB], 1);
});

test('a dead server drops its clients with its exit code', () => {
  const r = rig();
  r.init(1); r.init(2);
  r.lanes[0].exit(3);
  assert.deepEqual(r.dropped, [[1, 3], [2, 3]]);
});

test('a departed first client does not cause a second initialize; uri matching stops at path segments', () => {
  const r = rig();
  r.mux.join(1); r.mux.join(2);
  r.req(1, 1, 'initialize');
  r.mux.leave(1);
  r.req(2, 1, 'initialize');
  assert.equal(r.lanes[0].sent.length, 1);
  r.lanes[0].say({ jsonrpc: '2.0', id: r.sent().id, result: {} });
  r.req(2, 2, 'resources/subscribe', { uri: 'u:/a' });
  r.req(2, 3, 'resources/subscribe');
  const n = r.out[2].length;
  r.lanes[0].say({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri: 'u:/ab' } });
  assert.equal(r.out[2].length, n);
  r.lanes[0].say({ jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri: 'u:/a/b' } });
  assert.equal(r.out[2].length, n + 1);
});

test("a server's late cancel of its own request never reaches a session; only a listen stream can be cancelled", () => {
  const r = rig();
  r.init(1); r.init(2);
  r.req(1, 7, 'tools/call'); const hub = r.sent().id;
  const count = () => r.out[1].length + r.out[2].length;
  const n = count();
  // The server cancels a request it sent earlier whose id happens to equal one of ours.
  r.lanes[0].say({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: hub } });
  assert.equal(count(), n);
});

test('--any-folder removes the roots capability from 2026-07-28 requests too', () => {
  const CAPS = 'io.modelcontextprotocol/clientCapabilities';
  const _meta = { [CAPS]: { roots: {}, sampling: {} } };
  const r = rig({ anyFolder: true });
  r.mux.join(1);
  for (const [id, method] of ['server/discover', 'tools/call', 'subscriptions/listen'].entries()) {
    r.req(1, id, method, { _meta });
    assert.deepEqual(r.sent().params._meta[CAPS], { sampling: {} }, method);
  }
  const plain = rig();
  plain.mux.join(1);
  plain.req(1, 1, 'tools/call', { _meta });
  assert.deepEqual(plain.sent().params._meta[CAPS], _meta[CAPS]);
});
