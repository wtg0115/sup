import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { options, build, publish, clock, json, input, seven, receipt, waitFor } from './native-harness.mjs';
import { remoteLive, remoteState, request, session } from './remote-harness.mjs';
let binary;
test('build R3 numbered approval temporal boundary recorder', options, () => { binary = build('review-evidence-probe.c'); });
async function numbered(t, kind, { expired = false, choice = 'once' } = {}) {
  const run = await remoteLive(t, binary, kind, { remoteFields: { approval_profile: 'numbered-confirm' } });await seven(run);remoteState(run);
  await waitFor('R3 lease', () => json(run)?.pc_input_blocked);
  const q = request(run, 'A'), expiry = run.wall + (expired ? -1 : kind === 'approval-stable' ? 10000 : 1);
  const policy = { id: 'W', profile: 'numbered-confirm', screen_hash: 'a'.repeat(64), session_hash: session, generation: 1, pid: q.pid,
    input_epoch: 7, last_output_at: q.expect_output_at, outputBytes: q.expect_output_bytes, expires_at: expiry,
    selected: 4, count: 4, step_up: false, choices: [{ id: 'once', index: 1, allow: true }, { id: 'deny', index: 4, allow: false }] };
  publish(run, 'approval-state.json', policy);publish(run, 'phone-decision.json', { window_id: 'W', decision_id: 'V', phone_decision: true, choice, screen_hash: policy.screen_hash, session_hash: session });
  const before = input(run), value = { ...q, type: 'remote-approval', window_id: 'W', decision_id: 'V', profile: policy.profile, screen_hash: policy.screen_hash, session_hash: session, generation: 1, choice, window_expires_at: expiry };
  publish(run, 'approve-request.json', value);return { run, before, value, result: await receipt(run, 'approve', 'A') };
}
for (const kind of ['approval-wall-expiry', 'approval-mono-expiry']) {
  test(`R3 numbered approval ${kind} after its confirmed prefix refuses every remaining arrow and CR`, options, async t => {
    const { run, before, value, result } = await numbered(t, kind);assert.equal(result.accepted, false);
    await waitFor('R3 confirmed ESC prefix arrives', () => input(run).length > before.length);assert.deepEqual(input(run).subarray(before.length), Buffer.from('\x1b'));
    await waitFor('R3 fault stderr', () => run.error().includes('PT_CONTROL_FAULT'));assert.ok(run.error().includes('PT_CONTROL_FAULT'));
    assert.equal(json(run).input_epoch, 7);assert.equal(json(run).input_kinds.remote, 0);
    publish(run, 'approve-request.json', { ...value, id: 'retry' });await delay(100);assert.deepEqual(input(run).subarray(before.length), Buffer.from('\x1b'));
  });
}
test('R3 unchanged unexpired numbered policy writes all ten exact bytes and counts once', options, async t => {
  const { run, before, result } = await numbered(t, 'approval-stable');assert.equal(result.accepted, true);
  await waitFor('R3 ten approval bytes', () => input(run).length === before.length + 10);assert.deepEqual(input(run).subarray(before.length), Buffer.from('\x1b[A'.repeat(3) + '\r'));
  clock(run);await waitFor('R3 one approval epoch', () => json(run)?.input_epoch === 8);assert.equal(json(run).input_kinds.remote, 1);
});
test('R3 phone deny retains the expired policy exception and writes ESC once', options, async t => {
  const { run, before, result } = await numbered(t, 'stable', { expired: true, choice: 'deny' });assert.equal(result.accepted, true);
  await waitFor('R3 deny ESC', () => input(run).length === before.length + 1);assert.deepEqual(input(run).subarray(before.length), Buffer.from('\x1b'));
});
