#!/usr/bin/env node
import { serve } from '../src/server.mjs';

// The client went away: there is nobody left to answer.
process.stdout.on('error', () => process.exit(0));

serve(process.stdin, process.stdout).catch((error) => {
  process.stderr.write(`shopkeeper-mcp: ${error?.message ?? 'unexpected failure'}\n`);
  process.exitCode = 1;
});
