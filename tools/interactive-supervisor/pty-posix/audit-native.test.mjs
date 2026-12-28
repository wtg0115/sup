import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { options, build, publish, clock, json, input, seven, lock, exit, boundary, waitFor } from './native-harness.mjs';
import { remoteLive, remoteState, request, session, wire } from './remote-harness.mjs';
import { policy, proof } from './schema-fixtures.mjs';
let binary;
test('build native capacity and final parameter recorder', options, () => { binary = build('completion-probe.c'); });
async function ipc(run, value) { const connection = await wire(run, [JSON.stringify(value) + '\n']);return JSON.parse(await connection.closed); }

for (const kind of ['lock', 'clear', 'exit', 'ps', 'confirm', 'deny', 'approval', 'window', 'input', 'submit']) {
  test(`T015 native 65536 ${kind} identities refuse the next automatic request and preserve manual input`, options, async t => {
    const remote = ['approval', 'window', 'input', 'submit'].includes(kind), locked = ['clear', 'ps', 'confirm'].includes(kind);
    const run = await remoteLive(t, binary, `cap-${kind}`, { remote });assert.equal(json(run, 'native-capacity.json').count, 65536);
    await seven(run);if (locked) await lock(run);
    if (kind === 'confirm') await exit(run);
    if (remote) { remoteState(run);await waitFor('capacity remote lease', () => json(run)?.pc_input_blocked); }
    if (kind === 'submit') {
      const result = await ipc(run, { ...request(run, 'prior-paste'), type: 'remote-input', session_hash: session, normal_input: true, text: 'body', submit: false });
      assert.equal(result.accepted, true);clock(run);await waitFor('capacity initial paste epoch', () => json(run)?.input_epoch === 8);
      await waitFor('capacity initial paste delivered', () => input(run).includes(Buffer.from('\x1b[201~')));
    }
    const before = input(run), current = request(run, 'new-id');
    if (kind === 'lock') publish(run, 'lock.json', { id: 'new-id', nonce: 'N', until: run.wall + 20000 });
    else if (kind === 'clear') publish(run, 'clear-request.json', { id: 'new-id', nonce: 'N', lock_id: 'L', backspaces: 2 });
    else if (kind === 'exit') publish(run, 'exit-request.json', { ...current, type: 'normal-exit', expect_output_at: undefined, expect_output_bytes: undefined });
    else if (kind === 'ps') publish(run, 'ps-request.json', { id: 'new-id', nonce: 'N', pid: current.pid, lock_id: 'L', expect_input_epoch: 7, expires_at: current.expires_at, line_seen_empty: true });
    else if (kind === 'confirm') { const value = boundary(run, 'new-id');publish(run, 'confirm-state.json', value);publish(run, 'confirm-request.json', value); }
    else if (kind === 'deny') publish(run, 'deny-request.json', current);
    else if (kind === 'approval' || kind === 'window') {
      const p = { ...policy, pid: current.pid, input_epoch: 7, last_output_at: current.expect_output_at, outputBytes: current.expect_output_bytes, expires_at: run.wall + 10000 };
      publish(run, 'approval-state.json', p);publish(run, 'phone-decision.json', proof);
      publish(run, 'approve-request.json', { ...current, type: 'remote-approval', window_id: p.id, decision_id: proof.decision_id, profile: p.profile, screen_hash: p.screen_hash, session_hash: session, generation: 1, choice: 'once', window_expires_at: p.expires_at });
    } else {
      const result = await ipc(run, { ...current, type: kind === 'input' ? 'remote-input' : 'remote-submit', session_hash: session, normal_input: true,
        ...(kind === 'input' ? { text: 'forbidden', submit: false } : { paste_id: 'prior-paste' }) });assert.equal(result.accepted, false);
    }
    clock(run);await waitFor(`capacity refusal or unexpected write ${kind}`, () => run.error().includes('PT_CONTROL_FAULT') || input(run).length > before.length);
    assert.deepEqual(input(run), before);await waitFor(`capacity fault ${kind}`, () => run.error().includes('PT_CONTROL_FAULT'));
    if (remote) await waitFor('capacity listener closes', () => !existsSync(run.socket));
    if (remote || locked) clock(run, run.wall + 40001, run.mono + 40001);
    run.child.stdin.write('x');await waitFor('manual x after ID exhaustion', () => input(run).length === before.length + 1);
    assert.equal(input(run).subarray(before.length).toString(), 'x');await delay(50);assert.equal(input(run).length, before.length + 1);
  });
}
