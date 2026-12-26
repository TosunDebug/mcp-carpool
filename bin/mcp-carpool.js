#!/usr/bin/env node
import { main } from '../src/cli.js';

main(process.argv.slice(2)).then(
  // Not process.exit(): pending output must be flushed first.
  (code) => { if (code !== undefined) process.exitCode = code; },
  (e) => { process.stderr.write(`mcp-carpool: ${e.message}\n`); process.exitCode = 1; },
);
