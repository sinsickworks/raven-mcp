// The Raven node: one long-running process per person and machine. It holds
// the identity, the paired peers, one WebRTC link per peer, the change store
// and the evidence log. Agent sessions and the CLI reach it over the local
// control connection; peers reach it only over links they signed for.

import { EventEmitter } from 'node:events';
import {
  CodeError,
  INVITE_TTL_MS,
  OFFER_TTL_MS,
  checkDescription,
  decodeCode,
  encodeCode,
  readInvite,
  readReply,
  readSigned,
  replyMac
} from './codes.js';
import { b64u, open as openSealed, publicOf, randomId, safetyNumber, seal, signBytes, unb64u, verifyBytes } from './identity.js';
import { ControlError, serveControl } from './ipc.js';
import { changeFrame, checkpointFrame, syncFrames } from './frames.js';
import { judge, whyNotApplied } from './judge.js';
import { Link, stopRtc } from './link.js';
import { RelayClient, relayUrl } from './relay.js';
import { CHANGE_ID, KIND, MAX_IDS, MAX_REFS, MAX_TEXT, REASON, SYNC_CHUNK, isGen } from './protocol.js';
import { Store } from './store.js';

const RELAY_OFFER_TTL_MS = 30_000;
const STAGES = new Set(['arrived', 'read', 'returned', 'applied', 'skipped']);
const PRESENCE = new Set(['start', 'end', 'inbox']);

class FrameError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

const peerTime = value => (Number.isFinite(value) && value > 0 ? value : null);
const refOf = value => {
  if (!Number.isInteger(value) || value < 1 || value > 1e12) throw new FrameError('bad-ref');
  return value;
};
const ids = (list, max = MAX_IDS) => {
  if (!Array.isArray(list) || list.length > max || !list.every(id => typeof id === 'string' && CHANGE_ID.test(id))) throw new FrameError('bad-ids');
  return [...new Set(list)];
};

/** A short name for an unexpected error, safe for evidence: never its message, which may hold a body or a path. */
const SAFE_CODE = /^[A-Za-z][A-Za-z0-9_-]{0,39}$/;
const errorCode = error => [error?.code, error?.name].find(value => typeof value === 'string' && SAFE_CODE.test(value)) ?? 'error';

export function parseFaults(value) {
  return new Set(String(value ?? '').split(',').map(item => item.trim()).filter(Boolean));
}

const AGENT_METHODS = new Set(['send', 'inbox', 'apply', 'skip', 'checkpoint', 'wait', 'status', 'delivery', 'why']);
const ADMIN_METHODS = new Set(['invite', 'accept', 'connect', 'forget', 'peers', 'status', 'delivery', 'why', 'stop']);

export class RavenNode extends EventEmitter {
  constructor(home, { faults = parseFaults(process.env.RAVEN_FAULTS), now = () => Date.now(), helloTimeoutMs } = {}) {
    super();
    this.store = new Store(home);
    this.home = this.store.home;
    this.faults = faults;
    this.now = now;
    // How long a peer has to say hello on a new link; the link's own default unless a test shortens it.
    this.helloTimeoutMs = helloTimeoutMs;
    this.stopping = false;
    this.started = false;
    // Junk from the relay is counted, not logged: anyone can drop blobs in a box.
    this.relayIgnored = 0;
  }

  // ---------------------------------------------------------------- lifecycle

  async start() {
    const data = this.store.load();
    this.identity = data.identity;
    this.self = publicOf(this.identity);
    this.config = data.config;
    if (this.config.relay) this.config.relay = relayUrl(this.config.relay);
    this.state = data.state;
    this.peers = new Map(data.peers.map(peer => [peer.id, peer]));
    this.changes = new Map(data.changes.map(change => [change.id, change]));
    this.evidence = [];
    this.n = 0;
    this.incoming = new Map();
    this.receipts = new Map();
    this.openSessions = new Set();
    for (const event of data.evidence) this.#apply(event);

    this.links = new Map();
    this.attempts = new Map();
    this.offers = new Map();
    this.invites = new Map();
    this.sessions = new Map();
    this.waiters = new Set();
    this.nonces = new Map();
    // Sessions that were open when the node last stopped have ended.
    for (const gen of [...this.openSessions]) this.#endSession(gen, 'node-restart');

    this.server = await serveControl(this.home, this.store.token(), {
      open: role => this.#openControl(role),
      call: (context, method, params) => this.#call(context, method, params),
      close: context => context.session && !this.stopping && this.#endSession(context.session, 'disconnected')
    });
    // A process may stop after storing a body but before logging its arrival.
    // Rebuild that missing inbox entry before starting any network activity.
    // Only the node that acquired this home's control endpoint may repair it.
    try {
      for (const change of this.changes.values()) {
        if (change.dir === 'in' && !this.incoming.has(change.id)) this.#recordArrival(change, null);
      }
    } catch (error) {
      await this.server.close();
      throw error;
    }
    if (this.config.relay) {
      this.relay = new RelayClient({
        url: this.config.relay,
        identity: this.identity,
        selfId: this.self.id,
        onBlob: blob => this.#onBlob(blob),
        onError: () => this.emit('relay-error')
      });
      this.relay.start();
    }
    this.ticker = setInterval(() => this.#maintainAll(), 5_000);
    this.started = true;
    this.#maintainAll();
    return this;
  }

  async stop() {
    if (this.stopping || !this.started) return;
    this.stopping = true;
    clearInterval(this.ticker);
    this.relay?.stop();
    for (const waiter of [...this.waiters]) waiter();
    for (const gen of [...this.sessions.keys()]) this.#endSession(gen, 'node-stopped');
    for (const link of this.links.values()) link.close('node-stopped');
    for (const set of this.attempts.values()) for (const link of [...set]) link.close('node-stopped');
    for (const invite of this.invites.values()) invite.link.close('node-stopped');
    await this.server.close();
    stopRtc();
    this.emit('stopped');
  }

  // ---------------------------------------------------------------- evidence

  #record(kind, fields) {
    const event = { n: this.n + 1, at: this.now(), kind, ...fields };
    this.store.appendEvidence(event);
    this.#apply(event);
    this.emit('event', event);
    return event;
  }

