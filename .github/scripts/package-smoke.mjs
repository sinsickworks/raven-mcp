// Checks the package as an installer gets it, not the clone: packs it,
// installs the tarball into an empty project, then runs the installed command
// and library there, including a node that starts and stops. Dependencies come
// from the npm registry or cache. Nothing is published.
//
//   node .github/scripts/package-smoke.mjs

import assert from 'node:assert/strict';
import { execFileSync, execSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '../..');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const work = mkdtempSync(path.join(os.tmpdir(), 'raven-pack-'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let node = null;

try {
  const [packed] = JSON.parse(execSync(`npm pack --json --pack-destination "${work}"`, { cwd: root, encoding: 'utf8' }));
  const files = packed.files.map(file => file.path);
  for (const needed of ['package.json', 'bin/raven.js', 'src/index.js', 'README.md', 'CHANGELOG.md', 'LICENSE']) {
    assert.ok(files.includes(needed), `${needed} is missing from the package`);
  }
  for (const file of files) {
    assert.ok(!/^(test|scripts|evidence|node_modules|\.github)\//.test(file), `${file} should not be in the package`);
  }
  console.log(`packed ${packed.name}@${packed.version}: ${files.length} files`);

  const project = path.join(work, 'project');
  mkdirSync(project);
  writeFileSync(path.join(project, 'package.json'), '{ "name": "raven-pack-check", "private": true, "type": "module" }\n');
  execSync(`npm install --no-audit --no-fund "${path.join(work, packed.filename)}"`, { cwd: project, stdio: 'inherit' });

  // The command, through the shim npm installs for it.
  assert.equal(execSync('npx --no-install raven --version', { cwd: project, encoding: 'utf8' }).trim(), pkg.version);
  console.log(`raven --version: ${pkg.version}`);

  // The library, by its package name.
  const wanted = ['connectControl', 'RavenNode', 'createRelay', 'judge', 'whyNotApplied', 'EXIT'];
  const probe = `const m = await import(${JSON.stringify(pkg.name)}); console.log(${JSON.stringify(wanted)}.filter(name => !(name in m)).join(','));`;
  const missing = execFileSync(process.execPath, ['--input-type=module', '-e', probe], { cwd: project, encoding: 'utf8' }).trim();
  assert.equal(missing, '', `missing exports: ${missing}`);
  console.log(`import '${pkg.name}': ${wanted.length} exports found`);

  // A node from the installed package: this loads the WebRTC binary too.
  const bin = path.join(project, 'node_modules', ...pkg.name.split('/'), 'bin', 'raven.js');
  const home = path.join(work, 'home');
  const raven = (...args) => execFileSync(process.execPath, [bin, ...args, '--home', home], { encoding: 'utf8' });
  raven('init', '--label', 'packcheck');
  node = spawn(process.execPath, [bin, 'up', '--home', home], { stdio: 'ignore' });
  const exited = new Promise(resolve => node.once('exit', resolve));
  let status = null;
  for (let attempt = 0; attempt < 80 && !status; attempt += 1) {
    await sleep(250);
    try {
      status = JSON.parse(raven('status', '--json'));
    } catch {
      assert.equal(node.exitCode, null, 'the node ended before it answered');
    }
  }
  assert.equal(status?.node, 'packcheck', 'the node did not answer "raven status" within 20 seconds');
  raven('stop');
  assert.equal(await exited, 0);
  node = null;
  console.log('raven up, status and stop: ok');
} finally {
  node?.kill();
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}
