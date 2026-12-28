import { testRoot } from './test-root.mjs';
// Independent negative controls run only in approved disposable WSL scratch.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { source } from './native-harness.mjs';
assert.equal(process.platform, 'linux');mkdirSync(testRoot, { recursive: true, mode: 0o700 });
const cases = [
  ['peer-uid', 'platform.c', [[' && peer.uid==geteuid()', ' && ((void)geteuid(),true)']], 'T109/T115 real socket'],
  ['parent-death', 'main.c', [['if(getppid()!=r->manager)', 'if(r->manager<0 && getppid()!=r->manager)'], ['OwnerLife life=owner_alive(r->manager);', 'OwnerLife life=OWNER_ALIVE;']], 'T114 actual manager'],
  ['fault-freeze', 'main.c', [['static void fault(Relay *r) {\n    r->state.fault=true;', 'static void fault(Relay *r) {\n    r->state.fault=false;']], 'T138 capture order'],
  ['output-bound', 'main.c', [['r->output.capacity=1048576;', 'r->output.capacity=2097152;']], 'T139 full bounded'],
  ['wide-control', 'main.c', [['if(r->terminal.size.ws_row>1000 || r->terminal.size.ws_col>1000) fault(r);', 'if(r->terminal.size.ws_row>2000 || r->terminal.size.ws_col>2000) fault(r);']], 'T142 oversized native'],
  ['private-log', 'main.c', [['static void remote_note(Relay *r,bool submit,const Json *text,bool disarm) {', 'static void remote_note(Relay *r,bool submit,const Json *text,bool disarm) { if(text) fprintf(stderr,"%s",text->string);']], 'T110 native privacy'],
];
for (const [name, file, changes, target] of cases) {
  const dir = mkdtempSync(`/tmp/pty-posix/completion-negative-${name}-`);
  for (const entry of readdirSync(source).filter(entry => /\.(c|h|mjs)$/.test(entry) || entry === 'build.sh')) writeFileSync(join(dir, entry), readFileSync(join(source, entry)), { mode: 0o600 });
  let text = readFileSync(join(dir, file), 'utf8');
  for (const [old, replacement] of changes) { assert.equal(text.split(old).length, 2, `${name}: unique mutation`);text = text.replace(old, replacement); }
  writeFileSync(join(dir, file), text);
  const run = spawnSync(process.execPath, ['--test', `--test-name-pattern=build final|${target}`, join(dir, 'completion-native.test.mjs')], { encoding: 'utf8', timeout: 60000, env: { ...process.env, TMPDIR: dir } });
  writeFileSync(new URL(`../runtime/pty-posix-checks/completion-negative-${name}-1118.log`, import.meta.url), (run.stdout ?? '') + (run.stderr ?? ''));
  assert.notEqual(run.status, 0, `${name}: mutant unexpectedly passed`);
  assert.ok(!run.stdout.includes('not ok 1 - build final'), `${name}: build failed`);
  assert.ok(run.stdout.split('\n').some(line => line.startsWith('not ok ') && line.includes(target)), `${name}: target did not fail`);
  console.log(`${name}: ${target} failed as expected`);
}
