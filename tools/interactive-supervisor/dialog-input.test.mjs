import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DialogScreenTail, dialogKeyBase } from './dialog-input.mjs';
import { inputShapes } from './cli-adapters.mjs';
import { thresholdDecision, keysAfter } from './threshold-model.mjs';
const root = new URL('./fixtures/captures/work11-trust/', import.meta.url);
test('work11: both trust-answer keys are excluded despite a stale status epoch, so PromptFile gets no human countdown', () => {
  const output = readFileSync(new URL('output.ansi', root));
  const order = readFileSync(new URL('output-order.ndjson', root));
  const tail = new DialogScreenTail('output.ansi', inputShapes('claude'));
  tail.poll({ rows: 30, cols: 120 }, (file, offset) => (file.endsWith('.ndjson') ? order : output).subarray(offset));
  assert.equal(tail.keyBase.epoch, 2);
  const now = 20000, o = { normal_stop_at: 16000, phase: 'idle', observer_healthy: true, session_bound: true,
    usage_fresh: true, short: { used_percent: 99 }, stop_background: 0, prompt_submits: [{ at: 5000, typed: true }] };
  const raw = { alive: true, heartbeat_at: new Date(now).toISOString(), input_epoch: 2, last_key_at: 4000, last_enter_at: 4000,
    last_output_at: 16000, last_big_output_at: 15000 };
  const decide = base => thresholdDecision({ threshold: 0, observation: o, transport: keysAfter(raw, base), now,
    hasNext: true, pending: null, alive: true, screen: { state: 'empty', length: 0 } });
  assert.equal(decide({ epoch: 1 }).reason, 'countdown', 'work11 old status baseline: closing Enter remains counted');
  assert.equal(decide(tail.keyBase).ready, true);
  assert.equal(decide(tail.keyBase).countdown, undefined);
});
test('all selection windows consume their answer keys but keys after closing remain human input', () => {
  for (const kind of ['trust', 'background-exit', 'model-switch-prompt', 'permission', 'menu']) {
    let state = dialogKeyBase(null, { state: 'unknown', why: 'dialog' }, { kind }, 4);
    state = dialogKeyBase(state, { state: 'unknown', why: 'no-box' }, null, 5);
    assert.equal(state.base.epoch, 5, 'the dialog vanished in this output; later input-box drawing must not consume more keys');
    state = dialogKeyBase(state, { state: 'empty' }, null, 6);
    state = dialogKeyBase(state, { state: 'typed' }, null, 6);
    assert.equal(state.base.epoch, 5);
    assert.equal(keysAfter({ input_epoch: 6 }, state.base).input_epoch, 1);
  }
});
test('ordered screen waits for complete metadata and never consumes unpaired output or regressing key order', () => {
  const tail = new DialogScreenTail('output.ansi', inputShapes('claude'));
  let order = Buffer.from('{"end":4,"epoch":0,"rows":30,"cols":120}');
  const read = (file, offset) => (file.endsWith('.ndjson') ? order : Buffer.from('abcdEXTRA')).subarray(offset);
  tail.poll({ rows: 30, cols: 120 }, read); assert.equal(tail.offset, 0);
  order = Buffer.concat([order, Buffer.from('\n')]);
  tail.poll({ rows: 30, cols: 120 }, read); assert.equal(tail.offset, 4);
  order = Buffer.concat([order, Buffer.from('{"end":9,"epoch":-1,"rows":30,"cols":120}\n')]);
  tail.poll({ rows: 30, cols: 120 }, read); assert.equal(tail.orderError, true); assert.equal(tail.offset, 4);
  const denied = new DialogScreenTail('output.ansi', inputShapes('claude'));
  denied.poll({ rows: 30, cols: 120 }, () => { throw Object.assign(new Error('denied'), { code: 'EACCES' }); });
  assert.equal(denied.orderError, true, 'an unreadable order file must not use the legacy unpaired stream');
  assert.equal(denied.ordered, true, 'runtime must hold the screen even when the first metadata read is denied');
});
