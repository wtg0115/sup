import test from 'node:test';
import assert from 'node:assert/strict';
import { options, build, json, input, lock, waitFor } from './native-harness.mjs';
import { remoteLive } from './remote-harness.mjs';
let binary;
test('build R6 unchanged production PTY relay', options, () => { binary = build('main.c'); });
for (const locked of [false, true]) {
  test(`R6 DCS BEL body remains one exact terminal reply with ${locked ? 'locked' : 'unlocked'} production PTY input`, options, async t => {
    const run = await remoteLive(t, binary, 'production', { native: true, remote: false, deny: false });
    run.child.stdin.write('x');await waitFor('R6 manual epoch one', () => json(run)?.input_epoch === 1 && input(run).length === 1);
    if (locked) await lock(run, 'L', Date.now() + 20000);
    const prior = json(run), before = input(run), reply = Buffer.from('\x1bPa\x07b\x1b\\');run.child.stdin.write(reply);
    await waitFor('R6 DCS event classified', () => { const state = json(run);return state && (state.input_kinds.terminal_reply > prior.input_kinds.terminal_reply || state.input_kinds.unknown > prior.input_kinds.unknown || (state.lock_dropped.unknown ?? 0) > (prior.lock_dropped.unknown ?? 0)); });
    const state = json(run);assert.equal(state.input_kinds.terminal_reply, prior.input_kinds.terminal_reply + 1);assert.equal(state.input_kinds.unknown, prior.input_kinds.unknown);assert.equal(state.input_epoch, 1);assert.equal(state.disarm_at, prior.disarm_at);assert.equal(state.lock_dropped.unknown ?? 0, prior.lock_dropped.unknown ?? 0);
    await waitFor('R6 seven exact DCS reply bytes', () => input(run).length === before.length + reply.length);assert.deepEqual(input(run).subarray(before.length), reply);assert.equal(run.error(), '');
  });
}
