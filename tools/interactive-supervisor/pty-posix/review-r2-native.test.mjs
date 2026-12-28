import test from 'node:test';
import assert from 'node:assert/strict';
import { options, build, publish, clock, json, input, seven, lock, exit, boundary, receipt, waitFor } from './native-harness.mjs';
import { remoteLive, remoteState, request, session } from './remote-harness.mjs';
import { policy, proof } from './schema-fixtures.mjs';
let binary;
test('build R2 validated evidence boundary recorder', options, () => { binary = build('review-evidence-probe.c'); });
async function approval(t, kind) {
  const run = await remoteLive(t, binary, kind);await seven(run);remoteState(run);await waitFor('R2 lease', () => json(run)?.pc_input_blocked);
  const q = request(run, 'A'), expiry = run.wall + 10000;
  publish(run, 'approval-state.json', { ...policy, pid: q.pid, input_epoch: 7, last_output_at: q.expect_output_at, outputBytes: q.expect_output_bytes, expires_at: expiry });
  publish(run, 'phone-decision.json', proof);
  const before = input(run);publish(run, 'approve-request.json', { ...q, type: 'remote-approval', window_id: policy.id, decision_id: proof.decision_id, profile: policy.profile, screen_hash: policy.screen_hash, session_hash: session, generation: 1, choice: 'once', window_expires_at: expiry });
  return { run, before, result: await receipt(run, 'approve', 'A') };
}
for (const kind of ['policy-null', 'policy-generation', 'proof-null', 'request-inode']) {
  test(`R2 validated approval ${kind} replacement cannot become the new write baseline`, options, async t => {
    const { run, before, result } = await approval(t, kind);assert.equal(result.accepted, false);assert.deepEqual(input(run), before);await waitFor('R2 fault stderr delivered', () => run.error().includes('PT_CONTROL_FAULT'));assert.ok(run.error().includes('PT_CONTROL_FAULT'));
  });
}
test('R2 validated confirm state replacement cannot become the new write baseline', options, async t => {
  const run = await remoteLive(t, binary, 'state-null', { remote: false });await seven(run);await lock(run);await exit(run);
  const value = boundary(run, 'A'), before = input(run);publish(run, 'confirm-state.json', value);publish(run, 'confirm-request.json', value);
  assert.equal((await receipt(run, 'confirm', 'A')).accepted, false);assert.deepEqual(input(run), before);await waitFor('R2 confirm fault stderr delivered', () => run.error().includes('PT_CONTROL_FAULT'));assert.ok(run.error().includes('PT_CONTROL_FAULT'));
});
test('R2 unchanged validated snapshots still allow the exact approval and confirm bytes', options, async t => {
  const { run, before, result } = await approval(t, 'stable');assert.equal(result.accepted, true);await waitFor('R2 unchanged y', () => input(run).length === before.length + 1);assert.equal(input(run).subarray(before.length).toString(), 'y');
  const confirm = await remoteLive(t, binary, 'stable', { remote: false });await seven(confirm);await lock(confirm);await exit(confirm);const value = boundary(confirm, 'A'), prior = input(confirm);
  publish(confirm, 'confirm-state.json', value);publish(confirm, 'confirm-request.json', value);clock(confirm);
  assert.equal((await receipt(confirm, 'confirm', 'A')).accepted, true);await waitFor('R2 unchanged CR', () => input(confirm).length === prior.length + 1);assert.equal(input(confirm).subarray(prior.length).toString(), '\r');
});
