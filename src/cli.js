import { VERSION } from './link.js';
import { run } from './run.js';

const HELP = `mcp-carpool: share one MCP server process between agent sessions.

  mcp-carpool [--json]     show MCP server copies and their memory (read-only)
  mcp-carpool status [--client claude|cursor|codex] [--json]
                           check installed sharing entries without starting servers
  mcp-carpool on <server>  route a configured server through the shared process
  mcp-carpool on <server> --refresh  update an existing shim, preserving its flags
  mcp-carpool off <server> put its original command back
  mcp-carpool run [--env NAME]... [--any-folder] -- <command> [args...]
                           what "on" writes into the config
  mcp-carpool --help | --version

on and off take --client claude|cursor|codex, --file <path> and --dry-run.
on also takes --force (servers that keep state), --any-folder,
and repeatable --env NAME (group by inherited variable).
`;

const io = { stdout: process.stdout, stderr: process.stderr };
// Loaded on demand: the shim stays in memory for a whole session and needs none of this.
const scan = async (argv) => (await import('./scan.js')).scan(argv, io);

// Each command takes the remaining arguments and returns (a promise of) the exit code.
const commands = {
  run,
  status: async (argv) => (await import('./toggle.js')).status(argv, io),
  on: async (argv) => (await import('./toggle.js')).on(argv, io),
  off: async (argv) => (await import('./toggle.js')).off(argv, io),
  __hub: async ([mode]) => (await import('./hub.js')).main(mode),
};

export async function main(argv) {
  const [name, ...rest] = argv;
  if (name === '--version') return void console.log(VERSION);
  if (name === '--help' || name === '-h') return void process.stdout.write(HELP);
  if (name === undefined || name === '--json') return scan(argv);
  if (!Object.hasOwn(commands, name)) {
    process.stderr.write(HELP);
    return 2;
  }
  return commands[name](rest);
}
