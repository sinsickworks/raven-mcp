// One WebRTC connection to one peer: a single data channel, created reliable
// and ordered, carrying JSON frames. A new connection to the same peer is a new
// link with the next generation number.
//
// Each side sends one hello on the connection once its channel is open and its
// message handler is in place, and nothing else until the other side's hello
// has arrived on the same connection. Only then is the link "open" and send()
// takes frames. The other side's hello shows that its handler was in place
// before anything else is sent to it. Without that wait, a burst sent as soon
// as the channel opened has come out of the receiving side out of order (see
// VERIFICATION.ko.md, "링크 프레임 순서").

import { EventEmitter } from 'node:events';
import { PeerConnection, cleanup, initLogger } from 'node-datachannel';
import { MAX_FRAME, isGen } from './protocol.js';

export { MAX_FRAME };
// How long the other side has to say hello once the channel is open here.
export const HELLO_TIMEOUT_MS = 10_000;
// Frames held until the other side's hello. A 0.1.2 node sends its hello and
// then everything else without waiting, so its frames can come in first.
// EARLY_CHARS bounds the total length of their JSON text in JavaScript string
// code units (UTF-16), 2,097,152: not bytes, and not the memory they take.
export const EARLY_FRAMES = 64;
export const EARLY_CHARS = 2 * 1024 * 1024;

let rtcReady = false;

export function startRtc() {
  if (!rtcReady) {
    initLogger('Error', () => {});
    rtcReady = true;
  }
}

export function stopRtc() {
  if (rtcReady) {
    cleanup();
    rtcReady = false;
  }
}

export function fingerprintOf(sdp) {
  const match = /^a=fingerprint:sha-256 ([0-9A-Fa-f:]{95})\s*$/m.exec(String(sdp));
  return match ? match[1].toUpperCase() : null;
}

/** A hello as 0.1.2 and later send it: { t: 'hello', session, active, at }, each field optional. */
export function isHello(frame) {
  return frame !== null && typeof frame === 'object' && frame.t === 'hello'
    && (frame.session === undefined || frame.session === null || isGen(frame.session))
    && (frame.active === undefined || typeof frame.active === 'boolean')
    && (frame.at === undefined || Number.isFinite(frame.at));
}

/**
 * Events: 'channel-open' (the channel is open here and this side's hello is
 * sent), 'open' (the other side's hello arrived; its frame is the argument),
 * 'frame', 'bad-frame' (a reason), 'close' (reason, wasOpen).
 */
export class Link extends EventEmitter {
  constructor({ gen, iceServers = [], connectTimeoutMs = 20000, helloTimeoutMs = HELLO_TIMEOUT_MS, hello = () => ({ t: 'hello' }) }) {
    super();
    startRtc();
    this.gen = gen;
    // connecting, then open once the channel is open and the other side's hello is in, then closed.
    this.state = 'connecting';
    this.channelOpen = false;
    this.closeReason = null;
    this.expectedFingerprint = null;
    this.helloTimeoutMs = helloTimeoutMs;
    this.makeHello = hello;
    this.peerHello = null;
    this.early = [];
    this.earlyChars = 0;
    this.pc = new PeerConnection(`raven-${gen}`, { iceServers });
    this.pc.onStateChange(state => {
      if (state === 'failed' || state === 'closed' || state === 'disconnected') this.close(`connection-${state}`);
    });
    this.timer = setTimeout(() => this.state === 'connecting' && this.close('connect-timeout'), connectTimeoutMs);
    this.timer.unref?.();
  }

  async createOffer() {
    this.#attach(this.pc.createDataChannel('raven'));
    await this.#gathered();
    return this.#local();
  }

  async createAnswer(remote) {
    this.pc.onDataChannel(channel => this.#attach(channel));
    this.#remote(remote, 'offer');
    await this.#gathered();
    return this.#local();
  }

  acceptAnswer(remote) {
    this.#remote(remote, 'answer');
  }

  /**
   * True once the frame is on its way, false if the link cannot take it: it
   * is not open yet (the other side has not said hello on it) or it closed.
   */
  send(frame) {
    if (this.state !== 'open') return false;
    // The link says hello itself, once. A second one would be refused by the other side.
    if (frame?.t === 'hello') throw Object.assign(new Error('the link sends its own hello'), { code: 'hello-from-caller' });
    return this.#write(frame);
  }

  close(reason = 'closed') {
    if (this.state === 'closed') return;
    const wasOpen = this.state === 'open';
    this.state = 'closed';
    this.closeReason = reason;
    clearTimeout(this.timer);
    this.early = [];
    this.earlyChars = 0;
    try { this.channel?.close(); } catch { /* already closed */ }
    try { this.pc.close(); } catch { /* already closed */ }
    this.emit('close', reason, wasOpen);
  }

  #write(frame) {
    const text = JSON.stringify(frame);
    // The node's frame builders keep every frame within MAX_FRAME, so this is a bug, not a state of the link.
    if (text.length > MAX_FRAME) throw Object.assign(new Error('frame too large'), { code: 'frame-too-large' });
    try {
      // libdatachannel answers false when it queues a message behind earlier
      // ones; a queued message still goes out while the channel is open.
      return this.channel.sendMessage(text) || this.channel.isOpen();
    } catch {
      return false;
    }
  }

