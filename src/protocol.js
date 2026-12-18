// Shapes shared by the node, the MCP adapter and the CLI. Everything a peer
// or an agent can name is matched against one of these before it is used.

export { LABEL } from './identity.js';

export const CHANGE_ID = /^[a-z][a-z0-9-]{0,31}#[1-9][0-9]{0,8}$/;
export const KIND = /^[a-z][a-z0-9-]{0,23}$/;
export const REASON = /^[a-z][a-z0-9-]{0,31}$/;
export const STUN_URL = /^stun:[A-Za-z0-9.-]{1,253}(?::[0-9]{1,5})?$/;
export const MAX_TEXT = 8000;
export const MAX_REFS = 16;
// A frame is one data channel message: JSON of at most this many characters.
export const MAX_FRAME = 64 * 1024;
// The most items under one key of a sync frame, and the most change IDs in one checkpoint list.
export const SYNC_CHUNK = 200;
export const MAX_IDS = 2000;
export const SINCE = Object.freeze(['all', 'last_link', 'last_session']);
// A generation: of an agent session, or of a link to one peer.
export const isGen = value => Number.isInteger(value) && value >= 1 && value < 1e9;
