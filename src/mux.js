// Protocol multiplexer: many clients, one server process per "lane". No I/O here.
const SUB = 'io.modelcontextprotocol/subscriptionId';
const TASK = 'io.modelcontextprotocol/related-task';
const LOG_LEVEL = 'io.modelcontextprotocol/logLevel';
const CAPS = 'io.modelcontextprotocol/clientCapabilities'; // 2026-07-28: sent with every request
// Errors only a 2026-07-28 server sends; anything else to server/discover means "legacy".
const MODERN_ERRORS = [-32020, -32021, -32022];

const key = (id) => JSON.stringify(id); // keeps 1 and "1" apart
const rpc = (m) => ({ jsonrpc: '2.0', ...m });
const fail = (id, message) => rpc({ id, error: { code: -32603, message: `mcp-carpool: ${message}` } });
const stable = (v) => JSON.stringify(v, (_, o) => (o && typeof o === 'object' && !Array.isArray(o)
  ? Object.fromEntries(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1))) : o));
const withoutRoots = (params) => {
  if (!params?._meta?.[CAPS]?.roots) return params;
  const { roots, ...rest } = params._meta[CAPS];
  return { ...params, _meta: { ...params._meta, [CAPS]: rest } };
};
const withSub = (params, id) => ({ ...params, _meta: { ...params._meta, [SUB]: id } });

