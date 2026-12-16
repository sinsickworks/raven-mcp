#!/usr/bin/env node
import { main } from '../src/cli.js';

const code = await main();
// Long-running commands (up, relay, mcp) never resolve; the rest end here.
process.exitCode = code;
