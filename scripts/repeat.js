#!/usr/bin/env node
// Runs the demo scenario again and again, each time in a fresh pair of node
// processes and homes, and checks every run against the expected verdicts.
// Writes evidence/repeat.json and evidence/repeat.md (labels, IDs, verdicts
// and timings only).
//
//   npm run repeat            (10 runs)
//   node scripts/repeat.js 25

import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from './cluster.js';

const versionOf = name => JSON.parse(readFileSync(path.join(ROOT, ...(name === '.' ? [] : ['node_modules', ...name.split('/')]), 'package.json'), 'utf8')).version;
const runs = Number(process.argv[2] ?? 10);

const EXPECTED = {
  'seoul#1': { before: null, after: ['pass', 'applied'] },
  'seoul#2': { before: ['fail', 'unread-at-checkpoint', { code: 'session-not-reading', session: 2, readIn: 1 }], after: ['pass', 'applied'] },
  'seoul#3': { before: ['pending', 'awaiting-arrival'], after: ['pass', 'applied'], counts: { arrived: 1, duplicatesSkipped: 1, applied: 1 } }
};

function demo(dir) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [path.join(ROOT, 'scripts', 'demo.js'), '--json', '--dir', dir], { cwd: ROOT, windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', chunk => { out += chunk; });
    child.stderr.setEncoding('utf8').on('data', chunk => { err += chunk; });
    const timer = setTimeout(() => child.kill(), 120_000);
    child.on('close', code => {
      clearTimeout(timer);
      let summary = null;
      try { summary = JSON.parse(out); } catch { /* reported below */ }
      resolve({ code, summary, error: summary ? null : err.split('\n')[0] || 'no output' });
    });
  });
}

function deviations(summary) {
  const found = [];
  if (!summary?.ok) return ['run error'];
  if (!summary.safetyMatch) found.push('safety numbers differ');
  if (summary.changesGivenAfterResend !== 1) found.push(`agent was given ${summary.changesGivenAfterResend} changes after the resend`);
  const byId = new Map(summary.deliveries.map(d => [d.id, d]));
  for (const [id, want] of Object.entries(EXPECTED)) {
    const got = byId.get(id);
    if (!got) { found.push(`${id} missing`); continue; }
    if (want.before === null ? got.before !== null : !got.before || got.before.status !== want.before[0] || got.before.verdict !== want.before[1]
      || (want.before[2] && JSON.stringify(got.before.cause) !== JSON.stringify(want.before[2]))) found.push(`${id} before: ${got.before?.status}/${got.before?.verdict}`);
    if (got.after.status !== want.after[0] || got.after.verdict !== want.after[1]) found.push(`${id} after: ${got.after.status}/${got.after.verdict}`);
    for (const [key, value] of Object.entries(want.counts ?? {})) if (got.after.counts[key] !== value) found.push(`${id} ${key} ${got.after.counts[key]}`);
  }
  if (summary.status !== 'pass') found.push(`final ${summary.status}`);
  return found;
}

mkdirSync(path.join(ROOT, 'test-results'), { recursive: true });
const work = mkdtempSync(path.join(ROOT, 'test-results', 'repeat-'));
const results = [];
for (let i = 1; i <= runs; i += 1) {
  const result = await demo(path.join(work, `run-${i}`));
  const found = deviations(result.summary);
  results.push({ run: i, ok: found.length === 0, seconds: result.summary?.seconds ?? null, links: result.summary?.links ?? null, deviations: found, ...(result.error ? { error: result.error } : {}) });
  process.stdout.write(`run ${String(i).padStart(2)}  ${found.length ? `DEVIATION ${found.join('; ')}` : 'as expected'}  ${result.summary?.seconds ?? '-'} s\n`);
}
rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });

const seconds = results.map(r => r.seconds).filter(Number.isFinite).sort((a, b) => a - b);
const report = {
  schema: 'raven.repeat/1',
  date: new Date().toISOString().slice(0, 10),
  environment: {
    platform: `${os.platform()} ${os.release()} ${os.arch()}`,
    node: process.version,
    raven: versionOf('.'),
    nodeDatachannel: versionOf('node-datachannel'),
    mcpSdk: versionOf('@modelcontextprotocol/client')
  },
  scenario: 'scripts/demo.js: pair; session-restart bug and fix; lost receipt, resend, duplicate skipped',
  runs,
  asExpected: results.filter(r => r.ok).length,
  deviations: results.filter(r => !r.ok).length,
  seconds: seconds.length ? { min: seconds[0], median: seconds[Math.floor(seconds.length / 2)], max: seconds.at(-1) } : null,
  results
};
mkdirSync(path.join(ROOT, 'evidence'), { recursive: true });
writeFileSync(path.join(ROOT, 'evidence', 'repeat.json'), `${JSON.stringify(report, null, 2)}\n`);
writeFileSync(path.join(ROOT, 'evidence', 'repeat.md'), [
  '# Raven repeat runs',
  '',
  `${report.date} (UTC) · ${report.environment.platform} · Node ${report.environment.node} · node-datachannel ${report.environment.nodeDatachannel} · MCP SDK ${report.environment.mcpSdk}`,
  '',
  `Scenario: ${report.scenario}. Each run starts two fresh node processes with their own homes, a local relay and MCP agents.`,
  '',
  `**${report.asExpected} of ${runs} runs as expected, ${report.deviations} deviations.** Time per run: ${report.seconds ? `${report.seconds.min}-${report.seconds.max} s (median ${report.seconds.median} s)` : 'n/a'}.`,
  '',
  '| run | result | seconds | links (paired, restart 1, restart 2) |',
  '| --- | --- | --- | --- |',
  ...results.map(r => `| ${r.run} | ${r.ok ? 'as expected' : `deviation: ${r.deviations.join('; ')}`} | ${r.seconds ?? '-'} | ${r.links ? `${r.links.paired}, ${r.links.afterFirstRestart}, ${r.links.afterSecondRestart}` : '-'} |`),
  '',
  'Expected in every run: seoul#2 fails as unread at busan\'s checkpoint with the cause "session 2 never read its inbox (read in session 1)", then passes after the fix; seoul#3 is pending with no arrival receipt, then passes with one arrival, one duplicate skipped and one apply.',
  ''
].join('\n'));
process.stdout.write(`\n${report.asExpected}/${runs} as expected · evidence/repeat.md\n`);
process.exitCode = report.deviations ? 1 : 0;
