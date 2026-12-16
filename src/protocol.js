// Shapes shared by the node, the MCP adapter and the CLI. Everything a peer
// or an agent can name is matched against one of these before it is used.

export { LABEL } from './identity.js';

export const CHANGE_ID = /^[a-z][a-z0-9-]{0,31}#[1-9][0-9]{0,8}$/;
export const KIND = /^[a-z][a-z0-9-]{0,23}$/;
export const REASON = /^[a-z][a-z0-9-]{0,31}$/;
export const STUN_URL = /^stun:[A-Za-z0-9.-]{1,253}(?::[0-9]{1,5})?$/;
export const MAX_TEXT = 8000;
export const MAX_REFS = 16;
export const SINCE = Object.freeze(['all', 'last_link', 'last_session']);
