import { testRoot } from './test-root.mjs';
// Explicit mutations of disposable copies only; never run beside a full suite.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
assert.equal(process.platform, 'linux');
const source = fileURLToPath(new URL('.', import.meta.url));
mkdirSync(testRoot, { recursive: true, mode: 0o700 });
for (const [name, original, replacement, target] of [
  ['clear-service', 'if(!drain_limit) clear_service(', 'if(r->directory<0 && !drain_limit) clear_service(', 'T030 clear'],
  ['clear-partial', 'accepted=count>=0 && (size_t)count==plan.length;', 'accepted=count>0;', 'T035 clear'],
  ['clear-output-clock', 'r->last_input_mono=r->state.mono;\n            ssize_t count=write_transaction(', 'ssize_t count=write_transaction(', 'T034/T135 clear'],
]) {
  const dir = mkdtempSync(`/tmp/pty-posix/negative-${name}-`);
  for (const entry of readdirSync(source).filter(name => /\.(c|h|mjs)$/.test(name) || name === 'build.sh')) writeFileSync(join(dir, entry), readFileSync(join(source, entry)), { mode: 0o600 });
  const path = join(dir, 'main.c'), text = readFileSync(path, 'utf8');
  assert.equal(text.split(original).length, 2, `${name}: unique mutation`);writeFileSync(path, text.replace(original, replacement));
  const result = spawnSync(process.execPath, ['--test', `--test-name-pattern=build native clear|${target}`, join(dir, 'clear-native.test.mjs')], { encoding: 'utf8', timeout: 60000, env: { ...process.env, TMPDIR: dir } });
  assert.notEqual(result.status, 0, `${name}: mutant passed`);
  assert.ok(result.stdout.split('\n').some(line => line.startsWith('not ok ') && line.includes(target)), `${name}: target did not fail\n${result.stdout}\n${result.stderr}`);
  console.log(`${name}: ${target} failed as expected`);
}
