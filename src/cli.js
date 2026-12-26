import { VERSION } from './link.js';
import { USAGE, run } from './run.js';

// Each command takes the remaining arguments and returns (a promise of) the exit code.
const commands = {
  run,
  __hub: async ([mode]) => (await import('./hub.js')).main(mode),
};

export async function main([name, ...rest]) {
  if (name === '--version') return void console.log(VERSION);
  if (!Object.hasOwn(commands, name ?? '')) {
    const help = name === '--help' || name === '-h';
    (help ? process.stdout : process.stderr).write(`${USAGE}\n`);
    return help ? 0 : 2;
  }
  return commands[name](rest);
}
