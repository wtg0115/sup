import { testRoot } from './test-root.mjs';
// Deliberate faults in disposable copies only. Run apart from every full suite.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { source } from './native-harness.mjs';
mkdirSync(testRoot, { recursive: true, mode: 0o700 });
const call = (schema, tail) => `write_transaction(r,${schema},request,plan.bytes,plan.length,signals_fd,stdin_open,launch_name,launch,reaped,child_code,${tail})`;
for (const [name, original, replacement, target] of [
  ['cursor', 'bytes+offset,length-offset', 'bytes,length-offset', 'T102 short positive'],
  ['hook', ' || version!=hook_version', '', 'T108b'],
  ['deadline', 'uint64_t hard_deadline=start+1000;', 'uint64_t hard_deadline=start+5000;', 'T108c'],
  ['error-prefix', '        break;\n    }\n    for(size_t i=0;i<5;i++) snapshot_free(&snapshots[i]);', '        if(offset) offset=length;\n        break;\n    }\n    for(size_t i=0;i<5;i++) snapshot_free(&snapshots[i]);', 'T108a'],
  ['clear-route', 'write_transaction(r,S_CLEAR,request.value,plan.bytes,plan.length,signals_fd,stdin_open,launch_name,launch,reaped,child_code,0)', 'write(r->master,plan.bytes,plan.length)', 'T035 longest clear'],
  ['command-route', 'write_transaction(r,command->schema,request,bytes,length,signals_fd,stdin_open,launch_name,launch,reaped,child_code,command->deadline)', 'write(r->master,bytes,length)', 'T048/T054 sixteen'],
  ['approval-route', call('S_APPROVE', 'r->approval_deadline'), 'write(r->master,plan.bytes,plan.length)', 'T095 ten byte'],
  ['wire-route', call('schema', 'r->wire_deadline'), 'write(r->master,plan.bytes,plan.length)', 'T102 short positive'],
  ['request', 'if(!names[i]) continue;', 'if(!names[i] || i==4) continue;', 'transaction rechecks the active request'],
  ['deny-away', 'if(!still_away || r->hook_file.directory<0 || !permission_hook_clear(r->hook_file.directory,r->hook_file.name,&own_hook)) break;', 'if(false && (!still_away || r->hook_file.directory<0 || !permission_hook_clear(r->hook_file.directory,r->hook_file.name,&own_hook))) break;', 'transaction rechecks deny own away'],
  ['interleave', 'if(locked || blocked || r->state.locked || r->state.pc_blocked) input_feed(&r->input,chunk,(size_t)count,r->state.mono);', 'if(locked || blocked || r->state.locked || r->state.pc_blocked) { ssize_t ignored=PLATFORM_DEFAULTS.write(r->master,chunk,(size_t)count);(void)ignored; }', 'transaction holds PC replies'],
  ['own-epoch', 'remote_note(r,schema==S_SUBMIT,schema==S_INPUT?json_get(request,"text"):NULL,true);epoch=r->state.epoch;', 'remote_note(r,schema==S_SUBMIT,schema==S_INPUT?json_get(request,"text"):NULL,true);', 'T102 short positive'],
]) {
  const directory = mkdtempSync(`/tmp/pty-posix/negative-transaction-${name}-`);
  for (const entry of readdirSync(source).filter(entry => /\.(c|h|mjs)$/.test(entry) || entry === 'build.sh')) writeFileSync(join(directory, entry), readFileSync(join(source, entry)), { mode: 0o600 });
  const path = join(directory, 'main.c'), text = readFileSync(path, 'utf8');assert.equal(text.split(original).length, 2, `${name}: unique mutation`);
  writeFileSync(path, text.replace(original, replacement));
  const result = spawnSync(process.execPath, ['--test', `--test-name-pattern=build bounded|${target}`, join(directory, 'transaction-native.test.mjs')], { encoding: 'utf8', timeout: 60000, env: { ...process.env, TMPDIR: directory } });
  writeFileSync(new URL(`../runtime/pty-posix-checks/transaction-mutant-${name}-1118.log`, import.meta.url), `${result.stdout ?? ''}${result.stderr ?? ''}`, { mode: 0o600 });
  assert.notEqual(result.status, 0, `${name}: mutant passed`);
  assert.ok(result.stdout.split('\n').some(line => line.startsWith('not ok ') && line.includes(target)), `${name}: target did not fail`);
  console.log(`${name}: ${target} failed as expected`);
}
