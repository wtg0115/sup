import test from 'node:test';
import assert from 'node:assert/strict';
import { thresholdDecision } from './threshold-model.mjs';
test('an unrecognised screen cannot switch just because no key was typed', () => {
  const input = { threshold: 98, now: 10000, hasNext: true, pending: null, alive: true,
    observation: { observer_healthy: true, session_bound: true, phase: 'idle', normal_stop_at: 1000,
      last_signal_at: 1000, usage_fresh: true, long: { used_percent: 99 }, stop_background: 0 },
    transport: { alive: true, heartbeat_at: new Date(10000).toISOString(), input_epoch: 0, last_output_at: 1000, last_big_output_at: 1000 } };
  assert.equal(thresholdDecision({ ...input, screen: { state: 'empty', length: 0 } }).ready, true, 'recognised empty input is the control');
  assert.deepEqual(thresholdDecision({ ...input, screen: { state: 'unknown', length: 0, why: 'no-box' } }), { ready: false, reason: 'screen-unread' });
});
