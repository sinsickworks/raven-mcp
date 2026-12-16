// A last check on everything Raven writes for people and agents outside the
// message store: no addresses, session descriptions, ICE candidates, keys,
// pairing codes, e-mail addresses, URLs, local paths or tokens. Findings name
// the kind only, never the match.

const LEAK_PATTERNS = [
  ['ipv4', /(?<![\d.])(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}(?![\d.])/],
  ['ipv6',
    /(?<![\w:])(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}(?![\w:])/i,
    /(?<![\w:])(?:[0-9a-f]{1,4}:){1,7}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?(?![\w:])/i,
    /(?<![\w:])::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6})(?![\w:])/i],
  ['sdp', /(?:^|[\r\n"])\s*[vosctma]=[^\s"]/, /\bIN IP[46]\b/],
  ['ice', /\bcandidate:\S*\s+\d+\s+(?:udp|tcp)\b/i, /\btyp\s+(?:host|srflx|prflx|relay)\b/i, /\bice-(?:ufrag|pwd)\b/i],
  ['fingerprint', /\b(?:sha-256|sha-1)\s+(?:[0-9A-F]{2}:){8,}/i],
  ['key', /(?<![A-Za-z0-9_-])[A-Za-z0-9_-]{43}(?![A-Za-z0-9_-])/],
  ['code', /\braven1-[A-Za-z0-9_-]{8,}/],
  ['email', /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)*\.[A-Z]{2,}/i],
  ['url', /\b(?:https?|wss?|stuns?|turns?|file):\/\/?[^\s"']+/i],
  ['token', /\bBearer\s+[A-Za-z0-9._~+/-]{6,}/i, /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\./],
  ['path', /(?<![A-Za-z])[A-Za-z]:[\\/][^\s"']+/, /(?:^|[\s"'(])\/(?:home|Users|tmp|var|etc|private|root)\/[^\s"']*/, /\\\\\.\\pipe\\/]
];

export const LEAK_KINDS = LEAK_PATTERNS.map(([kind]) => kind);

export class UnsafeOutputError extends Error {
  constructor(kinds) {
    super(`output withheld: it matched ${kinds.join(', ')}`);
    this.kinds = kinds;
  }
}

/** Kinds of sensitive-looking content in text, plus "planted" for any of the exact strings given. */
export function scanForLeaks(value, extra = []) {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const found = [];
  for (const [kind, ...patterns] of LEAK_PATTERNS) {
    if (patterns.some(pattern => pattern.test(text))) found.push(kind);
  }
  if (extra.some(item => typeof item === 'string' && item.length > 0 && text.includes(item))) found.push('planted');
  return found;
}

export function assertNoLeaks(value, extra = []) {
  const kinds = scanForLeaks(value, extra);
  if (kinds.length) throw new UnsafeOutputError(kinds);
  return value;
}
