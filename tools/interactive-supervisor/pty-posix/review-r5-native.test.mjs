import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { options, build, publish, json, input, seven, lock, receipt, waitFor } from './native-harness.mjs';
import { remoteLive } from './remote-harness.mjs';
let binary;
test('build R5 synchronous file I/O deadline recorder', options, () => { binary = build('review-race-probe.c'); });
function writes(run) { try { return readFileSync(join(run.dir, 'native-plan-writes.ndjson'), 'utf8').trim().split('\n').map(JSON.parse); } catch { return []; } }
async function clear(t, kind) {
  const run = await remoteLive(t, binary, kind, { remote: false });await seven(run);await waitFor('R5 seven manual bytes', () => input(run).length >= 7);await lock(run);
  const before = input(run), start = performance.now();publish(run, 'clear-request.json', { id: 'A', nonce: 'N', lock_id: 'L', backspaces: 4096 });
  return { run, before, result: await receipt(run, 'clear', 'A'), start };
}
test('R5 an unpreemptible file I/O return beyond two seconds refuses with zero subsequent PTY write calls', options, async t => {
  const { run, before, result, start } = await clear(t, 'slow-file-io');const elapsed = performance.now() - start, observed = json(run, 'native-slow-io.json');
  assert.ok(observed?.elapsed_ms >= 2100);assert.ok(elapsed >= 2100);assert.equal(result.accepted, false);assert.equal(writes(run).length, 0);assert.deepEqual(input(run), before);
  await waitFor('R5 cooperative deadline fault stderr', () => run.error().includes('PT_CONTROL_FAULT'));assert.ok(run.error().includes('PT_CONTROL_FAULT'));
  console.log('transaction-summary', JSON.stringify({ case: 'slow-file-io-cooperative-deadline', elapsed_ms: elapsed, io_elapsed_ms: observed.elapsed_ms, master_write_calls: writes(run).length }));
  publish(run, 'clear-request.json', { id: 'retry', nonce: 'N', lock_id: 'L', backspaces: 4096 });await delay(100);assert.equal(writes(run).length, 0);assert.deepEqual(input(run), before);
});
test('R5 a late positive master write return is confirmed bytes but refuses and never retries the completed prefix', options, async t => {
  const { run, before, result, start } = await clear(t, 'slow-master-io'), observed = json(run, 'native-slow-io.json');
  assert.ok(observed?.elapsed_ms >= 2100);assert.ok(performance.now() - start >= 2100);assert.equal(result.accepted, false);
  const expected = Buffer.concat([Buffer.from([5]), Buffer.alloc(4096, 127)]);await waitFor('R5 late confirmed complete prefix delivered', () => input(run).length === before.length + expected.length);assert.deepEqual(input(run).subarray(before.length), expected);
  assert.equal(writes(run).length, 1);assert.equal(writes(run)[0].written, expected.length);await waitFor('R5 late master return fault', () => run.error().includes('PT_CONTROL_FAULT'));assert.ok(run.error().includes('PT_CONTROL_FAULT'));
  publish(run, 'clear-request.json', { id: 'retry', nonce: 'N', lock_id: 'L', backspaces: 4096 });await delay(100);assert.equal(writes(run).length, 1);assert.deepEqual(input(run).subarray(before.length), expected);
});
test('R5 normal synchronous I/O preserves all 4097 exact clear bytes', options, async t => {
  const { run, before, result } = await clear(t, 'stable');assert.equal(result.accepted, true);
  const expected = Buffer.concat([Buffer.from([5]), Buffer.alloc(4096, 127)]);await waitFor('R5 complete longest clear', () => input(run).length === before.length + expected.length);assert.deepEqual(input(run).subarray(before.length), expected);assert.equal(writes(run).reduce((sum, item) => sum + Math.max(0, item.written), 0), expected.length);assert.equal(run.error(), '');
});
