// Judging what happened to each change this node sent, from its own records
// and the receipts the receiving node sent back. A verdict needs evidence:
// waiting is never called a failure, and a cause is named only when the
// peer's own reports support it.

export const VERDICTS = Object.freeze({
  applied: 'pass',
  skipped: 'pass',
  'applied-more-than-once': 'fail',
  'applied-without-read': 'pending',
  'read-not-handled': 'fail',
  'unread-at-checkpoint': 'fail',
  'read-awaiting-outcome': 'pending',
  'arrived-awaiting-read': 'pending',
  'awaiting-arrival': 'pending',
  queued: 'pending'
});

export const EXIT = Object.freeze({ pass: 0, fail: 1, pending: 2, error: 3, usage: 64 });

const push = (map, key, value) => {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
};

/**
 * Two facts from the same peer are ordered by `ref`, their number in that
 * peer's own evidence log, which is exact. Only when one of them has no ref
 * does the peer's clock decide, with the local order breaking ties: a clock
 * can step back, and a sync replays facts grouped by kind.
 */
const byRef = (a, b) => a.peer !== undefined && a.peer === b.peer && Number.isInteger(a.ref) && Number.isInteger(b.ref);
const when = event => [event.peerAt ?? Number.MAX_SAFE_INTEGER, event.n];
export const before = (a, b) => {
  if (byRef(a, b) && a.ref !== b.ref) return a.ref < b.ref;
  const [x1, x2] = when(a);
  const [y1, y2] = when(b);
  return x1 !== y1 ? x1 < y1 : x2 < y2;
};
const latest = list => list.reduce((best, event) => (!best || before(best, event) ? event : best), null);
const unique = list => [...new Set(list)];

function causeForUnread(checkpoint, arrival, sessions) {
  const inbox = sessions.filter(event => event.event === 'inbox');
  const inThisSession = inbox.filter(event => event.session === checkpoint.session && before(event, checkpoint));
  if (!inThisSession.length) {
    const earlier = inbox.filter(event => event.session < checkpoint.session).map(event => event.session);
    if (earlier.length) return { code: 'session-not-reading', session: checkpoint.session, readIn: Math.max(...earlier) };
    return { code: 'inbox-never-read', session: checkpoint.session };
  }
  const last = latest(inThisSession);
  // Name this cause only when the two can be ordered: by the peer's log, or at least by its clock.
  const orderable = arrival && (byRef(last, arrival) || arrival.peerAt);
  if (orderable && before(last, arrival)) return { code: 'arrived-after-last-read', session: checkpoint.session };
  return null;
}

