import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { options, build, live, json, input, bytes, publish, clock, seven, lock, exit, receipt, boundary, output, waitFor } from './native-harness.mjs';
let binary;
test('build native confirm boundary recorder', options, () => { binary = build('confirm-probe.c'); });
async function fixture(t, kind = 'clock', settings = {}) {
  const run = await live(t, binary, kind);await seven(run);
  if (settings.locked !== false) await lock(run, 'L', settings.until ?? run.wall + 20000);
  if (settings.exit !== false) await exit(run);
  return run;
}
async function confirm(run, id, stateFields = {}, requestFields = {}) {
  const state = boundary(run, id, stateFields);
  publish(run, 'confirm-state.json', state);publish(run, 'confirm-request.json', { ...state, ...requestFields });
  return receipt(run, 'confirm', requestFields.id ?? id);
}
async function refused(run, id, fields = {}, request = {}) {
  const before = input(run);
  assert.equal((await confirm(run, id, fields, request)).accepted, false);
  assert.deepEqual(input(run), before);
}
test('T055 native confirm matches all boundaries and writes one CR without changing epoch7', options, async t => {
  const run = await fixture(t), before = input(run);
  const result = await confirm(run, 'A');assert.equal(result.accepted, true);assert.equal(result.reason, 'written');
  assert.deepEqual(Object.keys(result).sort(), ['accepted', 'at', 'id', 'reason']);
  await waitFor('one confirm CR', () => input(run).length === before.length + 1);
  assert.deepEqual(input(run), Buffer.concat([before, Buffer.from('\r')]));assert.equal(json(run).input_epoch, 7);
});
test('T056 native confirm refuses absent malformed null and every missing state field', options, async t => {
  const run = await fixture(t);let serial = 0;
  for (const kind of ['absent', 'malformed', 'null', ...Object.keys(boundary(run, 'A'))]) {
    const id = `A${serial++}`, value = boundary(run, id);
    if (kind === 'malformed') publish(run, 'confirm-state.json', '{', true);
    else if (kind === 'null') publish(run, 'confirm-state.json', null);
    else if (kind !== 'absent') { delete value[kind];publish(run, 'confirm-state.json', value); }
    publish(run, 'confirm-request.json', boundary(run, id));assert.equal((await receipt(run, 'confirm', id)).accepted, false);
  }
  assert.equal(input(run).toString(), 'abcdef\r/exit\r');
});
test('T057 native confirm compares all five request and state strings', options, async t => {
  const run = await fixture(t);let serial = 0;
  for (const [key, value] of Object.entries({ id: 'request-id', nonce: 'other', lock_id: 'M', type: 'remote-approval', screen_hash: 'b'.repeat(64) })) await refused(run, `A${serial++}`, {}, { [key]: value });
});
test('T058 native confirm compares all five request and state numbers', options, async t => {
  const run = await fixture(t);let serial = 0;
  for (const key of ['pid', 'expect_input_epoch', 'expect_output_at', 'expect_output_bytes', 'expires_at']) await refused(run, `A${serial++}`, {}, { [key]: boundary(run, 'A')[key] + 1 });
});
test('T059 native confirm rejects matching files with wrong current identity type or hash', options, async t => {
  const run = await fixture(t);let serial = 0;
  for (const fields of [{ type: 'remote-approval' }, { pid: json(run).pid + 1 }, { nonce: 'other' }, { screen_hash: 'A'.repeat(64) }, { screen_hash: 'a'.repeat(63) }, { screen_hash: 'g'.repeat(64) }]) await refused(run, `A${serial++}`, fields);
});
test('T060 native confirm requires current epoch output time and exact nonzero capture length', options, async t => {
  const run = await fixture(t);let serial = 0;const size = bytes(run);
  for (const fields of [{ expect_input_epoch: 8 }, { expect_output_at: json(run).last_output_at - 1 }, ...[size + 1, size - 1, 0].map(expect_output_bytes => ({ expect_output_bytes }))]) await refused(run, `A${serial++}`, fields);
});
test('T061 native confirm expiry accepts both inclusive request endpoints but not lock equality', options, async t => {
  for (const offset of [-1, 1501, 0, 1500]) {
    const run = await fixture(t), before = input(run).length;
    assert.equal((await confirm(run, 'A', { expires_at: run.wall + offset })).accepted, offset === 0 || offset === 1500);
    await delay(30);assert.equal(input(run).length, before + Number(offset === 0 || offset === 1500));
  }
  const run = await fixture(t, 'clock', { until: 10400 });
  clock(run, 10400, run.mono + 100);await refused(run, 'expired');
});
test('T062 native confirm requires lock exitRequested no pending and the lock held during exit', options, async t => {
  const noExit = await fixture(t, 'clock', { exit: false });await refused(noExit, 'A');
  const unlocked = await fixture(t, 'clock', { locked: false });await refused(unlocked, 'A', { lock_id: 'L' });await lock(unlocked);await refused(unlocked, 'B');
  const released = await fixture(t);publish(released, 'lock.json', { id: 'L', nonce: 'N', release: true });clock(released);await waitFor('released', () => !json(released)?.locked);await refused(released, 'A');
  const pending = await fixture(t);pending.child.stdin.write('\x1b[');clock(pending);await waitFor('pending before confirm', () => json(pending)?.protocol_pending);await refused(pending, 'A');
});
test('T063 native confirm refuses a replacement lock even when both files use the new lock', options, async t => {
  const run = await fixture(t);await lock(run, 'M');await refused(run, 'A');
});
test('T064 native confirm succeeds at most once and refuses fresh ids and A B A replay', options, async t => {
  const run = await fixture(t);assert.equal((await confirm(run, 'A')).accepted, true);
  await waitFor('first confirm delivered', () => input(run).length === 14);const inode = statSync(join(run.dir, 'confirm-receipt.json')).ino;
  await output(run);const same = boundary(run, 'A');publish(run, 'confirm-state.json', same);publish(run, 'confirm-request.json', same);await delay(150);
  assert.equal(statSync(join(run.dir, 'confirm-receipt.json')).ino, inode);
  await refused(run, 'B');publish(run, 'confirm-state.json', same);publish(run, 'confirm-request.json', same);await delay(150);
  assert.equal(json(run, 'confirm-receipt.json').id, 'B');assert.equal(input(run).length, 14);
});
test('T065 native final boundary reobserves late output resize and pending input before a fresh request', options, async t => {
  for (const change of ['output', 'resize', 'pending']) {
    const run = await fixture(t, 'gate'), value = boundary(run, 'old');publish(run, 'confirm-state.json', value);publish(run, 'confirm-request.json', value);
    await waitFor('final-boundary gate', () => existsSync(join(run.dir, 'native-gate')));
    if (change === 'output') {
      const id = ++run.command;publish(run, 'native-child.json', { id, length: 1 });await waitFor('late output produced', () => json(run, 'native-child-ack.json')?.id === id);
    } else if (change === 'resize') run.child.kill('SIGWINCH');else run.child.stdin.write('\x1b[');
    publish(run, 'native-gate-release', '1', true);clock(run);
    assert.equal((await receipt(run, 'confirm', 'old')).accepted, false);assert.equal(input(run).length, 13);
    if (change === 'pending') { run.child.stdin.write('A');clock(run);await waitFor('pending resolved', () => !json(run)?.protocol_pending); }
    if (change === 'resize') await refused(run, 'still-old-size');
    await output(run);assert.equal((await confirm(run, 'fresh')).accepted, true, `${change}: fresh request`);await waitFor('fresh confirm delivered', () => input(run).length === 14);
  }
});
test('confirm zero and EIO stop automatic writes and never retry with a fresh id', options, async t => {
  for (const kind of ['confirm-zero', 'confirm-error']) {
    const run = await fixture(t, kind);assert.equal((await confirm(run, 'A')).reason, 'write-failed');
    publish(run, 'confirm-state.json', boundary(run, 'B'));publish(run, 'confirm-request.json', boundary(run, 'B'));await delay(150);
    assert.equal(input(run).length, 13);assert.ok(run.error().includes('PT_CONTROL_FAULT'));
    assert.equal(readFileSync(join(run.dir, 'confirm-writes.ndjson'), 'utf8').trim().split('\n').length, 1);
  }
});
test('confirm zero-byte EINTR EAGAIN retry only after a new final check', options, async t => {
  for (const kind of ['confirm-eintr', 'confirm-eagain', 'confirm-release']) {
    const run = await fixture(t, kind), result = await confirm(run, 'A');
    assert.equal(result.accepted, kind !== 'confirm-release');await delay(30);assert.equal(input(run).length, kind === 'confirm-release' ? 13 : 14);
  }
});
test('confirm receipt failure freezes heartbeat after one CR and child exit prevents a CR', options, async t => {
  const failed = await fixture(t, 'receipt-fail'), before = statSync(join(failed.dir, 'status.json')).mtimeMs;
  publish(failed, 'confirm-state.json', boundary(failed, 'A'));publish(failed, 'confirm-request.json', boundary(failed, 'A'));
  await waitFor('receipt fault', () => failed.error().includes('PT_CONTROL_FAULT'));clock(failed);await delay(150);
  assert.equal(input(failed).length, 14);assert.equal(statSync(join(failed.dir, 'status.json')).mtimeMs, before);
  const dead = await fixture(t, 'child-exit');publish(dead, 'confirm-state.json', boundary(dead, 'A'));publish(dead, 'confirm-request.json', boundary(dead, 'A'));
  await dead.closed;assert.equal(input(dead).length, 13);
});
test('confirm final snapshots refuse replaced request state lock launch or capture', options, async t => {
  for (const name of ['confirm-request.json', 'confirm-state.json', 'lock.json', 'launch.json', 'output.ansi']) {
    const run = await fixture(t, 'gate'), value = boundary(run, 'A');
    publish(run, 'confirm-state.json', value);publish(run, 'confirm-request.json', value);
    await waitFor('replacement gate', () => existsSync(join(run.dir, 'native-gate')));
    if (name.startsWith('confirm-')) publish(run, name, { ...value, expires_at: run.wall + 1200 });
    else if (name === 'lock.json') publish(run, name, { id: 'L', nonce: 'N', release: true });
    else if (name === 'launch.json') publish(run, name, { ...json(run, name), nonce: 'changed' });
    else publish(run, name, 'replaced-capture', true);
    publish(run, 'native-gate-release', '1', true);clock(run);
    assert.equal((await receipt(run, 'confirm', 'A')).accepted, false);assert.equal(input(run).length, 13);
  }
});
