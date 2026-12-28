import { testRoot } from './test-root.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { source } from './native-harness.mjs';
assert.equal(process.platform, 'linux');mkdirSync(testRoot, { recursive: true, mode: 0o700 });
const dir = mkdtempSync(`${testRoot}/capacity-negative-`);
for (const name of readdirSync(source).filter(name => /\.(c|h|mjs)$/.test(name) || name === 'build.sh')) writeFileSync(join(dir, name), readFileSync(join(source, name)), { mode: 0o600 });
for (const [file, old, replacement] of [
  ['control.c', 'set->kind!=J_ARRAY || set->length>=65536 || !id', 'set->kind!=J_ARRAY || !id'],
  ['main.c', 'if(r->lock_ids->length>=65536) { fault(r);return NULL; }', 'if(r->lock_ids->length>65536) { fault(r);return NULL; }'],
]) {
  const path = join(dir, file), text = readFileSync(path, 'utf8');assert.equal(text.split(old).length, 2);writeFileSync(path, text.replace(old, replacement));
}
const result = spawnSync(process.execPath, ['--test', join(dir, 'audit-native.test.mjs')], { encoding: 'utf8', timeout: 60000, env: { ...process.env, TMPDIR: dir } });
writeFileSync(new URL('../runtime/pty-posix-checks/capacity-negative-1118.log', import.meta.url), (result.stdout ?? '') + (result.stderr ?? ''));
assert.notEqual(result.status, 0);assert.ok(!result.stdout.includes('not ok 1 - build'));
const failures = result.stdout.split('\n').filter(line => line.startsWith('not ok '));assert.equal(failures.length, 10);
for (const kind of ['lock', 'clear', 'exit', 'ps', 'confirm', 'deny', 'approval', 'window', 'input', 'submit']) assert.ok(failures.some(line => line.includes(`65536 ${kind} identities`)), kind);
console.log('T015 all ten native 65536 identity limits failed as expected when their guards were removed');
