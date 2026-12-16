#!/usr/bin/env node
// A program, not a language model, acting as the agent on a Raven node: it
// reads its inbox whenever it starts, handles each change, and checkpoints.
// This is the session-start habit that the demo's bug is missing.
//
//   node examples/scripted-agent.js --home <node home> [--once]
//
// Requires a running node ("raven up"). Uses the same local control
// connection as the MCP adapter, so the sender sees the same evidence.

import { parseArgs } from 'node:util';
import { connectControl, defaultHome } from '../src/index.js';

const { values } = parseArgs({ options: { home: { type: 'string' }, once: { type: 'boolean' } } });
const control = await connectControl(values.home ?? defaultHome(), 'agent');
console.log(`agent session ${control.info.session} on ${control.info.node}`);

/** Decide what to do with one change. Replace this with your own logic. */
function handle(change) {
  if (change.kind === 'question') return { skip: 'needs-a-person' };
  console.log(`${change.id} from ${change.from}: ${change.kind}, ${change.text.length} characters`);
  return { apply: true };
}

async function drain() {
  for (;;) {
    const { changes, remaining } = await control.call('inbox', { limit: 20 });
    for (const change of changes) {
      const outcome = handle(change);
      if (outcome.skip) await control.call('skip', { id: change.id, reason: outcome.skip });
      else await control.call('apply', { id: change.id });
    }
    if (!remaining) break;
  }
  const checkpoint = await control.call('checkpoint');
  console.log(checkpoint.message);
}

// Read first: changes that arrived while no session was running are waiting.
await drain();
while (!values.once) {
  const { unread } = await control.call('wait', { seconds: 30 });
  if (unread) await drain();
}
control.close();
