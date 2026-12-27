import { test } from 'node:test';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scan, report } from '../src/scan.js';
import { group, parsePs, parseWindows } from '../src/processes.js';
import { identify, tokenize, keepsState } from '../src/servers.js';

const { version } = createRequire(import.meta.url)('../package.json');

const MB = 1024 * 1024;
const p = (pid, ppid, name, command, memory = 10, started = pid) => ({ pid, ppid, name, command, memory: memory * MB, started });
const claude = p(1, 0, 'claude.exe', 'claude.exe');
const chain = (base, parent) => [
  p(base, parent, 'cmd.exe', 'C:\\Windows\\cmd.exe /d /s /c "npx -y @upstash/context7-mcp --api-key SECRET"', 5),
  p(base + 1, base, 'node.exe', '"C:\\Program Files\\nodejs\\node.exe" C:\\n\\npm\\bin\\npx-cli.js -y @upstash/context7-mcp --api-key SECRET', 60),
  p(base + 2, base + 1, 'cmd.exe', 'cmd.exe /d /s /c context7-mcp --api-key SECRET', 5),
  p(base + 3, base + 2, 'node.exe', 'node C:\\c\\node_modules\\@upstash\\context7-mcp\\dist\\index.js --api-key SECRET', 100),
];

test('a cmd -> npx -> cmd -> node chain is one copy with all its memory', () => {
  const { servers } = group([claude, ...chain(10, 1), ...chain(20, 1)]);
  assert.deepEqual(servers.map((s) => [s.name, s.copies, s.memory / MB]), [['@upstash/context7-mcp', 2, 340]]);
});

test('agent processes, browsers, shells, tests and non-agent servers are not counted', () => {
  const { servers } = group([
    claude,
    p(2, 1, 'claude.exe', 'claude.exe --type=renderer mcp'),
    p(3, 1, 'chrome.exe', 'chrome.exe --type=renderer'),
    p(4, 1, 'bash.exe', 'bash -c "npx some-mcp"'),
    p(5, 1, 'node.exe', 'node --test test/mcp.test.js'),
    p(6, 1, 'node.exe', 'node E:\\work\\mcp-stuff\\tests\\build.js'),
    p(7, 1, 'npm.cmd', 'npm run mcp'),
    p(8, 999, 'node.exe', 'node C:\\x\\node_modules\\some-mcp\\index.js'),
    p(9, 1, 'node.exe', 'node C:\\u\\npm\\npx-cli.js github:TosunDebug/mcp-carpool'),
  ]);
  assert.deepEqual(servers, []);
});

test('a reused parent PID does not link', () => {
  const late = p(1, 0, 'claude.exe', 'claude.exe', 10, 100);
  assert.deepEqual(group([late, p(2, 1, 'node.exe', 'node some-mcp.js', 10, 50)]).servers, []);
});

test('configured commands count even without "mcp" in the name', () => {
  const list = [claude, p(2, 1, 'python.exe', 'python -m my_tool')];
  assert.deepEqual(group(list).servers, []);
  assert.equal(group(list, new Map([['my_tool', 'mine']])).servers[0].name, 'my_tool');
});

test('shim and hub are reported as shared, not as copies', () => {
  const shim = 'node C:\\Users\\u\\.mcp-carpool\\0.1.0\\bin\\mcp-carpool.js run --env K -- npx -y some-mcp';
  const { servers, shared } = group([
    claude, p(2, 1, 'node.exe', shim, 20), p(3, 1, 'node.exe', shim, 20),
    p(4, 999, 'node.exe', 'node C:\\Users\\u\\.mcp-carpool\\0.1.0\\bin\\mcp-carpool.js __hub serve', 30),
    p(6, 4, 'conhost.exe', 'conhost.exe 0x4', 0),
    p(5, 4, 'node.exe', 'node C:\\c\\node_modules\\some-mcp\\index.js', 100),
  ]);
  assert.deepEqual(servers, []);
  assert.deepEqual(shared.map((s) => [s.name, s.copies, s.sessions, s.memory / MB]), [['some-mcp', 1, 2, 170]]);
});

test('names never carry secrets or paths', () => {
  const name = (line) => identify(tokenize(line));
  assert.equal(name('npx --registry https://u:TOKEN@host/ -y pkg-mcp@1.2.3'), 'pkg-mcp');
  assert.equal(name('npx --api-key SECRET pkg-mcp'), null);
  assert.equal(name('uvx --from git+https://github.com/oraios/serena serena start-mcp-server'), 'serena');
  assert.equal(name('uvx blender-mcp==1.0'), 'blender-mcp');
  assert.equal(name('cmd /s /c ""C:\\Program Files\\nodejs\\npx.cmd" -y @playwright/mcp@latest"'), '@playwright/mcp');
  assert.equal(name('docker run -i --rm -e KEY=SECRET mcp/fetch'), 'mcp/fetch');
  assert.equal(name('bash -c "x mcp"'), null);
});

test('report: status, estimate and suggestion', () => {
  const data = report([claude, ...chain(10, 1), ...chain(20, 1), p(30, 1, 'uvx.exe', 'uvx blender-mcp', 50), p(31, 1, 'uvx.exe', 'uvx blender-mcp', 50)],
    new Map([['@upstash/context7-mcp', 'ctx'], ['blender-mcp', 'blender']]), 100_000, 'win32');
  assert.deepEqual(data.servers.map((s) => s.status), ['not known to keep state', 'keeps state']);
  assert.equal(data.estimatedSavingBytes, (340 - 170 - 40) * MB);
  assert.equal(data.suggestion, `npx mcp-carpool@${version} on ctx`);
});

