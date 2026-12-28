import { testRoot } from './test-root.mjs';
// Run separately from every full suite. Only disposable scratch copies are mutated.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
assert.equal(process.platform, 'linux');
const source = fileURLToPath(new URL('.', import.meta.url));
mkdirSync(testRoot, { recursive: true, mode: 0o700 });
for (const [name, file, original, replacement, target] of [
  ['confirm-service', 'main.c', 'if(!drain_limit) confirm_service(', 'if(r->directory<0 && !drain_limit) confirm_service(', 'T055 native'],
  ['confirm-once', 'main.c', 'if(accepted) r->state.confirmed=true;else fault(r);', 'if(accepted) r->state.confirmed=false;else fault(r);', 'T064 native'],
  ['confirm-state', 'control.c', '!json_equal(r,s->confirm) ||', '', 'T057 native'],
  ['confirm-exit-lock', 'control.c', '!eq(s->exit_lock_id,s->lock_id) ||', '', 'T063 native'],
  ['confirm-lock-equality', 'control.c', 'return s->locked && s->now<s->lock_until && s->mono<s->lock_deadline;', 'return s->locked && s->now<=s->lock_until && s->mono<=s->lock_deadline;', 'T061 native'],
  ['confirm-resize', 'main.c', 'r->terminal.size=size;r->last_input_mono=r->state.mono;r->state.resized=true;', 'r->terminal.size=size;r->last_input_mono=r->state.mono;r->state.resized=false;', 'T065 native'],
  ['confirm-final-poll', 'main.c', 'if(!control_quiet(r,signals_fd,stdin_open)) goto defer;', 'if(r->directory<0 && !control_quiet(r,signals_fd,stdin_open)) goto defer;', 'T065 native'],
]) {
  const dir = mkdtempSync(`/tmp/pty-posix/negative-${name}-`);
  for (const entry of readdirSync(source).filter(entry => /\.(c|h|mjs)$/.test(entry) || entry === 'build.sh')) writeFileSync(join(dir, entry), readFileSync(join(source, entry)), { mode: 0o600 });
  const path = join(dir, file), text = readFileSync(path, 'utf8');assert.equal(text.split(original).length, 2, `${name}: unique mutation`);
  writeFileSync(path, text.replace(original, replacement));
  const result = spawnSync(process.execPath, ['--test', `--test-name-pattern=build native confirm|${target}`, join(dir, 'confirm-native.test.mjs')], { encoding: 'utf8', timeout: 60000, env: { ...process.env, TMPDIR: dir } });
  assert.notEqual(result.status, 0, `${name}: mutant passed`);
  assert.ok(result.stdout.split('\n').some(line => line.startsWith('not ok ') && line.includes(target)), `${name}: target did not fail`);
  console.log(`${name}: ${target} failed as expected`);
}
