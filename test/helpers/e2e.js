// Shared steps for the end-to-end tests: real node processes, real WebRTC on
// this machine, agents as MCP clients. Synthetic text only.

import path from 'node:path';
import { Cluster, ROOT, waitFor } from '../../scripts/cluster.js';

export function testCluster(name) {
  return new Cluster(path.join(ROOT, 'test-results', `${name}-${process.pid}-${Date.now()}`));
}

export const settle = (check, what, timeoutMs = 20_000) => waitFor(check, { timeoutMs, intervalMs: 100, what });

export async function delivery(agent, id) {
  return (await agent.must('delivery', { id })).data.deliveries[0];
}

export function untilVerdict(agent, id, verdicts, timeoutMs) {
  const wanted = [].concat(verdicts);
  return settle(async () => {
    const d = await delivery(agent, id);
    return wanted.includes(d?.verdict) ? d : null;
  }, `${id} to be ${wanted.join(' or ')}`, timeoutMs);
}

export async function unread(node) {
  const result = await node.cli(['status', '--json']);
  return JSON.parse(result.stdout).inbox.unread;
}

export const untilUnread = (node, count) => settle(async () => (await unread(node)) === count, `${count} unread on ${node.label}`);

export async function linkState(node, peer) {
  return (await node.peer(peer))?.link ?? null;
}

/** The fixed session start: read the inbox first, act on each change, then checkpoint. */
export async function fixedSession(agent) {
  const inbox = await agent.must('inbox');
  for (const change of inbox.data.changes) await agent.must('apply', { id: change.id });
  await agent.must('checkpoint');
  return inbox.data.changes.map(change => change.id);
}

/** The bug: the session does its work and calls checkpoint without looking at the inbox. */
export async function buggySession(agent) {
  return agent.must('checkpoint');
}

export const task = (n, extra = '') => ({ to: 'busan', kind: 'task', text: `Synthetic task ${n}: rename field_${n} in the shared schema.${extra}` });
