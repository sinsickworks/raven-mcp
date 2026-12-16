// One node paired with two others: links, verdicts and checkpoints stay per peer,
// and a peer never learns the IDs of changes that another peer sent.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { testCluster, untilUnread, untilVerdict } from '../helpers/e2e.js';

let cluster;
let seoul;
let busan;
let jeju;

before(async () => {
  cluster = testCluster('three');
  seoul = await cluster.node('seoul');
  busan = await cluster.node('busan');
  jeju = await cluster.node('jeju');
  await cluster.pair(seoul, busan);
  await cluster.pair(seoul, jeju);
});

after(() => cluster.close());

test('a hub keeps one link and one verdict trail per peer', async () => {
  const peers = await seoul.admin('peers');
  assert.deepEqual(peers.map(peer => [peer.name, peer.link.state]).sort(), [['busan', 'open'], ['jeju', 'open']]);
  assert.notEqual(peers[0].safety, peers[1].safety);

  const fromBusan = await busan.agent();
  const fromJeju = await jeju.agent();
  await fromBusan.must('send', { to: 'seoul', kind: 'task', text: 'Synthetic task from busan.' });
  await fromJeju.must('send', { to: 'seoul', kind: 'task', text: 'Synthetic task from jeju.' });
  await untilUnread(seoul, 2);

  const hub = await seoul.agent();
  const inbox = await hub.must('inbox');
  assert.deepEqual(inbox.data.changes.map(change => change.id).sort(), ['busan#1', 'jeju#1']);
  await hub.must('apply', { id: 'busan#1' });
  const checkpoint = await hub.must('checkpoint');
  assert.equal(checkpoint.data.unhandled, 1);

  assert.equal((await untilVerdict(fromBusan, 'busan#1', 'applied')).status, 'pass');
  assert.equal((await untilVerdict(fromJeju, 'jeju#1', 'read-not-handled')).status, 'fail');

  const whyJeju = await hub.must('why_not_applied', { peer: 'jeju' });
  assert.deepEqual(whyJeju.data.reverse.read, ['jeju#1'], 'seoul sees what it has not handled from jeju');
  const whyBusan = await hub.must('why_not_applied', { peer: 'busan' });
  assert.deepEqual(whyBusan.data.reverse, { unread: [], read: [], handled: 1 });

  for (const [node, other] of [[busan, 'jeju#1'], [jeju, 'busan#1']]) {
    const evidence = readFileSync(path.join(node.home, 'evidence.jsonl'), 'utf8');
    assert.ok(!evidence.includes(other), `${node.label} learned about ${other}`);
  }
  await Promise.all([fromBusan.close(), fromJeju.close(), hub.close()]);
});
