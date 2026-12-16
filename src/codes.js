// Codes people copy between machines. A code is a signed, compressed JSON
// payload: "raven1-<deflated payload>.<Ed25519 signature>".
//
//   invite  A -> B   A's public keys, a one-time secret, A's WebRTC offer
//   reply   B -> A   B's public keys, B's answer, an HMAC with the secret
//   offer   either   a new WebRTC offer for an existing pair (manual reconnect)
//   answer  either   the answer to such an offer
//
// Codes carry network addresses inside the session description, so they are
// shown only to the person who asked for them and are never written to logs.

import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { KEY, LABEL, b64u, mac, nodeIdOf, sameText, signBytes, unb64u, verifyBytes } from './identity.js';

const PREFIX = 'raven1-';
const MAX_CODE = 16 * 1024;
const MAX_JSON = 32 * 1024;
const KINDS = new Set(['invite', 'reply', 'offer', 'answer']);
export const INVITE_TTL_MS = 30 * 60 * 1000;
export const OFFER_TTL_MS = 10 * 60 * 1000;

export class CodeError extends Error {}

export function encodeCode(identity, payload) {
  const json = Buffer.from(JSON.stringify(payload));
  return `${PREFIX}${b64u(deflateRawSync(json))}.${signBytes(identity, json)}`;
}

/** Parse without trusting: the caller decides which key must have signed it. */
export function decodeCode(code) {
  const text = String(code ?? '').replace(/\s+/g, '');
  if (!text.startsWith(PREFIX) || text.length > MAX_CODE) throw new CodeError('This is not a Raven code.');
  const [body, signature, extra] = text.slice(PREFIX.length).split('.');
  if (!body || !signature || extra !== undefined) throw new CodeError('This Raven code is incomplete. Copy it again in one piece.');
  let json;
  let payload;
  try {
    json = inflateRawSync(unb64u(body), { maxOutputLength: MAX_JSON });
    payload = JSON.parse(json);
  } catch {
    throw new CodeError('This Raven code is damaged. Copy it again in one piece.');
  }
  if (payload?.v !== 1 || !KINDS.has(payload.k)) throw new CodeError('This Raven code is from an unknown version.');
  return { payload, json, signature };
}

function checkNode(node) {
  if (!node || !KEY.test(node.sign ?? '') || !KEY.test(node.seal ?? '') || !LABEL.test(node.label ?? '')) {
    throw new CodeError('The code does not name a valid Raven node.');
  }
  if (node.id !== nodeIdOf(node.sign)) throw new CodeError('The code names a node whose ID does not match its key.');
  return { id: node.id, label: node.label, sign: node.sign, seal: node.seal };
}

export function checkDescription(desc, type) {
  if (desc?.type !== type || typeof desc.sdp !== 'string' || desc.sdp.length > 8192 || !desc.sdp.startsWith('v=0')) {
    throw new CodeError(`The code does not carry a valid WebRTC ${type}.`);
  }
  return { type, sdp: desc.sdp };
}

function checkFresh(at, ttl, now) {
  if (!Number.isFinite(at) || at > now + 5 * 60 * 1000) throw new CodeError('The code has an impossible timestamp.');
  if (now - at > ttl) throw new CodeError('The code has expired. Ask for a new one.');
}

/** An invite is self-signed: the person who carried it vouches for where it came from. */
export function readInvite(decoded, now = Date.now()) {
  const { payload, json, signature } = decoded;
  if (payload.k !== 'invite') throw new CodeError('Expected an invite code.');
  const node = checkNode(payload.node);
  if (!verifyBytes(node.sign, json, signature)) throw new CodeError('The invite signature does not match its key.');
  if (!KEY.test(payload.secret ?? '')) throw new CodeError('The invite has no valid secret.');
  checkFresh(payload.at, INVITE_TTL_MS, now);
  return { node, secret: payload.secret, nonce: String(payload.n ?? ''), at: payload.at, desc: checkDescription(payload.desc, 'offer') };
}

export function replyMac(secret, reply) {
  return mac(secret, Buffer.from(JSON.stringify({ n: reply.n, node: reply.node, desc: reply.desc, at: reply.at })));
}

/** A reply must be signed by the key inside it and carry an HMAC made with our invite's secret. */
export function readReply(decoded, invites, now = Date.now()) {
  const { payload, json, signature } = decoded;
  if (payload.k !== 'reply') throw new CodeError('Expected a reply code.');
  const node = checkNode(payload.node);
  if (!verifyBytes(node.sign, json, signature)) throw new CodeError('The reply signature does not match its key.');
  const invite = invites.get(String(payload.n ?? ''));
  if (!invite) {
    throw new CodeError('This reply does not answer an invite that this node still has open: the invite was already used, it expired, '
      + 'or this node was restarted after making it. Run "raven invite" again and send the new code.');
  }
  if (!sameText(replyMac(invite.secret, payload), payload.mac ?? '')) throw new CodeError('This reply was not made from our invite.');
  checkFresh(payload.at, INVITE_TTL_MS, now);
  return { node, invite, desc: checkDescription(payload.desc, 'answer') };
}

/** Offers and answers between existing peers must be signed by the pinned key. */
export function readSigned(decoded, kind, peers, selfId, now = Date.now()) {
  const { payload, json, signature } = decoded;
  if (payload.k !== kind) throw new CodeError(`Expected an ${kind} code.`);
  const peer = peers.get(String(payload.from ?? ''));
  if (!peer) throw new CodeError('This code comes from a node that is not paired with this one.');
  if (payload.to !== selfId) throw new CodeError('This code is meant for a different node.');
  if (!verifyBytes(peer.sign, json, signature)) throw new CodeError('The code is not signed by the paired key. It was not made by that peer.');
  checkFresh(payload.at, OFFER_TTL_MS, now);
  return { peer, nonce: String(payload.n ?? ''), re: payload.re === undefined ? null : String(payload.re), at: payload.at, desc: checkDescription(payload.desc, kind) };
}