function judgeOne(view, change, events, peerEvents) {
  const queued = events.find(event => event.kind === 'queued') ?? null;
  const sent = events.filter(event => event.kind === 'sent');
  const receipts = events.filter(event => event.kind === 'receipt');
  const arrivals = receipts.filter(event => event.stage === 'arrived');
  const steps = receipts.filter(event => event.stage !== 'arrived').sort((a, b) => (before(a, b) ? -1 : 1));
  const reads = steps.filter(event => event.stage === 'read');
  const returns = steps.filter(event => event.stage === 'returned');
  const applies = steps.filter(event => event.stage === 'applied');
  const skips = steps.filter(event => event.stage === 'skipped');
  const answeredBy = events.filter(event => event.kind === 'answered').map(event => event.by);
  const sessions = peerEvents.filter(event => event.kind === 'peer-session');
  const linkEvents = peerEvents.filter(event => event.kind === 'link-open' || event.kind === 'link-closed');
  const firstArrival = arrivals.find(event => !event.dup) ?? null;
  const dupArrivals = arrivals.filter(event => event.dup).length;
  const arrivedCount = firstArrival || steps.length ? 1 : 0;
  const lastRead = latest(reads);
  const lastTurn = latest([...reads, ...returns]);
  const isRead = Boolean(lastTurn && lastTurn.stage === 'read');
  const checkpoints = peerEvents.filter(event => event.kind === 'peer-checkpoint' && (!queued || event.n > queued.n));
  // A checkpoint decides only if the change was not read again after it.
  const deciding = checkpoints.filter(event => !lastRead || before(lastRead, event));
  const unhandledAt = deciding.find(event => event.unhandled.includes(change.id)) ?? null;
  const unreadAt = deciding.find(event => event.unread.includes(change.id)) ?? null;

  let verdict;
  let cause = null;
  let checkpoint = null;
  if (applies.length >= 2) verdict = 'applied-more-than-once';
  // A bounded sync may lack the corresponding read. Keep that uncertainty visible.
  else if (applies.length && !reads.some(read => before(read, applies[0]))) verdict = 'applied-without-read';
  else if (applies.length === 1) verdict = 'applied';
  else if (skips.length) verdict = 'skipped';
  else if (unhandledAt) {
    verdict = 'read-not-handled';
    checkpoint = { session: unhandledAt.session, listed: 'unhandled' };
  } else if (unreadAt) {
    verdict = 'unread-at-checkpoint';
    checkpoint = { session: unreadAt.session, listed: 'unread' };
    cause = causeForUnread(unreadAt, firstArrival, sessions);
  } else if (isRead) verdict = 'read-awaiting-outcome';
  else if (arrivedCount) verdict = 'arrived-awaiting-read';
  else if (sent.length) verdict = 'awaiting-arrival';
  else verdict = 'queued';

  const peer = view.peers.get(change.peer);
  const now = view.links.get(change.peer) ?? { gen: null, state: 'down' };
  const evidence = [];
  if (sent.length) evidence.push({ fact: 'sent', links: unique(sent.map(event => event.link)) });
  else evidence.push({ fact: 'queued', linkNow: now.state });
  if (arrivedCount) {
    evidence.push({ fact: 'arrived', links: unique(arrivals.filter(event => !event.dup).map(event => event.link).filter(Boolean)), duplicatesSkipped: dupArrivals });
  } else if (sent.length) {
    const closedAfter = linkEvents.some(event => event.kind === 'link-closed' && event.n > sent.at(-1).n);
    evidence.push({ fact: 'no-arrival-receipt', linkClosedSince: closedAfter, linkNow: now.state });
  }
  if (reads.length) evidence.push({ fact: 'read', sessions: unique(reads.map(event => event.session)) });
  if (returns.length) evidence.push({ fact: 'returned', sessions: unique(returns.map(event => event.session)) });
  if (applies.length) evidence.push({ fact: 'applied', sessions: applies.map(event => event.session) });
  if (skips.length) evidence.push({ fact: 'skipped', reasons: unique(skips.map(event => event.reason).filter(Boolean)) });
  if (checkpoint) {
    const decided = unhandledAt ?? unreadAt;
    if (sessions.some(event => event.event === 'start' && event.session === decided.session)) {
      evidence.push({ fact: 'peer-session-started', session: decided.session });
    }
    evidence.push({ fact: 'peer-inbox-reads', sessions: unique(sessions.filter(event => event.event === 'inbox').map(event => event.session)).sort((a, b) => a - b) });
    evidence.push({ fact: 'peer-checkpoint', session: decided.session, listed: checkpoint.listed });
  }
  if (answeredBy.length) evidence.push({ fact: 'answered', by: answeredBy });

  const warnings = [];
  for (const event of checkpoints) {
    const listed = event.unread.includes(change.id) ? 'unread' : event.unhandled.includes(change.id) ? 'unhandled' : null;
    if (listed && event !== unhandledAt && event !== unreadAt) warnings.push({ code: 'was-open-at-checkpoint', session: event.session, listed });
  }
  if (verdict === 'applied-without-read' || (applies.length && !reads.length)) warnings.push({ code: 'applied-without-read' });

  const notConcluded = [];
  if (arrivedCount) notConcluded.push('transport-loss-arrival-confirmed');
  else if (sent.length) notConcluded.push('transport-loss-no-receipt-yet');

  return {
    id: change.id,
    to: peer?.label ?? '?',
    kind: change.kind,
    status: VERDICTS[verdict],
    verdict,
    link: { sent: sent.at(-1)?.link ?? null, now },
    counts: {
      sent: sent.length,
      arrived: arrivedCount,
      duplicatesSkipped: dupArrivals,
      read: reads.length,
      applied: applies.length,
      skipped: skips.length
    },
    checkpoint,
    cause,
    answeredBy,
    evidence,
    warnings,
    notConcluded
  };
}

