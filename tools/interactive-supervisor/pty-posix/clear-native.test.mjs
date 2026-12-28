import { testRoot } from './test-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync, readFileSync, renameSync, statSync, existsSync, appendFileSync, symlinkSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { control } from './schema-fixtures.mjs';
import { nativeSources } from './native-harness.mjs';

const source = fileURLToPath(new URL('.', import.meta.url));
const options = { skip: process.platform === 'win32' && 'POSIX native clear는 WSL에서 실행', timeout: 20000 };
let exe, probe;
test('build native clear recorder and test-only fault driver', options, () => {
  mkdirSync(testRoot, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(`${testRoot}/clear-build-`);exe = join(dir, 'relay');probe = join(dir, 'probe');
  const flags = process.platform === 'darwin' ? ['-D_DARWIN_C_SOURCE'] : ['-D_POSIX_C_SOURCE=200809L', '-D_DEFAULT_SOURCE', '-D_GNU_SOURCE'];
  const sanitizer = process.env.SUP_PTY_SANITIZE === '1' ? ['-fsanitize=address,undefined', '-g'] : [];
  for (const [entry, output] of [['main.c', exe], ['clear-probe.c', probe]]) {
    const result = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', ...flags, ...sanitizer,
      ...[entry, ...nativeSources].map(name => join(source, name)),
      ...(process.platform === 'darwin' ? [] : ['-lutil']), '-o', output], { encoding: 'utf8', env: { ...process.env, TMPDIR: dir } });
    assert.equal(result.status, 0, result.stderr);
  }
});
function publish(run, name, value) {
  const temporary = join(run.dir, 'clear-harness.tmp');
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });renameSync(temporary, join(run.dir, name));
}
async function waitFor(description, predicate) {
  for (let i = 0; i < 250; i++) { if (predicate()) return;await delay(10); }
  assert.fail(description);
}
const json = (run, name) => { try { return JSON.parse(readFileSync(join(run.dir, name), 'utf8')); } catch { return null; } };
const input = run => { try { return readFileSync(join(run.dir, 'clear-input.bin')); } catch { return Buffer.alloc(0); } };
async function live(t, kind = '', erase = 127) {
  const dir = mkdtempSync(`${testRoot}/clear-run-`), path = join(dir, 'launch.json');
  writeFileSync(path, JSON.stringify({ executable: process.execPath, args: [join(source, 'clear-cli.mjs')], cwd: dir, nonce: 'N', control: { ...control, clear_erase: erase } }), { mode: 0o600 });
  const child = spawn(kind ? probe : exe, kind ? [kind, dir, path] : [path], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';child.stdout.on('data', bytes => { stdout += bytes.toString(); });child.stderr.on('data', bytes => { stderr += bytes.toString(); });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  const run = { dir, child, closed, kind, error: () => stderr, output: () => stdout, command: 0 };
  t.after(async () => {
    publish(run, 'clear-child.json', { id: ++run.command, exit: true });
    const finished = await Promise.race([closed, delay(3000).then(() => null)]);
    if (!finished) { child.kill('SIGTERM');await closed; }
  });
  await waitFor('fixture READY', () => stdout.includes('READY') && json(run, 'status.json')?.alive);
  return run;
}
async function lock(run, id = 'L', until = Date.now() + 20000) {
  publish(run, 'lock.json', { id, nonce: 'N', until });
  if (run.kind === 'clock') writeFileSync(join(run.dir, 'clear-clock.txt'), '10100');
  await waitFor('lock status', () => json(run, 'status.json')?.locked && json(run, 'status.json')?.lock_id === id);
}
async function clear(run, id, fields = {}) {
  publish(run, 'clear-request.json', { id, nonce: 'N', lock_id: 'L', backspaces: 4, ...fields });
  await waitFor(`clear receipt ${id}`, () => json(run, 'clear-receipt.json')?.id === id);
  return json(run, 'clear-receipt.json');
}
const expected = (count = 4, erase = 127) => Buffer.from([5, ...Array(count).fill(erase)]);

test('T030 clear writes only configured home and erase with exact receipt and unchanged epoch', options, async t => {
  for (const erase of [127, 8]) {
    const run = await live(t, '', erase);await lock(run);
    const before = json(run, 'status.json'), receipt = await clear(run, 'A');
    await waitFor('exact clear bytes', () => input(run).length === 5);
    assert.deepEqual(input(run), expected(4, erase));
    assert.deepEqual(Object.keys(receipt).sort(), ['accepted', 'at', 'echo_until', 'id', 'reason']);
    assert.equal(receipt.accepted, true);assert.equal(receipt.reason, 'written');
    assert.equal(receipt.echo_until, Date.parse(receipt.at) + 1000);
    assert.equal(statSync(join(run.dir, 'clear-receipt.json')).mode & 0o777, 0o600);
    await waitFor('status after clear', () => Date.parse(json(run, 'status.json').heartbeat_at) >= Date.parse(receipt.at));
    const after = json(run, 'status.json');
    for (const key of ['input_epoch', 'last_key_at', 'last_enter_at', 'input_kinds']) assert.deepEqual(after[key], before[key], key);
  }
});
test('T031 clear refuses unlocked wrong lock nonce and protocol pending then accepts fresh id', options, async t => {
  const run = await live(t);
  assert.equal((await clear(run, 'unlocked')).reason, 'refused');await lock(run);
  for (const [id, fields] of [['lock', { lock_id: 'M' }], ['nonce', { nonce: 'other' }]]) assert.equal((await clear(run, id, fields)).accepted, false);
  run.child.stdin.write(Buffer.from([27, 91]));
  publish(run, 'clear-request.json', { id: 'pending', nonce: 'N', lock_id: 'L', backspaces: 4 });
  await waitFor('pending refusal', () => json(run, 'clear-receipt.json')?.id === 'pending');
  assert.equal(json(run, 'clear-receipt.json').accepted, false);assert.equal(input(run).length, 0);
  await delay(220);
  await waitFor('partial timeout', () => !json(run, 'status.json').protocol_pending);
  assert.equal((await clear(run, 'fresh')).accepted, true);await waitFor('fresh bytes', () => input(run).length === 5);
});
test('T032 clear count bounds and strict types preserve exact 1 and 4096 byte plans', options, async t => {
  const run = await live(t);await lock(run);
  for (const [index, value] of [0, 4097, '4', null].entries()) {
    const receipt = await clear(run, `bad${index}`, { backspaces: value });
    assert.equal(receipt.accepted, false);assert.equal(receipt.echo_until, 0);
  }
  writeFileSync(join(run.dir, 'clear-request.json'), '{"id":"negative","nonce":"N","lock_id":"L","backspaces":-1}');
  await delay(150);assert.notEqual(json(run, 'clear-receipt.json')?.id, 'negative');
  assert.equal(input(run).length, 0);
  assert.equal((await clear(run, 'one', { backspaces: 1 })).accepted, true);
  assert.equal((await clear(run, 'max', { backspaces: 4096 })).accepted, true);
  await waitFor('all bounded bytes', () => input(run).length === 4099);
  assert.deepEqual(input(run), Buffer.concat([expected(1), expected(4096)]));
});
test('T033 clear rejects extra pid epoch expiry fields and lock equality expiry', options, async t => {
  const run = await live(t, 'clock');await lock(run, 'L', 12000);
  for (const [index, fields] of [{ pid: 1 }, { expect_input_epoch: 0 }, { expires_at: 11000 }].entries()) {
    assert.equal((await clear(run, `extra${index}`, fields)).reason, 'invalid');
  }
  writeFileSync(join(run.dir, 'clear-clock.txt'), '12000');
  assert.equal((await clear(run, 'expired')).accepted, false);assert.equal(input(run).length, 0);
});
test('T034/T135 clear suppresses big-output at 500 and 1000ms but not 1001ms', options, async t => {
  const run = await live(t, 'clock');await lock(run, 'L', 40000);
  writeFileSync(join(run.dir, 'clear-clock.txt'), '12000');
  const receipt = await clear(run, 'A');assert.equal(receipt.echo_until, 13000);
  for (const offset of [500, 1000, 1001]) {
    const before = statSync(join(run.dir, 'output.ansi')).size;
    writeFileSync(join(run.dir, 'clear-clock.txt'), String(12000 + offset));
    publish(run, 'clear-child.json', { id: ++run.command, length: 512 });
    await waitFor('repaint captured', () => statSync(join(run.dir, 'output.ansi')).size === before + 512);
    if (offset === 1001) writeFileSync(join(run.dir, 'clear-clock.txt'), '13101');
    await waitFor('fresh repaint status', () => json(run, 'status.json')?.last_output_at === 12000 + offset);
    assert.equal(json(run, 'status.json').last_big_output_at, offset === 1001 ? 13001 : 0);
  }
  assert.deepEqual(input(run), expected());
});
test('T035 clear error zero and partial writes stop automatic control without suffix retry', options, async t => {
  for (const kind of ['error', 'zero', 'partial']) {
    const run = await live(t, kind);await lock(run);
    const receipt = await clear(run, 'A');assert.equal(receipt.accepted, false);assert.equal(receipt.reason, 'write-failed');assert.equal(receipt.echo_until, 0);
    await waitFor('CONTROL_FAULT', () => run.error().includes('PT_CONTROL_FAULT'));
    publish(run, 'clear-request.json', { id: 'B', nonce: 'N', lock_id: 'L', backspaces: 4 });await delay(180);
    assert.deepEqual(input(run), kind === 'partial' ? expected().subarray(0, 2) : Buffer.alloc(0));
    assert.equal(run.error().match(/PT_CONTROL_FAULT/g).length, 1);
  }
});
test('clear ids include refused requests and A B A replay never writes again', options, async t => {
  const run = await live(t);assert.equal((await clear(run, 'refused')).accepted, false);await lock(run);
  for (const id of ['A', 'B']) assert.equal((await clear(run, id)).accepted, true);
  const previous = statSync(join(run.dir, 'clear-receipt.json'));
  for (const id of ['A', 'refused']) { publish(run, 'clear-request.json', { id, nonce: 'N', lock_id: 'L', backspaces: 4 });await delay(150); }
  assert.equal(statSync(join(run.dir, 'clear-receipt.json')).ino, previous.ino);
  assert.deepEqual(input(run), Buffer.concat([expected(), expected()]));
});
test('T138 receipt publish failure stops heartbeat and new auto writes while manual CLI survives', options, async t => {
  const run = await live(t);await lock(run, 'L', Date.now() + 800);
  mkdirSync(join(run.dir, 'clear-receipt.json'));
  publish(run, 'clear-request.json', { id: 'A', nonce: 'N', lock_id: 'L', backspaces: 4 });
  await waitFor('receipt fault', () => run.error().includes('PT_CONTROL_FAULT'));
  const before = readFileSync(join(run.dir, 'status.json'), 'utf8');
  publish(run, 'clear-request.json', { id: 'B', nonce: 'N', lock_id: 'L', backspaces: 4 });await delay(1000);
  run.child.stdin.write('x');await waitFor('manual after lease expiry', () => input(run).length === 6);
  assert.deepEqual(input(run), Buffer.concat([expected(), Buffer.from('x')]));
  assert.equal(readFileSync(join(run.dir, 'status.json'), 'utf8'), before);
});
test('T154 clear EINTR EAGAIN retry revalidates and writes exactly once', options, async t => {
  for (const kind of ['eintr', 'eagain']) {
    const run = await live(t, kind);await lock(run);
    assert.equal((await clear(run, 'A')).accepted, true);await delay(180);
    assert.deepEqual(input(run), expected());assert.equal(run.error(), '');
  }
  const released = await live(t, 'eagain-release');await lock(released);
  assert.equal((await clear(released, 'A')).accepted, false);assert.equal(input(released).length, 0);
});
test('clear final request snapshot replacement and capture tamper produce no control bytes', options, async t => {
  const swapped = await live(t, 'replace-request');await lock(swapped);
  publish(swapped, 'clear-request.json', { id: 'A', nonce: 'N', lock_id: 'L', backspaces: 4 });await delay(250);
  assert.equal(input(swapped).length, 0);assert.equal(existsSync(join(swapped.dir, 'clear-receipt.json')), false);
  const altered = await live(t);await lock(altered);
  appendFileSync(join(altered.dir, 'output.ansi'), 'external');
  publish(altered, 'clear-request.json', { id: 'A', nonce: 'N', lock_id: 'L', backspaces: 4 });
  await waitFor('capture integrity fault', () => altered.error().includes('PT_CONTROL_FAULT'));assert.equal(input(altered).length, 0);
  const released = await live(t, 'replace-lock');await lock(released);
  assert.equal((await clear(released, 'A')).accepted, false);assert.equal(input(released).length, 0);
  const ended = await live(t, 'child-exit');await lock(ended);
  publish(ended, 'clear-request.json', { id: 'A', nonce: 'N', lock_id: 'L', backspaces: 4 });
  assert.equal((await ended.closed).code, 143);assert.equal(input(ended).length, 0);
});
test('clear malformed id and symlink never publish receipt or modify original request', options, async t => {
  const run = await live(t);await lock(run);
  for (const id of [null, '', 3, 'x'.repeat(129)]) {
    publish(run, 'clear-request.json', { id, nonce: 'N', lock_id: 'L', backspaces: 4 });await delay(120);
    assert.equal(existsSync(join(run.dir, 'clear-receipt.json')), false);
  }
  const target = join(run.dir, 'target.json'), value = JSON.stringify({ id: 'link', nonce: 'N', lock_id: 'L', backspaces: 4 });
  writeFileSync(target, value);renameSync(join(run.dir, 'clear-request.json'), join(run.dir, 'preserved.json'));
  symlinkSync(target, join(run.dir, 'clear-request.json'));await delay(150);
  assert.equal(readFileSync(target, 'utf8'), value);assert.equal(input(run).length, 0);assert.equal(existsSync(join(run.dir, 'clear-receipt.json')), false);
});
