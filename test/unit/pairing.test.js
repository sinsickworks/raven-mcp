// Which pairing codes a node accepts from a node it is already paired with.
// The node runs in this process with a home of its own; the codes are made
// here with synthetic keys and an offer that cannot be answered, so nothing
// leaves the process.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { decodeCode, encodeCode, replyMac } from '../../src/codes.js';
import { createIdentity, publicOf, randomId } from '../../src/identity.js';
import { RavenNode } from '../../src/node.js';
import { Store } from '../../src/store.js';

const ROOT = path.resolve(import.meta.dirname, '..', '..', 'test-results');
const seoul = createIdentity('seoul');
const S = publicOf(seoul);
// Well formed, but without a DTLS fingerprint: answering it always fails.
const desc = type => ({ type, sdp: 'v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n' });
const invite = (identity, node) => encodeCode(identity, { v: 1, k: 'invite', n: randomId(12), node, secret: randomId(32), at: Date.now(), desc: desc('offer') });

let dir;
let node;
let busan;

before(async () => {
  mkdirSync(ROOT, { recursive: true });
  dir = mkdtempSync(path.join(ROOT, 'pairing-'));
  const store = new Store(path.join(dir, 'busan'));
  busan = store.init({ label: 'busan' });
  store.savePeers([{ ...S, pairedAt: new Date().toISOString() }]);
  node = await new RavenNode(store.home, { faults: new Set() }).start();
});

after(async () => {
  await node?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const kinds = kind => node.evidence.filter(event => event.kind === kind);

test('the same node pairing again is a new attempt: no second peer or "paired", and a failed answer keeps the peer', async () => {
  await assert.rejects(node.accept(invite(seoul, S)), /Could not answer this invite/);
  assert.deepEqual([...node.peers.keys()], [S.id]);
  assert.deepEqual([kinds('paired').length, kinds('unpaired').length], [0, 0]);
});

test('every other clash with a paired node is refused as before', async () => {
  const other = publicOf(createIdentity('jeju'));
  const twin = createIdentity('seoul');
  const self = createIdentity('busan');
  const cases = [
    [invite(seoul, { ...S, seal: other.seal }), /Already paired with "seoul"/],
    [invite(seoul, { ...S, label: 'seoul-two' }), /Already paired with "seoul"/],
    [invite(twin, publicOf(twin)), /A different peer is already called "seoul"/],
    [invite(self, publicOf(self)), /also called "busan"/],
    [invite(busan, publicOf(busan)), /made by this node itself/]
  ];
  for (const [code, refusal] of cases) await assert.rejects(node.accept(code), refusal);
  assert.deepEqual([...node.peers.keys()], [S.id]);
  assert.deepEqual([kinds('paired').length, kinds('unpaired').length], [0, 0]);
});

test('a new node whose invite cannot be answered is not left paired', async () => {
  const jeju = createIdentity('jeju');
  await assert.rejects(node.accept(invite(jeju, publicOf(jeju))), /Could not answer this invite/);
  assert.deepEqual([...node.peers.keys()], [S.id]);
  assert.deepEqual([...kinds('paired'), ...kinds('unpaired')].map(event => [event.kind, event.peer]), [['paired', publicOf(jeju).id], ['unpaired', publicOf(jeju).id]]);
});

test('a reply to an invite this node no longer has says why and what to do', async () => {
  const payload = { v: 1, k: 'reply', n: randomId(12), node: S, desc: desc('answer'), at: Date.now() };
  payload.mac = replyMac(randomId(32), payload);
  await assert.rejects(node.accept(encodeCode(seoul, payload)), error => {
    assert.match(error.message, /already used, it expired, or this node was restarted after making it/);
    assert.match(error.message, /Run "raven invite" again/);
    return true;
  });
});

test('a different node cannot take the label of a forgotten peer whose changes are kept; that peer itself can pair again', async () => {
  const store = new Store(path.join(dir, 'seoul'));
  store.init({ label: 'seoul' });
  const oldBusan = createIdentity('busan');
  const old = publicOf(oldBusan);
  const fresh = createIdentity('busan');
  // busan#1 came from the old busan, which this node has since forgotten: peers.json is empty.
  store.appendChange({ id: 'busan#1', dir: 'in', peer: old.id, seq: 1, kind: 'task', text: 'Synthetic task from the old busan.', refs: [], at: Date.now(), received: Date.now() });
  const keeper = await new RavenNode(store.home, { faults: new Set() }).start();
  try {
    const refused = error => {
      assert.match(error.message, /keeps changes from a different node that was also called "busan" and was forgotten/);
      assert.match(error.message, /The other node needs another label/);
      for (const hidden of [old.id, publicOf(fresh).id, store.home, dir]) assert.ok(!error.message.includes(hidden), 'the refusal names no ID or path');
      return true;
    };
    // As the node that accepts an invite...
    await assert.rejects(keeper.accept(invite(fresh, publicOf(fresh))), refused);
    // ...and as the node that made the invite and gets the reply.
    const open = decodeCode((await keeper.invite()).code).payload;
    const reply = { v: 1, k: 'reply', n: open.n, node: publicOf(fresh), desc: desc('answer'), at: Date.now() };
    reply.mac = replyMac(open.secret, reply);
    await assert.rejects(keeper.accept(encodeCode(fresh, reply)), refused);
    assert.deepEqual([...keeper.peers.keys()], []);
    assert.equal(keeper.evidence.filter(event => event.kind === 'paired').length, 0);

    // The forgotten node itself is not refused by this rule; it gets as far as
    // answering, which fails only because the test offer cannot be answered.
    await assert.rejects(keeper.accept(invite(oldBusan, old)), /Could not answer this invite/);
  } finally {
    await keeper.stop();
  }
});
