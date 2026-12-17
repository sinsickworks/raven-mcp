// Two nodes in separate processes and homes, paired with the CLI, joined by
// WebRTC on this machine. Agents are MCP SDK clients over stdio.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { buggySession, fixedSession, settle, task, testCluster, untilUnread, untilVerdict } from '../helpers/e2e.js';

let cluster;
let seoul;
let busan;
let pairing;
let a;

before(async () => {
  cluster = testCluster('agents');
  seoul = await cluster.node('seoul');
  busan = await cluster.node('busan');
  pairing = await cluster.pair(seoul, busan);
  a = await seoul.agent();
});

after(() => cluster.close());

test('two nodes pair with two codes and agree on the safety number', async () => {
  assert.deepEqual(pairing.link, { gen: 1, state: 'open' });
  assert.equal(pairing.safety.seoul, pairing.safety.busan);
  assert.match(pairing.safety.seoul, /^\d{5} \d{5}$/);
  for (const length of pairing.codeLengths) assert.ok(length > 500 && length < 4000, `code length ${length}`);
  const [fromBusan] = await busan.admin('peers');
  assert.equal(fromBusan.name, 'seoul');
  assert.equal(fromBusan.link.state, 'open');
  assert.equal(fromBusan.safety, pairing.safety.seoul);

  // An invite from the node it is already paired with is a new connection attempt, not a second peer.
  const again = await seoul.cli(['invite', '--json']);
  const twice = await busan.cli(['accept', '--json'], { input: JSON.parse(again.stdout).code });
  assert.equal(twice.code, 0, twice.stderr);
  assert.equal(JSON.parse(twice.stdout).safety, pairing.safety.seoul);
  assert.deepEqual((await busan.admin('peers')).map(peer => peer.name), ['seoul']);
  const garbage = await busan.cli(['accept'], { input: 'raven1-not-a-real-code.sig' });
  assert.equal(garbage.code, 3);
  assert.match(garbage.stderr, /damaged|incomplete/);
});

