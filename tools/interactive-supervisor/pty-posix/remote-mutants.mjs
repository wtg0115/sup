import { testRoot } from './test-root.mjs';
// Each mutation lives in a fresh task-owned scratch copy. Never overlap suites.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { source } from './native-harness.mjs';
mkdirSync(testRoot, { recursive: true, mode: 0o700 });
for (const [name, file, original, replacement, target] of [
  ['deny-service', 'main.c', 'if(!drain_limit) deny_service(', 'if(r->directory<0 && !drain_limit) deny_service(', 'T067 native'],
  ['deny-hook', 'files.c', 'bool safe=json_schema(event,S_HOOK) && strcmp(json_get(event,"event")->string,"PermissionRequest");', 'bool safe=true;', 'T074 native'],
  ['deny-boundary', 'control.c', 's->denied_output==s->output_bytes ||', '', 'T071 native'],
  ['ipc-peer', 'ipc.c', ' || !peer_check(ipc->client)', '', 'T115 native'],
  ['ipc-inode', 'ipc.c', 'current.st_ino==ipc->inode', 'true', 'T156 native socket'],
  ['ipc-timeout', 'ipc.c', 'if(mono>=ipc->deadline)', 'if(mono==0)', 'T109 native'],
  ['lease-expiry', 'control.c', 'else if(wall>=old.until || mono>=old.deadline) old.blocked=false;', '', 'T116/T117 native'],
  ['fault-lease', 'main.c', 'if(!r->state.fault) {\n        external_read(', 'if(r->remote_config) {\n        external_read(', 'T138 native control fault'],
]) {
  const directory = mkdtempSync(`/tmp/pty-posix/negative-${name}-`);
  for (const entry of readdirSync(source).filter(entry => /\.(c|h|mjs)$/.test(entry) || entry === 'build.sh'))
    writeFileSync(join(directory, entry), readFileSync(join(source, entry)), { mode: 0o600 });
  const path = join(directory, file), text = readFileSync(path, 'utf8');assert.equal(text.split(original).length, 2, `${name}: unique mutation`);
  writeFileSync(path, text.replace(original, replacement));
  const result = spawnSync(process.execPath, ['--test', `--test-name-pattern=build native remote|${target}`, join(directory, 'remote-native.test.mjs')], { encoding: 'utf8', timeout: 60000, env: { ...process.env, TMPDIR: directory } });
  writeFileSync(new URL(`../runtime/pty-posix-checks/remote-mutant-${name}-1118.log`, import.meta.url), `${result.stdout ?? ''}${result.stderr ?? ''}`, { mode: 0o600 });
  assert.notEqual(result.status, 0, `${name}: mutant passed`);
  assert.ok(result.stdout.split('\n').some(line => line.startsWith('not ok ') && line.includes(target)), `${name}: target did not fail`);
  console.log(`${name}: ${target} failed as expected`);
}
