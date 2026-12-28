import { testRoot } from './test-root.mjs';
// Windows supplies git material. Only a fresh /tmp/pty-posix copy is replaced.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { source } from './native-harness.mjs';
mkdirSync(testRoot, { recursive: true, mode: 0o700 });
const directory = mkdtempSync(`${testRoot}/requests-old-`);
for (const name of readdirSync(source).filter(name => /\.(c|h|mjs)$/.test(name) || name === 'build.sh')) writeFileSync(join(directory, name), readFileSync(join(source, name)), { mode: 0o600 });
const old = JSON.parse(readFileSync(process.argv[2], 'utf8'));writeFileSync(join(directory, 'main.c'), old.main, { mode: 0o600 });
const result = spawnSync(process.execPath, ['--test', join(directory, 'request-native.test.mjs')], { encoding: 'utf8', timeout: 300000 });
writeFileSync(new URL('../runtime/pty-posix-checks/transaction-requests-old-all-1118.log', import.meta.url), `${result.stdout ?? ''}${result.stderr ?? ''}`, { mode: 0o600 });
const failures = result.stdout.split('\n').filter(line => line.startsWith('not ok '));
const expected = (readFileSync(join(directory, 'request-native.test.mjs'), 'utf8').match(/^test\(/gm) ?? []).length - 1;
assert.notEqual(result.status, 0);assert.equal(failures.length, expected);console.log(`old main all ${expected} approval/input behavior tests failed as expected`);
