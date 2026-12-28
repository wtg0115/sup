import { testRoot } from './test-root.mjs';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { source } from './native-harness.mjs';
assert.equal(process.platform, 'linux');mkdirSync(testRoot, { recursive: true, mode: 0o700 });
const cases = [
  ['delay-anchor', [['main.c', '        if(!clock_tick(&r->state,wall_clock,mono_clock,NULL)) { fault(r);command_finish(r,false,"write-failed");return; }\n        command->enter_at=', '        command->enter_at=']], 'T003 command delay is anchored'],
  ['configured-erase', [['control.c', 'memset(plan->bytes+1,(int)n(s->control,"clear_erase"),(size_t)count);', 'memset(plan->bytes+1,127,(size_t)count);']], 'T003/T005 native fixed byte plans honor delay 350'],
  ['first-disarm', [['main.c', 'if(!r->state.epoch && r->disarm_kind<0)', 'if(r->state.epoch<10)']], 'T120 native keyboard'],
  ['plain-enter', [['main.c', 'if(enter) { r->last_enter=r->state.now;r->state.plain_enter_epoch=r->state.epoch; }', 'if(enter || kind==K_KEYBOARD) { r->last_enter=r->state.now;r->state.plain_enter_epoch=r->state.epoch; }']], 'T121 native modified Enter'],
  ['passive-epoch', [['main.c', 'if(kind==K_KEYBOARD || kind==K_UNKNOWN)', 'if(kind==K_KEYBOARD || kind==K_UNKNOWN || kind==K_FOCUS)']], 'T124'],
  ['reply-lock', [['input.c', 'bool drop=l->blocked && kind!=K_FOCUS && kind!=K_REPLY;', 'bool drop=l->blocked && kind!=K_FOCUS;']], 'T124'],
  ['metadata-unknown', [['json.c', 'if(seen!=j->length) return false;', 'if(seen>j->length) return false;']], 'T014 native full'],
  ['chunk-child', [
    ['main.c', '        int life=reap_child(r->child,child_code);\n        if(life!=0) { *reaped=true;r->state.alive=false;r->keys.length=0;if(life<0) *child_code=125;break; }', '        int life=0;\n        if(life!=0) { *reaped=true;r->state.alive=false;r->keys.length=0;if(life<0) *child_code=125;break; }'],
    ['main.c', 'int ready=poll(&signal,1,0);if(ready<0 && errno==EINTR) continue;if(ready!=0) break;', 'int ready=poll(&signal,1,0);if(ready<0 && errno==EINTR) continue;if(ready<0) break;'],
    ['main.c', '            else { guard_ok=false;break; }\n        }\n        if(!guard_ok || !output_flush(r)) break;', '            else break;\n        }\n        if(!guard_ok || !output_flush(r)) break;'],
  ], 'T154 real child exit after confirmed'],
];
const start = process.env.SUP_PTY_NEGATIVE_FROM;
const index = start ? cases.findIndex(row => row[0] === start) : 0;assert.ok(index >= 0);
for (const [name, changes, target] of cases.slice(index)) {
  const dir = mkdtempSync(`/tmp/pty-posix/parameter-negative-${name}-`);
  for (const entry of readdirSync(source).filter(entry => /\.(c|h|mjs)$/.test(entry) || entry === 'build.sh')) writeFileSync(join(dir, entry), readFileSync(join(source, entry)), { mode: 0o600 });
  for (const [file, old, replacement] of changes) { const path = join(dir, file), text = readFileSync(path, 'utf8');assert.equal(text.split(old).length, 2, `${name}: unique mutation`);writeFileSync(path, text.replace(old, replacement)); }
  const run = spawnSync(process.execPath, ['--test', `--test-name-pattern=build final|${target}`, join(dir, 'parameter-native.test.mjs')], { encoding: 'utf8', timeout: 60000, env: { ...process.env, TMPDIR: dir } });
  writeFileSync(new URL(`../runtime/pty-posix-checks/parameter-negative-${name}-1118.log`, import.meta.url), (run.stdout ?? '') + (run.stderr ?? ''));
  assert.notEqual(run.status, 0, `${name}: unexpectedly passed`);assert.ok(!run.stdout.includes('not ok 1 - build'), `${name}: build failed`);
  assert.ok(run.stdout.split('\n').some(line => line.startsWith('not ok ') && line.includes(target)), `${name}: target did not fail`);console.log(`${name}: ${target} failed as expected`);
}
