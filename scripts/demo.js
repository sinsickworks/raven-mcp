#!/usr/bin/env node
// The one-minute Raven demo: two nodes on this machine (separate processes and
// homes, real WebRTC, a local relay for reconnection) and agents that are real
// MCP clients. It shows a change that arrived but was never applied, the cause,
// the fix, and a resend after a lost receipt, then compares before and after.
//
//   npm run demo                 (homes in the system temp folder, removed after)
//   node scripts/demo.js --dir <new-folder> --keep --ascii
//   node scripts/demo.js --json      (a summary for scripts/repeat.js)

import { mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { createRelay } from '../src/relay.js';
import { causeText, formatDelivery, formatWhy } from '../src/format.js';
import { Cluster } from './cluster.js';

const { values } = parseArgs({ options: { dir: { type: 'string' }, keep: { type: 'boolean' }, ascii: { type: 'boolean' }, json: { type: 'boolean' } } });
const ascii = Boolean(values.ascii);
// Cluster.close removes the entire working directory. Only give it a directory
// we created exclusively for this run, including when the user passes --keep.
const dir = values.dir === undefined ? mkdtempSync(path.join(os.tmpdir(), 'raven-demo-')) : path.resolve(values.dir);
if (values.dir !== undefined) {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    process.stderr.write(`Cannot create demo directory (${error.code}). Use a new --dir path under an existing directory.\n`);
    process.exit(1);
  }
}
const started = Date.now();
const say = (text = '') => !values.json && process.stdout.write(`${text}\n`);
const summary = { schema: 'raven.demo/1', links: {}, deliveries: [] };
const step = (n, text) => say(`\n${n}  ${text}`);
const indent = text => text.split('\n').map(line => `   ${line}`).join('\n');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const ARROW = ascii ? '->' : '→';

