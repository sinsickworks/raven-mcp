// Pairing that was interrupted, pairing again while connected, and forgetting
// a peer, with real node processes and the raven CLI. Synthetic text only.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { publicOf } from '../../src/identity.js';
import { connectControl } from '../../src/ipc.js';
import { Store } from '../../src/store.js';
import { settle, testCluster, unread, untilUnread } from '../helpers/e2e.js';

let cluster;
let seoul;
let busan;

before(async () => {
  cluster = testCluster('pairing');
  seoul = await cluster.node('seoul');
  busan = await cluster.node('busan');
});

after(() => cluster.close());

const read = (node, name) => readFileSync(path.join(node.home, name), 'utf8');
const evidence = node => read(node, 'evidence.jsonl').trim().split('\n').map(line => JSON.parse(line));
const names = async node => (await node.admin('peers')).map(peer => peer.name);

async function agentCall(node, method, params) {
  const control = await connectControl(node.home, 'agent');
  try {
    return await control.call(method, params);
  } finally {
    control.close();
  }
}

test('a pairing interrupted by a restart can be done again from a fresh invite', async () => {
  const invite = JSON.parse((await seoul.cli(['invite', '--json'])).stdout).code;
  const reply = await busan.cli(['accept', '--json'], { input: invite });
  assert.equal(reply.code, 0, reply.stderr);
  await seoul.restart();
  const stale = await seoul.cli(['accept', '--wait', '0'], { input: JSON.parse(reply.stdout).code });
  assert.equal(stale.code, 3);
  assert.match(stale.stderr, /this node was restarted after making it\. Run "raven invite" again/);

  const pairing = await cluster.pair(seoul, busan);
  assert.equal(pairing.link.state, 'open');
  assert.equal(pairing.safety.seoul, pairing.safety.busan);
  assert.deepEqual(await names(seoul), ['busan']);
  assert.deepEqual(await names(busan), ['seoul']);
  assert.equal((await busan.peer('seoul')).safety, pairing.safety.seoul);
  assert.equal(evidence(busan).filter(event => event.kind === 'paired').length, 1, 'busan recorded one pairing');
});

test('two paired, connected nodes can pair again, and the new link replaces the old one', async () => {
  const old = { seoul: (await seoul.peer('busan')).link.gen, busan: (await busan.peer('seoul')).link.gen };
  const pairing = await cluster.pair(seoul, busan);
  assert.ok(pairing.link.gen > old.seoul, `seoul reports the new link (${pairing.link.gen} after ${old.seoul})`);
  await busan.linkTo('seoul', { after: old.busan });
  assert.equal(pairing.safety.seoul, pairing.safety.busan);
  assert.deepEqual(await names(seoul), ['busan']);
  assert.deepEqual(await names(busan), ['seoul']);
  await settle(() => evidence(seoul).some(event => event.kind === 'link-closed' && event.link === old.seoul), 'the old link to close');

  const sent = await agentCall(busan, 'send', { to: 'seoul', kind: 'note', text: 'Synthetic note over the new link.' });
  assert.equal(sent.state, 'sent');
  await untilUnread(seoul, 1);
});

