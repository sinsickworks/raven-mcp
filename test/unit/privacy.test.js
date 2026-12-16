import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createIdentity } from '../../src/identity.js';
import { assertNoLeaks, scanForLeaks } from '../../src/privacy.js';
import { formatDelivery } from '../../src/format.js';
import { judge } from '../../src/judge.js';
import { scenario } from '../helpers/view.js';

const identity = createIdentity('seoul');

test('the scanner finds addresses, descriptions, candidates, keys, codes and paths', () => {
  const cases = {
    ipv4: 'connect to 192.0.2.24 now',
    ipv6: 'addr 2001:db8:85a3::8a2e:370:7334 here',
    ipv6Short: 'link-local fe80::1 and ::1',
    ipv6Full: '2001:0db8:0000:0000:0000:ff00:0042:8329',
    sdp: '"v=0\\r\\no=- 1 1 IN IP4 0.0.0.0"',
    ice: 'a=candidate:1 1 UDP 2122317823 host 9 typ host',
    fingerprint: 'sha-256 AB:CD:EF:01:23:45:67:89:AB:CD:EF',
    key: `public ${identity.sign.x} end`,
    code: 'raven1-eJzLSM3JyVcozy_KSQEAGgQEXQ.sig',
    email: 'mail someone@example.invalid',
    url: 'see https://relay.example.org/v1',
    token: 'Authorization: Bearer abcdef123456',
    path: 'home C:\\Users\\someone\\.raven'
  };
  for (const [name, text] of Object.entries(cases)) {
    const kind = name.replace(/(Short|Full)$/, '');
    assert.ok(scanForLeaks(text).includes(kind), `${kind} not found in ${text}`);
  }
  assert.deepEqual(scanForLeaks('14:43:55  link 2 to busan open'), [], 'clock times are not addresses');
  assert.deepEqual(scanForLeaks('nothing to see', ['planted-secret']), []);
  assert.deepEqual(scanForLeaks('has planted-secret inside', ['planted-secret']), ['planted']);
  assert.throws(() => assertNoLeaks({ text: '10.0.0.1' }), /withheld/);
});

test('ordinary Raven output passes the scanner', () => {
  const s = scenario().send(1).arrived(1).session(1, 'inbox').session(2, 'start').checkpoint(2, { unread: [1] }).send(2).resend(2, 2).arrived(2).arrived(2, { dup: true }).read(2, 3).applied(2, 3);
  const report = judge(s.view());
  assert.deepEqual(scanForLeaks(report), []);
  for (const d of report.deliveries) {
    assert.deepEqual(scanForLeaks(formatDelivery(d, 'seoul', { detail: true })), []);
    assert.deepEqual(scanForLeaks(formatDelivery(d, 'seoul', { ascii: true })), []);
  }
  assert.deepEqual(scanForLeaks('Version 0.1.0 · seoul#12 · link 3 · session 4 · 12345 67890'), []);
});
