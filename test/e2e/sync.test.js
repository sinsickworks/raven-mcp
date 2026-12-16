// A backlog of unread changes, many checkpoints that list them, then an
// outage. The sync on the next link has to fit in frames, and a change queued
// during the outage has to go out anyway. Synthetic text only.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { connectControl } from '../../src/ipc.js';
import { settle, testCluster, untilUnread } from '../helpers/e2e.js';

// The longest label there is, so the longest change IDs: 40 of them in 50 checkpoints pass 64 KB.
const SENDER = `s${'e'.repeat(31)}`;

let cluster;
let sender;
let busan;

before(async () => {
  cluster = testCluster('sync');
  sender = await cluster.node(SENDER);
  busan = await cluster.node('busan');
  await cluster.pair(sender, busan);
});

after(() => cluster.close());

const evidence = node => readFileSync(path.join(node.home, 'evidence.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));

test('after a backlog and many checkpoints, a change queued during an outage still arrives', async () => {
  const agent = await connectControl(sender.home, 'agent');
  for (let i = 1; i <= 40; i += 1) await agent.call('send', { to: 'busan', kind: 'task', text: `Synthetic task ${i}.` });
  agent.close();
  await untilUnread(busan, 40);
  // busan's agent keeps marking its work done without reading its inbox.
  const lazy = await connectControl(busan.home, 'agent');
  for (let i = 0; i < 50; i += 1) await lazy.call('checkpoint');
  lazy.close();

  await sender.stop();
  await settle(async () => (await busan.peer(SENDER)).link.state !== 'open', 'busan to see the link down');
  const b = await connectControl(busan.home, 'agent');
  try {
    const queued = await b.call('send', { to: SENDER, kind: 'note', text: 'Synthetic note queued during the outage.' });
    assert.equal(queued.state, 'queued');
    await sender.start();
    await cluster.reconnect(sender, busan);
    await untilUnread(sender, 1);
    await settle(async () => (await b.call('delivery', { id: queued.id })).deliveries[0].verdict === 'arrived-awaiting-read', `${queued.id} to arrive`);
  } finally {
    b.close();
  }

  for (const node of [sender, busan]) {
    assert.deepEqual(node.output.filter(line => /Uncaught|internal error/.test(line)), [], `${node.label === SENDER ? 'the sender' : node.label}'s output`);
    assert.ok(!evidence(node).some(event => event.kind === 'internal-error'), 'no internal-error evidence');
  }
});

test('a step that fails when a link opens becomes evidence, and queued changes still go out', async () => {
  await sender.stop();
  await busan.restart({ faults: 'fail-sync' });
  const b = await connectControl(busan.home, 'agent');
  try {
    const queued = await b.call('send', { to: SENDER, kind: 'note', text: 'Synthetic note behind a failing sync.' });
    assert.equal(queued.state, 'queued');
    await sender.start();
    await cluster.reconnect(sender, busan);
    await settle(async () => (await b.call('delivery', { id: queued.id })).deliveries[0].verdict === 'arrived-awaiting-read', `${queued.id} to arrive`);
  } finally {
    b.close();
  }
  const errors = evidence(busan).filter(event => event.kind === 'internal-error');
  assert.equal(errors.length, 1);
  assert.deepEqual(Object.keys(errors[0]).sort(), ['at', 'code', 'kind', 'link', 'n', 'peer', 'place'], 'no message or stack');
  assert.deepEqual([errors[0].place, errors[0].code], ['sync', 'Error']);
  assert.ok(busan.output.some(line => /internal error on the link to .+ \(sync: Error\)/.test(line)));
  assert.ok(!busan.output.some(line => /Uncaught|simulated/.test(line)));
});
