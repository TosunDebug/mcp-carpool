// `on` routes one config entry through the shim; `off` puts the original command and args back.
import fs from 'node:fs';
import os from 'node:os';
import { VERSION } from './link.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { locations, readConfig, writeAtomic, parseEntries, tomlStatements, wrap, unwrap } from './clients.js';
import { identify, keepsState, carpoolRole, baseName, SAFE_NAME, printable } from './servers.js';

export const on = (argv, io) => toggle('on', argv, io);
export const off = (argv, io) => toggle('off', argv, io);

const values = (e) => [e.command.value, ...(e.args?.items.map((i) => i.value) ?? [])];
const isWrapped = (e) => baseName(e.command.value) === 'node' && /[\\/]\.mcp-carpool[\\/]/.test(e.args?.items[0]?.value ?? '') && carpoolRole(values(e)) === 'shim';
const real = (e) => (isWrapped(e) ? values(e).slice(values(e).indexOf('--') + 1) : values(e));
const id = (e) => `${e.scope}\n${e.name}`;

// What to do with one entry: 'apply', 'already', or a reason to leave it alone.
function decide(mode, e, { force, refresh, shim }) {
  if (e.url) return { refuse: 'it is a remote (url) server, which is not started once per session' };
  if (refresh) {
    if (e.problem || !isWrapped(e)) return { refuse: 'refresh only updates existing shared entries' };
    const old = e.args.items[0].value;
    // Change only the version component of an installed copy in this home.
    const version = path.basename(path.dirname(path.dirname(old)));
    const base = path.dirname(path.dirname(path.dirname(shim)));
    if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version) ||
        old !== path.join(base, version, 'bin', path.basename(shim)) || !real(e).length) {
      return { refuse: 'not a recognized installed copy for this user' };
    }
    return old === shim ? { already: true } : { apply: true };
  }
  if (e.problem) return { manual: e.problem };
  if (isWrapped(e) === (mode === 'on')) return { already: true };
  if (mode === 'on' && !force && keepsState(e.name, identify(real(e)))) {
    return { refuse: 'it keeps state (browser, project, files, shell or terminal, remote connection, notebook or app session), so sharing would mix sessions; --force overrides' };
  }
  return { apply: true };
}

// The copy under the home directory is what configs point at, so it survives npx cache cleanups.
function installation(io, home) {
  const root = io.root ?? fileURLToPath(new URL('..', import.meta.url));
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  const dir = path.join(home, '.mcp-carpool', pkg.version);
  const shim = path.join(dir, typeof pkg.bin === 'string' ? pkg.bin : Object.values(pkg.bin)[0]);
  let installed = false;
  const install = () => {
    if (installed || path.resolve(root) === path.resolve(dir)) return;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    for (const part of ['package.json', 'bin', 'src']) fs.cpSync(path.join(root, part), path.join(dir, part), { recursive: true });
    installed = true;
  };
  return { shim, install };
}

// Throws unless the edit changed exactly the command and args of this one entry.
function verify(before, after, format, old, expected) {
  const found = parseEntries(after, format).find((e) => id(e) === id(old));
  let same = found && isDeepStrictEqual(values(found), expected);
  if (same && format === 'json') {
    const a = JSON.parse(before);
    const b = JSON.parse(after);
    const [x, y] = [a, b].map((root) => old.key.reduce((node, k) => node[k], root));
    for (const k of ['command', 'args']) {
      if (k in y) x[k] = y[k];
      else delete x[k];
    }
    same = isDeepStrictEqual(a, b);
  } else if (same) {
    const rest = (text) => tomlStatements(text)
      .filter((s) => !(s.path.length === 3 && s.path[0] === 'mcp_servers' && s.path[1] === old.name && ['command', 'args'].includes(s.path[2])))
      .map((s) => [s.path, s.value && text.slice(s.value.start, s.value.end)]);
    same = isDeepStrictEqual(rest(before), rest(after));
  }
  if (!same) throw new Error('the edit could not be verified');
}

