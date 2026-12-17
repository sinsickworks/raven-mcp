import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

test('demo --dir refuses existing paths without changing their contents', t => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'raven-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const marker = path.join(dir, 'keep.txt');
  writeFileSync(marker, 'existing data');
  const script = path.resolve(import.meta.dirname, '../../scripts/demo.js');
  for (const options of [[], ['--keep']]) {
    const result = spawnSync(process.execPath, [script, '--dir', dir, ...options], {
      encoding: 'utf8', windowsHide: true, timeout: 15_000
    });
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /new --dir path/);
    assert.deepEqual(readdirSync(dir), ['keep.txt']);
    assert.equal(readFileSync(marker, 'utf8'), 'existing data');
  }
});