test('the session-restart bug: arrived, never read, checkpointed; failed with its cause, transport not blamed', async () => {
  assert.equal((await a.must('send', task(1))).data.state, 'sent');
  const b1 = await busan.agent();
  assert.equal((await b1.must('wait', { seconds: 15 })).data.unread, 1);
  assert.deepEqual(await fixedSession(b1), ['seoul#1']);
  await b1.close();

  await a.must('send', task(2));
  await untilUnread(busan, 1);
  const b2 = await busan.agent();
  const checkpoint = await buggySession(b2);
  assert.equal(checkpoint.data.ok, false);
  assert.equal(checkpoint.data.unread, 1);

  const d = await untilVerdict(a, 'seoul#2', 'unread-at-checkpoint');
  assert.equal(d.status, 'fail');
  assert.deepEqual(d.cause, { code: 'session-not-reading', session: 2, readIn: 1 });
  assert.deepEqual(d.notConcluded, ['transport-loss-arrival-confirmed']);
  assert.deepEqual([d.counts.sent, d.counts.arrived, d.counts.read, d.counts.applied], [1, 1, 0, 0]);
  assert.equal((await untilVerdict(a, 'seoul#1', 'applied')).status, 'pass');

  const why = await a.must('why_not_applied', { peer: 'busan' });
  assert.equal(why.data.status, 'fail');
  const recent = await a.must('why_not_applied', { peer: 'busan', since: 'last_session' });
  assert.equal(recent.data.status, 'fail');
  assert.deepEqual(recent.data.findings.map(d => d.id), ['seoul#2']);
  for (const line of [
    'seoul → busan   seoul#2   link 1   connected',
    '        sent ✓   arrived ✓   read 0   applied 0   at busan\'s checkpoint',
    '        ✗ busan\'s agent marked its inbox handled while this was still unread',
    '          cause: busan\'s agent read its inbox in session 1, but session 2 never did',
    '        not concluded: transport loss: busan\'s node confirmed the arrival'
  ]) assert.ok(why.text.includes(line), `missing line: ${line}\n${why.text}`);

  const cli = await seoul.cli(['why', 'busan', '--json']);
  assert.equal(cli.code, 1, 'exit code 1 means fail');
  assert.deepEqual(JSON.parse(cli.stdout).findings, why.data.findings);
  const text = await seoul.cli(['why', 'busan', '--ascii']);
  assert.match(text.stdout, /seoul -> busan   seoul#2   link 1   connected/);
  await b2.close();
});

test('the fix: a session that reads its inbox first applies it; the old checkpoint stays as a note', async () => {
  const b3 = await busan.agent();
  assert.deepEqual(await fixedSession(b3), ['seoul#2']);
  const d = await untilVerdict(a, 'seoul#2', 'applied');
  assert.equal(d.status, 'pass');
  assert.deepEqual(d.warnings, [{ code: 'was-open-at-checkpoint', session: 2, listed: 'unread' }]);
  const why = await seoul.cli(['why', 'busan', '--json']);
  assert.equal(why.code, 0);
  assert.equal(JSON.parse(why.stdout).status, 'pass');
  await b3.close();
});

test('control: an agent that reads its inbox at every session start never fails', async () => {
  const ids = [];
  for (const n of [3, 4, 5]) {
    const sent = await a.must('send', task(n));
    ids.push(sent.data.id);
    await untilUnread(busan, 1);
    const session = await busan.agent();
    assert.deepEqual(await fixedSession(session), [sent.data.id]);
    await session.close();
  }
  for (const id of ids) assert.equal((await untilVerdict(a, id, 'applied')).status, 'pass');
  const report = (await a.must('delivery')).data;
  assert.equal(report.counts.fail, 0);
  assert.equal(report.status, 'pass');
});

test('applied twice fails, read and left unhandled fails, skipped with a reason passes', async () => {
  for (const n of [6, 7, 8]) await a.must('send', task(n));
  await untilUnread(busan, 3);
  const b = await busan.agent();
  const premature = await b.call('apply', { id: 'seoul#6' });
  assert.equal(premature.ok, false);
  assert.match(premature.text, /inbox in this session/);
  const inbox = await b.must('inbox');
  assert.deepEqual(inbox.data.changes.map(change => change.id), ['seoul#6', 'seoul#7', 'seoul#8']);
  const other = await busan.agent();
  const wrongSession = await other.call('skip', { id: 'seoul#8', reason: 'superseded' });
  assert.equal(wrongSession.ok, false);
  assert.match(wrongSession.text, /inbox in this session/);
  await other.close();
  await b.must('apply', { id: 'seoul#6' });
  const second = await b.must('apply', { id: 'seoul#6' });
  assert.match(second.text, /already applied/);
  await b.must('skip', { id: 'seoul#8', reason: 'superseded' });
  const checkpoint = await b.must('checkpoint');
  assert.deepEqual([checkpoint.data.unread, checkpoint.data.unhandled], [0, 1]);
  assert.equal((await untilVerdict(a, 'seoul#6', 'applied-more-than-once')).status, 'fail');
  const unhandled = await untilVerdict(a, 'seoul#7', 'read-not-handled');
  assert.equal(unhandled.checkpoint.listed, 'unhandled');
  const skipped = await untilVerdict(a, 'seoul#8', 'skipped');
  assert.deepEqual(skipped.evidence.find(f => f.fact === 'skipped').reasons, ['superseded']);
  await b.must('apply', { id: 'seoul#7' });
  await untilVerdict(a, 'seoul#7', 'applied');
  await b.close();
});

test('answers link back to what they answer, in both directions', async () => {
  const b = await busan.agent();
  const reply = await b.must('send', { to: 'seoul', kind: 'answer', text: 'Synthetic answer: schema updated.', refs: ['seoul#2'] });
  assert.equal(reply.data.id, 'busan#1');
  await settle(async () => (await delivery2(a, 'seoul#2')).answeredBy.length === 1, 'the answer to reach seoul');
  const inbox = await a.must('inbox');
  assert.deepEqual(inbox.data.changes.map(change => [change.id, change.from, change.refs]), [['busan#1', 'busan', ['seoul#2']]]);
  assert.match(inbox.text, /--- begin untrusted text from busan ---/);
  await a.must('apply', { id: 'busan#1' });
  await a.must('checkpoint');
  assert.equal((await untilVerdict(b, 'busan#1', 'applied')).status, 'pass');
  assert.deepEqual((await delivery2(a, 'seoul#2')).answeredBy, ['busan#1']);
  await b.close();
});

async function delivery2(agent, id) {
  return (await agent.must('delivery', { id })).data.deliveries[0];
}