function runFlags(e, options) {
  const names = [...new Set([...e.envNames, ...(options.env ?? [])])];
  return [...(options['any-folder'] ? ['--any-folder'] : []), ...names.flatMap((n) => ['--env', n])];
}

function edit(mode, text, format, target, options) {
  const e = parseEntries(text, format).find((x) => id(x) === id(target));
  if (!e || !decide(mode, e, options).apply) return text;
  let next;
  let expected;
  if (options.refresh) {
    const item = e.args.items[0];
    next = text.slice(0, item.start) + JSON.stringify(options.shim) + text.slice(item.end);
    expected = values(e);
    expected[1] = options.shim;
  } else if (mode === 'on') {
    const flags = runFlags(e, options);
    const prefix = [options.shim, 'run', ...flags, '--'];
    next = wrap(text, e, prefix, format);
    expected = ['node', ...prefix, ...values(e)];
    const back = parseEntries(next, format).find((x) => id(x) === id(e));
    if (unwrap(next, back, format) !== text) throw new Error('off could not restore this entry exactly');
  } else {
    next = unwrap(text, e, format);
    expected = real(e);
  }
  verify(text, next, format, e, expected);
  return next;
}

// Returns the targets it changed (or, on a dry run, would change).
function rewrite(mode, { file, format }, targets, options, io) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const { buffer, bom, text } = readConfig(file);
    let next = text;
    const changed = [];
    for (const target of targets) {
      const after = edit(mode, next, format, target, options);
      if (after !== next) changed.push(target);
      next = after;
    }
    if (!changed.length || options['dry-run']) return changed;
    options.install?.();
    if (writeAtomic(file, buffer, bom + next, io.beforeRename)) return changed;
  }
  throw new Error('the file kept changing while being edited; close the app that writes it and retry');
}

