import { testRoot } from './test-root.mjs';
// Windows supplies the git snapshot; WSL changes only an isolated disposable copy.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { source } from './native-harness.mjs';
const label = process.env.SUP_REVIEW_LABEL, suite = process.env.SUP_REVIEW_SUITE, expected = Number(process.env.SUP_REVIEW_FAILED);
assert.ok(/^review-[a-z0-9-]+$/.test(label));assert.ok(/^review-[a-z0-9-]+\.test\.mjs$/.test(suite));assert.ok(expected > 0);
const baseline = JSON.parse(readFileSync(process.env.SUP_REVIEW_BASELINE, 'utf8'));
mkdirSync(testRoot, { recursive: true, mode: 0o700 });const dir = mkdtempSync(`/tmp/pty-posix/${label}-negative-`);
for (const name of readdirSync(source).filter(name => /\.(c|h|mjs)$/.test(name) || name === 'build.sh')) writeFileSync(join(dir, name), readFileSync(join(source, name)), { mode: 0o600 });
for (const [name, value] of Object.entries(baseline.files)) { assert.ok(/^[a-z-]+\.c$/.test(name));writeFileSync(join(dir, name), value); }
const run = spawnSync(process.execPath, ['--test', ...(process.env.SUP_REVIEW_PATTERN ? [`--test-name-pattern=${process.env.SUP_REVIEW_PATTERN}`] : []), join(dir, suite)], { encoding: 'utf8', timeout: 300000, env: { ...process.env, TMPDIR: dir } });
writeFileSync(new URL(`../runtime/pty-posix-checks/${label}-negative-native.log`, import.meta.url), (run.stdout ?? '') + (run.stderr ?? ''));
assert.notEqual(run.status, 0);assert.ok(!run.stdout.includes('not ok 1 - build'), 'baseline must compile');
const failures = run.stdout.split('\n').filter(line => line.startsWith('not ok '));assert.equal(failures.length, expected);
const kind = process.env.SUP_REVIEW_KIND ?? 'old';assert.ok(['old', 'mutant'].includes(kind));
console.log(`${label}: ${kind} ${baseline.revision} all ${expected} targeted behavior tests failed as expected`);
