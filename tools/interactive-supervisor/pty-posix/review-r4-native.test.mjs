import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { options, build, publish, clock, json, input, seven, lock, receipt, waitFor } from './native-harness.mjs';
import { remoteLive, remoteState, request, session, wire } from './remote-harness.mjs';
let binary;
test('build R4 post-drain race and actual PTY mode recorder', options, () => { binary = build('review-race-probe.c'); });
function writes(run) { try { return readFileSync(join(run.dir, 'native-plan-writes.ndjson'), 'utf8').trim().split('\n').map(JSON.parse); } catch { return []; } }
async function setup(t, kind) {
  const clear = kind === 'late-lock-expiry';
  const run = await remoteLive(t, binary, kind, { remote: !clear, remoteFields: { approval_profile: 'numbered-confirm' } });await seven(run);await waitFor('R4 seven manual bytes delivered', () => input(run).length >= 7);
  if (clear) await lock(run, 'L', run.wall + 100);
  else { remoteState(run, kind === 'late-pc-expiry' ? { expires: run.wall + 100 } : {});await waitFor('R4 PC lease', () => json(run)?.pc_input_blocked); }
  return run;
}
async function paste(run) {
  const q = { ...request(run, 'A'), type: 'remote-input', session_hash: session, normal_input: true, text: 'review-body', submit: false };
  const connection = await wire(run, [JSON.stringify(q) + '\n']);return JSON.parse(await connection.closed);
}
async function approval(run, kind) {
  const q = request(run, 'A'), expiry = run.wall + (kind === 'late-policy-expiry' ? 1 : 10000);
  const policy = { id: 'W', profile: 'numbered-confirm', screen_hash: 'a'.repeat(64), session_hash: session, generation: 1, pid: q.pid,
    input_epoch: 7, last_output_at: q.expect_output_at, outputBytes: q.expect_output_bytes, expires_at: expiry,
    selected: 4, count: 4, step_up: false, choices: [{ id: 'once', index: 1, allow: true }, { id: 'deny', index: 4, allow: false }] };
  publish(run, 'approval-state.json', policy);publish(run, 'phone-decision.json', { window_id: 'W', decision_id: 'V', phone_decision: true, choice: 'once', screen_hash: policy.screen_hash, session_hash: session });
  publish(run, 'approve-request.json', { ...q, type: 'remote-approval', window_id: 'W', decision_id: 'V', profile: policy.profile, screen_hash: policy.screen_hash, session_hash: session, generation: 1, choice: 'once', window_expires_at: expiry });
  return receipt(run, 'approve', 'A');
}
for (const kind of ['late-hook', 'late-turn', 'late-policy', 'late-request', 'late-launch', 'late-wire-expiry', 'late-pc-expiry', 'late-lock-expiry', 'late-policy-expiry', 'late-pending', 'late-signal', 'late-child']) {
  test(`R4 ${kind} after the pre-drain guard prevents the very next master write syscall`, options, async t => {
    const run = await setup(t, kind), before = input(run);
    let result;
    if (kind === 'late-lock-expiry') { publish(run, 'clear-request.json', { id: 'A', nonce: 'N', lock_id: 'L', backspaces: 4096 });result = await receipt(run, 'clear', 'A'); }
    else if (['late-policy', 'late-request', 'late-policy-expiry'].includes(kind)) result = await approval(run, kind);
    else {
      const pending = paste(run);
      if (kind === 'late-pending') {
        await waitFor('R4 drain reached before stdin', () => { try { return readFileSync(join(run.dir, 'native-after-guard'), 'utf8') === '1'; } catch { return false; } });
        await new Promise((resolve, reject) => run.child.stdin.write(Buffer.from('\x1b['), error => error ? reject(error) : resolve()));publish(run, 'native-after-guard-release', '1', true);
      }
      result = await pending;
    }
    assert.equal(json(run, 'native-injection.json')?.injected, true);assert.equal(result.accepted, false);assert.equal(writes(run).length, 0);assert.deepEqual(input(run), before);
    await waitFor('R4 post-drain fault stderr', () => run.error().includes('PT_CONTROL_FAULT'));assert.ok(run.error().includes('PT_CONTROL_FAULT'));
    await delay(100);assert.equal(writes(run).length, 0);assert.deepEqual(input(run), before);
  });
}
test('R4 V3 actual child PTY kitty depth overflow inside output_flush blocks every suffix syscall', options, async t => {
  const run = await setup(t, 'kitty-overflow'), id = ++run.command;
  publish(run, 'native-child.json', { id, kitty_pushes: 65536 });await waitFor('R4 child wrote 65536 kitty pushes', () => json(run, 'native-child-ack.json')?.id === id);
  await waitFor('R4 actual stdout tracker depth 65536', () => json(run, 'native-mode.json')?.depth === 65536);assert.equal(json(run, 'native-mode.json').fault, false);clock(run);
  const before = input(run), result = await paste(run);assert.equal(result.accepted, false);assert.equal(result.input_epoch, 8);assert.equal(result.paste_id, null);
  await waitFor('R4 kitty confirmed prefix arrives', () => input(run).length > before.length);assert.deepEqual(input(run).subarray(before.length), Buffer.from('\x1b'));
  assert.equal(json(run, 'native-mode.json')?.depth, 65536);assert.equal(json(run, 'native-mode.json')?.fault, true);assert.equal(writes(run).length, 1);assert.equal(writes(run)[0].written, 1);
  await waitFor('R4 kitty fault stderr', () => run.error().includes('PT_CONTROL_FAULT'));assert.ok(run.error().includes('PT_CONTROL_FAULT'));await delay(100);assert.equal(writes(run).length, 1);assert.deepEqual(input(run).subarray(before.length), Buffer.from('\x1b'));
});
test('R4 unchanged post-drain guard preserves the exact successful paste transaction', options, async t => {
  const run = await setup(t, 'stable'), before = input(run), result = await paste(run);assert.equal(result.accepted, true);
  const expected = Buffer.from('\x1b[200~review-body\x1b[201~');await waitFor('R4 stable whole paste', () => input(run).length === before.length + expected.length);assert.deepEqual(input(run).subarray(before.length), expected);assert.equal(writes(run).reduce((sum, value) => sum + Math.max(0, value.written), 0), expected.length);assert.equal(run.error(), '');
});
