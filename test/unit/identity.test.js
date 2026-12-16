import assert from 'node:assert/strict';
import { test } from 'node:test';
import { KEY, createIdentity, nodeIdOf, open, publicOf, safetyNumber, seal, signBytes, verifyBytes } from '../../src/identity.js';

const seoul = createIdentity('seoul');
const busan = createIdentity('busan');
const other = createIdentity('other');

test('labels are short lowercase names', () => {
  for (const bad of ['', 'Seoul', '1node', 'a b', 'x'.repeat(33), 'seoul#1', 'a/b']) {
    assert.throws(() => createIdentity(bad), /label/, bad);
  }
});

test('the public part names the node by its signing key', () => {
  const pub = publicOf(seoul);
  assert.deepEqual(Object.keys(pub).sort(), ['id', 'label', 'seal', 'sign']);
  assert.match(pub.sign, KEY);
  assert.match(pub.seal, KEY);
  assert.equal(pub.id, nodeIdOf(pub.sign));
  assert.match(pub.id, /^[0-9a-f]{20}$/);
  assert.notEqual(publicOf(busan).id, pub.id);
});

test('signatures verify only with the signer key and the same bytes', () => {
  const bytes = Buffer.from('raven test payload');
  const signature = signBytes(seoul, bytes);
  assert.equal(verifyBytes(seoul.sign.x, bytes, signature), true);
  assert.equal(verifyBytes(busan.sign.x, bytes, signature), false);
  assert.equal(verifyBytes(seoul.sign.x, Buffer.from('raven test payloaD'), signature), false);
  assert.equal(verifyBytes(seoul.sign.x, bytes, 'not-a-signature'), false);
});

test('sealed messages open only for the recipient and fail when altered', () => {
  const sealed = seal(busan.seal.x, Buffer.from('{"k":"offer"}'));
  assert.equal(open(busan, sealed).toString(), '{"k":"offer"}');
  assert.throws(() => open(other, sealed));
  const [eph, iv, body] = sealed.split('.');
  const flipped = Buffer.from(body, 'base64url');
  flipped[0] ^= 1;
  assert.throws(() => open(busan, `${eph}.${iv}.${flipped.toString('base64url')}`));
  assert.throws(() => open(busan, 'garbage'));
  assert.notEqual(seal(busan.seal.x, Buffer.from('same')), seal(busan.seal.x, Buffer.from('same')), 'each seal uses a fresh key');
});

test('safety numbers are the same on both sides and differ between pairs', () => {
  const ab = safetyNumber(seoul.sign.x, busan.sign.x);
  assert.equal(ab, safetyNumber(busan.sign.x, seoul.sign.x));
  assert.match(ab, /^\d{5} \d{5}$/);
  assert.notEqual(ab, safetyNumber(seoul.sign.x, other.sign.x));
});