test('forget: codes and changes from the peer are refused or hidden, nothing is deleted, and pairing again brings them back', async () => {
  await agentCall(busan, 'send', { to: 'seoul', kind: 'task', text: 'Synthetic task for seoul.' });
  await agentCall(seoul, 'send', { to: 'busan', kind: 'task', text: 'Synthetic task for busan.' });
  await untilUnread(seoul, 2);
  await untilUnread(busan, 1);
  // An agent session on seoul reads busan#1 and leaves it unhandled.
  const reader = await connectControl(seoul.home, 'agent');
  assert.deepEqual((await reader.call('inbox', { limit: 1 })).changes.map(change => change.id), ['busan#1']);

  const forgot = await seoul.cli(['forget', 'busan', '--json']);
  assert.equal(forgot.code, 0, forgot.stderr);
  assert.deepEqual(JSON.parse(forgot.stdout), { peer: 'busan', forgotten: true });
  assert.match((await seoul.cli(['peers'])).stdout, /No peers yet/);

  const inbox = await reader.call('inbox');
  assert.deepEqual([inbox.changes, inbox.stillOpen, inbox.remaining], [[], [], 0], 'busan#2 is not handed out');
  assert.equal((await reader.call('wait', { seconds: 1 })).unread, 0);
  const checkpoint = await reader.call('checkpoint');
  assert.deepEqual([checkpoint.unread, checkpoint.unhandled], [0, 0]);
  const status = JSON.parse((await seoul.cli(['status', '--json'])).stdout);
  assert.deepEqual([status.inbox.unread, status.peers, status.sent], [0, [], { pass: 0, fail: 0, pending: 0 }]);
  assert.deepEqual(JSON.parse((await seoul.cli(['delivery', '--json'])).stdout).deliveries, []);
  const why = await seoul.cli(['why', 'busan']);
  assert.equal(why.code, 3);
  assert.match(why.stderr, /No paired peer is called "busan"/);

  // The session that read busan#1 ends: it goes back to unread, and the node stays up.
  reader.close();
  await settle(() => evidence(seoul).some(event => event.kind === 'returned' && event.change === 'busan#1'), 'busan#1 to go back to unread');
  assert.ok(seoul.child, 'seoul is still running');
  assert.equal(await unread(seoul), 0);

  // busan still lists seoul, but seoul refuses its offer code.
  const offer = await busan.cli(['connect', 'seoul', '--json']);
  assert.equal(offer.code, 0, offer.stderr);
  const refused = await seoul.cli(['accept', '--wait', '0'], { input: JSON.parse(offer.stdout).code });
  assert.equal(refused.code, 3);
  assert.match(refused.stderr, /not paired with this one/);

  const changes = read(seoul, 'changes.jsonl');
  for (const id of ['busan#1', 'busan#2', 'seoul#1']) assert.ok(changes.includes(`"${id}"`), `${id} is still stored`);
  await cluster.pair(seoul, busan);
  assert.equal(await unread(seoul), 2, 'busan#1 and busan#2 are unread again');
  assert.deepEqual(JSON.parse((await seoul.cli(['delivery', '--json'])).stdout).deliveries.map(d => [d.id, d.verdict]), [['seoul#1', 'arrived-awaiting-read']]);
  assert.equal(evidence(seoul).filter(event => event.kind === 'unpaired').length, 1);
});

test('a different node with the label of a forgotten peer is refused, and a change that reuses a kept ID gets no receipt', async () => {
  const forgot = await seoul.cli(['forget', 'busan']);
  assert.equal(forgot.code, 0, forgot.stderr);
  assert.match(forgot.stdout, /a different node called "busan" cannot pair with it/);

  // The other machine was set up again: a new node, also called busan.
  const other = testCluster('pairing-other');
  try {
    const stranger = await other.node('busan');
    const invite = JSON.parse((await seoul.cli(['invite', '--json'])).stdout).code;
    const reply = await stranger.cli(['accept', '--json'], { input: invite });
    assert.equal(reply.code, 0, reply.stderr);
    const refused = await seoul.cli(['accept', '--wait', '0'], { input: JSON.parse(reply.stdout).code });
    assert.equal(refused.code, 3);
    assert.match(refused.stderr, /also called "busan" and was forgotten/);
    assert.deepEqual(await names(seoul), []);

    // Had it been paired anyway (written into peers.json by hand here), its
    // busan#1 is not taken for the stored busan#1: rejected, and no receipt.
    await seoul.stop();
    const stored = JSON.parse(read(seoul, 'peers.json')).peers;
    const strangerKey = publicOf(new Store(stranger.home).load().identity);
    writeFileSync(path.join(seoul.home, 'peers.json'), JSON.stringify({ peers: [...stored, { ...strangerKey, pairedAt: new Date().toISOString() }] }));
    await seoul.start();
    await cluster.reconnect(stranger, seoul);
    const sent = await agentCall(stranger, 'send', { to: 'seoul', kind: 'task', text: 'Synthetic task from the new busan.' });
    assert.equal(sent.id, 'busan#1');
    await settle(() => evidence(seoul).some(event => event.kind === 'frame-rejected' && event.peer === strangerKey.id && event.reason === 'change-id-taken'), 'seoul to reject the new busan#1');
    assert.ok(!evidence(seoul).some(event => event.kind === 'arrived' && event.peer === strangerKey.id), 'no arrival was recorded for it');
    assert.equal(await unread(seoul), 0);
    const [delivery] = (await agentCall(stranger, 'delivery', { id: 'busan#1' })).deliveries;
    assert.equal(delivery.verdict, 'awaiting-arrival');
  } finally {
    await other.close();
  }
});
