#!/usr/bin/env node
// Use Raven's verdict as a gate, for example before a script hands work over:
// exit 0 when every change sent to a peer was applied or skipped, 1 when the
// evidence shows a failure, 2 while something is still pending.
//
//   node examples/delivery-gate.js --home <node home> --peer busan

import { parseArgs } from 'node:util';
import { EXIT, connectControl, defaultHome, formatWhy } from '../src/index.js';

const { values } = parseArgs({ options: { home: { type: 'string' }, peer: { type: 'string' } } });
if (!values.peer) {
  console.error('usage: delivery-gate.js --peer <name> [--home <dir>]');
  process.exit(EXIT.usage);
}
const control = await connectControl(values.home ?? defaultHome(), 'admin');
const why = await control.call('why', { peer: values.peer, since: 'all' });
control.close();
console.log(formatWhy(why));
process.exitCode = EXIT[why.status];
