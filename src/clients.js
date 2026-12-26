// Finds agent config files and edits one server entry by splicing text, so everything else survives byte for byte.
import fs from 'node:fs';
import path from 'node:path';

// "project" files sit in the working folder and are shared with the team.
export function locations({ homedir, cwd, env = process.env }) {
  // Both CLIs keep their user file elsewhere when these are set.
  const moved = (name, fallback) => (env[name] ? path.resolve(cwd, env[name]) : fallback);
  const list = [
    ['claude', path.join(moved('CLAUDE_CONFIG_DIR', homedir), '.claude.json'), 'json'],
    ['claude', path.join(cwd, '.mcp.json'), 'json', true],
    ['cursor', path.join(homedir, '.cursor', 'mcp.json'), 'json'],
    ['cursor', path.join(cwd, '.cursor', 'mcp.json'), 'json', true],
    ['codex', path.join(moved('CODEX_HOME', path.join(homedir, '.codex')), 'config.toml'), 'toml'],
  ].map(([client, file, format, project = false]) => ({ client, file, format, project }));
  return list.filter((l, i) => list.findIndex((o) => path.relative(o.file, l.file) === '') === i && fs.existsSync(l.file));
}

export function readConfig(file) {
  const buffer = fs.readFileSync(file);
  const raw = buffer.toString('utf8');
  if (!Buffer.from(raw).equals(buffer)) throw new Error('not valid UTF-8');
  const bom = raw.startsWith('\uFEFF') ? '\uFEFF' : '';
  return { buffer, bom, text: raw.slice(bom.length) };
}