  #remote(desc, type) {
    this.expectedFingerprint = fingerprintOf(desc.sdp);
    if (!this.expectedFingerprint) throw new Error('the session description has no DTLS fingerprint');
    this.pc.setRemoteDescription(desc.sdp, type);
  }

  #attach(channel) {
    this.channel = channel;
    // All four are registered here, in one go, before any of them can run:
    // when this side says hello, its message handler is already in place.
    // They are registered on a channel that comes after this link closed too,
    // and do nothing there: node-datachannel lets go of a channel only through
    // its closed handler, and one it keeps after the object is collected
    // crashes the process at cleanup().
    try {
      channel.onOpen(() => this.#channelOpen());
      channel.onClosed(() => this.close('channel-closed'));
      channel.onError(() => this.close('channel-error'));
      channel.onMessage(message => this.#message(message));
    } catch {
      this.close('channel-error');
    }
    if (this.state === 'closed') {
      try { channel.close(); } catch { /* already closed */ }
    }
  }

  #channelOpen() {
    if (this.state !== 'connecting' || this.channelOpen) return;
    // libdatachannel checks the DTLS certificate against the description;
    // the description itself was signed by the peer's pinned key.
    const seen = String(this.pc.remoteFingerprint()?.value ?? '').toUpperCase();
    if (!this.expectedFingerprint || seen !== this.expectedFingerprint) {
      this.close('fingerprint-mismatch');
      return;
    }
    this.channelOpen = true;
    clearTimeout(this.timer);
    let said = false;
    try {
      said = this.#write(this.makeHello());
    } catch {
      said = false;
    }
    if (!said) {
      this.close('hello-failed');
      return;
    }
    this.timer = setTimeout(() => this.state === 'connecting' && this.close('hello-timeout'), this.helloTimeoutMs);
    this.timer.unref?.();
    this.emit('channel-open');
    // A hello that came in before the channel was reported open here.
    const at = this.early.findIndex(item => item.frame?.t === 'hello');
    if (at >= 0 && this.state === 'connecting') {
      const [item] = this.early.splice(at, 1);
      this.earlyChars -= item.size;
      this.#hello(item.frame);
    }
  }

  #message(message) {
    if (this.state === 'closed') return;
    const text = String(message);
    let frame = null;
    let bad = null;
    if (text.length > MAX_FRAME) bad = 'too-large';
    else {
      try {
        frame = JSON.parse(text);
      } catch {
        bad = 'not-json';
      }
    }
    if (this.state === 'open') {
      if (bad) return this.emit('bad-frame', bad);
      if (frame?.t === 'hello') return this.emit('bad-frame', 'duplicate-hello');
      return this.emit('frame', frame);
    }
    if (bad) {
      if (this.channelOpen) this.emit('bad-frame', bad);
      return;
    }
    if (this.channelOpen && frame?.t === 'hello') return this.#hello(frame);
    // Anything else waits for the other side's hello, within a bound.
    if (this.early.length >= EARLY_FRAMES || this.earlyChars + text.length > EARLY_CHARS) {
      this.close('early-frames-overflow');
      return;
    }
    this.early.push({ frame, size: text.length });
    this.earlyChars += text.length;
  }

  #hello(frame) {
    if (this.state !== 'connecting') return;
    if (!isHello(frame)) {
      this.emit('bad-frame', 'bad-hello');
      this.close('bad-hello');
      return;
    }
    this.state = 'open';
    clearTimeout(this.timer);
    this.peerHello = frame;
    const held = this.early;
    this.early = [];
    this.earlyChars = 0;
    this.emit('open', frame);
    // Then what came in before the hello, in the order it came.
    for (const { frame: item } of held) {
      if (this.state !== 'open') return;
      if (item?.t === 'hello') this.emit('bad-frame', 'duplicate-hello');
      else this.emit('frame', item);
    }
  }

  /** Non-trickle: wait for every candidate, but never longer than a few seconds. */
  #gathered(limitMs = 5000) {
    return new Promise(resolve => {
      if (this.pc.gatheringState() === 'complete') return resolve();
      const timer = setTimeout(resolve, limitMs);
      this.pc.onGatheringStateChange(state => {
        if (state === 'complete') {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  }

  #local() {
    if (this.state === 'closed') throw new Error('the connection closed while it was being prepared');
    const desc = this.pc.localDescription();
    return { type: desc.type, sdp: desc.sdp };
  }
}