test('ps and CIM output are parsed', () => {
  const [a, b] = parsePs('  10     1  2048    01:05 node x-mcp.js\n 11 10 1 2-03:00:00 /usr/bin/node y\n', 1_000_000_000);
  assert.deepEqual([a.pid, a.memory, a.started], [10, 2048 * 1024, 1_000_000_000 - 65_000]);
  assert.equal(b.started, 1_000_000_000 - (51 * 3600) * 1000);
  const [w] = parseWindows('{"ProcessId":4,"ParentProcessId":0,"Name":"System","CommandLine":null,"PrivatePageCount":5,"Created":null}');
  assert.deepEqual([w.command, w.memory, w.started], ['', 5, null]);
});

test('scan prints English text or JSON and never a command line', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carpool-scan-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const run = async (argv, list) => {
    let out = '';
    const stream = { write: (s) => { out += s; } };
    const code = await scan(argv, { stdout: stream, stderr: stream, homedir: home, cwd: home, env: {}, platform: 'linux', listProcesses: () => list });
    return { code, out };
  };
  const found = await run([], [claude, ...chain(10, 1)]);
  assert.match(found.out, /@upstash\/context7-mcp +1 +170 MB/);
  assert.match(found.out, /RSS/);
  assert.match(found.out, /estimate/);
  assert.doesNotMatch(found.out, /SECRET|npx-cli/);
  const json = await run(['--json'], [claude, ...chain(10, 1)]);
  assert.equal(JSON.parse(json.out).totalCopies, 1);
  assert.doesNotMatch(json.out, /SECRET/);
  assert.match((await run([], [claude])).out, /No MCP server processes found/);
  assert.equal((await run(['--kill'], [])).code, 2);
});

test('a bin name and its package are one server only along the same chain', () => {
  const pkg = 'node C:\\c\\node_modules\\@playwright\\mcp\\cli.js';
  const { servers } = group([
    claude,
    p(2, 1, 'cmd.exe', 'cmd.exe /d /s /c playwright-mcp'), p(3, 2, 'node.exe', pkg),
    p(4, 1, 'node.exe', pkg),
    // another server that merely starts it, and a same-named one on its own
    p(5, 1, 'node.exe', 'node my-mcp.js'), p(6, 5, 'node.exe', pkg),
    p(7, 1, 'cmd.exe', 'cmd.exe /d /s /c playwright-mcp'),
  ]);
  assert.deepEqual(servers.map((s) => [s.name, s.copies]).sort(), [['@playwright/mcp', 2], ['my-mcp', 1], ['playwright-mcp', 1]]);
});

test('a renamed row still finds its config entry', () => {
  const data = report([claude, p(2, 1, 'cmd.exe', 'cmd.exe /d /s /c context7-mcp'), p(3, 2, 'node.exe', 'node C:\\c\\node_modules\\@upstash\\context7-mcp\\dist\\index.js')],
    new Map([['context7-mcp', 'ctx']]), 100_000, 'win32');
  assert.deepEqual([data.servers[0].name, data.servers[0].configName], ['@upstash/context7-mcp', 'ctx']);
});

test('filesystem, shell, terminal, ssh and notebook servers keep state', () => {
  for (const name of ['@modelcontextprotocol/server-filesystem', 'mcp/filesystem', 'mcp-repl', 'python_repl', 'iterm-terminal', 'shell-mcp', 'mcp-shell-server',
    'powershell-mcp', 'powershell-docs', 'ssh-mcp', 'sshmcp', 'tmux-mcp', 'jupyter-mcp-server', 'mcp-notebooks', 'Terminal']) assert.equal(keepsState(name), true, name);
  for (const name of ['replicate-mcp', 'sshd-docs', 'shellcheck-mcp', 'notebooklm-mcp', 'context7-mcp', 'mcp/fetch']) assert.equal(keepsState(name), false, name);
});

test('the wording promises nothing, and only plain names from user files are suggested', async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'carpool-suggest-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const cwd = path.join(home, 'work');
  fs.mkdirSync(cwd);
  const entry = { command: 'npx', args: ['-y', '@upstash/context7-mcp'] };
  const write = (file, name) => fs.writeFileSync(file, JSON.stringify({ mcpServers: name === null ? {} : { [name]: entry } }));
  const run = async () => {
    let out = '';
    const stream = { write: (s) => { out += s; } };
    await scan([], { stdout: stream, stderr: stream, homedir: home, cwd, env: {}, platform: 'linux', listProcesses: () => [claude, ...chain(10, 1), ...chain(20, 1)] });
    return out;
  };
  write(path.join(cwd, '.mcp.json'), 'shared');
  let out = await run();
  assert.match(out, /not known to keep state/);
  assert.match(out, /Possible saving \(estimate\): \d+ MB, if the servers not known to keep state are shared and their sessions use the same folder\n/);
  assert.doesNotMatch(out, /shareable|try:/);
  assert.match(out, /No server to suggest/);

  write(path.join(home, '.claude.json'), 'ctx');
  out = await run(); // the user file's name wins over the project file's
  assert.ok(out.includes(`If ctx does not keep anything between calls, try: npx mcp-carpool@${version} on ctx\n`));

  for (const name of ['a b', 'x;rm', '$(x)', '-x', 'x\u001b[2J', 'x\n']) {
    write(path.join(home, '.claude.json'), name);
    assert.doesNotMatch(await run(), /try:/, JSON.stringify(name));
  }
});