function tally(deliveries) {
  const counts = { pass: 0, fail: 0, pending: 0 };
  for (const delivery of deliveries) counts[delivery.status] += 1;
  return { counts, status: counts.fail ? 'fail' : counts.pending ? 'pending' : 'pass' };
}

export function judge(view, { peer = null, id = null } = {}) {
  const byChange = new Map();
  const byPeer = new Map();
  for (const event of view.evidence) {
    if (event.change) push(byChange, event.change, event);
    if (event.peer && ['peer-checkpoint', 'peer-session', 'link-open', 'link-closed'].includes(event.kind)) push(byPeer, event.peer, event);
  }
  const deliveries = [...view.changes.values()]
    .filter(change => change.dir === 'out' && (!peer || change.peer === peer) && (!id || change.id === id))
    .sort((a, b) => a.seq - b.seq)
    .map(change => judgeOne(view, change, byChange.get(change.id) ?? [], byPeer.get(change.peer) ?? []));
  return { schema: 'raven.delivery/1', node: view.self.label, ...tally(deliveries), deliveries };
}

/** Everything about one peer: what it has not applied, and what we have not handled from it. */
export function whyNotApplied(view, { peer, since = 'all' }) {
  const report = judge(view, { peer });
  let scope = report.deliveries;
  if (since === 'last_link' || since === 'last_session') {
    const marker = [...view.evidence].reverse().find(event => event.peer === peer
      && (since === 'last_link' ? event.kind === 'link-open' : event.kind === 'peer-session' && event.event === 'start'));
    if (marker) {
      const touched = new Set();
      for (const event of view.evidence) {
        if (event.peer !== peer) continue;
        // Sync groups the peer's sessions, receipts and checkpoints by kind.
        // For session queries use the peer's event order when available.
        const recent = since === 'last_session' && byRef(marker, event)
          ? event.ref > marker.ref : event.n > marker.n;
        if (!recent) continue;
        if (event.change) touched.add(event.change);
        if (event.kind === 'peer-checkpoint') {
          for (const id of event.unread) touched.add(id);
          for (const id of event.unhandled) touched.add(id);
        }
      }
      scope = scope.filter(delivery => touched.has(delivery.id));
    }
  }

  const reverse = { unread: [], read: [], handled: 0 };
  const states = new Map();
  for (const event of view.evidence) {
    if (!event.change || view.changes.get(event.change)?.dir !== 'in' || view.changes.get(event.change).peer !== peer) continue;
    if (event.kind === 'arrived' && !event.dup && !states.has(event.change)) states.set(event.change, 'unread');
    else if (event.kind === 'read' && states.get(event.change) !== 'handled') states.set(event.change, 'read');
    else if (event.kind === 'returned' && states.get(event.change) !== 'handled') states.set(event.change, 'unread');
    else if (event.kind === 'applied' || event.kind === 'skipped') states.set(event.change, 'handled');
  }
  for (const [id, state] of states) {
    if (state === 'handled') reverse.handled += 1;
    else reverse[state].push(id);
  }

  return {
    schema: 'raven.why/1',
    node: view.self.label,
    peer: view.peers.get(peer)?.label ?? '?',
    since,
    ...tally(scope),
    findings: scope.filter(delivery => delivery.status !== 'pass'),
    passed: scope.filter(delivery => delivery.status === 'pass').map(delivery => delivery.id),
    link: view.links.get(peer) ?? { gen: null, state: 'down' },
    reverse
  };
}