async function toggle(mode, argv, io) {
  const say = (line) => io.stdout.write(`${printable(line)}\n`);
  const complain = (line) => io.stderr.write(`${printable(line)}\n`);
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        client: { type: 'string' },
        file: { type: 'string' },
        'dry-run': { type: 'boolean' },
        ...(mode === 'on' && { refresh: { type: 'boolean' }, env: { type: 'string', multiple: true }, force: { type: 'boolean' }, 'any-folder': { type: 'boolean' } }),
      },
    });
  } catch {
    parsed = null;
  }
  if (parsed?.positionals.length !== 1) {
    complain(`usage: mcp-carpool ${mode} <server> [--client claude|cursor|codex] [--file path] [--dry-run]${mode === 'on' ? ' [--force] [--any-folder] [--env NAME]... | --refresh' : ''}`);
    return 2;
  }
  const { values: options, positionals: [wanted] } = parsed;
  if (options.refresh && (options.force || options['any-folder'] || options.env)) {
    complain('--refresh preserves existing options. Do not combine it with --env, --force or --any-folder.');
    return 2;
  }
  if (options.env?.some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) {
    complain('Expected --env NAME (a variable name, never a value).');
    return 2;
  }
  const home = io.homedir ?? os.homedir();
  const cwd = io.cwd ?? process.cwd();
  let failed = false;

  const all = [];
  for (const location of locations({ homedir: home, cwd, env: io.env ?? process.env })) {
    if (options.client && location.client !== options.client) continue;
    if (options.file && path.relative(path.resolve(cwd, options.file), location.file) !== '') continue;
    try {
      for (const e of parseEntries(readConfig(location.file).text, location.format)) all.push({ ...e, location });
    } catch (error) {
      complain(`Skipped ${location.file}: ${error.code ?? error.message}. Nothing in it was changed.`);
      failed = true;
    }
  }
  let matches = all.filter((e) => e.name === wanted);
  if (!matches.length) matches = all.filter((e) => e.command && !e.problem && identify(real(e)) === wanted);
  if (!matches.length) {
    complain(`No server named "${wanted}" in the supported config files.`);
    const names = [...new Set(all.map((e) => e.name))];
    if (names.length) complain(`Found: ${names.join(', ')}`);
    return 1;
  }
  if (mode === 'on') Object.assign(options, installation(io, home));
  const label = (e) => `${e.name} [${e.location.client}, ${e.scope}] in ${e.location.file}`;
  const relative = (e) => path.relative(cwd, e.location.file).replaceAll('\\', '/');
  const commitWarning = (e) => complain(`Do not commit ${relative(e)}: it now contains a path that only works on this computer.`);

  // A project file is changed only when --file names it.
  const shared = mode === 'on' && !options.file
    ? matches.filter((e) => e.location.project && (({ apply, manual }) => apply || manual)(decide(mode, e, options)))
    : [];
  matches = matches.filter((e) => !shared.includes(e));
  if (shared.length && !matches.length) failed = true;
  for (const e of shared) {
    complain(`${matches.length ? 'Skipped' : 'Refused'}: ${label(e)}: the file is shared with your team, and "on" would write a path that only works on this computer.`);
    const flags = options.refresh ? ' --refresh' : `${options.force ? ' --force' : ''}${options['any-folder'] ? ' --any-folder' : ''}`;
    const envFlags = (options.env ?? []).map((name) => ` --env ${name}`).join('');
    complain(SAFE_NAME.test(e.name)
      ? `  To change it anyway: npx mcp-carpool@${VERSION} on ${e.name} --file ${relative(e)}${flags}${envFlags}`
      : `  To change it anyway, add --file ${relative(e)} to your command.`);
  }

  if (matches.length > 1) say(`"${wanted}" is defined ${matches.length} times; applying to every one (narrow with --client or --file).`);

  const files = new Map();
  for (const e of matches) {
    const d = decide(mode, e, options);
    if (d.already && options.refresh) {
      // A config can still point to this version after its local copy was removed.
      try {
        if (!options['dry-run']) options.install();
        say(`${options['dry-run'] ? 'Would reinstall' : 'Reinstalled'}: ${label(e)} (same version, config unchanged)`);
      } catch (error) {
        failed = true;
        complain(`Failed to reinstall the local copy: ${error.code ?? 'copy failed'}.`);
      }
      continue;
    }
    if (d.already) {
      const flags = mode === 'on' ? values(e).slice(2, values(e).indexOf('--')) : [];
      const anyFolder = flags.includes('--any-folder');
      if (options.env?.some((name) => !flags.some((arg, i) => arg === '--env' && flags[i + 1] === name))) {
        complain(`Already on without --env for a requested name: ${label(e)}. Run "off" first, then "on" with all desired flags.`);
        failed = true;
        continue;
      }
      if (options['any-folder'] && !anyFolder) {
        failed = true;
        complain(`Already on without --any-folder: ${label(e)}. Run "off" first, then "on" with --any-folder.`);
      } else say(`Already ${mode}: ${label(e)}${anyFolder ? ' (--any-folder)' : ''}`);
    }
    else if (d.apply) files.set(e.location.file, [...(files.get(e.location.file) ?? []), e]);
    else {
      failed = true;
      if (d.refuse) complain(`Refused: ${label(e)}: ${d.refuse}.`);
      else {
        complain(`Not touched: ${label(e)}: ${d.manual}. Edit it by hand:`);
        const flags = runFlags(e, options)
          .map((f) => `${JSON.stringify(f)}, `).join('');
        if (mode === 'off') complain('  set command and args back to what follows "--" in args');
        else {
          complain('  command = "node"');
          complain(`  args = [${JSON.stringify(options.shim)}, "run", ${flags}"--", "<your current command>", <your current args>]`);
          if (d.manual.startsWith('uses envFile')) complain('  Add "--env", "<NAME>" before "--" for every variable in the env file, or projects with different values will share one process.');
          if (e.location.project) commitWarning(e);
          // The lines above point at the installed copy, so it has to exist.
          try {
            if (!options['dry-run']) options.install();
          } catch (error) {
            complain(`Failed: could not install ${options.shim}: ${error.code ?? error.message}.`);
          }
        }
      }
    }
  }

  let changed = false;
  for (const targets of files.values()) {
    let done;
    try {
      done = rewrite(mode, targets[0].location, targets, options, io);
    } catch (error) {
      complain(`Failed: ${targets[0].location.file}: ${error.code ?? error.message}. The file was not changed.`);
      failed = true;
      continue;
    }
    for (const e of targets) {
      if (!done.includes(e)) {
        complain(`Not changed: ${label(e)}: the file changed while this command ran; run it again.`);
        failed = true;
        continue;
      }
      changed = true;
      const action = options.refresh ? 'refresh' : `turn ${mode}`;
      const doneText = options.refresh ? 'Refreshed' : `Turned ${mode}`;
      say(`${options['dry-run'] ? `Would ${action}` : doneText}: ${label(e)}`);
      if (mode === 'on' && e.location.project && !options['dry-run']) commitWarning(e);
    }
  }
  if (changed && options['dry-run']) say('Dry run: nothing was written.');
  else if (changed) say(mode === 'on'
    ? 'Applies to agent sessions started from now on; open sessions keep their own copy.'
    : 'Applies to agent sessions started from now on; open sessions keep using the shared process.');
  return failed ? 1 : 0;
}

