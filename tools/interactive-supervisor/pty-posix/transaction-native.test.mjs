import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { options, build, json, input, publish, clock, seven, waitFor, lock, receipt } from './native-harness.mjs';
import { remoteLive, remoteState, request, session, wire } from './remote-harness.mjs';
import { control } from './schema-fixtures.mjs';
let binary, production, commands;
test('build bounded transaction recorder and unchanged production writer', options, () => { binary = build('remote-probe.c');production = build('main.c');commands = build('command-probe.c'); });
async function fixture(t, kind = 'clock', native = false, remote = true) {
  const run = await remoteLive(t, native ? production : binary, kind, { native, remote });await seven(run);
  if (remote) { remoteState(run);await waitFor('transaction lease blocked', () => json(run)?.pc_input_blocked); }
  return run;
}
async function paste(run, id, text = 'abcdefghijklmnop') {
  const connection = await wire(run, [JSON.stringify({ ...request(run, id), type: 'remote-input', session_hash: session, normal_input: true, text, submit: false }) + '\n']);
  return JSON.parse(await connection.closed);
}
function writes(run) { try { return readFileSync(join(run.dir, 'native-plan-writes.ndjson'), 'utf8').trim().split('\n').map(JSON.parse); } catch { return []; } }
test('T102 production real nonblocking PTY writes all 16384 bytes without a fake writer', options, async t => {
  const run = await fixture(t, 'production', true), before = input(run), text = 'x'.repeat(16384);
  const start = performance.now(), result = await paste(run, 'actual16k', text);
  console.log('transaction-summary', JSON.stringify({ case: 'production-16KiB', elapsed_ms: performance.now() - start, accepted: result.accepted }));assert.equal(result.accepted, true);
  const expected = Buffer.from('\x1b[200~' + text + '\x1b[201~');await waitFor('production whole 16KiB paste', () => input(run).length === before.length + expected.length);
  assert.deepEqual(input(run).subarray(before.length), expected);assert.equal(run.error(), '');
});
test('T102 short positive writes continue only from their confirmed offset', options, async t => {
  const run = await fixture(t, 'wire-continue'), before = input(run), text = '123456789abcdefghijklmnop';
  const result = await paste(run, 'continued', text);assert.equal(result.accepted, true);
  const expected = Buffer.from('\x1b[200~' + text + '\x1b[201~');await waitFor('whole continued paste', () => input(run).length === before.length + expected.length);
  assert.deepEqual(input(run).subarray(before.length), expected);assert.equal(writes(run)[0].written, 5);assert.ok(writes(run).length >= 2);
  assert.equal(writes(run).reduce((n, w) => n + Math.max(0, w.written), 0), expected.length);
});
test('T108a intermediate actual write error leaves only prefix and never replays it', options, async t => {
  const run = await fixture(t, 'wire-partial'), before = input(run), result = await paste(run, 'error');
  assert.equal(result.accepted, false);assert.equal(result.paste_id, null);assert.equal(result.input_epoch, 8);
  await waitFor('error prefix five', () => input(run).length === before.length + 5);assert.deepEqual(input(run).subarray(before.length), Buffer.from('\x1b[200'));
  assert.ok(writes(run).length >= 2);assert.equal(writes(run)[1].written, -1);assert.ok(run.error().includes('PT_CONTROL_FAULT'));
  const saved = input(run);publish(run, 'clear-request.json', { id: 'retry', nonce: 'N', lock_id: 'L', backspaces: 2 });await delay(150);assert.deepEqual(input(run), saved);
});
test('T108b a newly observed PermissionRequest or new turn stops the next chunk', options, async t => {
  for (const kind of ['wire-hook', 'wire-turn', 'wire-lock', 'wire-lease']) {
    const run = await fixture(t, kind), before = input(run), result = await paste(run, kind);
    assert.equal(result.accepted, false);assert.equal(result.paste_id, null);await waitFor('guarded prefix five', () => input(run).length === before.length + 5);
    assert.deepEqual(input(run).subarray(before.length), Buffer.from('\x1b[200'));assert.equal(writes(run).length, 1);assert.ok(run.error().includes('PT_CONTROL_FAULT'));
    const saved = input(run);await delay(150);assert.deepEqual(input(run), saved);
  }
});
test('T108c one second transaction deadline stops an EAGAIN suffix without retransmission', options, async t => {
  const run = await fixture(t, 'wire-timeout'), before = input(run), start = performance.now(), result = await paste(run, 'timeout'), elapsed = performance.now() - start;
  console.log('transaction-summary', JSON.stringify({ case: 'paste-timeout', elapsed_ms: elapsed, accepted: result.accepted }));
  assert.equal(result.accepted, false);assert.equal(result.paste_id, null);assert.ok(elapsed >= 950 && elapsed <= 2000, `bounded transaction elapsed ${elapsed}`);
  await waitFor('timeout prefix five', () => input(run).length === before.length + 5);assert.deepEqual(input(run).subarray(before.length), Buffer.from('\x1b[200'));
  assert.ok(writes(run).length >= 2);assert.ok(run.error().includes('PT_CONTROL_FAULT'));const saved = input(run);await delay(150);assert.deepEqual(input(run), saved);
});
test('T035 longest clear also finishes positive short writes without repeating home', options, async t => {
  const run = await fixture(t, 'clear-continue', false, false);await lock(run);const before = input(run);
  publish(run, 'clear-request.json', { id: 'long-clear', nonce: 'N', lock_id: 'L', backspaces: 4096 });
  assert.equal((await receipt(run, 'clear', 'long-clear')).accepted, true);
  const expected = Buffer.concat([Buffer.from([5]), Buffer.alloc(4096, 127)]);await waitFor('whole longest clear', () => input(run).length === before.length + expected.length);
  assert.deepEqual(input(run).subarray(before.length), expected);assert.equal(writes(run)[0].written, 2);assert.equal(run.error(), '');
});
test('transaction holds PC replies and competing requests until the whole paste completes', options, async t => {
  const run = await fixture(t, 'wire-gate'), before = input(run), text = 'transaction-body';
  const first = paste(run, 'first', text);await waitFor('transaction prefix committed', () => input(run).length === before.length + 5);
  run.child.stdin.write('Q\x1b[I');
  const next = await wire(run, [JSON.stringify({ ...request(run, 'second', { expect_input_epoch: 7 }), type: 'remote-input', session_hash: session, normal_input: true, text: 'forbidden', submit: false }) + '\n']);
  await delay(40);assert.deepEqual(input(run).subarray(before.length), Buffer.from('\x1b[200'));
  publish(run, 'native-plan-release', '1', true);assert.equal((await first).accepted, true);assert.equal(JSON.parse(await next.closed).accepted, false);
  const expected = Buffer.from('\x1b[200~' + text + '\x1b[201~\x1b[I');await waitFor('deferred reply after paste', () => input(run).length === before.length + expected.length);
  assert.deepEqual(input(run).subarray(before.length), expected);
});
test('unchanged old hooks and a new PostToolUse do not masquerade as a new permission or turn', options, async t => {
  for (const kind of ['wire-continue', 'wire-other-hook']) {
    const run = await fixture(t, kind), before = input(run);
    if (kind === 'wire-continue') publish(run, 'hooks.ndjson', JSON.stringify({ event: 'PermissionRequest', at: '2026-11-17T00:00:00.000Z' }) + '\n', true);
    assert.equal((await paste(run, kind)).accepted, true);
    const expected = Buffer.from('\x1b[200~abcdefghijklmnop\x1b[201~');await waitFor('whole paste with irrelevant hook history', () => input(run).length === before.length + expected.length);
    assert.deepEqual(input(run).subarray(before.length), expected);
  }
});
test('transaction rechecks the active request after a positive clear prefix', options, async t => {
  const run = await fixture(t, 'clear-request', false, false);await lock(run);const before = input(run);
  publish(run, 'clear-request.json', { id: 'active', nonce: 'N', lock_id: 'L', backspaces: 4096 });
  assert.equal((await receipt(run, 'clear', 'active')).accepted, false);await waitFor('only clear prefix after replacement', () => input(run).length === before.length + 2);
  assert.deepEqual(input(run).subarray(before.length), Buffer.from([5, 127]));assert.ok(run.error().includes('PT_CONTROL_FAULT'));
});
test('transaction rechecks deny own away file after EAGAIN without remote configuration', options, async t => {
  const run = await fixture(t, 'deny-away', false, false), before = input(run);
  publish(run, 'deny-request.json', request(run, 'away-changed'));assert.equal((await receipt(run, 'deny', 'away-changed')).accepted, false);
  assert.deepEqual(input(run), before);assert.ok(run.error().includes('PT_CONTROL_FAULT'));
});
test('T095 ten byte approval advances through a one byte prefix and counts one approval', options, async t => {
  const run = await remoteLive(t, binary, 'approval-continue', { remoteFields: { approval_profile: 'numbered-confirm' } });await seven(run);remoteState(run);
  await waitFor('numbered lease', () => json(run)?.pc_input_blocked);const before = input(run), boundary = request(run, 'arrows');
  const policy = { id: 'W', profile: 'numbered-confirm', screen_hash: 'a'.repeat(64), session_hash: session, generation: 1, pid: boundary.pid,
    input_epoch: 7, last_output_at: boundary.expect_output_at, outputBytes: boundary.expect_output_bytes, expires_at: run.wall + 10000,
    selected: 4, count: 4, step_up: false, choices: [{ id: 'once', index: 1, allow: true }, { id: 'deny', index: 4, allow: false }] };
  publish(run, 'approval-state.json', policy);publish(run, 'phone-decision.json', { window_id: 'W', decision_id: 'V', phone_decision: true, choice: 'once', screen_hash: policy.screen_hash, session_hash: session });
  publish(run, 'approve-request.json', { ...boundary, type: 'remote-approval', window_id: 'W', decision_id: 'V', profile: policy.profile, screen_hash: policy.screen_hash, session_hash: session, generation: 1, choice: 'once', window_expires_at: policy.expires_at });
  assert.equal((await receipt(run, 'approve', 'arrows')).accepted, true);const expected = Buffer.from('\x1b[A'.repeat(3) + '\r');
  await waitFor('ten exact approval bytes', () => input(run).length === before.length + 10);assert.deepEqual(input(run).subarray(before.length), expected);
  assert.equal(writes(run)[0].written, 1);assert.equal(writes(run).reduce((n, w) => n + Math.max(0, w.written), 0), 10);
  clock(run);await waitFor('one approval epoch', () => json(run)?.input_epoch === 8);assert.equal(json(run).input_kinds.remote, 1);
});
test('T048/T054 sixteen byte command text continues before its single delayed Enter', options, async t => {
  for (const kind of ['exit', 'ps']) {
    const text = '/abcdefghijklmno';
    const run = await remoteLive(t, commands, 'text-continue', { remote: false, realClock: true, launch: { control: { ...control, exit_text: text, ps_text: text } } });
    if (kind === 'ps') await lock(run, 'L', Date.now() + 20000);
    const current = request(run, kind), before = input(run);
    const q = { id: kind, nonce: 'N', pid: current.pid, expect_input_epoch: current.expect_input_epoch, expires_at: current.expires_at,
      ...(kind === 'exit' ? { type: 'normal-exit' } : { lock_id: 'L', line_seen_empty: true }) };
    publish(run, `${kind}-request.json`, q);assert.equal((await receipt(run, kind, kind)).accepted, true);
    await waitFor('whole command plus CR', () => input(run).length === before.length + text.length + 1);assert.equal(input(run).subarray(before.length).toString(), text + '\r');
  }
});
test('command overall transaction deadline includes its delay and a stalled Enter', options, async t => {
  const run = await remoteLive(t, commands, 'enter-stall', { remote: false, realClock: true }), current = request(run, 'stalled'), before = input(run), start = performance.now();
  publish(run, 'exit-request.json', { id: 'stalled', nonce: 'N', pid: current.pid, type: 'normal-exit', expect_input_epoch: 0, expires_at: Date.now() + 1500 });
  assert.equal((await receipt(run, 'exit', 'stalled')).accepted, false);const elapsed = performance.now() - start;
  console.log('transaction-summary', JSON.stringify({ case: 'command-delay-and-stalled-enter', elapsed_ms: elapsed, accepted: false }));
  assert.ok(elapsed >= 950 && elapsed < 1200, `overall command transaction elapsed ${elapsed}`);assert.equal(input(run).subarray(before.length).toString(), '/exit');
  assert.ok(run.error().includes('PT_CONTROL_FAULT'));
});
