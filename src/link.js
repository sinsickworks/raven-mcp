// One WebRTC connection to one peer: a single reliable, ordered data channel
// carrying JSON frames. A new connection to the same peer is a new link with
// the next generation number.

import { EventEmitter } from 'node:events';
import { PeerConnection, cleanup, initLogger } from 'node-datachannel';
import { MAX_FRAME } from './protocol.js';

export { MAX_FRAME };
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

export class Link extends EventEmitter {
  constructor({ gen, iceServers = [], connectTimeoutMs = 20000 }) {
    super();
    startRtc();
    this.gen = gen;
    this.state = 'connecting';
    this.closeReason = null;
    this.expectedFingerprint = null;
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

  /** True once the frame is on its way, false if the link cannot take it. */
  send(frame) {
    if (this.state !== 'open') return false;
    const text = JSON.stringify(frame);
    // The node's frame builders keep every frame within MAX_FRAME, so this is a bug, not a state of the link.
    if (text.length > MAX_FRAME) throw Object.assign(new Error('frame too large'), { code: 'frame-too-large' });
    try {
      // libdatachannel answers false when it queues a message behind earlier
      // ones; a queued message still goes out, in order, while the channel is open.
      return this.channel.sendMessage(text) || this.channel.isOpen();
    } catch {
      return false;
    }
  }

  close(reason = 'closed') {
    if (this.state === 'closed') return;
    const wasOpen = this.state === 'open';
    this.state = 'closed';
    this.closeReason = reason;
    clearTimeout(this.timer);
    try { this.channel?.close(); } catch { /* already closed */ }
    try { this.pc.close(); } catch { /* already closed */ }
    this.emit('close', reason, wasOpen);
  }

  #remote(desc, type) {
    this.expectedFingerprint = fingerprintOf(desc.sdp);
    if (!this.expectedFingerprint) throw new Error('the session description has no DTLS fingerprint');
    this.pc.setRemoteDescription(desc.sdp, type);
  }

  #attach(channel) {
    this.channel = channel;
    channel.onOpen(() => {
      if (this.state !== 'connecting') return;
      // libdatachannel checks the DTLS certificate against the description;
      // the description itself was signed by the peer's pinned key.
      const seen = String(this.pc.remoteFingerprint()?.value ?? '').toUpperCase();
      if (!this.expectedFingerprint || seen !== this.expectedFingerprint) {
        this.close('fingerprint-mismatch');
        return;
      }
      this.state = 'open';
      clearTimeout(this.timer);
      this.emit('open');
    });
    channel.onClosed(() => this.close('channel-closed'));
    channel.onError(() => this.close('channel-error'));
    channel.onMessage(message => {
      if (this.state !== 'open') return;
      const text = String(message);
      if (text.length > MAX_FRAME) return this.emit('bad-frame', 'too-large');
      let frame;
      try {
        frame = JSON.parse(text);
      } catch {
        return this.emit('bad-frame', 'not-json');
      }
      this.emit('frame', frame);
    });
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
