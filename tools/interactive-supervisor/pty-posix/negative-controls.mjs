import { testRoot } from './test-root.mjs';
// Explicit negative checks; only disposable copies below /tmp/pty-posix change.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
assert.equal(process.platform, 'linux', 'WSL Ubuntu negative controls');
const source = fileURLToPath(new URL('.', import.meta.url));
mkdirSync(testRoot, { recursive: true, mode: 0o700 });
const cases = [
  ['lock-refresh', 'main.c', '        lock_refresh(r);', '        if(r->directory<0) lock_refresh(r);',
    'relay-native.test.mjs', 'build stage-two|T016/T021 native', 'T016/T021 native'],
  ['lock-boundary', 'main.c', 'r->keys.length=0;input_boundary(&r->input,r->state.locked || r->state.pc_blocked);',
    'r->keys.length=0;input_ownership(&r->input,r->state.locked || r->state.pc_blocked);',
    'relay-native.test.mjs', 'build stage-two|T028 native', 'T028 native'],
  ['resize-silence', 'main.c', 'r->terminal.size=size;r->last_input_mono=r->state.mono;r->state.resized=true;', 'r->terminal.size=size;r->state.resized=true;',
    'relay-native.test.mjs', 'build stage-two|T132/T152 independent|T135 native resize', 'T135 native resize'],
  ['epoch', 'main.c', 'capture_chunk(&r->capture,bytes,(size_t)count,r->state.epoch,', 'capture_chunk(&r->capture,bytes,(size_t)count,0,',
    'relay-native.test.mjs', 'build stage-two|T133 native', 'T133 native order'],
  ['output-restore', 'platform.c', 'if(s->output_changed && ops->setattr(1,TCSANOW,&s->output)<0) ok=false;', '',
    'relay-native.test.mjs', 'build stage-two|T132/T152 independent|T144 native', 'T144 native exit0/23'],
  ['partial-reset', 'platform.c', 'if(count<0 || (size_t)count!=length) ok=false;', 'if(count<0) ok=false;',
    'relay-native.test.mjs', 'build stage-two|T132/T152 independent|build test-only|T153 reset', 'T153 reset error'],
  ['file-uid', 'files.c', 'before.st_uid!=geteuid() ||', '',
    'platform.test.mjs', 'T157 mismatched uid', 'T157 mismatched uid'],
  ['read-eintr', 'main.c', 'else if(count==0 || (count<0 && errno==EIO)) { output_eof=true;break; }\n            else if(errno==EINTR) continue;',
    'else if(count==0 || (count<0 && errno==EIO)) { output_eof=true;break; }\n            else if(errno==EINTR) { fault(r);output_eof=true;break; }',
    'relay-native.test.mjs', 'build stage-two|T132/T152 independent|build test-only|T154 native', 'T154 native master read'],
  ['capture-fault', 'main.c', 'r->capture_failed=true;fault(r);', 'r->capture_failed=true;',
    'relay-native.test.mjs', 'build stage-two|build test-only|T138 native capture', 'T138 native capture/order faults'],
];
for (const [name, file, old, replacement, suite, pattern, target] of cases) {
  const dir = mkdtempSync(`/tmp/pty-posix/negative-${name}-`);
  for (const entry of readdirSync(source).filter(entry => /\.(c|h|mjs)$/.test(entry) || entry === 'build.sh')) {
    writeFileSync(join(dir, entry), readFileSync(join(source, entry)), { mode: 0o600 });
  }
  const original = readFileSync(join(dir, file), 'utf8');
  assert.equal(original.split(old).length, 2, `${name}: unique mutation`);
  writeFileSync(join(dir, file), original.replace(old, replacement));
  const run = spawnSync(process.execPath, ['--test', `--test-name-pattern=${pattern}`, join(dir, suite)], {
    encoding: 'utf8', timeout: 60000, env: { ...process.env, TMPDIR: dir },
  });
  assert.notEqual(run.status, 0, `${name}: mutant unexpectedly passed`);
  assert.ok(run.stdout.split('\n').some(line => line.startsWith('not ok ') && line.includes(target)), `${name}: target did not fail\n${run.stdout}\n${run.stderr}`);
  console.log(`${name}: ${target} failed as expected`);
}