// Inspect configuration only. Do not stat paths supplied by an arbitrary config:
// recognize the same per-user installation layout as --refresh first.
function entryStatus(e, shim) {
  if (e.url) return 'remote';
  if (e.problem) return 'manual';
  if (!isWrapped(e)) return 'direct';
  const result = decide('on', e, { refresh: true, shim });
  if (result.refuse) return 'manual';
  try {
    const file = e.args.items[0].value;
    const dir = path.dirname(path.dirname(file));
    for (const required of [file, path.join(dir, 'package.json'), path.join(dir, 'src', 'cli.js')]) {
      if (!fs.statSync(required).isFile()) return 'missing';
      fs.accessSync(required, fs.constants.R_OK);
    }
  } catch (error) {
    return ['ENOENT', 'ENOTDIR'].includes(error.code) ? 'missing' : 'unreadable';
  }
  return result.already ? 'current' : 'other-version';
}

export function status(argv, io) {
  let opts;
  try {
    opts = parseArgs({ args: argv, options: { client: { type: 'string' }, json: { type: 'boolean' } } }).values;
    if (opts.client !== undefined && !['claude', 'cursor', 'codex'].includes(opts.client)) throw new Error();
  } catch {
    io.stderr.write('usage: mcp-carpool status [--client claude|cursor|codex] [--json]\n');
    return 2;
  }
  const home = io.homedir ?? os.homedir();
  const { shim } = installation(io, home);
  const entries = [];
  const errors = [];
  const configs = locations({ homedir: home, cwd: io.cwd ?? process.cwd(), env: io.env ?? process.env });
  for (const loc of configs) {
    if (opts.client && loc.client !== opts.client) continue;
    try {
      const servers = parseEntries(readConfig(loc.file).text, loc.format);
      for (const e of servers) {
        const scope = loc.project || e.scope.startsWith('project ') ? 'project' : 'user';
        const server = SAFE_NAME.test(e.name) && !e.name.includes('/') ? e.name : '[hidden]';
        entries.push({ client: loc.client, scope, server, state: entryStatus(e, shim) });
      }
    } catch {
      errors.push({ client: loc.client, scope: loc.project ? 'project' : 'user', state: 'config-error' });
    }
  }
  if (opts.json) io.stdout.write(JSON.stringify({ entries, errors }) + '\n');
  else {
    for (const e of entries) io.stdout.write(`${e.client} (${e.scope}) ${e.server}: ${e.state}\n`);
    for (const e of errors) io.stderr.write(`${e.client} (${e.scope}): config-error\n`);
    if (!entries.length && !errors.length) io.stdout.write('No matching server entries found.\n');
  }
  return errors.length || entries.some(e => ['missing', 'unreadable'].includes(e.state)) ? 1 : 0;
}
