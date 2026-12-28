import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { options, build, publish, clock, input, waitFor } from './native-harness.mjs';
import { remoteLive, wire, session } from './remote-harness.mjs';
let binary;
test('build R7 actual idle poll timeout observer', options, () => { binary = build('review-poll-probe.c'); });
function records(run) {
  try { return readFileSync(join(run.dir, 'native-idle-poll.ndjson'), 'utf8').trim().split('\n').map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean); } catch { return []; }
}
async function setup(t, remote = true, kind = 'clock') {
  const run = await remoteLive(t, binary, kind, { remote });await waitFor('R7 fixture clock observed before ownership publication', () => records(run).some(row => row.mono === run.mono));return run;
}
for (const owner of ['PC', 'lock']) {
  test(`R7 ${owner} lease equality after loop refresh but before actual stdin read permits the new byte`, options, async t => {
    const run = await setup(t, owner === 'PC', `${owner}-read-expiry`);
    if (owner === 'PC') publish(run, 'remote.json', { valid: true, online: true, hash: session, expires: run.wall + 37, online_until: run.wall + 37 });
    else publish(run, 'lock.json', { id: 'L', nonce: 'N', until: run.wall + 37 });
    await waitFor('R7 ownership active before late stdin', () => records(run).some(row => owner === 'PC' ? row.pc : row.locked));publish(run, 'native-input-arm', '1', true);
    await waitFor('R7 input read after old ownership check reached', () => { try { return readFileSync(join(run.dir, 'native-input-after-check'), 'utf8') === '1'; } catch { return false; } });
    clock(run, run.wall + 37, run.mono + 37);await new Promise((resolve, reject) => run.child.stdin.write('x', error => error ? reject(error) : resolve()));publish(run, 'native-input-release', '1', true);
    await waitFor('R7 late stdin byte classified', () => records(run).some(row => row.epoch === 1 || row.pc_keyboard_drops > 0 || row.lock_keyboard_drops > 0));
    const row = records(run).find(row => row.epoch === 1 || row.pc_keyboard_drops > 0 || row.lock_keyboard_drops > 0);assert.equal(row.pc_keyboard_drops, 0);assert.equal(row.lock_keyboard_drops, 0);assert.equal(row.epoch, 1);
    await waitFor('R7 actual post-expiry x arrives', () => input(run).length === 1);assert.equal(input(run).toString(), 'x');
  });
}
for (const owner of ['PC', 'lock']) {
  test(`R7 actual idle poll uses the ${owner} lease remaining 37ms instead of 100ms`, options, async t => {
    const run = await setup(t, owner === 'PC');
    if (owner === 'PC') publish(run, 'remote.json', { valid: true, online: true, hash: session, expires: run.wall + 37, online_until: run.wall + 37 });
    else publish(run, 'lock.json', { id: 'L', nonce: 'N', until: run.wall + 37 });
    if (owner === 'PC') {
      await waitFor('R7 first valid PC lease observed', () => records(run).some(row => row.pc && row.pc_deadline === run.mono + 37));publish(run, 'remote.json', '{', true);
    }
    const matching = row => row.mono === run.mono && (owner === 'PC' ? row.pc && !row.remote_valid && row.pc_deadline === run.mono + 37 : row.locked && row.lock_deadline === run.mono + 37);
    await waitFor('R7 active lease reached actual poll', () => records(run).some(matching));assert.equal(records(run).find(matching).timeout, 37);
  });
}
test('R7 actual idle poll uses the IPC receive deadline remaining 17ms', options, async t => {
  const run = await setup(t), connection = await wire(run, ['{']);await waitFor('R7 partial IPC deadline observed', () => records(run).some(row => row.ipc_deadline > 0));
  const deadline = records(run).find(row => row.ipc_deadline > 0).ipc_deadline;clock(run, run.wall, deadline - 17);
  const matching = row => row.mono === deadline - 17 && row.ipc_deadline === deadline;await waitFor('R7 partial IPC close deadline reached poll', () => records(run).some(matching));assert.equal(records(run).find(matching).timeout, 17);connection.socket.end();await connection.closed;
});
test('R7 actual idle poll uses the exit drain deadline remaining 23ms with real stdout backpressure', options, async t => {
  const run = await setup(t, false);run.child.stdout.pause();publish(run, 'native-child.json', { id: ++run.command, length: 2 * 1048576 });
  await waitFor('R7 real stdout queue backpressure', () => records(run).some(row => row.queued > 1000000));const pid = Number(readFileSync(join(run.dir, 'native-child-pid.txt'), 'utf8'));assert.ok(pid > 1);process.kill(pid, 'SIGTERM');
  await waitFor('R7 actual child reaped with output pending', () => records(run).some(row => !row.alive && row.queued > 0));const drained = records(run).find(row => !row.alive && row.queued > 0), until = drained.mono + 2000;
  clock(run, run.wall, until - 23);const matching = row => !row.alive && row.queued > 0 && row.mono === until - 23;
  await waitFor('R7 late drain reached actual poll', () => records(run).some(matching));assert.equal(records(run).find(matching).timeout, 23);run.child.stdout.resume();clock(run, run.wall, until + 1);assert.equal((await run.closed).code, 143);
});
