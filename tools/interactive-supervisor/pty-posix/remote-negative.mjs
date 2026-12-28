import { testRoot } from './test-root.mjs';
// Run separately from whole suites. Git material is supplied by Windows only.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { source, relayFiles } from './native-harness.mjs';
mkdirSync(testRoot, { recursive: true, mode: 0o700 });
const directory = mkdtempSync(`${testRoot}/remote-negative-`);
for (const name of [...relayFiles, 'native-harness.mjs', 'native-cli.mjs', 'schema-fixtures.mjs', 'remote-probe.c', 'remote-harness.mjs', 'remote-native.test.mjs'])
  writeFileSync(join(directory, name), readFileSync(join(source, name)), { mode: 0o600 });
const old = JSON.parse(readFileSync(process.argv[2], 'utf8'));
writeFileSync(join(directory, 'main.c'), old.main, { mode: 0o600 });
const result = spawnSync(process.execPath, ['--test', join(directory, 'remote-native.test.mjs')], { encoding: 'utf8', timeout: 300000 });
writeFileSync(new URL('../runtime/pty-posix-checks/transaction-remote-old-all-1118.log', import.meta.url), `${result.stdout ?? ''}${result.stderr ?? ''}`, { mode: 0o600 });
assert.notEqual(result.status, 0);
for (const target of ['T156 native socket', 'T067 native away deny', 'T111 native offline valid lease'])
  assert.ok(result.stdout.split('\n').some(line => line.startsWith('not ok ') && line.includes(target)), target);
console.log('old main T156/T067/T111 failed as expected');
const failures = result.stdout.split('\n').filter(line => line.startsWith('not ok '));
const expected = (readFileSync(join(directory, 'remote-native.test.mjs'), 'utf8').match(/^test\(/gm) ?? []).length - 1;
assert.equal(failures.length, expected);console.log(`old main all ${expected} native behavior tests failed as expected`);
