// Synthetic sensitive values go into change texts. They must reach the other
// agent's inbox and the local message stores, and nowhere else: not the
// evidence logs, state, CLI output, node logs or any other MCP result. Pairing
// codes, session descriptions and candidates must never be written to disk.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { scanForLeaks } from '../../src/privacy.js';
import { fixedSession, testCluster, untilUnread, untilVerdict } from '../helpers/e2e.js';

const PLANTED = {
  email: 'planted.person@example.invalid',
  token: 'sk-planted-0123456789abcdefABCDEF',
  address: '203.0.113.77',
  phrase: 'PLANTED-PRIVATE-PHRASE'
};
const plantedText = `Synthetic: contact ${PLANTED.email}, token ${PLANTED.token}, host ${PLANTED.address}, note ${PLANTED.phrase}.`;

let cluster;
let seoul;
let busan;
const outputs = [];
let secrets = [];

before(async () => {
  cluster = testCluster('privacy');
  seoul = await cluster.node('seoul');
  busan = await cluster.node('busan');
  await cluster.pair(seoul, busan);
  for (const node of [seoul, busan]) {
    const identity = JSON.parse(readFileSync(path.join(node.home, 'identity.json'), 'utf8'));
    secrets.push(identity.sign.d, identity.seal.d, readFileSync(path.join(node.home, 'control.token'), 'utf8').trim());
  }
  secrets = secrets.filter(Boolean);

  const a = await seoul.agent();
  const b = await busan.agent();
  const keep = (label, result) => outputs.push([label, result.raw ?? result]);
  keep('send', await a.must('send', { to: 'busan', kind: 'task', text: plantedText }));
  await untilUnread(busan, 1);
  const inbox = await b.must('inbox');
  assert.ok(inbox.text.includes(PLANTED.phrase), 'the receiving agent gets the text');
  for (const change of inbox.data.changes) keep('apply', await b.must('apply', { id: change.id }));
  keep('checkpoint', await b.must('checkpoint'));
  keep('reply', await b.must('send', { to: 'seoul', kind: 'answer', text: plantedText, refs: ['seoul#1'] }));
  await untilVerdict(a, 'seoul#1', 'applied');
  await untilUnread(seoul, 1);
  for (const [label, agent] of [['seoul', a], ['busan', b]]) {
    keep(`${label} status`, await agent.must('status'));
    keep(`${label} delivery`, await agent.must('delivery'));
    keep(`${label} wait`, await agent.must('wait', { seconds: 1 }));
  }
  keep('seoul why', await a.must('why_not_applied', { peer: 'busan' }));
  keep('busan why', await b.must('why_not_applied', { peer: 'seoul', since: 'last_link' }));
  for (const node of [seoul, busan]) {
    const other = node === seoul ? 'busan' : 'seoul';
    for (const args of [['status'], ['status', '--json'], ['peers'], ['peers', '--json'], ['delivery', '--detail'], ['delivery', '--json'], ['why', other, '--detail'], ['why', other, '--json']]) {
      const result = await node.cli(args);
      outputs.push([`${node.label} raven ${args.join(' ')}`, result.stdout + result.stderr]);
    }
  }
  await a.close();
  await b.close();
});

after(() => cluster.close());

const forbidden = () => [...Object.values(PLANTED), ...secrets];

test('MCP results and CLI output carry no planted values, addresses, descriptions, keys or codes', () => {
  assert.ok(outputs.length > 20);
  for (const [label, value] of outputs) {
    assert.deepEqual(scanForLeaks(value, forbidden()), [], label);
  }
});

test('evidence, state and node logs carry none of them either', () => {
  for (const node of [seoul, busan]) {
    for (const name of ['evidence.jsonl', 'state.json']) {
      const text = readFileSync(path.join(node.home, name), 'utf8');
      assert.ok(text.length > 0, `${node.label}/${name} is empty`);
      assert.deepEqual(scanForLeaks(text, forbidden()), [], `${node.label}/${name}`);
    }
    assert.ok(node.output.length > 3);
    assert.deepEqual(scanForLeaks(node.output.join('\n'), forbidden()), [], `${node.label} log`);
  }
});

test('change bodies stay in the two local message stores; codes and descriptions are never written', () => {
  for (const node of [seoul, busan]) {
    const store = readFileSync(path.join(node.home, 'changes.jsonl'), 'utf8');
    assert.ok(store.includes(PLANTED.phrase), `${node.label} keeps the bodies it sent and received`);
    for (const name of readdirSync(node.home)) {
      const text = readFileSync(path.join(node.home, name), 'utf8');
      for (const kind of ['sdp', 'ice', 'code', 'fingerprint', 'ipv6']) {
        assert.ok(!scanForLeaks(text).includes(kind), `${node.label}/${name} holds ${kind}`);
      }
    }
  }
});
