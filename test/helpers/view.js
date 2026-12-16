// Builds the view the judge reads, from a short script of events, so verdicts
// can be checked without a network. Peer times advance with each step.

export const SEOUL = 'a'.repeat(20);
export const BUSAN = 'b'.repeat(20);

export function scenario() {
  const evidence = [];
  const changes = new Map();
  let n = 0;
  let clock = Date.UTC(2026, 11, 16, 9);
  let ref = 1000;
  const add = (kind, fields) => {
    clock += 1000;
    evidence.push({ n: ++n, at: clock, kind, ...fields });
  };
  const peerFact = () => ({ peerAt: clock + 1000, ref: ++ref });
  const api = {
    links: new Map([[BUSAN, { gen: 1, state: 'open' }]]),
    send(seq, { link = 1, sent = true } = {}) {
      const id = `seoul#${seq}`;
      changes.set(id, { id, dir: 'out', peer: BUSAN, seq, kind: 'task', text: 'synthetic', refs: [], at: clock });
      add('queued', { change: id, peer: BUSAN, session: 1 });
      if (sent) add('sent', { change: id, peer: BUSAN, link });
      return api;
    },
    resend(seq, link) {
      add('sent', { change: `seoul#${seq}`, peer: BUSAN, link });
      return api;
    },
    receipt(seq, stage, fields = {}) {
      add('receipt', { change: `seoul#${seq}`, peer: BUSAN, stage, session: null, dup: false, reason: null, via: 'live', link: null, ...peerFact(), ...fields });
      return api;
    },
    arrived(seq, fields = {}) { return api.receipt(seq, 'arrived', { link: 1, ...fields }); },
    read(seq, session) { return api.receipt(seq, 'read', { session }); },
    returned(seq, session) { return api.receipt(seq, 'returned', { session }); },
    applied(seq, session) { return api.receipt(seq, 'applied', { session }); },
    skipped(seq, session, reason) { return api.receipt(seq, 'skipped', { session, reason }); },
    session(session, event) {
      add('peer-session', { peer: BUSAN, session, event, ...peerFact() });
      return api;
    },
    checkpoint(session, { unread = [], unhandled = [] } = {}) {
      add('peer-checkpoint', { peer: BUSAN, session, unread: unread.map(s => `seoul#${s}`), unhandled: unhandled.map(s => `seoul#${s}`), ...peerFact() });
      return api;
    },
    linkOpen(gen) { add('link-open', { peer: BUSAN, link: gen }); return api; },
    linkClosed(gen, reason = 'channel-closed') { add('link-closed', { peer: BUSAN, link: gen, reason }); return api; },
    view(now = clock) {
      return {
        self: { id: SEOUL, label: 'seoul' },
        peers: new Map([[BUSAN, { id: BUSAN, label: 'busan' }]]),
        changes,
        evidence,
        links: api.links,
        now
      };
    }
  };
  return api;
}