export function createMux({ connect, send, drop, anyFolder = false }) {
  const lanes = new Map(); // 'modern' or digest of initialize params -> lane
  const clients = new Map(); // cid -> { lane, ids: Map(key(client id) -> hub id), ready }
  let seq = 0;
  let discoverError;

  function openLane(name) {
    const lane = { name, clients: new Set(), reqs: new Map(), tokens: new Map(), subs: new Map(), asks: new Map(), tasks: new Map(), waiters: [], onlyProbed: true };
    lane.server = connect((m) => fromServer(lane, m), (code) => {
      if (lane.closed) return;
      lane.closed = true;
      lanes.delete(lane.name);
      for (const cid of lane.clients) { drop(cid, code); clients.delete(cid); }
    });
    lanes.set(name, lane);
    return lane;
  }

  function enter(cid, lane) {
    const client = clients.get(cid);
    client.lane = lane;
    client.ready = lane.name === 'modern';
    lane.clients.add(cid);
  }

  function request(lane, cid, msg, params = msg.params) {
    const hubId = ++seq;
    if (anyFolder) params = withoutRoots(params);
    const entry = { cid, id: msg.id, method: msg.method, uri: params?.uri, logs: params?._meta?.[LOG_LEVEL] !== undefined };
    const token = params?._meta?.progressToken;
    if (token !== undefined) {
      lane.tokens.set(hubId, { cid, token });
      params = { ...params, _meta: { ...params._meta, progressToken: hubId } };
    }
    lane.reqs.set(hubId, entry);
    if (cid !== null) clients.get(cid).ids.set(key(msg.id), hubId);
    lane.server.send(rpc({ id: hubId, method: msg.method, ...(params !== undefined && { params }) }));
  }

  function initialize(cid, msg) {
    const client = clients.get(cid);
    const { clientInfo, _meta, ...params } = msg.params ?? {};
    if (anyFolder && params.capabilities?.roots) {
      const { roots, ...rest } = params.capabilities;
      params.capabilities = rest;
    }
    const digest = stable(params);
    const probe = client.lane?.name === 'modern' ? client.lane : null;
    let lane = lanes.get(digest);
    if (probe) {
      probe.clients.delete(cid);
      if (!probe.clients.size && probe.onlyProbed) {
        lanes.delete('modern');
        if (lane) { probe.closed = true; probe.server.close(); } else {
          // A legacy server that only saw the refused probe is as good as new.
          lane = probe;
          lane.name = digest;
          lanes.set(digest, lane);
        }
      }
    }
    lane ??= openLane(digest);
    enter(cid, lane);
    if (lane.init) {
      client.ready = true;
      return send(cid, rpc({ id: msg.id, result: lane.init }));
    }
    lane.waiters.push({ cid, id: msg.id });
    if (lane.initializing) return;
    lane.initializing = true;
    const full = { ...msg.params, ...params };
    request(lane, null, msg, full);
  }

  function fromClient(cid, msg) {
    const client = clients.get(cid);
    if (!client || !msg || typeof msg !== 'object') return;
    const { method, id, params } = msg;
    if (method === 'initialize' && id != null) return initialize(cid, msg);
    if (method === 'server/discover' && id != null && !client.lane && discoverError) {
      return send(cid, rpc({ id, error: discoverError }));
    }
    if (!client.lane) {
      if (method === undefined || (id === undefined && method === 'notifications/cancelled')) return;
      enter(cid, lanes.get('modern') ?? openLane('modern'));
    }
    const { lane } = client;
    if (method !== 'server/discover') lane.onlyProbed = false;

    if (method === undefined) { // answer to a server request: only the asked client counts
      if (lane.asks.get(key(id)) === cid) { lane.asks.delete(key(id)); lane.server.send(msg); }
    } else if (id !== undefined) {
      if (method === 'resources/subscribe') {
        const set = lane.subs.get(params?.uri) ?? new Set();
        lane.subs.set(params?.uri, set.add(cid));
      } else if (method === 'resources/unsubscribe') {
        const set = lane.subs.get(params?.uri);
        set?.delete(cid);
        if (set?.size) return send(cid, rpc({ id, result: {} }));
        lane.subs.delete(params?.uri);
      }
      request(lane, cid, msg);
    } else if (method === 'notifications/cancelled') {
      const hubId = client.ids.get(key(params?.requestId));
      if (hubId === undefined) return;
      client.ids.delete(key(params.requestId));
      lane.reqs.delete(hubId);
      lane.tokens.delete(hubId);
      lane.server.send(rpc({ method, params: { ...params, requestId: hubId } }));
    } else if (method === 'notifications/initialized') {
      if (!lane.initialized) { lane.initialized = true; lane.server.send(msg); }
    } else {
      lane.server.send(msg);
    }
  }

  function response(lane, msg) {
    const entry = lane.reqs.get(msg.id);
    if (!entry) return;
    lane.reqs.delete(msg.id);
    if (entry.method === 'initialize') {
      lane.tokens.delete(msg.id);
      for (const { cid, id } of lane.waiters) {
        const client = clients.get(cid);
        if (client && msg.result) client.ready = true;
        send(cid, { ...msg, id });
      }
      lane.waiters = [];
      lane.init = msg.result;
      lane.initializing = false;
      return;
    }
    if (entry.method === 'server/discover' && msg.error && !MODERN_ERRORS.includes(msg.error.code)) discoverError = msg.error;
    if (entry.cid === null) return;
    clients.get(entry.cid)?.ids.delete(key(entry.id));
    // A task's progress token stays valid after the CreateTaskResult.
    const taskId = msg.result?.task?.taskId;
    if (taskId !== undefined) lane.tasks.set(taskId, entry.cid);
    else lane.tokens.delete(msg.id);
    if (entry.method === 'resources/subscribe' && msg.error) lane.subs.get(entry.uri)?.delete(entry.cid);
    let out = { ...msg, id: entry.id };
    if (msg.result?._meta?.[SUB] !== undefined) out.result = withSub(msg.result, entry.id);
    send(entry.cid, out);
  }

  // Clients with a running request; long-lived listen streams do not count.
  const busy = (lane, filter = () => true) => [...new Set([...lane.reqs.values()]
    .filter((e) => e.cid !== null && e.method !== 'subscriptions/listen' && filter(e)).map((e) => e.cid))];
  const broadcast = (lane, msg) => { for (const cid of lane.clients) if (clients.get(cid)?.ready) send(cid, msg); };

  function serverRequest(lane, msg) {
    if (msg.method === 'ping') return lane.server.send(rpc({ id: msg.id, result: {} }));
    const task = msg.params?._meta?.[TASK]?.taskId;
    const active = busy(lane);
    let cid;
    if (task !== undefined && lane.tasks.has(task)) cid = lane.tasks.get(task);
    else if (active.length === 1) [cid] = active;
    else if (msg.method === 'roots/list') cid = active[0] ?? [...lane.clients][0];
    else if (lane.clients.size === 1) [cid] = lane.clients;
    if (!clients.has(cid)) return lane.server.send(fail(msg.id, 'cannot tell which session this server request belongs to'));
    lane.asks.set(key(msg.id), cid);
    send(cid, msg);
  }

  function notification(lane, msg) {
    const { method, params } = msg;
    const to = (cid, p = params) => { if (cid !== undefined && clients.has(cid)) send(cid, { ...msg, params: p }); };
    const sub = params?._meta?.[SUB];
    if (sub !== undefined) {
      const entry = lane.reqs.get(sub);
      if (entry) to(entry.cid, withSub(params, entry.id));
    } else if (method === 'notifications/progress') {
      const t = lane.tokens.get(params?.progressToken);
      if (t) to(t.cid, { ...params, progressToken: t.token });
    } else if (method === 'notifications/cancelled') {
      const asked = lane.asks.get(key(params?.requestId));
      if (asked !== undefined) {
        lane.asks.delete(key(params.requestId));
        return to(asked);
      }
      const entry = lane.reqs.get(params?.requestId);
      // Of our requests a server may only cancel a listen stream; other ids are its own numbering.
      if (entry?.method === 'subscriptions/listen') to(entry.cid, { ...params, requestId: entry.id });
    } else if (method === 'notifications/resources/updated') {
      // The updated URI may be a sub-resource of the subscribed one.
      const found = lane.subs.has(params?.uri) ? lane.subs.get(params.uri)
        : new Set([...lane.subs].filter(([uri]) => String(params?.uri).startsWith(String(uri).replace(/\/?$/, '/'))).flatMap(([, set]) => [...set]));
      for (const cid of found) to(cid);
    } else if (method === 'notifications/message') {
      const modern = lane.name === 'modern'; // there, logs are opt-in per request
      const active = busy(lane, modern ? (e) => e.logs : undefined);
      if (active.length === 1) to(active[0]);
      else if (!modern) broadcast(lane, msg);
    } else {
      const owner = lane.tasks.get(params?.taskId);
      if (method.startsWith('notifications/tasks') && owner !== undefined) to(owner);
      else broadcast(lane, msg);
    }
  }

  function fromServer(lane, msg) {
    if (lane.closed || !msg || typeof msg !== 'object') return;
    if (typeof msg.method !== 'string') response(lane, msg);
    else if (msg.id !== undefined) serverRequest(lane, msg);
    else notification(lane, msg);
  }

  function leave(cid) {
    const client = clients.get(cid);
    clients.delete(cid);
    const lane = client?.lane;
    if (!lane) return;
    lane.clients.delete(cid);
    lane.waiters = lane.waiters.filter((w) => w.cid !== cid);
    for (const [hubId, entry] of lane.reqs) {
      if (entry.cid !== cid) continue;
      lane.reqs.delete(hubId);
      lane.server.send(rpc({ method: 'notifications/cancelled', params: { requestId: hubId, reason: 'client disconnected' } }));
    }
    for (const [hubId, t] of lane.tokens) if (t.cid === cid) lane.tokens.delete(hubId);
    for (const [taskId, owner] of lane.tasks) if (owner === cid) lane.tasks.delete(taskId);
    for (const [uri, set] of lane.subs) {
      if (!set.delete(cid) || set.size) continue;
      lane.subs.delete(uri);
      request(lane, null, { id: null, method: 'resources/unsubscribe' }, { uri });
    }
    for (const [k, owner] of lane.asks) {
      if (owner !== cid) continue;
      lane.asks.delete(k);
      lane.server.send(fail(JSON.parse(k), 'the session that was asked has disconnected'));
    }
  }

  return {
    join: (cid) => clients.set(cid, { lane: null, ids: new Map(), ready: false }),
    fromClient,
    leave,
    stop: () => { for (const lane of lanes.values()) lane.server.close(); },
  };
}
