// Automatic reconnection through a relay running on this machine's loopback.
// The test also looks at everything the relay was given.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { createIdentity, nodeIdOf, seal, signBytes } from '../../src/identity.js';
import { createRelay } from '../../src/relay.js';
import { scanForLeaks } from '../../src/privacy.js';
import { fixedSession, linkState, settle, task, testCluster, untilVerdict } from '../helpers/e2e.js';

let relay;
let relayAt;
let cluster;
let seoul;
let busan;
const observed = [];

before(async () => {
  relay = createRelay({ observe: (box, blob) => observed.push({ box, blob }) });
  await new Promise(resolve => relay.listen(0, '127.0.0.1', resolve));
  relayAt = `http://127.0.0.1:${relay.address().port}`;
  cluster = testCluster('relay');
  seoul = await cluster.node('seoul', { relay: relayAt });
  busan = await cluster.node('busan', { relay: relayAt });
  await cluster.pair(seoul, busan);
});

after(async () => {
  await cluster.close();
  relay.closeAllConnections();
  await new Promise(resolve => relay.close(resolve));
});

test('after a restart the nodes find each other again through the relay, without codes', async () => {
  const before = (await linkState(seoul, 'busan')).gen;
  await busan.restart();
  const link = await seoul.linkTo('busan', { after: before });
  assert.equal(link.state, 'open');
  await settle(async () => (await linkState(busan, 'seoul'))?.state === 'open', 'busan to see the link open');

  const a = await seoul.agent();
  await a.must('send', task(1));
  const b = await busan.agent();
  await b.must('wait', { seconds: 15 });
  assert.deepEqual(await fixedSession(b), ['seoul#1']);
  assert.equal((await untilVerdict(a, 'seoul#1', 'applied')).status, 'pass');
  await a.close();
  await b.close();
});

test('both nodes restarting at once still end with one working link', async () => {
  await Promise.all([seoul.restart(), busan.restart()]);
  await seoul.linkTo('busan', { timeoutMs: 45_000 });
  await busan.linkTo('seoul', { timeoutMs: 45_000 });
  const a = await seoul.agent();
  const sent = await a.must('send', task(2));
  const b = await busan.agent();
  await b.must('wait', { seconds: 15 });
  assert.deepEqual(await fixedSession(b), [sent.data.id]);
  assert.equal((await untilVerdict(a, sent.data.id, 'applied')).status, 'pass');
  await a.close();
  await b.close();
});

test('the relay was given only sealed blobs addressed to node IDs', () => {
  assert.ok(observed.length >= 2, `the relay carried ${observed.length} blobs`);
  for (const { box, blob } of observed) {
    assert.match(box, /^[0-9a-f]{20}$/);
    assert.match(blob, /^[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+$/, 'ephemeral key, nonce, ciphertext');
    assert.throws(() => JSON.parse(blob));
    const decoded = Buffer.from(blob.split('.')[2], 'base64url').toString('latin1');
    for (const marker of ['v=0', 'candidate', 'fingerprint', 'seoul', 'busan', 'Synthetic task', '"k"']) {
      assert.ok(!blob.includes(marker) && !decoded.includes(marker), `relay could read ${marker}`);
    }
    const kinds = scanForLeaks(blob).filter(kind => kind !== 'key');
    assert.deepEqual(kinds, []);
  }
});

test('junk in a node\'s relay box is ignored and only counted, never logged', async () => {
  const identity = JSON.parse(readFileSync(path.join(seoul.home, 'identity.json'), 'utf8'));
  const box = nodeIdOf(identity.sign.x);
  const mallory = createIdentity('mallory');
  const forged = JSON.stringify({ v: 1, k: 'offer', from: 'f'.repeat(20), to: box, n: 'x', at: Date.now(), desc: { type: 'offer', sdp: 'v=0' } });
  const blobs = [
    'not-a-sealed-blob',
    seal(identity.seal.x, Buffer.from('{"p":"e30","s":"AAAA"}')),
    seal(identity.seal.x, Buffer.from(JSON.stringify({ p: Buffer.from(forged).toString('base64url'), s: signBytes(mallory, Buffer.from(forged)) })))
  ];
  const evidenceBefore = readFileSync(path.join(seoul.home, 'evidence.jsonl'), 'utf8');
  for (const blob of blobs) {
    const res = await fetch(`${relayAt}/v1/box/${box}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ blob }) });
    assert.equal(res.status, 202);
  }
  await settle(async () => JSON.parse((await seoul.cli(['status', '--json'])).stdout).relayIgnored >= blobs.length, 'seoul to ignore the junk');
  const added = readFileSync(path.join(seoul.home, 'evidence.jsonl'), 'utf8').slice(evidenceBefore.length);
  assert.doesNotMatch(added, /relay/);
  assert.equal((await linkState(seoul, 'busan')).state, 'open');
});
