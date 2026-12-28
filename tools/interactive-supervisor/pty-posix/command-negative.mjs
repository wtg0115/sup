import { testRoot } from './test-root.mjs';
// Negative checks change disposable /tmp/pty-posix copies only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
assert.equal(process.platform, 'linux');
const source = fileURLToPath(new URL('.', import.meta.url));
mkdirSync(testRoot, { recursive: true, mode: 0o700 });
for (const [name, original, replacement, target] of [
  ['command-service', 'command_service(r,signals_fd,stdin_open,launch_name,launch,&reaped,&child_code,!drain_limit);', 'if(r->directory<0) command_service(r,signals_fd,stdin_open,launch_name,launch,&reaped,&child_code,!drain_limit);', 'T040 native'],
  ['command-lock', '(!command->locked || (lock_active(&r->state) && r->state.lock_id==command->lock_id))', '(!command->locked || lock_active(&r->state))', 'T049 native'],
  ['command-input', 'snapshot_free(&command->request);memset(command,0,sizeof *command);\n    held_feed(r);', 'snapshot_free(&command->request);memset(command,0,sizeof *command);\n    r->held.length=0;', 'T047 native'],
  ['command-partial', '        break;\n    }\n    for(size_t i=0;i<5;i++) snapshot_free(&snapshots[i]);', '        if(offset) offset=length;\n        break;\n    }\n    for(size_t i=0;i<5;i++) snapshot_free(&snapshots[i]);', 'T048 native'],
]) {
  const dir = mkdtempSync(`/tmp/pty-posix/negative-${name}-`);
  for (const entry of readdirSync(source).filter(name => /\.(c|h|mjs)$/.test(name) || name === 'build.sh')) writeFileSync(join(dir, entry), readFileSync(join(source, entry)), { mode: 0o600 });
  const path = join(dir, 'main.c'), text = readFileSync(path, 'utf8');
  assert.equal(text.split(original).length, 2, `${name}: unique mutation`);writeFileSync(path, text.replace(original, replacement));
  const result = spawnSync(process.execPath, ['--test', `--test-name-pattern=build native command|${target}`, join(dir, 'command-native.test.mjs')], { encoding: 'utf8', timeout: 60000, env: { ...process.env, TMPDIR: dir } });
  assert.notEqual(result.status, 0, `${name}: mutant passed`);
  assert.ok(result.stdout.split('\n').some(line => line.startsWith('not ok ') && line.includes(target)), `${name}: target did not fail\n${result.stdout}\n${result.stderr}`);
  console.log(`${name}: ${target} failed as expected`);
}
