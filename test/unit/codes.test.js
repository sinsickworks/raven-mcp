import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CodeError, INVITE_TTL_MS, OFFER_TTL_MS, decodeCode, encodeCode, readInvite, readReply, readSigned, replyMac } from '../../src/codes.js';
import { createIdentity, publicOf, randomId } from '../../src/identity.js';

const seoul = createIdentity('seoul');
const busan = createIdentity('busan');
const mallory = createIdentity('mallory');
const A = publicOf(seoul);
const B = publicOf(busan);
const M = publicOf(mallory);
const fp = Array.from({ length: 32 }, (_, i) => (i * 7 % 256).toString(16).padStart(2, '0').toUpperCase()).join(':');
const desc = type => ({ type, sdp: `v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\na=fingerprint:sha-256 ${fp}\r\n` });
const now = Date.UTC(2026, 11, 16, 12);

function invite(at = now) {
  const secret = randomId(32);
  const code = encodeCode(seoul, { v: 1, k: 'invite', n: 'n1', node: A, secret, at, desc: desc('offer') });
  return { code, secret };
}

function reply(secret, { node = B, signer = busan, n = 'n1', at = now } = {}) {
  const payload = { v: 1, k: 'reply', n, node, desc: desc('answer'), at };
  payload.mac = replyMac(secret, payload);
  return encodeCode(signer, payload);
}

test('codes survive copying with line breaks and spaces', () => {
  const { code } = invite();
  assert.match(code, /^raven1-[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  const wrapped = code.match(/.{1,60}/g).join('\n  ');
  assert.equal(decodeCode(wrapped).payload.k, 'invite');
});

test('broken or foreign text is refused with a plain message', () => {
  const { code } = invite();
  assert.throws(() => decodeCode('hello'), CodeError);
  assert.throws(() => decodeCode(code.slice(0, 40)), CodeError);
  assert.throws(() => decodeCode(`${code}.extra`), CodeError);
  assert.throws(() => decodeCode(`raven1-${'A'.repeat(20000)}.sig`), CodeError);
  assert.throws(() => decodeCode('raven1-AAAA.BBBB'), /damaged/);
});

test('an invite must be signed by the key it carries and still be fresh', () => {
  const { code, secret } = invite();
  const read = readInvite(decodeCode(code), now + 1000);
  assert.equal(read.node.id, A.id);
  assert.equal(read.secret, secret);
  assert.throws(() => readInvite(decodeCode(code), now + INVITE_TTL_MS + 1), /expired/);
  const forged = encodeCode(mallory, { v: 1, k: 'invite', n: 'n1', node: A, secret, at: now, desc: desc('offer') });
  assert.throws(() => readInvite(decodeCode(forged), now), /signature/);
  const wrongId = encodeCode(seoul, { v: 1, k: 'invite', n: 'n1', node: { ...A, id: M.id }, secret, at: now, desc: desc('offer') });
  assert.throws(() => readInvite(decodeCode(wrongId), now), /does not match its key/);
  const noSdp = encodeCode(seoul, { v: 1, k: 'invite', n: 'n1', node: A, secret, at: now, desc: { type: 'offer', sdp: 'hello' } });
  assert.throws(() => readInvite(decodeCode(noSdp), now), /WebRTC offer/);
});

test('a reply is accepted only for our open invite and with its secret', () => {
  const { secret } = invite();
  const invites = new Map([['n1', { secret }]]);
  assert.equal(readReply(decodeCode(reply(secret)), invites, now).node.id, B.id);
  assert.throws(() => readReply(decodeCode(reply(randomId(32))), invites, now), /not made from our invite/);
  assert.throws(() => readReply(decodeCode(reply(secret, { n: 'other' })), invites, now), /does not answer an invite/);
  assert.throws(() => readReply(decodeCode(reply(secret, { signer: mallory })), invites, now), /signature/);
  assert.throws(() => readReply(decodeCode(reply(secret, { at: now - INVITE_TTL_MS - 1 })), invites, now), /expired/);
});

test('reconnect offers must come from the pinned key, for this node', () => {
  const peers = new Map([[A.id, A]]);
  const offer = (signer, fields = {}) => encodeCode(signer, { v: 1, k: 'offer', from: A.id, to: B.id, n: 'x1', at: now, desc: desc('offer'), ...fields });
  assert.equal(readSigned(decodeCode(offer(seoul)), 'offer', peers, B.id, now).peer.id, A.id);
  assert.throws(() => readSigned(decodeCode(offer(mallory)), 'offer', peers, B.id, now), /not signed by the paired key/);
  assert.throws(() => readSigned(decodeCode(offer(seoul, { to: M.id })), 'offer', peers, B.id, now), /different node/);
  assert.throws(() => readSigned(decodeCode(offer(seoul, { from: M.id })), 'offer', peers, B.id, now), /not paired/);
  assert.throws(() => readSigned(decodeCode(offer(seoul)), 'answer', peers, B.id, now), /Expected an answer/);
  assert.throws(() => readSigned(decodeCode(offer(seoul)), 'offer', peers, B.id, now + OFFER_TTL_MS + 1), /expired/);
});
