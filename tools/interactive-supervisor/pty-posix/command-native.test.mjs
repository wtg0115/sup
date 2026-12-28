import { testRoot } from './test-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { control } from './schema-fixtures.mjs';
import { nativeSources } from './native-harness.mjs';
const source = fileURLToPath(new URL('.', import.meta.url));
const options = { skip: process.platform === 'win32' && '⑩ native command는 WSL에서 실행', timeout: 25000 };
let binary;
test('build native command transaction fault recorder', options, () => {
  mkdirSync(testRoot, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(`${testRoot}/command-build-`);binary = join(dir, 'probe');
  const flags = process.platform === 'darwin' ? ['-D_DARWIN_C_SOURCE'] : ['-D_POSIX_C_SOURCE=200809L', '-D_DEFAULT_SOURCE', '-D_GNU_SOURCE'];
  const result = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', ...flags,
    ...(process.env.SUP_PTY_SANITIZE === '1' ? ['-fsanitize=address,undefined', '-g'] : []),
    ...['command-probe.c', ...nativeSources].map(name => join(source, name)),
    ...(process.platform === 'darwin' ? [] : ['-lutil']), '-o', binary], { encoding: 'utf8', env: { ...process.env, TMPDIR: dir } });
  assert.equal(result.status, 0, result.stderr);
});
function publish(run, name, value) {
  const path = join(run.dir, 'command-harness.tmp');writeFileSync(path, JSON.stringify(value), { mode: 0o600 });renameSync(path, join(run.dir, name));
}
function clock(run, wall = run.wall, mono = run.mono + 100) {
  run.wall = wall;run.mono = mono;
  const path = join(run.dir, 'clock-harness.tmp');writeFileSync(path, `${wall} ${mono}`, { mode: 0o600 });renameSync(path, join(run.dir, 'command-clock.txt'));
}
const json = (run, name = 'status.json') => { try { return JSON.parse(readFileSync(join(run.dir, name), 'utf8')); } catch { return null; } };
const input = run => { try { return readFileSync(join(run.dir, 'command-input.bin')); } catch { return Buffer.alloc(0); } };
const writes = run => { try { return readFileSync(join(run.dir, 'command-writes.ndjson'), 'utf8').trim().split('\n').map(JSON.parse); } catch { return []; } };
async function waitFor(description, predicate) {
  for (let i = 0; i < 300; i++) { if (predicate()) return;await delay(10); }
  assert.fail(description);
}
async function live(t, kind = 'normal', config = {}) {
  const dir = mkdtempSync(`${testRoot}/command-run-`), path = join(dir, 'launch.json');
  writeFileSync(path, JSON.stringify({ executable: process.execPath, args: [join(source, 'command-cli.mjs')], cwd: dir, nonce: 'N', control: { ...control, ...config } }), { mode: 0o600 });
  const child = spawn(binary, [kind, dir, path], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';child.stdout.on('data', bytes => { stdout += bytes.toString(); });child.stderr.on('data', bytes => { stderr += bytes.toString(); });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  const run = { dir, path, child, closed, kind, wall: 10000, mono: 10000, command: 0, output: () => stdout, error: () => stderr };
  t.after(async () => {
    child.stdout.resume();publish(run, 'command-child.json', { id: ++run.command, exit: true });
    if (!await Promise.race([closed, delay(2500).then(() => null)])) { child.kill('SIGTERM');await closed; }
  });
  await waitFor('fake CLI READY', () => stdout.includes('READY') && json(run)?.alive);
  return run;
}
async function send(run, bytes, epoch) {
  run.child.stdin.write(bytes);if (run.kind === 'clock') clock(run);
  await waitFor(`input epoch ${epoch}`, () => json(run)?.input_epoch === epoch);
}
async function seven(run) { let epoch = 0;for (const byte of ['a', 'b', 'c', 'd', 'e', 'f', '\r']) await send(run, byte, ++epoch); }
async function lock(run, id = 'L', until = (run.kind === 'clock' ? run.wall : Date.now()) + 20000) {
  publish(run, 'lock.json', { id, nonce: 'N', until });if (run.kind === 'clock') clock(run);
  await waitFor('lock status', () => json(run)?.locked && json(run)?.lock_id === id);
}
function request(run, schema, id, fields = {}) {
  const base = { id, nonce: 'N', pid: json(run).pid, expect_input_epoch: json(run).input_epoch, expires_at: (run.kind === 'clock' ? run.wall : Date.now()) + 1400 };
  publish(run, `${schema}-request.json`, { ...base, ...(schema === 'exit' ? { type: 'normal-exit' } : { lock_id: 'L', line_seen_empty: true }), ...fields });
}
async function receipt(run, schema, id) {
  await waitFor(`${schema} receipt ${id}`, () => json(run, `${schema}-receipt.json`)?.id === id);return json(run, `${schema}-receipt.json`);
}
async function command(run, schema, id, fields = {}) { request(run, schema, id, fields);return receipt(run, schema, id); }
async function textWritten(run, text = '/exit') { await waitFor('command text', () => input(run).includes(Buffer.from(text))); }
async function fakeEnter(run) { clock(run, run.wall + 300, run.mono + 300); }

test('T040 native exit has two exact writes and a full 300ms delay with final receipt', options, async t => {
  const run = await live(t), result = await command(run, 'exit', 'A');
  assert.equal(result.accepted, true);assert.equal(result.reason, 'normal-exit-written');assert.equal(result.pid, json(run).pid);
  assert.deepEqual(Object.keys(result).sort(), ['accepted', 'at', 'id', 'pid', 'reason']);
  await waitFor('full exit bytes', () => input(run).length === 6);assert.equal(input(run).toString(), '/exit\r');
  const calls = writes(run);assert.deepEqual(calls.map(call => [call.length, call.count]), [[5, 5], [1, 1]]);assert.ok(calls[1].mono - calls[0].mono >= 300);
  await waitFor('exitRequested status', () => json(run).exit_requested);assert.equal(json(run).input_epoch, 0);
});
test('T041 native plain Enter epoch7 survives passive mouse focus and reply', options, async t => {
  const run = await live(t);await seven(run);
  const passive = Buffer.from('\x1b[<35;4;2M\x1b[I\x1b[12;40R');run.child.stdin.write(passive);
  await waitFor('passive input', () => input(run).length === 7 + passive.length);
  assert.equal((await command(run, 'exit', 'A')).accepted, true);await textWritten(run);
  await waitFor('final CR', () => input(run).length === 13 + passive.length);
  assert.deepEqual(input(run), Buffer.concat([Buffer.from('abcdef\r'), passive, Buffer.from('/exit\r')]));assert.equal(json(run).input_epoch, 7);
});
test('T042 native same-wall-ms a CR b refuses using the plain Enter epoch', options, async t => {
  const run = await live(t, 'clock');await send(run, 'a', 1);await send(run, '\r', 2);await send(run, 'b', 3);
  assert.equal(json(run).last_key_at, json(run).last_enter_at);
  assert.equal((await command(run, 'exit', 'A')).accepted, false);assert.equal(input(run).toString(), 'a\rb');
});
test('T043 native seen-empty requires an active lock and literal true', options, async t => {
  for (const [locked, value] of [[false, true], [true, true], [true, false], [true, undefined]]) {
    const run = await live(t);await send(run, 'x', 1);if (locked) await lock(run);
    const result = await command(run, 'exit', 'A', value === undefined ? {} : { line_seen_empty: value });
    assert.equal(result.accepted, locked && value === true);await delay(30);
    assert.equal(input(run).toString(), locked && value === true ? 'x/exit\r' : 'x');
  }
});
test('T044 native exit refuses each nonce pid type epoch mismatch and accepts a fresh id', options, async t => {
  const run = await live(t);await seven(run);
  for (const [index, fields] of [{ nonce: 'other' }, { pid: json(run).pid + 1 }, { type: 'background-exit' }, { expect_input_epoch: 6 }].entries()) assert.equal((await command(run, 'exit', `bad${index}`, fields)).accepted, false);
  assert.equal(input(run).toString(), 'abcdef\r');assert.equal((await command(run, 'exit', 'fresh')).accepted, true);
});
test('T045 native pending blocks exit and exitRequested blocks a fresh second exit', options, async t => {
  const run = await live(t, 'clock');run.child.stdin.write('\x1b[');clock(run);
  await waitFor('pending status', () => json(run)?.protocol_pending);
  assert.equal((await command(run, 'exit', 'pending')).accepted, false);
  run.child.stdin.write('A');await waitFor('CSI bytes delivered before advancing clock', () => input(run).length === 3);
  clock(run);await waitFor('CSI complete', () => json(run).input_epoch === 1);
  await send(run, '\r', 2);request(run, 'exit', 'fresh');await textWritten(run);await fakeEnter(run);
  assert.equal((await receipt(run, 'exit', 'fresh')).accepted, true);
  assert.equal((await command(run, 'exit', 'again')).accepted, false);assert.equal(input(run).toString(), '\x1b[A\r/exit\r');
});
test('T046 native expiry rejects outside bounds and observes both inclusive initial endpoints', options, async t => {
  for (const offset of [0, 1500]) {
    const run = await live(t, 'clock');
    for (const bad of [-1, 1501]) assert.equal((await command(run, 'exit', `bad${bad}`, { expires_at: run.wall + bad })).accepted, false);
    request(run, 'exit', 'edge', { expires_at: run.wall + offset });await textWritten(run);await fakeEnter(run);
    assert.equal((await receipt(run, 'exit', 'edge')).accepted, offset === 1500);
    assert.equal(input(run).toString(), offset === 1500 ? '/exit\r' : '/exit');
  }
});
test('T047 native delay holds unlocked y before x and discards both under a lock', options, async t => {
  for (const locked of [false, true]) {
    const run = await live(t);if (locked) await lock(run);
    request(run, 'exit', 'A');await textWritten(run);run.child.stdin.write('y');await delay(80);assert.equal(input(run).toString(), '/exit');
    assert.equal((await receipt(run, 'exit', 'A')).accepted, true);run.child.stdin.write('x');
    await waitFor('post command input', () => locked ? json(run).lock_dropped.keyboard === 2 : input(run).length === 8);
    assert.equal(input(run).toString(), locked ? '/exit\r' : '/exit\ryx');
  }
});
test('T048 native text partial zero EIO and Enter errors fault without automatic resend', options, async t => {
  for (const kind of ['text-partial', 'text-zero', 'text-error', 'enter-error', 'enter-zero']) {
    const run = await live(t, kind), result = await command(run, 'exit', 'A');assert.equal(result.accepted, false);assert.equal(result.reason, 'write-failed');
    await waitFor('command fault', () => run.error().includes('PT_CONTROL_FAULT'));
    request(run, 'exit', 'B');await delay(120);
    assert.equal(input(run).toString(), kind === 'text-partial' ? '/e' : kind.startsWith('enter-') ? '/exit' : '');
    assert.equal(run.error().match(/PT_CONTROL_FAULT/g).length, 1);
  }
});
test('T049 native delay child exit release replacement lock expiry and request expiry suppress CR', options, async t => {
  for (const change of ['child', 'release', 'replacement', 'lock-expiry', 'request-expiry']) {
    const run = await live(t, 'clock');await lock(run, 'L', change === 'lock-expiry' ? 10300 : 20000);
    request(run, 'exit', 'A', { expires_at: change === 'request-expiry' ? 10200 : 11400 });await textWritten(run);
    if (change === 'child') publish(run, 'command-child.json', { id: ++run.command, exit: true });
    else if (change === 'release') publish(run, 'lock.json', { id: 'L', nonce: 'N', release: true });
    else if (change === 'replacement') publish(run, 'lock.json', { id: 'M', nonce: 'N', until: 20000 });
    if (change === 'child') await run.closed;else await fakeEnter(run);
    assert.equal((await receipt(run, 'exit', 'A')).accepted, false);assert.equal(input(run).toString(), '/exit');
    if (change === 'child') assert.equal((await run.closed).code, 23);else assert.ok(run.error().includes('PT_CONTROL_FAULT'));
  }
});
test('T050 native ps writes fixed text then CR under epoch7 lock without exitRequested', options, async t => {
  const run = await live(t);await seven(run);await lock(run);
  const result = await command(run, 'ps', 'A');assert.equal(result.accepted, true);assert.deepEqual(Object.keys(result).sort(), ['accepted', 'at', 'id']);
  await waitFor('ps bytes', () => input(run).length === 11);assert.equal(input(run).toString(), 'abcdef\r/ps\r');
  const calls = writes(run);assert.deepEqual(calls.map(call => call.length), [3, 1]);assert.ok(calls[1].mono - calls[0].mono >= 300);
  assert.equal(json(run).exit_requested, false);assert.equal(json(run).input_epoch, 7);
});
test('T051 native ps rejects unlocked wrong lock nonce pid and exact lock expiry', options, async t => {
  const run = await live(t, 'clock');assert.equal((await command(run, 'ps', 'unlocked')).accepted, false);await lock(run, 'L', 11000);
  for (const [index, fields] of [{ lock_id: 'M' }, { nonce: 'other' }, { pid: json(run).pid + 1 }].entries()) assert.equal((await command(run, 'ps', `bad${index}`, fields)).accepted, false);
  clock(run, 11000, run.mono + 100);assert.equal((await command(run, 'ps', 'expired')).accepted, false);assert.equal(input(run).length, 0);
});
test('T052 native ps rejects epoch empty pending and completed exit variants', options, async t => {
  const run = await live(t, 'clock');await seven(run);await lock(run);
  for (const [index, fields] of [{ expect_input_epoch: 6 }, { line_seen_empty: false }, { line_seen_empty: undefined }].entries()) assert.equal((await command(run, 'ps', `bad${index}`, fields)).accepted, false);
  run.child.stdin.write('\x1b[');clock(run);await waitFor('locked pending', () => json(run).protocol_pending);
  assert.equal((await command(run, 'ps', 'pending')).accepted, false);clock(run, run.wall, run.mono + 200);await waitFor('pending expiry', () => !json(run).protocol_pending);
  request(run, 'ps', 'fresh');await textWritten(run, '/ps');await fakeEnter(run);assert.equal((await receipt(run, 'ps', 'fresh')).accepted, true);
  request(run, 'exit', 'exit');await textWritten(run);await fakeEnter(run);assert.equal((await receipt(run, 'exit', 'exit')).accepted, true);
  assert.equal((await command(run, 'ps', 'after-exit')).accepted, false);
});
test('T053 native ps rejects expiry and arbitrary text key keys type fields', options, async t => {
  const run = await live(t, 'clock');await lock(run);
  for (const [index, fields] of [{ expires_at: 9999 }, { expires_at: 11501 }, { text: '/arbitrary' }, { key: 13 }, { keys: [13] }, { type: 'ps' }].entries()) assert.equal((await command(run, 'ps', `bad${index}`, fields)).accepted, false);
  assert.equal(input(run).length, 0);request(run, 'ps', 'fresh');await textWritten(run, '/ps');await fakeEnter(run);assert.equal((await receipt(run, 'ps', 'fresh')).accepted, true);
});
test('T054 native ps text partial Enter error and lock expiry never retry CR', options, async t => {
  for (const kind of ['text-partial', 'enter-error', 'clock']) {
    const run = await live(t, kind);await lock(run, 'L', kind === 'clock' ? 10300 : Date.now() + 20000);
    request(run, 'ps', 'A');if (kind === 'clock') { await textWritten(run, '/ps');await fakeEnter(run); }
    assert.equal((await receipt(run, 'ps', 'A')).accepted, false);await delay(120);assert.equal(input(run).toString(), kind === 'text-partial' ? '/p' : '/ps');assert.ok(run.error().includes('PT_CONTROL_FAULT'));
  }
});
test('command ids reject A B A and refused replay independently for exit and ps', options, async t => {
  const run = await live(t);assert.equal((await command(run, 'exit', 'A', { nonce: 'wrong' })).accepted, false);await lock(run);
  assert.equal((await command(run, 'ps', 'A')).accepted, true);assert.equal((await command(run, 'ps', 'B')).accepted, true);
  const inode = statSync(join(run.dir, 'ps-receipt.json')).ino;request(run, 'ps', 'A');await delay(120);assert.equal(statSync(join(run.dir, 'ps-receipt.json')).ino, inode);
  request(run, 'exit', 'A');await delay(120);assert.equal(input(run).toString(), '/ps\r/ps\r');assert.equal((await command(run, 'exit', 'fresh')).accepted, true);
});
test('T154 command zero-byte EINTR EAGAIN retries preserve the two writes exactly once', options, async t => {
  for (const kind of ['text-eintr', 'text-eagain', 'enter-eintr', 'enter-eagain']) {
    const run = await live(t, kind);assert.equal((await command(run, 'exit', 'A')).accepted, true);
    await waitFor('retry final bytes', () => input(run).length === 6);assert.equal(input(run).toString(), '/exit\r');assert.equal(writes(run).filter(call => call.count > 0).length, 2);
  }
});
test('T155 command wall rollback stops Enter and preserves monotonic lock expiry', options, async t => {
  const run = await live(t, 'clock');await lock(run, 'L', 11000);request(run, 'exit', 'A');await textWritten(run);
  clock(run, 9999, 10400);assert.equal((await receipt(run, 'exit', 'A')).accepted, false);assert.ok(run.error().includes('PT_CONTROL_FAULT'));assert.equal(input(run).toString(), '/exit');
  clock(run, 9999, 12000);run.child.stdin.write('x');await waitFor('manual after mono expiry', () => input(run).toString() === '/exitx');
});
test('command delay preserves 64KiB held manual bytes and defers competing clear', options, async t => {
  const run = await live(t, 'normal', { enter_delay_ms: 1000, exit_text: '/leave' });request(run, 'exit', 'A');await textWritten(run, '/leave');
  const bytes = Buffer.alloc(65536, 120);run.child.stdin.write(bytes);await delay(100);assert.equal(input(run).toString(), '/leave');
  assert.equal((await receipt(run, 'exit', 'A')).accepted, true);await waitFor('held queue drained', () => input(run).length === 65543);
  assert.deepEqual(input(run), Buffer.concat([Buffer.from('/leave\r'), bytes]));
  const locked = await live(t);await lock(locked);request(locked, 'exit', 'A');await textWritten(locked);
  publish(locked, 'clear-request.json', { id: 'C', nonce: 'N', lock_id: 'L', backspaces: 1 });
  assert.equal((await receipt(locked, 'exit', 'A')).accepted, true);await waitFor('clear follows complete command', () => input(locked).length === 8);assert.deepEqual(input(locked), Buffer.from('/exit\r\x05\x7f'));
});