async function settle(check, what) {
  const until = Date.now() + 15_000;
  while (Date.now() < until) {
    const value = await check();
    if (value) return value;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

function verdictLine(d) {
  const why = {
    applied: `applied in session ${d.evidence.find(f => f.fact === 'applied')?.sessions.join(', ')}`,
    skipped: 'skipped with a reason',
    'unread-at-checkpoint': `unread at ${d.to}'s checkpoint${d.cause ? `; ${causeText(d.cause, d)}` : ''}`,
    'read-not-handled': 'read, not handled',
    'applied-more-than-once': 'applied more than once',
    'awaiting-arrival': 'no arrival receipt yet',
    'arrived-awaiting-read': 'arrived, not read yet',
    'read-awaiting-outcome': 'read, outcome not recorded yet',
    queued: 'peer offline'
  }[d.verdict];
  const dup = d.counts.duplicatesSkipped ? `, ${d.counts.duplicatesSkipped} duplicate skipped` : '';
  return `${d.status} (${why}${dup})`;
}

const relay = createRelay();
await new Promise(resolve => relay.listen(0, '127.0.0.1', resolve));
const relayAt = `http://127.0.0.1:${relay.address().port}`;
const cluster = new Cluster(dir);
let failed = false;

try {
  say('Raven demo · two nodes on this machine, separate processes and homes, joined by WebRTC.');
  say('Agents are MCP clients over stdio. A local relay carries only sealed reconnection messages.');

  const seoul = await cluster.node('seoul', { relay: relayAt });
  const busan = await cluster.node('busan', { relay: relayAt });
  const pairing = await cluster.pair(seoul, busan);
  step(1, `Paired seoul and busan with two codes: link ${pairing.link.gen} open, safety numbers ${pairing.safety.seoul === pairing.safety.busan ? 'match' : 'DIFFER'}.`);
  summary.links.paired = pairing.link.gen;
  summary.safetyMatch = pairing.safety.seoul === pairing.safety.busan;

  const a = await seoul.agent({ name: 'agent' });
  const b1 = await busan.agent({ name: 'agent' });
  await a.must('send', { to: 'busan', kind: 'task', text: 'The API now returns "username" instead of "user_name". Please update the client.' });
  await b1.must('wait', { seconds: 10 });
  await b1.must('inbox');
  await b1.must('apply', { id: 'seoul#1' });
  await b1.must('checkpoint');
  step(2, 'seoul\'s agent sent seoul#1. busan\'s agent (session 1) read its inbox, applied it, checkpoint.');

  await b1.close();
  await a.must('send', { to: 'busan', kind: 'task', text: 'Also send the header "X-Api-Version: 2" from the client.' });
  const b2 = await busan.agent({ name: 'agent' });
  await settle(async () => (await busan.cli(['status', '--json']).then(r => JSON.parse(r.stdout))).inbox.unread === 1, 'seoul#2 to arrive');
  await b2.must('checkpoint');
  step(3, 'busan\'s agent restarted as session 2. seoul\'s agent sent seoul#2.');
  say('   Session 2 does not read its inbox; it finishes its work and calls checkpoint (the bug).');

  const before = await settle(async () => {
    const why = (await a.must('why_not_applied', { peer: 'busan' })).data;
    return why.findings.some(d => d.verdict === 'unread-at-checkpoint') ? why : null;
  }, 'busan\'s checkpoint to reach seoul');
  step(4, 'seoul\'s agent asks why_not_applied({ peer: "busan" }):');
  say('');
  say(indent(formatWhy(before, { ascii })));

  await b2.close();
  const b3 = await busan.agent({ name: 'fixed-agent' });
  const inbox = await b3.must('inbox');
  for (const change of inbox.data.changes) await b3.must('apply', { id: change.id });
  await b3.must('checkpoint');
  step(5, `Fix: busan's agent reads its inbox whenever a session starts. Session 3 read ${inbox.data.changes.map(c => c.id).join(', ')}, applied, checkpoint.`);

  const after = await settle(async () => {
    const why = (await a.must('why_not_applied', { peer: 'busan' })).data;
    return why.status === 'pass' ? why : null;
  }, 'the apply receipt to reach seoul');
  step(6, 'seoul\'s agent asks again:');
  say('');
  say(indent(formatWhy(after, { ascii })));
  await b3.close();

  // Lost receipt, resend and duplicate: busan's node keeps the change but its
  // receipts never leave (simulated), then it restarts normally.
  const linkBefore = (await seoul.peer('busan')).link.gen;
  await busan.restart({ faults: 'drop-receipts' });
  const linkLossy = await seoul.linkTo('busan', { after: linkBefore });
  summary.links.afterFirstRestart = linkLossy.gen;
  await a.must('send', { to: 'busan', kind: 'note', text: 'Release notes for version 2 are in the shared doc.' });
  await settle(async () => (await busan.cli(['status', '--json']).then(r => JSON.parse(r.stdout))).inbox.unread === 1, 'seoul#3 to arrive');
  const lossy = (await a.must('delivery', { id: 'seoul#3' })).data.deliveries[0];
  step(7, `busan's node restarted (relay reconnect, link ${linkLossy.gen}) and, simulated, drops its receipts. seoul's agent sent seoul#3.`);
  say('');
  say(indent(formatDelivery(lossy, 'seoul', { ascii })));

  await busan.restart();
  const linkAfter = await seoul.linkTo('busan', { after: linkLossy.gen });
  summary.links.afterSecondRestart = linkAfter.gen;
  const b4 = await busan.agent({ name: 'fixed-agent' });
  const again = await b4.must('inbox');
  summary.changesGivenAfterResend = again.data.changes.length;
  for (const change of again.data.changes) await b4.must('apply', { id: change.id });
  await b4.must('checkpoint');
  const resent = await settle(async () => {
    const d = (await a.must('delivery', { id: 'seoul#3' })).data.deliveries[0];
    return d.status === 'pass' ? d : null;
  }, 'seoul#3 to be applied');
  step(8, `busan's node restarted normally (link ${linkAfter.gen}). seoul resent seoul#3; busan's node skipped the duplicate; its agent got ${again.data.changes.length} change(s) and applied once.`);
  say('');
  say(indent(formatDelivery(resent, 'seoul', { ascii })));
  await b4.close();

  const beforeById = new Map([...before.findings].map(d => [d.id, d]));
  beforeById.set('seoul#3', lossy);
  const final = (await a.must('delivery')).data;
  say('\nBefore and after');
  const brief = d => d && { status: d.status, verdict: d.verdict, cause: d.cause, counts: d.counts };
  for (const d of final.deliveries) {
    const was = beforeById.get(d.id);
    say(`   ${d.id.padEnd(9)} ${was ? `${verdictLine(was)} ${ARROW} ` : ''}${verdictLine(d)}`);
    summary.deliveries.push({ id: d.id, before: brief(was) ?? null, after: brief(d) });
  }
  summary.status = final.status;
  summary.seconds = Number(((Date.now() - started) / 1000).toFixed(1));
  say(`\n${final.status.toUpperCase()} · ${final.counts.fail} fail · ${final.counts.pass} pass · ${final.counts.pending} pending · ${((Date.now() - started) / 1000).toFixed(1)} s`);
  await a.close();
} catch (error) {
  failed = true;
  process.stderr.write(`demo failed: ${error.message}\n`);
  for (const node of cluster.nodes) process.stderr.write(`--- ${node.label} ---\n${node.output.slice(-15).join('\n')}\n`);
} finally {
  await cluster.close({ keep: values.keep });
  relay.closeAllConnections();
  await new Promise(resolve => relay.close(resolve));
  if (values.keep) say(`Homes kept in ${dir}`);
}
if (values.json) process.stdout.write(`${JSON.stringify({ ...summary, ok: !failed }, null, 2)}\n`);
process.exitCode = failed ? 1 : 0;
