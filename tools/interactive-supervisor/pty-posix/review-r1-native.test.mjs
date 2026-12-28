import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { options, build, publish, clock, json, input, seven, lock, receipt, waitFor } from './native-harness.mjs';
import { remoteLive, remoteState, request } from './remote-harness.mjs';
let binary;
test('build R1 persistent command boundary recorder', options, () => { binary = build('remote-probe.c'); });

async function pending(t, schema, change) {
  const remote = change === 'lease-start' || change === 'session';
  const run = await remoteLive(t, binary, 'clock', { remote });await seven(run);
  if (schema === 'ps') await lock(run);
  if (change === 'session') { remoteState(run);await waitFor('R1 initial remote owner', () => json(run)?.pc_input_blocked); }
  const q = request(run, 'command'), text = schema === 'exit' ? '/exit' : '/ps', before = input(run);
  publish(run, `${schema}-request.json`, { id: q.id, nonce: 'N', pid: q.pid, expect_input_epoch: 7, expires_at: q.expires_at,
    ...(schema === 'exit' ? { type: 'normal-exit' } : { lock_id: 'L', line_seen_empty: true }) });
  await waitFor('R1 actual command text before delay', () => input(run).length === before.length + text.length);
  assert.equal(input(run).subarray(before.length).toString(), text);return { run, before, text };
}
for (const change of ['permission', 'turn', 'lock-start', 'lease-start', 'session', 'policy', 'proof', 'state']) {
  test(`R1 COMMAND_DELAY preserves the first ${change} boundary for exit and ps`, options, async t => {
    for (const schema of ['exit', 'ps']) {
      const { run, before, text } = await pending(t, schema, change);
      if (change === 'permission' || change === 'turn') publish(run, 'hooks.ndjson', JSON.stringify({ event: change === 'permission' ? 'PermissionRequest' : 'UserPromptSubmit', at: '2026-11-18T00:00:00.000Z' }) + '\n', true);
      else if (change === 'lock-start') publish(run, 'lock.json', { id: 'new-owner', nonce: 'N', until: run.wall + 20000 });
      else if (change === 'lease-start') remoteState(run);
      else if (change === 'session') remoteState(run, { hash: 'c'.repeat(64) });
      else publish(run, { policy: 'approval-state.json', proof: 'phone-decision.json', state: 'confirm-state.json' }[change], null);
      clock(run, run.wall + 300, run.mono + 300);
      assert.equal((await receipt(run, schema, 'command')).accepted, false);
      await waitFor('R1 fault stderr delivered after receipt publication', () => run.error().includes('PT_CONTROL_FAULT'));
      assert.ok(run.error().includes('PT_CONTROL_FAULT'));assert.equal(input(run).subarray(before.length).toString(), text);
      publish(run, `${schema}-request.json`, { id: 'retry', nonce: 'N', pid: json(run).pid, type: 'normal-exit', expect_input_epoch: 7, expires_at: run.wall + 1400 });
      await delay(50);assert.equal(input(run).subarray(before.length).toString(), text);
    }
  });
}
test('R1 unchanged command boundary still commits exactly one delayed CR', options, async t => {
  for (const schema of ['exit', 'ps']) {
    const { run, before, text } = await pending(t, schema, 'stable');clock(run, run.wall + 300, run.mono + 300);
    assert.equal((await receipt(run, schema, 'command')).accepted, true);
    await waitFor('R1 stable complete command', () => input(run).length === before.length + text.length + 1);
    assert.equal(input(run).subarray(before.length).toString(), text + '\r');
  }
});
