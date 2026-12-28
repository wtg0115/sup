import { testRoot } from './test-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { fixtures, metadata, policy, proof, approve } from './schema-fixtures.mjs';

const source = fileURLToPath(new URL('.', import.meta.url));
const supported = process.platform !== 'win32';
let jsonUnit;
for (const unit of ['json', 'input', 'control']) test(`${unit} C unit`, { skip: !supported && 'POSIX C unit은 WSL Ubuntu에서 실행', timeout: 10000 }, () => {
  const root = testRoot;
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(join(root, `${unit}-`));
  const exe = join(dir, `${unit}.test`);
  const files = [join(source, `${unit}.c`), ...(unit === 'control' ? [join(source, 'json.c')] : [])];
  const sanitize = process.env.SUP_PTY_SANITIZE === '1' ? ['-fsanitize=address,undefined', '-g'] : [];
  const build = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', ...sanitize, '-I', source, ...files, join(source, `${unit}.test.c`), '-o', exe], { encoding: 'utf8', env: { ...process.env, TMPDIR: dir } });
  assert.equal(build.status, 0, build.stderr);
  if (unit === 'json') jsonUnit = exe;
  const result = spawnSync(exe, [], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stdout + result.stderr);
});

for (const [schema, [name, original]] of fixtures.entries()) test(`T006/T008/T011 schema ${name}: required, unknown and exact types`, { skip: !supported && 'POSIX parser는 WSL에서 실행', timeout: 10000 }, () => {
  const rows = [{ value: original, expected: true, label: 'valid' }];
  for (const root of [null, [], true, 7, 'object']) rows.push({ value: root, expected: schema === 15 && root === null, label: 'root' });
  for (const key of Object.keys(original)) {
    const value = structuredClone(original); delete value[key];
    rows.push({ value, expected: key === 'step_up_done', label: `missing ${key}` });
    for (const wrong of [null, [], {}, true, 7, '7']) {
      // Test each JSON type once against its declared type. Numeric *lexemes*
      // (fraction/exponent/overflow) are exercised by json.test.c.
      if (typeof wrong === typeof original[key] && (wrong === null) === (original[key] === null) && Array.isArray(wrong) === Array.isArray(original[key])) continue;
      rows.push({ value: { ...original, [key]: wrong }, expected: false, label: `type ${key}=${JSON.stringify(wrong)}` });
    }
  }
  for (const [key, value] of Object.entries({ extra: true, key: 'y', keys: ['y'] })) rows.push({ value: { ...original, [key]: value }, expected: false, label: `unknown ${key}` });
  const run = spawnSync(jsonUnit, ['--schema'], { input: rows.map(r => `${schema} ${JSON.stringify(r.value)}\n`).join(''), encoding: 'utf8', timeout: 5000 });
  assert.equal(run.status, 0, run.stderr);
  const replies = run.stdout.trim().split('\n'); assert.equal(replies.length, rows.length);
  for (const [i, row] of rows.entries()) assert.equal(replies[i], row.expected ? '1' : '0', `${name}: ${row.label}`);
});

test('T010/T014 schema bounds and full runtime metadata shapes', { skip: !supported && 'POSIX parser는 WSL에서 실행', timeout: 10000 }, () => {
  const launch = fixtures[0][1];
  const fullProof = { ...proof, ...metadata };
  const { profile, generation, pid, expect_input_epoch, expect_output_at, expect_output_bytes, window_expires_at, ...audit } = metadata;
  const fullApprove = { ...approve, ...audit, phone_decision: true, step_up_done: true };
  const fullPolicy = { ...policy, identity: 'c'.repeat(64), view_hash: 'd'.repeat(64), summary_complete: true, category: 'command', done: false, step_up_grace: false };
  const rows = [
    [0, { ...launch, args: Array(256).fill('') }, true], [0, { ...launch, args: Array(257).fill('') }, false],
    [0, { ...launch, args: ['a'.repeat(8192)] }, true], [0, { ...launch, args: ['a'.repeat(8193)] }, false],
    [0, { ...launch, control: { ...launch.control, extra: true } }, false],
    [15, { ...policy, choices: [{ ...policy.choices[0], extra: true }] }, false],
    [17, fullProof, true], [18, fullApprove, true], [15, fullPolicy, true],
    [17, { ...fullProof, extra: true }, false], [18, { ...fullApprove, step_up_grace: 'false' }, false],
    [0, { ...launch, remote_control: { ...fixtures[2][1], manager_pid: undefined } }, false],
    [0, { ...launch, control: undefined }, false],
  ];
  for (const [schema, full] of [[17, fullProof], [18, fullApprove], [15, fullPolicy]]) {
    const minimal = fixtures[schema][1];
    for (const key of Object.keys(full)) if (!(key in minimal)) {
      for (const wrong of [null, [], {}, true, 7, '7']) {
        if (typeof wrong === typeof full[key] && (wrong === null) === (full[key] === null) && Array.isArray(wrong) === Array.isArray(full[key])) continue;
        rows.push([schema, { ...full, [key]: wrong }, false]);
      }
    }
  }
  const run = spawnSync(jsonUnit, ['--schema'], { input: rows.map(([s, v]) => `${s} ${JSON.stringify(v)}\n`).join(''), encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  assert.deepEqual(run.stdout.trim().split('\n'), rows.map(([, , ok]) => ok ? '1' : '0'));
});