  /** Derived state is rebuilt from the same events on restart. */
  #apply(event) {
    this.n = Math.max(this.n, event.n);
    this.evidence.push(event);
    const { kind, change } = event;
    const entry = this.incoming.get(change);
    if (kind === 'arrived' && !event.dup && !entry) {
      this.incoming.set(change, { status: 'unread', session: null, order: event.n, arrivedAt: event.at, arrivedRef: event.n, history: [] });
    } else if (entry && (kind === 'read' || kind === 'returned' || kind === 'applied' || kind === 'skipped')) {
      entry.history.push({ stage: kind, session: event.session ?? null, at: event.at, ref: event.n, ...(event.reason ? { reason: event.reason } : {}) });
      if (kind === 'read') Object.assign(entry, { status: 'read', session: event.session });
      else if (kind === 'returned') Object.assign(entry, { status: 'unread', session: null });
      else if (entry.status !== 'applied') Object.assign(entry, { status: kind, session: event.session });
    } else if (kind === 'receipt') {
      const stages = this.receipts.get(change) ?? new Set();
      stages.add(event.stage);
      this.receipts.set(change, stages);
    } else if (kind === 'session-start') {
      this.openSessions.add(event.session);
    } else if (kind === 'session-end') {
      this.openSessions.delete(event.session);
    }
  }

  #view() {
    const links = new Map();
    for (const peer of this.peers.values()) links.set(peer.id, this.#linkNow(peer.id));
    // A forgotten peer's changes stay on disk and come back if it is paired again.
    const changes = new Map([...this.changes].filter(([, change]) => this.peers.has(change.peer)));
    return { self: this.self, peers: this.peers, changes, evidence: this.evidence, links, now: this.now() };
  }

  /** Agents see only changes from peers that are still paired. */
  #fromPaired(id) {
    return this.peers.has(this.changes.get(id)?.peer);
  }

  // ---------------------------------------------------------------- control

  #openControl(role) {
    if (role === 'agent') {
      const session = this.#startSession();
      return { role, session, hello: { role, session, node: this.self.label } };
    }
    return { role, hello: { role, node: this.self.label } };
  }

  async #call(context, method, params) {
    const allowed = context.role === 'admin' ? ADMIN_METHODS : AGENT_METHODS;
    if (!allowed.has(method)) throw new ControlError('forbidden', `"${method}" is not available to ${context.role} connections.`);
    switch (method) {
      case 'invite': return this.invite();
      case 'accept': return this.accept(params.code);
      case 'connect': return this.connect(params.peer);
      case 'forget': return this.forget(params.peer);
      case 'peers': return this.peerList();
      case 'stop': setTimeout(() => this.stop(), 10); return { stopping: true };
      case 'status': return this.status(context.session ?? null);
      case 'delivery': return judge(this.#view(), { peer: this.#optionalPeer(params.peer), id: params.id ?? null });
      case 'why': return whyNotApplied(this.#view(), { peer: this.#peerByLabel(params.peer).id, since: params.since ?? 'all' });
      case 'send': return this.agentSend(context.session, params);
      case 'inbox': return this.agentInbox(context.session, params);
      case 'apply': return this.agentOutcome(context.session, params, 'applied');
      case 'skip': return this.agentOutcome(context.session, params, 'skipped');
      case 'checkpoint': return this.agentCheckpoint(context.session);
      case 'wait': return this.agentWait(context.session, params);
      default: throw new ControlError('forbidden', `Unknown method "${method}".`);
    }
  }

  #peerByLabel(label) {
    for (const peer of this.peers.values()) if (peer.label === label) return peer;
    throw new ControlError('unknown-peer', `No paired peer is called "${label}".`);
  }

  #optionalPeer(label) {
    return label === undefined || label === null ? null : this.#peerByLabel(label).id;
  }

  // ---------------------------------------------------------------- pairing

  async invite() {
    const link = this.#link('offer', INVITE_TTL_MS);
    const desc = await link.createOffer();
    const n = randomId(12);
    const secret = randomId(32);
    this.invites.set(n, { secret, link, at: this.now() });
    link.once('close', () => this.invites.get(n)?.link === link && this.invites.delete(n));
    const code = encodeCode(this.identity, { v: 1, k: 'invite', n, node: this.self, secret, at: this.now(), desc });
    return { code, node: this.self.label, expiresInMinutes: INVITE_TTL_MS / 60000 };
  }

  async accept(code) {
    const decoded = decodeCode(code);
    switch (decoded.payload.k) {
      case 'invite': {
        const invite = readInvite(decoded, this.now());
        const known = this.peers.has(invite.node.id);
        const peer = this.#addPeer(invite.node);
        const link = this.#newLink(peer, 'answer', INVITE_TTL_MS);
        let answer;
        try {
          answer = await link.createAnswer(invite.desc);
        } catch {
          link.close('answer-failed');
          // Undo only a pairing that this attempt made.
          if (!known && this.peers.get(peer.id) === peer) this.#removePeer(peer);
          throw new CodeError('Could not answer this invite. Ask for a new one.');
        }
        const reply = { v: 1, k: 'reply', n: invite.nonce, node: this.self, desc: answer, at: this.now() };
        reply.mac = replyMac(invite.secret, reply);
        return { kind: 'reply', code: encodeCode(this.identity, reply), peer: peer.label, safety: safetyNumber(this.self.sign, peer.sign) };
      }
      case 'reply': {
        const { node, invite, desc } = readReply(decoded, this.invites, this.now());
        const peer = this.#addPeer(node);
        this.invites.delete(String(decoded.payload.n));
        this.#track(peer, invite.link);
        invite.link.acceptAnswer(desc);
        return { kind: 'paired', peer: peer.label, safety: safetyNumber(this.self.sign, peer.sign) };
      }
      case 'offer': {
        const offer = readSigned(decoded, 'offer', this.peers, this.self.id, this.now());
        this.#nonce(offer.nonce);
        const reply = await this.#answerOffer(offer.peer, offer.nonce, offer.desc, 'manual');
        return { kind: 'answer', code: encodeCode(this.identity, reply), peer: offer.peer.label };
      }
      case 'answer': {
        const answer = readSigned(decoded, 'answer', this.peers, this.self.id, this.now());
        if (!answer.re || !this.offers.has(answer.re)) throw new CodeError('This answer does not match an open offer from this node; it may have expired.');
        this.#acceptAnswer(answer.peer, answer.re, answer.desc);
        return { kind: 'connecting', peer: answer.peer.label };
      }
      default:
        throw new CodeError('Unknown code.');
    }
  }

  async connect(label) {
    const peer = this.#peerByLabel(label);
    const link = this.#newLink(peer, 'offer', OFFER_TTL_MS);
    const n = randomId(12);
    this.offers.set(n, { peerId: peer.id, link, at: this.now(), via: 'manual' });
    const desc = await link.createOffer();
    const code = encodeCode(this.identity, { v: 1, k: 'offer', from: this.self.id, to: peer.id, n, at: this.now(), desc });
    return { code, peer: peer.label, expiresInMinutes: OFFER_TTL_MS / 60000 };
  }

  #addPeer(node) {
    if (node.id === this.self.id) throw new CodeError('This code was made by this node itself.');
    const known = this.peers.get(node.id);
    if (known) {
      // The same node pairing again, after an interrupted pairing for example:
      // a new connection attempt, not a second peer.
      if (known.sign === node.sign && known.seal === node.seal && known.label === node.label) return known;
      throw new CodeError(`Already paired with "${known.label}".`);
    }
    if (node.label === this.self.label) throw new CodeError(`The other node is also called "${node.label}". One of you needs a different label.`);
    for (const peer of this.peers.values()) {
      if (peer.label === node.label) throw new CodeError(`A different peer is already called "${node.label}".`);
    }
    if (this.#labelTaken(node.label, node.id)) {
      throw new CodeError(`This node keeps changes from a different node that was also called "${node.label}" and was forgotten. `
        + 'Change IDs carry the sender\'s label, so the new node\'s changes would be taken for those. '
        + 'The other node needs another label: it has to be set up again with "raven init --label <name>" in a new home.');
    }
    const peer = { id: node.id, label: node.label, sign: node.sign, seal: node.seal, pairedAt: new Date(this.now()).toISOString() };
    this.peers.set(peer.id, peer);
    this.store.savePeers([...this.peers.values()]);
    this.#record('paired', { peer: peer.id });
    return peer;
  }

  /** Whether changes received from another node, now forgotten, use this label in their IDs. */
  #labelTaken(label, id) {
    const prefix = `${label}#`;
    for (const change of this.changes.values()) {
      if (change.dir === 'in' && change.peer !== id && change.id.startsWith(prefix)) return true;
    }
    return false;
  }

  #removePeer(peer) {
    this.peers.delete(peer.id);
    this.store.savePeers([...this.peers.values()]);
    this.#record('unpaired', { peer: peer.id });
  }

  /** Unpair: the peer's keys, link and attempts go; its changes and evidence stay on disk. */
  forget(label) {
    const peer = this.#peerByLabel(label);
    this.#removePeer(peer);
    for (const [nonce, offer] of this.offers) if (offer.peerId === peer.id) this.offers.delete(nonce);
    for (const link of [...(this.attempts.get(peer.id) ?? [])]) link.close('forgotten');
    this.attempts.delete(peer.id);
    this.links.get(peer.id)?.close('forgotten');
    return { peer: peer.label, forgotten: true };
  }

  peerList() {
    return [...this.peers.values()].map(peer => ({
      name: peer.label,
      link: this.#linkNow(peer.id),
      safety: safetyNumber(this.self.sign, peer.sign),
      session: this.#peerSession(peer.id)
    }));
  }

  /**
   * The link to a peer as people and agents see it: the open link, or down.
   * When no link is open but a new one has its channel up, its DTLS
   * fingerprint checked and this node's hello sent, and it waits for the
   * peer's hello, the link is still down (nothing but the hello goes out on
   * it) and is marked waiting: 'peer-hello', so that it does not read as the
   * peer being offline. An open link is shown alone, even while a newer one
   * waits behind it.
   */
  #linkNow(peerId) {
    const link = this.links.get(peerId);
    if (link) return { gen: link.gen, state: link.state };
    const waiting = [...(this.attempts.get(peerId) ?? [])].some(attempt => attempt.channelOpen && attempt.state === 'connecting');
    return waiting ? { gen: null, state: 'down', waiting: 'peer-hello' } : { gen: null, state: 'down' };
  }

  #peerSession(peerId) {
    let latest = null;
    for (const event of this.evidence) {
      if (event.kind === 'peer-session' && event.peer === peerId && (!latest || event.session >= latest.session)) latest = event;
    }
    if (!latest) return null;
    return { gen: latest.session, active: latest.event === 'end' ? false : latest.event === 'hello' ? Boolean(latest.active) : true };
  }

  // ---------------------------------------------------------------- links

  #nextGen(peerId) {
    this.state.linkGen[peerId] = (this.state.linkGen[peerId] ?? 0) + 1;
    this.store.saveState(this.state);
    return this.state.linkGen[peerId];
  }

  /** A link that says this node's hello itself, once, when its channel is open. */
  #link(role, timeoutMs) {
    const link = new Link({
      gen: 0,
      iceServers: this.config.stun ?? [],
      connectTimeoutMs: timeoutMs,
      ...(this.helloTimeoutMs ? { helloTimeoutMs: this.helloTimeoutMs } : {}),
      hello: () => this.#hello()
    });
    link.role = role;
    return link;
  }

  /** What this node tells a peer on every new link: its latest agent session and whether one is active. */
  #hello() {
    const latest = Math.max(0, ...this.sessions.keys());
    return { t: 'hello', session: latest || this.state.sessionGen || null, active: this.sessions.size > 0, at: this.now() };
  }

  #newLink(peer, role, timeoutMs) {
    const link = this.#link(role, timeoutMs);
    this.#track(peer, link);
    return link;
  }

  #track(peer, link) {
    const set = this.attempts.get(peer.id) ?? new Set();
    set.add(link);
    this.attempts.set(peer.id, set);
    // These run inside WebRTC callbacks, where a throw would be lost: it becomes evidence instead.
    const guard = (place, handler) => (...args) => {
      try {
        handler(...args);
      } catch (error) {
        this.#internalError(peer, link, place, error);
      }
    };
    link.on('open', guard('link-open', hello => this.#onOpen(peer, link, hello)));
    link.on('frame', guard('frame', frame => this.#onFrame(peer, link, frame)));
    link.on('bad-frame', guard('bad-frame', reason => this.#rejectFrame(peer, link, reason)));
    link.on('close', guard('link-close', (reason, wasOpen) => this.#onClose(peer, link, reason, wasOpen)));
  }

  /** Where it happened and a short code, never the message; a few per link, then only counted. */
  #internalError(peer, link, place, error) {
    link.errors = (link.errors ?? 0) + 1;
    try {
      if (link.errors <= 20) this.#record('internal-error', { peer: peer.id, link: link.gen || null, place, code: errorCode(error) });
    } catch {
      // Recording failed too (a full disk, say): there is nothing safe left to do here.
    }
  }

  /**
   * The link is open: its channel is open here, this node said hello on it,
   * and the peer's hello just arrived on it, so the peer takes frames on it.
   * Nothing went out on it before this but our hello. The sync and the resend
   * go first, before any live frame, all in this one call.
   */
  #onOpen(peer, link, hello) {
    if (this.stopping) return link.close('node-stopped');
    this.attempts.get(peer.id)?.delete(link);
    link.gen = this.#nextGen(peer.id);
    const previous = this.links.get(peer.id);
    this.links.set(peer.id, link);
    this.#record('link-open', { peer: peer.id, link: link.gen });
    if (previous && previous !== link) previous.close('superseded');
    for (const other of [...(this.attempts.get(peer.id) ?? [])]) other.close('superseded');
    // Each step runs even if the one before failed: above all, queued changes must always go out again.
    const step = (place, run) => {
      try {
        run();
      } catch (error) {
        this.#internalError(peer, link, place, error);
      }
    };
    step('hello', () => {
      this.#record('peer-session', { peer: peer.id, session: isGen(hello?.session) ? hello.session : 0, event: 'hello', active: hello?.active === true, peerAt: peerTime(hello?.at) });
    });
    step('sync', () => this.#sendSync(peer, link));
    step('resend', () => this.#resend(peer, link));
  }

  #onClose(peer, link, reason, wasOpen) {
    this.attempts.get(peer.id)?.delete(link);
    for (const [nonce, offer] of this.offers) if (offer.link === link) this.offers.delete(nonce);
    if (wasOpen) this.#record('link-closed', { peer: peer.id, link: link.gen, reason });
    if (this.links.get(peer.id) === link) {
      this.links.delete(peer.id);
      if (!this.stopping) setTimeout(() => this.#maintain(peer), 200);
    }
  }

  #maintainAll() {
    if (this.stopping) return;
    for (const peer of this.peers.values()) this.#maintain(peer);
    const cutoff = this.now() - 10 * 60 * 1000;
    for (const [nonce, at] of this.nonces) if (at < cutoff) this.nonces.delete(nonce);
  }

  /** With a relay, keep a link to every peer. Without one, people reconnect with codes. */
  #maintain(peer) {
    if (!this.relay || this.stopping || !this.peers.has(peer.id) || this.links.get(peer.id)?.state === 'open') return;
    for (const link of this.attempts.get(peer.id) ?? []) if (link.state === 'connecting') return;
    this.#offerViaRelay(peer).catch(() => {});
  }

  async #offerViaRelay(peer) {
    const link = this.#newLink(peer, 'offer', RELAY_OFFER_TTL_MS);
    const n = randomId(12);
    this.offers.set(n, { peerId: peer.id, link, at: this.now(), via: 'relay' });
    try {
      const desc = await link.createOffer();
      await this.relay.post(peer.id, this.#sealFor(peer, { v: 1, k: 'offer', from: this.self.id, to: peer.id, n, at: this.now(), desc }));
    } catch {
      link.close('relay-unreachable');
    }
  }

  async #answerOffer(peer, nonce, desc, via) {
    if (via === 'relay') {
      const mine = [...this.offers.values()].filter(offer => offer.peerId === peer.id && offer.via === 'relay');
      if (mine.length) {
        // Both sides offered at once: the node with the smaller ID keeps its own offer.
        if (this.self.id < peer.id) return null;
        for (const offer of mine) offer.link.close('glare');
      }
    }
    const link = this.#newLink(peer, 'answer', via === 'relay' ? RELAY_OFFER_TTL_MS : OFFER_TTL_MS);
    const answer = await link.createAnswer(desc);
    const reply = { v: 1, k: 'answer', from: this.self.id, to: peer.id, n: randomId(12), re: nonce, at: this.now(), desc: answer };
    if (via === 'relay') await this.relay.post(peer.id, this.#sealFor(peer, reply));
    return reply;
  }

  #acceptAnswer(peer, re, desc) {
    const offer = this.offers.get(re);
    if (!offer || offer.peerId !== peer.id || offer.link.state !== 'connecting') return;
    this.offers.delete(re);
    offer.link.acceptAnswer(desc);
  }

  #nonce(nonce) {
    if (!nonce || this.nonces.has(nonce)) throw new CodeError('This code was already used.');
    this.nonces.set(nonce, this.now());
  }

  #sealFor(peer, payload) {
    const json = Buffer.from(JSON.stringify(payload));
    return seal(peer.seal, Buffer.from(JSON.stringify({ p: b64u(json), s: signBytes(this.identity, json) })));
  }

  async #onBlob(blob) {
    let payload;
    let peer;
    try {
      const inner = JSON.parse(openSealed(this.identity, blob));
      const json = unb64u(String(inner.p));
      payload = JSON.parse(json);
      peer = this.peers.get(String(payload.from));
      if (!peer || payload.to !== this.self.id || !verifyBytes(peer.sign, json, String(inner.s))) throw new Error('unverified');
    } catch {
      this.#ignoreRelay();
      return;
    }
    if (!Number.isFinite(payload.at) || Math.abs(this.now() - payload.at) > RELAY_OFFER_TTL_MS) return;
    try {
      this.#nonce(String(payload.n));
      if (payload.k === 'offer') await this.#answerOffer(peer, String(payload.n), checkDescription(payload.desc, 'offer'), 'relay');
      else if (payload.k === 'answer') this.#acceptAnswer(peer, String(payload.re), checkDescription(payload.desc, 'answer'));
    } catch {
      this.#ignoreRelay();
    }
  }

  #ignoreRelay() {
    this.relayIgnored += 1;
    this.emit('relay-ignored', this.relayIgnored);
  }

  // ---------------------------------------------------------------- frames

  /** Live frames go out only on an open link; whatever is missed is covered by the next sync. */
  #sendTo(peer, frame) {
    // A change can outlive its peer: after "forget" there is nobody to tell.
    const link = peer && this.links.get(peer.id);
    return link?.state === 'open' && link.send(frame);
  }

  #broadcast(frame) {
    for (const peer of this.peers.values()) this.#sendTo(peer, frame);
  }

  #receipt(peer, change, fields) {
    if (this.faults.has('drop-receipts')) return;
    this.#sendTo(peer, { t: 'receipt', id: change, at: this.now(), ...fields });
  }

  #onFrame(peer, link, frame) {
    if (this.links.get(peer.id) !== link) return;
    try {
      // The peer's hello on this link is taken by the link and comes with 'open'.
      switch (frame?.t) {
        case 'change': return this.#onChange(peer, link, frame);
        case 'receipt': return this.#onReceipt(peer, frame, 'live');
        case 'presence': return this.#onPresence(peer, frame);
        case 'checkpoint': return this.#onCheckpoint(peer, frame);
        case 'sync':
          for (const key of ['receipts', 'sessions', 'checkpoints']) {
            if (frame[key] !== undefined && (!Array.isArray(frame[key]) || frame[key].length > SYNC_CHUNK)) throw new FrameError('bad-sync');
          }
          for (const item of frame.sessions ?? []) this.#onPresence(peer, item);
          for (const item of frame.receipts ?? []) this.#onReceipt(peer, item, 'sync');
          for (const item of frame.checkpoints ?? []) this.#onCheckpoint(peer, item);
          return;
        default:
          throw new FrameError('unknown-frame');
      }
    } catch (error) {
      this.#rejectFrame(peer, link, error instanceof FrameError ? error.code : 'invalid');
    }
  }

  /** A few rejections per link are evidence; past that they are only counted. */
  #rejectFrame(peer, link, reason) {
    link.rejected = (link.rejected ?? 0) + 1;
    if (link.rejected <= 20) this.#record('frame-rejected', { peer: peer.id, link: link.gen || null, reason });
  }

  #seen(predicate) {
    for (let i = this.evidence.length - 1; i >= 0; i -= 1) if (predicate(this.evidence[i])) return true;
    return false;
  }

  #onPresence(peer, item) {
    if (!isGen(item?.session) || !PRESENCE.has(item.event)) throw new FrameError('bad-presence');
    const ref = refOf(item.ref);
    if (this.#seen(event => event.kind === 'peer-session' && event.peer === peer.id && event.ref === ref)) return;
    this.#record('peer-session', { peer: peer.id, session: item.session, event: item.event, peerAt: peerTime(item.at), ref });
  }

  #onCheckpoint(peer, item) {
    if (!isGen(item?.session)) throw new FrameError('bad-checkpoint');
    const ref = refOf(item.ref);
    if (this.#seen(event => event.kind === 'peer-checkpoint' && event.peer === peer.id && event.ref === ref)) return;
    const mine = id => this.changes.get(id)?.dir === 'out' && this.changes.get(id).peer === peer.id;
    this.#record('peer-checkpoint', {
      peer: peer.id,
      session: item.session,
      unread: ids(item.unread).filter(mine),
      unhandled: ids(item.unhandled).filter(mine),
      peerAt: peerTime(item.at),
      ref
    });
  }

  #onChange(peer, link, frame) {
    const { id, seq, kind, text, refs = [], at } = frame;
    if (typeof id !== 'string' || !CHANGE_ID.test(id) || id !== `${peer.label}#${seq}`) throw new FrameError('bad-change-id');
    if (typeof kind !== 'string' || !KIND.test(kind)) throw new FrameError('bad-kind');
    if (typeof text !== 'string' || !text.length || text.length > MAX_TEXT) throw new FrameError('bad-text');
    const references = ids(refs, MAX_REFS);
    const stored = this.changes.get(id);
    if (stored) {
      // A duplicate only if this peer sent it before. The same ID stored for
      // another node, or for one of ours, is not this change: no receipt for it.
      if (stored.dir !== 'in' || stored.peer !== peer.id) throw new FrameError('change-id-taken');
      if (!this.incoming.has(id)) {
        // The previous append of the arrival event failed in this process.
        const event = this.#recordArrival(stored, link.gen);
        this.#receipt(peer, id, { stage: 'arrived', link: link.gen, at: event.at, ref: event.n });
        for (const wake of [...this.waiters]) wake();
        return;
      }
      const event = this.#record('arrived', { change: id, peer: peer.id, link: link.gen, dup: true });
      this.#receipt(peer, id, { stage: 'arrived', link: link.gen, dup: true, at: event.at, ref: event.n });
      return;
    }
    const change = { id, dir: 'in', peer: peer.id, seq, kind, text, refs: references, at: Number.isFinite(at) ? at : null, received: this.now() };
    this.store.appendChange(change);
    this.changes.set(id, change);
    const arrival = this.#recordArrival(change, link.gen);
    this.#receipt(peer, id, { stage: 'arrived', link: link.gen, at: arrival.at, ref: arrival.n });
    for (const wake of [...this.waiters]) wake();
  }

  #recordArrival({ id, peer, refs }, link) {
    const arrival = this.#record('arrived', { change: id, peer, link, dup: false });
    for (const ref of refs ?? []) {
      const target = this.changes.get(ref);
      if (target?.dir === 'out' && target.peer === peer) this.#record('answered', { change: ref, peer, by: id });
    }
    return arrival;
  }

  #onReceipt(peer, receipt, via) {
    const { id, stage } = receipt ?? {};
    const change = this.changes.get(id);
    if (!change || change.dir !== 'out' || change.peer !== peer.id || !STAGES.has(stage)) throw new FrameError('bad-receipt');
    const session = isGen(receipt.session) ? receipt.session : null;
    const reason = typeof receipt.reason === 'string' && REASON.test(receipt.reason) ? receipt.reason : null;
    const peerAt = peerTime(receipt.at);
    const dup = receipt.dup === true;
    const ref = refOf(receipt.ref);
    // The same fact comes live and again in every later sync: keep it once,
    // matched by the number the peer gave it in its own evidence log.
    if (this.#seen(event => event.kind === 'receipt' && event.peer === peer.id && event.ref === ref)) return;
    if (stage === 'arrived' && !dup && this.#seen(event => event.kind === 'receipt' && event.change === id && event.stage === 'arrived' && !event.dup)) return;
    this.#record('receipt', {
      change: id,
      peer: peer.id,
      stage,
      link: isGen(receipt.link) ? receipt.link : null,
      session,
      dup,
      reason,
      via,
      peerAt,
      ref
    });
  }

  /** Everything the peer should know about its changes and our agent sessions, again, on every new link. */
  #sendSync(peer, link) {
    if (this.faults.has('drop-receipts')) return;
    if (this.faults.has('fail-sync')) throw new Error('simulated failure');
    const receipts = [];
    for (const [id, entry] of this.incoming) {
      if (this.changes.get(id)?.peer !== peer.id) continue;
      receipts.push({ id, stage: 'arrived', at: entry.arrivedAt, ref: entry.arrivedRef });
      for (const step of entry.history) receipts.push({ id, ...step });
    }
    const sessions = [];
    const checkpoints = [];
    for (const event of this.evidence) {
      if (event.kind === 'session-start') sessions.push({ session: event.session, event: 'start', at: event.at, ref: event.n });
      else if (event.kind === 'session-end') sessions.push({ session: event.session, event: 'end', at: event.at, ref: event.n });
      else if (event.kind === 'inbox') sessions.push({ session: event.session, event: 'inbox', at: event.at, ref: event.n });
      else if (event.kind === 'checkpoint') {
        const from = item => this.changes.get(item)?.peer === peer.id;
        checkpoints.push({ session: event.session, unread: event.unread.filter(from), unhandled: event.unhandled.filter(from), at: event.at, ref: event.n });
      }
    }
    for (const frame of syncFrames({ sessions, receipts, checkpoints })) link.send(frame);
  }

  #resend(peer, link) {
    const outgoing = [...this.changes.values()]
      .filter(change => change.dir === 'out' && change.peer === peer.id && !this.receipts.has(change.id))
      .sort((a, b) => a.seq - b.seq);
    for (const change of outgoing) {
      if (!link.send(changeFrame(change))) break;
      this.#record('sent', { change: change.id, peer: peer.id, link: link.gen });
    }
  }

  // ---------------------------------------------------------------- sessions

  #startSession() {
    this.state.sessionGen += 1;
    this.store.saveState(this.state);
    const gen = this.state.sessionGen;
    this.sessions.set(gen, { gen, startedAt: this.now() });
    const event = this.#record('session-start', { session: gen });
    this.#broadcast({ t: 'presence', session: gen, event: 'start', at: event.at, ref: event.n });
    return gen;
  }

  #endSession(gen, reason) {
    for (const [id, entry] of this.incoming) {
      if (entry.status === 'read' && entry.session === gen) {
        const event = this.#record('returned', { change: id, session: gen });
        this.#receipt(this.peers.get(this.changes.get(id)?.peer), id, { stage: 'returned', session: gen, at: event.at, ref: event.n });
      }
    }
    this.sessions.delete(gen);
    const event = this.#record('session-end', { session: gen, reason });
    this.#broadcast({ t: 'presence', session: gen, event: 'end', at: event.at, ref: event.n });
  }

  // ---------------------------------------------------------------- agent API

  agentSend(session, { to, text, kind = 'note', refs = [] }) {
    const peer = this.#peerByLabel(to);
    if (typeof text !== 'string' || !text.length || text.length > MAX_TEXT) throw new ControlError('invalid', `text must be 1-${MAX_TEXT} characters.`);
    if (typeof kind !== 'string' || !KIND.test(kind)) throw new ControlError('invalid', 'kind must be a short lowercase word such as note, task or question.');
    if (!Array.isArray(refs) || refs.length > MAX_REFS || !refs.every(ref => typeof ref === 'string' && this.changes.has(ref))) {
      throw new ControlError('invalid', `refs must list up to ${MAX_REFS} IDs of changes this node has seen.`);
    }
    this.state.seq += 1;
    this.store.saveState(this.state);
    const id = `${this.self.label}#${this.state.seq}`;
    const change = { id, dir: 'out', peer: peer.id, seq: this.state.seq, kind, text, refs: [...new Set(refs)], at: this.now() };
    this.store.appendChange(change);
    this.changes.set(id, change);
    this.#record('queued', { change: id, peer: peer.id, session });
    const link = this.links.get(peer.id);
    if (link?.state === 'open' && link.send(changeFrame(change))) {
      this.#record('sent', { change: id, peer: peer.id, link: link.gen });
      return { id, to: peer.label, state: 'sent', link: link.gen };
    }
    if (this.#linkNow(peer.id).waiting) {
      return { id, to: peer.label, state: 'queued', waiting: 'peer-hello', note: `The link to ${peer.label} is opening: it is up and waits for ${peer.label}'s node to say it is ready. The change is kept and sent as soon as it does.` };
    }
    return { id, to: peer.label, state: 'queued', note: `${peer.label} is not connected now. The change is kept and sent when the link is back.` };
  }

  agentInbox(session, { limit = 20 } = {}) {
    const max = Math.min(Math.max(Number.isInteger(limit) ? limit : 20, 1), 50);
    const unread = [...this.incoming].filter(([id, entry]) => entry.status === 'unread' && this.#fromPaired(id)).sort((a, b) => a[1].order - b[1].order);
    const taken = unread.slice(0, max).map(([id]) => this.changes.get(id));
    for (const change of taken) {
      const event = this.#record('read', { change: change.id, session });
      this.#receipt(this.peers.get(change.peer), change.id, { stage: 'read', session, at: event.at, ref: event.n });
    }
    const event = this.#record('inbox', { session, taken: taken.length });
    this.#broadcast({ t: 'presence', session, event: 'inbox', at: event.at, ref: event.n });
    const takenIds = new Set(taken.map(change => change.id));
    const open = [...this.incoming]
      .filter(([id, entry]) => entry.status === 'read' && entry.session === session && !takenIds.has(id) && this.#fromPaired(id))
      .map(([id]) => id);
    return {
      changes: taken.map(change => ({
        id: change.id,
        from: this.peers.get(change.peer)?.label ?? '?',
        kind: change.kind,
        refs: change.refs,
        sentAt: change.at ? new Date(change.at).toISOString() : null,
        text: change.text
      })),
      stillOpen: open,
      remaining: unread.length - taken.length
    };
  }

  agentOutcome(session, { id, reason }, outcome) {
    const change = this.changes.get(id);
    if (!change || change.dir !== 'in' || !this.#fromPaired(id)) throw new ControlError('unknown-change', `No received change has the ID "${id}".`);
    if (outcome === 'skipped' && (typeof reason !== 'string' || !REASON.test(reason))) {
      throw new ControlError('invalid', 'reason must be a short lowercase word such as duplicate, not-relevant or superseded.');
    }
    const entry = this.incoming.get(id);
    if (!entry || entry.status === 'unread' || entry.session !== session) {
      throw new ControlError('invalid', 'Read the change through inbox in this session before reporting an outcome.');
    }
    const before = entry.status;
    const extra = outcome === 'skipped' ? { reason } : {};
    const event = this.#record(outcome, { change: id, session, ...extra });
    this.#receipt(this.peers.get(change.peer), id, { stage: outcome, session, ...extra, at: event.at, ref: event.n });
    const result = { id, [outcome]: true };
    if (before === 'applied' || before === 'skipped') result.warning = `This change was already ${before}. The sender will see it handled more than once.`;
    return result;
  }

  agentCheckpoint(session) {
    const unread = [];
    const unhandled = [];
    for (const [id, entry] of this.incoming) {
      if (!this.#fromPaired(id)) continue;
      if (entry.status === 'unread') unread.push(id);
      else if (entry.status === 'read' && entry.session === session) unhandled.push(id);
    }
    const event = this.#record('checkpoint', { session, unread, unhandled });
    for (const peer of this.peers.values()) {
      const from = id => this.changes.get(id)?.peer === peer.id;
      this.#sendTo(peer, checkpointFrame({ session, unread: unread.filter(from), unhandled: unhandled.filter(from), at: event.at, ref: event.n }));
    }
    const ok = !unread.length && !unhandled.length;
    return {
      ok,
      unread: unread.length,
      unhandled: unhandled.length,
      message: ok
        ? 'Every received change is applied or skipped.'
        : `Recorded, but ${unread.length} change(s) are unread and ${unhandled.length} read change(s) are neither applied nor skipped. The senders will see this.`
    };
  }

  agentWait(session, { seconds = 30 } = {}) {
    const limit = Math.min(Math.max(Number(seconds) || 30, 1), 120);
    const count = () => this.#unreadCount();
    if (count()) return { unread: count(), waitedSeconds: 0 };
    const started = this.now();
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.waiters.delete(done);
        resolve({ unread: count(), waitedSeconds: Math.round((this.now() - started) / 1000) });
      };
      const timer = setTimeout(done, limit * 1000);
      this.waiters.add(done);
    });
  }

  #unreadCount() {
    let count = 0;
    for (const [id, entry] of this.incoming) if (entry.status === 'unread' && this.#fromPaired(id)) count += 1;
    return count;
  }

  status(session = null) {
    const report = judge(this.#view(), {});
    const unread = this.#unreadCount();
    return {
      node: this.self.label,
      session,
      agentSessions: this.sessions.size,
      relay: Boolean(this.config.relay),
      relayIgnored: this.relayIgnored,
      stun: (this.config.stun ?? []).length > 0,
      peers: this.peerList().map(({ safety, ...peer }) => peer),
      inbox: { unread },
      sent: report.counts
    };
  }
}