// Returns false when the file changed since it was read; the caller starts over.
export function writeAtomic(file, expected, content, beforeRename) {
  const target = fs.realpathSync(file);
  const { mode } = fs.statSync(target);
  const tmp = `${target}.mcp-carpool-${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { flag: 'wx', mode });
    fs.chmodSync(tmp, mode);
    beforeRename?.(target);
    for (let attempt = 0; ; attempt++) {
      if (!fs.readFileSync(target).equals(expected)) return false;
      try {
        fs.renameSync(tmp, target);
        return true;
      } catch (error) {
        // Windows refuses the rename while another process has the file open.
        if (attempt >= 20 || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
      }
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function parseEntries(text, format) {
  return format === 'json' ? jsonEntries(text) : tomlEntries(text);
}

const isString = (n) => n?.type === 'string' && !n.multiline;

function entry(name, scope, key, command, args, { envNames = [], url = false, problem = null } = {}) {
  if (!url && !problem) {
    if (!isString(command)) problem = 'command is not a plain string';
    else if (args && !(args.type === 'array' && args.items.every(isString))) problem = 'args is not a list of plain strings';
  }
  return { name, scope, key, command, args, envNames, url, problem };
}

// ---- JSON ----

function jsonTree(text) {
  try {
    JSON.parse(text);
  } catch {
    // The parser's own message quotes the file, which may hold secrets.
    throw new Error('not valid JSON');
  }
  let i = 0;
  const space = () => { while (/[\s,:]/.test(text[i])) i++; };
  const node = () => {
    space();
    const start = i;
    const c = text[i];
    const n = { start };
    if (c === '"') {
      for (i++; text[i] !== '"'; i++) if (text[i] === '\\') i++;
      i++;
      Object.assign(n, { type: 'string', value: JSON.parse(text.slice(start, i)) });
    } else if (c === '{' || c === '[') {
      i++;
      const items = [];
      const members = new Map();
      for (space(); text[i] !== '}' && text[i] !== ']'; space()) {
        if (c === '[') items.push(node());
        else {
          const key = node();
          members.set(key.value, { ...node(), keyStart: key.start });
        }
      }
      i++;
      Object.assign(n, c === '[' ? { type: 'array', items } : { type: 'object', members });
    } else {
      while (i < text.length && !/[\s,\]}]/.test(text[i])) i++;
      n.type = 'other';
    }
    n.end = i;
    return n;
  };
  return node();
}

function jsonEntries(text) {
  const root = jsonTree(text);
  const out = [];
  const collect = (holder, scope, keys) => {
    for (const [name, s] of holder?.members?.get('mcpServers')?.members ?? []) {
      if (s.type !== 'object') continue;
      const get = (k) => s.members.get(k);
      const type = get('type')?.value;
      let problem = null;
      // The env file's values cannot be part of the hub key, so two projects could end up in one process.
      if (get('envFile')) problem = 'uses envFile, whose values cannot be kept apart between projects';
      const args = get('args');
      out.push(entry(name, scope, [...keys, 'mcpServers', name], get('command'), args && { ...args, keyStart: args.keyStart }, {
        envNames: [...(get('env')?.members?.keys() ?? [])],
        url: Boolean(get('url')) || (type !== undefined && type !== 'stdio'),
        problem,
      }));
    }
  };
  collect(root, 'user', []);
  for (const [dir, project] of root.members?.get('projects')?.members ?? []) collect(project, `project ${dir}`, ['projects', dir]);
  return out;
}

// ---- TOML ----

export function tomlStatements(text) {
  let i = 0;
  const fail = () => { throw new Error(`unreadable TOML at line ${text.slice(0, i).split('\n').length}`); };
  const skip = (newlines) => {
    for (;;) {
      if (text[i] === '#') while (i < text.length && text[i] !== '\n') i++;
      else if (text[i] === ' ' || text[i] === '\t' || (newlines && (text[i] === '\n' || text[i] === '\r'))) i++;
      else return;
    }
  };
  const eat = (c) => { if (text[i] !== c) fail(); i++; };
  const string = () => {
    const start = i;
    const q = text[i];
    const multiline = text.startsWith(q.repeat(3), i);
    const close = multiline ? q.repeat(3) : q;
    for (i += close.length; !text.startsWith(close, i); i++) {
      if (i >= text.length || (!multiline && text[i] === '\n')) fail();
      if (q === '"' && text[i] === '\\') i++;
    }
    i += close.length;
    while (multiline && text[i] === q) i++;
    let value = text.slice(start + close.length, i - close.length);
    if (q === '"' && !multiline) {
      try { value = JSON.parse(text.slice(start, i)); } catch { fail(); }
    }
    return { type: 'string', start, end: i, value, multiline };
  };
  const keyPath = () => {
    const keys = [];
    for (;;) {
      skip(false);
      if (text[i] === '"' || text[i] === "'") keys.push(string().value);
      else {
        const m = /[A-Za-z0-9_-]+/y;
        m.lastIndex = i;
        const found = m.exec(text) ?? fail();
        keys.push(found[0]);
        i = m.lastIndex;
      }
      skip(false);
      if (text[i] !== '.') return keys;
      i++;
    }
  };
  const value = () => {
    const start = i;
    if (text[i] === '"' || text[i] === "'") return string();
    if (text[i] === '[') {
      i++;
      const items = [];
      for (skip(true); text[i] !== ']'; skip(true)) {
        items.push(value());
        skip(true);
        if (text[i] !== ']') eat(',');
      }
      i++;
      return { type: 'array', start, end: i, items };
    }
    if (text[i] === '{') {
      i++;
      const members = [];
      for (skip(true); text[i] !== '}'; skip(true)) {
        const keys = keyPath();
        eat('=');
        skip(false);
        members.push({ keys, value: value() });
        skip(true);
        if (text[i] !== '}') eat(',');
      }
      i++;
      return { type: 'inline', start, end: i, members };
    }
    while (i < text.length && !/[,\]}#\r\n]/.test(text[i])) i++;
    if (!text.slice(start, i).trim()) fail();
    return { type: 'other', start, end: start + text.slice(start, i).trimEnd().length };
  };

  const out = [];
  let table = { path: [], id: 0 };
  for (skip(true); i < text.length; skip(true)) {
    if (text[i] === '[') {
      const array = text[i + 1] === '[';
      i += array ? 2 : 1;
      table = { path: keyPath(), id: table.id + 1, array };
      eat(']');
      if (array) eat(']');
      out.push({ header: true, path: table.path, array });
    } else {
      const keyStart = i;
      const keys = keyPath();
      eat('=');
      skip(false);
      out.push({ path: [...table.path, ...keys], keys, table, keyStart, value: value() });
    }
    skip(false);
    if (i < text.length && text[i] !== '\n' && text[i] !== '\r') fail();
  }
  return out;
}

function tomlEntries(text) {
  const statements = tomlStatements(text);
  const names = new Set();
  const inline = new Map();
  for (const s of statements) {
    if (s.path[0] !== 'mcp_servers') continue;
    if (s.path.length > 1) names.add(s.path[1]);
    if (s.header) continue;
    const found = s.path.length === 1 ? s.value.members?.map((m) => [m.keys[0], m.value]) : s.path.length === 2 ? [[s.path[1], s.value]] : [];
    for (const [name, v] of found ?? []) {
      names.add(name);
      inline.set(name, v);
    }
  }
  return [...names].map((name) => {
    const mine = statements.filter((s) => s.path[0] === 'mcp_servers' && s.path[1] === name);
    const headers = mine.filter((s) => s.header && s.path.length === 2);
    const direct = (k) => mine.find((s) => !s.header && s.table.path.length === 2 && s.keys.length === 1 && s.keys[0] === k);
    const command = direct('command');
    const args = direct('args');
    const members = inline.get(name)?.members ?? [];
    const has = (k) => mine.some((s) => !s.header && s.path[2] === k) || members.some((m) => m.keys[0] === k);

    const envNames = [];
    let remote = false;
    for (const v of direct('env_vars')?.value.items ?? []) {
      if (v.type === 'string') envNames.push(v.value);
      const field = (k) => v.members?.find((m) => m.keys[0] === k)?.value.value;
      if (field('name')) envNames.push(field('name'));
      if (field('source') === 'remote') remote = true;
    }
    for (const s of mine) {
      if (s.header || s.path[2] !== 'env') continue;
      if (s.path.length > 3) envNames.push(s.path[3]);
      else envNames.push(...(s.value.members?.map((m) => m.keys[0]) ?? []));
    }

    let problem = null;
    if (inline.has(name)) problem = 'defined as an inline table';
    else if (headers.length !== 1 || headers[0].array) problem = 'not a single [mcp_servers.<name>] table';
    else if ((has('command') && !command) || (has('args') && !args)) problem = 'command/args written with dotted keys';
    else if (remote || has('environment_id')) problem = 'runs in another environment';
    return entry(name, 'user', ['mcp_servers', name], command?.value, args && { ...args.value, keyStart: args.keyStart },
      { envNames: [...new Set(envNames)], url: has('url'), problem });
  });
}

// ---- edits ----

function splice(text, edits) {
  for (const [from, to, insert] of edits.sort((a, b) => b[0] - a[0] || b[1] - a[1])) text = text.slice(0, from) + insert + text.slice(to);
  return text;
}

// "args" added by us is spelled oddly on purpose: it is how unwrap knows to remove the whole key again.
const ADDED = { json: ',"args" :[', toml: 'args =[' };

// Only inserts into the args array, so the original bytes stay in place and no backup is needed.
export function wrap(text, { command, args }, prefix, format) {
  const list = [...prefix.map((p) => JSON.stringify(p)), text.slice(command.start, command.end)].join(', ');
  const edits = [[command.start, command.end, '"node"']];
  if (args) {
    edits.push([args.start + 1, args.start + 1, args.items.length ? `${list},` : list]);
  } else if (format === 'json') {
    edits.push([command.end, command.end, `${ADDED.json}${list}]`]);
  } else {
    let at = text.indexOf('\n', command.end);
    if (at < 0) at = text.length;
    else if (text[at - 1] === '\r') at--;
    edits.push([at, at, `${text.includes('\r\n') ? '\r\n' : '\n'}${ADDED.toml}${list}]`]);
  }
  return splice(text, edits);
}

// Where the comma after an array item is, past line breaks and TOML comments; -1 if there is none.
function commaAfter(text, from) {
  const comma = /(?:\s|#[^\n]*\n)*,/y;
  comma.lastIndex = from;
  return comma.test(text) ? comma.lastIndex - 1 : -1;
}

export function unwrap(text, { command, args }, format) {
  const at = args.items.findIndex((i) => i.value === '--') + 1;
  const original = args.items[at];
  const edits = [[command.start, command.end, text.slice(original.start, original.end)]];
  const last = at === args.items.length - 1;
  const added = last && (format === 'json'
    ? text.slice(command.end, args.start + 1) === ADDED.json
    : text.slice(args.keyStart, args.start + 1) === ADDED.toml);
  if (added) {
    const from = format === 'json' ? command.end : text.lastIndexOf('\n', args.keyStart) - (text.includes('\r\n') ? 1 : 0);
    edits.push([from, args.end, '']);
  } else {
    const comma = commaAfter(text, original.end);
    if (!last) edits.push([args.start + 1, comma + 1, '']);
    else {
      edits.push([args.start + 1, original.end, '']);
      if (comma >= 0) edits.push([comma, comma + 1, '']); // a formatter added it; "[,]" is not valid
    }
  }
  return splice(text, edits);
}
