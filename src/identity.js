// A node's identity: an Ed25519 key that signs and an X25519 key that opens
// sealed messages. Private keys stay in the node's home as JWK; public keys
// travel as base64url-encoded raw 32-byte values.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign as edSign,
  timingSafeEqual,
  verify as edVerify
} from 'node:crypto';

export const b64u = bytes => Buffer.from(bytes).toString('base64url');
export const unb64u = text => Buffer.from(text, 'base64url');
export const KEY = /^[A-Za-z0-9_-]{43}$/;
export const LABEL = /^[a-z][a-z0-9-]{0,31}$/;

export function createIdentity(label) {
  if (!LABEL.test(label)) throw new Error('A label is 1-32 lowercase letters, digits or dashes, starting with a letter.');
  const sign = generateKeyPairSync('ed25519').privateKey.export({ format: 'jwk' });
  const seal = generateKeyPairSync('x25519').privateKey.export({ format: 'jwk' });
  return { v: 1, label, sign, seal, created: new Date().toISOString() };
}

export function nodeIdOf(signPub) {
  return createHash('sha256').update(unb64u(signPub)).digest('hex').slice(0, 20);
}

/** What a peer may know about this node. */
export function publicOf(identity) {
  return { id: nodeIdOf(identity.sign.x), label: identity.label, sign: identity.sign.x, seal: identity.seal.x };
}

const privateCache = new WeakMap();
function privateKeys(identity) {
  let keys = privateCache.get(identity);
  if (!keys) {
    keys = {
      sign: createPrivateKey({ key: identity.sign, format: 'jwk' }),
      seal: createPrivateKey({ key: identity.seal, format: 'jwk' })
    };
    privateCache.set(identity, keys);
  }
  return keys;
}

const signPublic = x => createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
const sealPublic = x => createPublicKey({ key: { kty: 'OKP', crv: 'X25519', x }, format: 'jwk' });

export function signBytes(identity, bytes) {
  return b64u(edSign(null, bytes, privateKeys(identity).sign));
}

export function verifyBytes(signPub, bytes, signature) {
  try {
    return edVerify(null, bytes, signPublic(signPub), unb64u(signature));
  } catch {
    return false;
  }
}

function sealKey(shared, ephemeralPub, recipientPub) {
  return Buffer.from(hkdfSync('sha256', shared, Buffer.concat([unb64u(ephemeralPub), unb64u(recipientPub)]), 'raven seal v1', 32));
}

/** Encrypt for one recipient (ephemeral X25519, HKDF-SHA256, AES-256-GCM). */
export function seal(recipientSealPub, plaintext) {
  const ephemeral = generateKeyPairSync('x25519');
  const ephemeralPub = ephemeral.publicKey.export({ format: 'jwk' }).x;
  const shared = diffieHellman({ privateKey: ephemeral.privateKey, publicKey: sealPublic(recipientSealPub) });
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', sealKey(shared, ephemeralPub, recipientSealPub), iv);
  const body = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);
  return `${ephemeralPub}.${b64u(iv)}.${b64u(body)}`;
}

export function open(identity, sealed) {
  const [ephemeralPub, iv, body] = String(sealed).split('.');
  if (!KEY.test(ephemeralPub ?? '') || !iv || !body) throw new Error('not a sealed message');
  const shared = diffieHellman({ privateKey: privateKeys(identity).seal, publicKey: sealPublic(ephemeralPub) });
  const bytes = unb64u(body);
  if (bytes.length < 17) throw new Error('sealed message too short');
  const decipher = createDecipheriv('aes-256-gcm', sealKey(shared, ephemeralPub, identity.seal.x), unb64u(iv));
  decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  return Buffer.concat([decipher.update(bytes.subarray(0, bytes.length - 16)), decipher.final()]);
}

export function mac(secret, bytes) {
  return b64u(createHmac('sha256', unb64u(secret)).update(bytes).digest());
}

export function sameText(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && timingSafeEqual(x, y);
}

export const randomId = (bytes = 16) => b64u(randomBytes(bytes));

/** Ten digits both people can compare over another channel after pairing. */
export function safetyNumber(signPubA, signPubB) {
  const [first, second] = [signPubA, signPubB].sort();
  const digest = createHash('sha256').update(`raven safety v1|${first}|${second}`).digest();
  const value = digest.readUIntBE(0, 6) % 10_000_000_000;
  const digits = String(value).padStart(10, '0');
  return `${digits.slice(0, 5)} ${digits.slice(5)}`;
}
