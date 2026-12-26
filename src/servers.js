// Names an MCP server by its package, never by its raw command line (which may hold secrets).

const STATEFUL = /playwright|puppeteer|chrome-?devtools|browser|selenium|serena|blender|desktop-?commander|sequential-?thinking|filesystem|(?<![a-z])(?:repl|ssh|tmux|(?:power)?shell|terminal|jupyter|notebook)s?(?:mcp)?(?![a-z])/i;
const LOOKS_MCP = /(^|[^a-z])mcp([^a-z]|$)|modelcontextprotocol|context7|desktop-commander/i;
const MCP_ARG = /^(mcp|mcp-server|start-mcp-server|--mcp)$/;

// A name that can be pasted into any shell as it is.
export const SAFE_NAME = /^[A-Za-z0-9@][\w.@/-]*$/;
// For names and paths read from files: no terminal escapes or line breaks.
export const printable = (text) => String(text).replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, '?');

export const keepsState = (...names) => names.some((n) => STATEFUL.test(n ?? ''));

export function tokenize(line) {
  // cmd.exe wraps the whole command in one extra pair of quotes, which may itself contain quotes.
  const wrapped = /^("[^"]*cmd(?:\.exe)?"|\S*cmd(?:\.exe)?)((?:\s+\/[a-z])*?\s+\/c)\s+"(.*)"\s*$/i.exec(line);
  if (wrapped) return [...tokenize(wrapped[1] + wrapped[2]), ...tokenize(wrapped[3])];
  return (line.match(/(?:"[^"]*"|[^\s"])+/g) ?? []).map((t) => t.replaceAll('"', ''));
}

export const baseName = (p) => p.split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat)$/, '');

function clean(spec) {
  let s = spec ?? '';
  if (/^(git\+|https?:|github:|file:)|^\.{0,2}[\\/]|^[A-Za-z]:/.test(s)) s = s.replace(/[?#].*$/, '').replace(/[\\/]+$/, '').split(/[\\/:]/).pop().replace(/\.git(@.*)?$/, '');
  s = s.replace(/(?!^)@[^/]*$/, '').replace(/(==|>=|<=|~=|\[).*$/, '');
  return s.length <= 60 && /^@?[\w.-]+(\/[\w.-]+)?$/.test(s) ? s : null;
}

const BOOLEAN = new Set(['-y', '--yes', '-q', '--quiet', '--no-install', '--prefer-offline', '--prefer-online', '--silent', '--isolated', '--no-cache', '--refresh', '-i', '--rm', '-t', '--init', '--']);
const WITH_VALUE = new Set(['-p', '--package', '--from', '--with', '--python', '--cache', '--registry', '--index-url', '--directory', '--project', '-e', '--env', '-v', '--volume', '--mount', '--network', '--name', '--env-file']);

// First positional after a runner's own flags. An unknown flag might take a secret as its value, so give up.
function positional(args) {
  for (let i = 0; i < args.length; i++) {
    if (!args[i].startsWith('-')) return args[i];
    if (WITH_VALUE.has(args[i])) i++;
    else if (!BOOLEAN.has(args[i]) && !args[i].includes('=')) return null;
  }
  return null;
}

function scriptName(file) {
  const parts = file.split(/[\\/]/);
  const nm = parts.lastIndexOf('node_modules');
  if (nm >= 0 && parts[nm + 1] !== '.bin') return clean(parts[nm + 1]?.startsWith('@') ? `${parts[nm + 1]}/${parts[nm + 2]}` : parts[nm + 1]);
  let name = parts.pop().replace(/\.(exe|cmd|[mc]?[jt]s|py)$/i, '').replace(/-script$/, '');
  while (/^(index|main|server|cli|run|app|__main__|dist|build|src|bin|lib)$/i.test(name) && parts.length) name = parts.pop();
  return clean(name);
}

export function identify(argv) {
  if (!argv.length) return null;
  const program = baseName(argv[0]);
  let args = argv.slice(1);
  if (program === 'cmd') {
    const c = args.findIndex((a) => /^\/[ck]$/i.test(a));
    if (c < 0) return null;
    args = args.slice(c + 1);
    return identify(args.length === 1 ? tokenize(args[0]) : args);
  }
  if (/^(bash|sh|zsh|fish|powershell|pwsh)$/.test(program)) return null;
  if (['npx', 'pnpx', 'bunx', 'uvx'].includes(program)) return clean(positional(args));
  if (['npm', 'pnpm', 'yarn'].includes(program)) return /^(exec|x|dlx)$/.test(args[0]) ? clean(positional(args.slice(1))) : null;
  if (program === 'uv') {
    if (args[0] === 'tool' && args[1] === 'run') return clean(positional(args.slice(2)));
    const run = args.indexOf('run');
    return run < 0 ? null : clean(positional(args.slice(run + 1)));
  }
  if (program === 'pipx') return args[0] === 'run' ? clean(positional(args.slice(1))) : null;
  if (program === 'docker' || program === 'podman') return args[0] === 'run' ? clean(positional(args.slice(1))) : null;
  if (/^(node|bun|deno|python[\d.]*|py)$/.test(program)) {
    const python = program.startsWith('py');
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (python && a === '-m') return clean(args[i + 1]);
      if (['-e', '-p', '-c', '--eval', '--print', '--test'].includes(a)) return null;
      if (['-r', '--require', '--import', '--loader'].includes(a)) i++;
      else if (!a.startsWith('-')) {
        const runner = /^(npx|npm)-cli\.[cm]?js$/.exec(baseName(a));
        return runner ? identify([runner[1], ...args.slice(i + 1)]) : scriptName(a);
      }
    }
    return null;
  }
  return scriptName(argv[0]);
}

export const looksLikeMcp = (name, argv) => LOOKS_MCP.test(name) || argv.slice(1).some((a) => MCP_ARG.test(a));

// How a process or config entry relates to mcp-carpool itself: our shim, our hub, or neither.
export function carpoolRole(argv) {
  const script = argv.findIndex((a) => /[\\/]\.?mcp-carpool[\\/].*\.[cm]?js$|(^|[\\/])mcp-carpool(\.[cm]?js)?$/i.test(a));
  if (script < 0) return null;
  const next = argv[script + 1];
  if (next === 'run' && argv.includes('--')) return 'shim';
  return next === '__hub' ? 'hub' : null;
}
