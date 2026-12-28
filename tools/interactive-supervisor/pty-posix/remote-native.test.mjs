import { testRoot } from './test-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, statSync, readFileSync, renameSync, writeFileSync, chmodSync, mkdirSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from 'node:net';
import { options, build, publish, json, input, clock, waitFor, receipt, lock, seven, exit, output, send } from './native-harness.mjs';
import { remoteLive, remoteState, request, wire } from './remote-harness.mjs';
let binary;
test('build native remote channel and ownership recorder', options, () => { binary = build('remote-probe.c'); });

test('T156 native socket closes only its own inode and preserves capture and requests', options, async t => {
  for (const replace of [false, 'file', 'socket']) {
    const run = await remoteLive(t, binary);
    assert.ok(statSync(run.socket).isSocket());assert.equal(statSync(run.socket).mode & 0o777, 0o600);
    publish(run, 'untouched-request.json', { id: 'original' });
    let replacement;
    if (replace) {
      renameSync(run.socket, join(run.dir, 'moved.sock'));
      if (replace === 'file') writeFileSync(run.socket, 'replacement', { mode: 0o600 });
      else { replacement = createServer();await new Promise(resolve => replacement.listen(run.socket, resolve));t.after(() => { if (replacement.listening) replacement.close(); }); }
    }
    publish(run, 'native-child.json', { id: ++run.command, exit: true });assert.equal((await run.closed).code, 23);
    if (replace === 'file') assert.equal(readFileSync(run.socket, 'utf8'), 'replacement');
    else if (replace === 'socket') assert.ok(statSync(run.socket).isSocket());else assert.equal(existsSync(run.socket), false);
    if (replacement) await new Promise(resolve => replacement.close(resolve));
    assert.equal(json(run, 'untouched-request.json').id, 'original');assert.ok(statSync(join(run.dir, 'output.ansi')).size > 0);
  }
});
test('T067 native away deny writes one ESC and leaves epoch and counts unchanged', options, async t => {
  const run = await remoteLive(t, binary, 'clock', { remote: false });const before = json(run);
  publish(run, 'deny-request.json', request(run, 'D'));
  assert.equal((await receipt(run, 'deny', 'D')).reason, 'esc-written');
  await waitFor('deny exact ESC', () => input(run).length === 1);assert.deepEqual(input(run), Buffer.from([27]));
  const previous = statSync(join(run.dir, 'status.json')).mtimeMs;
  clock(run);await waitFor('deny status refresh', () => statSync(join(run.dir, 'status.json')).mtimeMs !== previous);
  assert.equal(json(run).input_epoch, before.input_epoch);assert.deepEqual(json(run).input_kinds, before.input_kinds);
});
test('T111 native offline valid lease blocks PC keyboard and mouse without epoch changes', options, async t => {
  const run = await remoteLive(t, binary);remoteState(run, { online: false });
  await waitFor('PC lease blocked', () => json(run)?.pc_input_blocked);
  run.child.stdin.write('x\x1b[<0;1;1M');clock(run);
  await waitFor('PC keyboard and mouse dropped', () => json(run)?.pc_input_dropped.keyboard === 1 && json(run)?.pc_input_dropped.mouse_click === 1);
  assert.equal(json(run).input_epoch, 0);assert.equal(input(run).length, 0);
});
async function deny(run, id, fields = {}) {
  publish(run, 'deny-request.json', request(run, id, fields));return receipt(run, 'deny', id);
}
async function refused(run, id, fields = {}) {
  const before = input(run);assert.equal((await deny(run, id, fields)).accepted, false);assert.deepEqual(input(run), before);
}
test('T068 native deny requires configured away channel and matching type nonce pid', options, async t => {
  const run = await remoteLive(t, binary, 'clock', { remote: false });
  for (const [field, value] of [['type', 'other'], ['nonce', 'other'], ['pid', 1]]) await refused(run, field, { [field]: value });
  const absent = await remoteLive(t, binary, 'clock', { remote: false, deny: false });await refused(absent, 'no-config');
});
test('T069 native deny rejects lock exit pending and stale epoch', options, async t => {
  const locked = await remoteLive(t, binary, 'clock', { remote: false });await lock(locked);await refused(locked, 'locked');
  const exiting = await remoteLive(t, binary, 'clock', { remote: false });await exit(exiting);await refused(exiting, 'exit');
  const pending = await remoteLive(t, binary, 'clock', { remote: false });pending.child.stdin.write('\x1b[');clock(pending);
  await waitFor('deny pending input', () => json(pending)?.protocol_pending);await refused(pending, 'pending');
  const epoch = await remoteLive(t, binary, 'clock', { remote: false });await seven(epoch);await refused(epoch, 'epoch6', { expect_input_epoch: 6 });
});
test('T070 native deny validates expiry output timestamp and positive exact capture length', options, async t => {
  const run = await remoteLive(t, binary, 'clock', { remote: false });
  for (const [i, fields] of [{ expires_at: run.wall - 1 }, { expires_at: run.wall + 1501 }, { expect_output_at: json(run).last_output_at + 1 },
    { expect_output_bytes: 0 }, { expect_output_bytes: statSync(join(run.dir, 'output.ansi')).size + 1 }].entries()) await refused(run, `bad${i}`, fields);
  for (const offset of [0, 1500]) { await output(run);assert.equal((await deny(run, `edge${offset}`, { expires_at: run.wall + offset })).accepted, true); }
  await waitFor('two exact deny bytes', () => input(run).length === 2);assert.deepEqual(input(run), Buffer.from([27, 27]));
});
test('T071 native deny refuses reused output boundary and accepts fresh output once', options, async t => {
  const run = await remoteLive(t, binary, 'clock', { remote: false });assert.equal((await deny(run, 'first')).accepted, true);
  await waitFor('first ESC captured', () => input(run).length === 1);await refused(run, 'same-boundary');
  await output(run);assert.equal((await deny(run, 'fresh')).accepted, true);await waitFor('fresh ESC captured', () => input(run).length === 2);
  publish(run, 'deny-request.json', request(run, 'first'));clock(run);await delay(150);
  assert.equal(json(run, 'deny-receipt.json').id, 'fresh');assert.deepEqual(input(run), Buffer.from([27, 27]));
});
test('T072 native deny is blocked by valid online and offline passes but accepts invalid and expired passes', options, async t => {
  const run = await remoteLive(t, binary);
  for (const online of [true, false]) { remoteState(run, { online });await waitFor('remote valid lease observed', () => json(run)?.pc_input_blocked);await refused(run, `valid${online}`); }
  for (const [id, fields] of [['invalid', { valid: false }], ['expired', { expires: run.wall }]]) {
    remoteState(run, fields);await waitFor('remote pass ended', () => !json(run)?.pc_input_blocked);
    await output(run);assert.equal((await deny(run, id)).accepted, true);
  }
});
test('T073 native deny requires boolean true away and refuses absent damaged or symbolic files', options, async t => {
  const run = await remoteLive(t, binary, 'clock', { remote: false });
  for (const [id, value, raw] of [['off', { on: false }], ['string', { on: 'true' }], ['broken', '{', true]]) {
    publish(run, 'away.json', value, raw);await refused(run, id);
  }
  renameSync(join(run.dir, 'away.json'), join(run.dir, 'saved-away'));await refused(run, 'absent');
  symlinkSync(join(run.dir, 'saved-away'), join(run.dir, 'away.json'));await refused(run, 'symlink');
  publish(run, 'away.json', { on: true });assert.equal((await deny(run, 'true')).accepted, true);
});
test('T074 native deny hook parsing fails closed on permission malformed unreadable and oversized logs', options, async t => {
  const run = await remoteLive(t, binary, 'clock', { remote: false }), hook = join(run.dir, 'hooks.ndjson');
  const line = event => JSON.stringify({ event, at: '2026-11-18T00:00:00.000Z' });
  for (const [id, text] of [['permission', line('PermissionRequest') + '\n'], ['malformed', '{\n'], ['line-limit', ' '.repeat(65537)], ['file-limit', ' '.repeat(16 * 1024 * 1024 + 1)]]) {
    publish(run, 'hooks.ndjson', text, true);await refused(run, id);
  }
  publish(run, 'hooks.ndjson', line('PostToolUse'), true);chmodSync(hook, 0);await refused(run, 'unreadable');chmodSync(hook, 0o600);
  publish(run, 'hooks.ndjson', '\n \t\r\n' + line('PostToolUse') + '\n', true);assert.equal((await deny(run, 'safe-events')).accepted, true);
});
test('T075 native deny rejects unknown keys and stops after zero error or receipt failure', options, async t => {
  const normal = await remoteLive(t, binary, 'clock', { remote: false });await refused(normal, 'unknown-key', { key: 'ESC' });
  for (const kind of ['deny-zero', 'deny-error', 'deny-receipt-fail']) {
    const run = await remoteLive(t, binary, kind, { remote: false });publish(run, 'deny-request.json', request(run, kind));
    await waitFor('deny control fault', () => run.error().includes('PT_CONTROL_FAULT'));
    if (kind !== 'deny-receipt-fail') assert.equal((await receipt(run, 'deny', kind)).reason, 'write-failed');
    else await waitFor('written ESC before failed receipt', () => input(run).length === 1);
    const before = input(run);publish(run, 'deny-request.json', request(run, 'retry'));clock(run);await delay(150);assert.deepEqual(input(run), before);
    assert.equal(before.length, kind === 'deny-receipt-fail' ? 1 : 0);
  }
});
test('T154 native deny retries only zero-byte EINTR and EAGAIN with fresh validation', options, async t => {
  for (const kind of ['deny-eintr', 'deny-eagain']) {
    const run = await remoteLive(t, binary, kind, { remote: false });assert.equal((await deny(run, kind)).accepted, true);
    await waitFor('single ESC after zero-byte retry', () => input(run).length === 1);assert.deepEqual(input(run), Buffer.from([27]));
  }
});
test('T109 native IPC accepts fragmented lines and closes EOF timeout oversized malformed and second requests', options, async t => {
  const run = await remoteLive(t, binary), value = JSON.stringify({ id: 'fragments' });
  const valid = await wire(run, [value.slice(0, 4), value.slice(4) + '\n']);
  const response = await valid.closed;assert.equal(response.split('\n').length, 2);assert.equal(JSON.parse(response).accepted, false);
  const maximum = await wire(run, [' '.repeat(65534) + '{}\n']);assert.equal(JSON.parse(await maximum.closed).accepted, false);
  for (const chunks of [[value], ['{\n'], [' '.repeat(65537)], [value + '\n' + value + '\n'], [' '.repeat(65534) + '{}\n{}\n'], [Buffer.from([0xff, 10])]]) {
    const attempt = await wire(run, chunks, true);assert.equal(await attempt.closed, '');assert.equal(input(run).length, 0);
  }
  const timeout = await wire(run, []);await waitFor('accepted timeout peer', () => existsSync(join(run.dir, 'native-peer-accepted')));
  await delay(150);clock(run, run.wall, run.mono + 1500);assert.equal(await timeout.closed, '');
});
test('T115 native IPC rejects failed peer credentials and wrong or missing manager identities', options, async t => {
  for (const manager_pid of [0, 1, undefined]) {
    const run = await remoteLive(t, binary, 'clock', { remoteFields: { manager_pid }, startupFailure: true });assert.equal(existsSync(run.socket), false);
  }
  const run = await remoteLive(t, binary, 'peer-fail');const attempt = await wire(run, ['{}\n']);assert.equal(await attempt.closed, '');assert.equal(input(run).length, 0);
});
test('T156 native IPC refuses existing paths bad parent modes relative and overlong socket names', options, async t => {
  for (const socket of ['relative.sock', `${testRoot}/` + 'x'.repeat(120)]) await remoteLive(t, binary, 'clock', { socket, startupFailure: true });
  const run = await remoteLive(t, binary);const occupied = join(run.dir, 'original.sock');writeFileSync(occupied, 'original', { mode: 0o600 });
  await remoteLive(t, binary, 'clock', { socket: occupied, startupFailure: true });assert.equal(readFileSync(occupied, 'utf8'), 'original');
  const unsafe = join(run.dir, 'unsafe');mkdirSync(unsafe, { mode: 0o700 });chmodSync(unsafe, 0o750);
  await remoteLive(t, binary, 'clock', { socket: join(unsafe, 'r.sock'), startupFailure: true });assert.equal(existsSync(join(unsafe, 'r.sock')), false);
});
test('T112/T113 native PC ownership releases on away false and explicit invalid pass', options, async t => {
  for (const change of ['away', 'invalid']) {
    const run = await remoteLive(t, binary);remoteState(run);await waitFor('PC initially blocked', () => json(run)?.pc_input_blocked);
    if (change === 'away') publish(run, 'away.json', { on: false });else remoteState(run, { valid: false });
    clock(run);await waitFor('PC explicitly released', () => !json(run)?.pc_input_blocked);await send(run, 'x', 1);
    await waitFor('released PC exact x', () => input(run).length === 1);assert.equal(input(run).toString(), 'x');
  }
});
test('T114 native parent change disables listener and releases only PC lease independently of lock', options, async t => {
  for (const locked of [false, true]) {
    const run = await remoteLive(t, binary);remoteState(run);await waitFor('owner PC blocked', () => json(run)?.pc_input_blocked);
    if (locked) await lock(run);
    publish(run, 'native-owner-dead', '1', true);clock(run);await waitFor('owner lost PC release and socket close', () => !json(run)?.pc_input_blocked && !existsSync(run.socket));
    run.child.stdin.write('x');clock(run);
    if (locked) { await waitFor('independent lock still drops x', () => json(run)?.lock_dropped.keyboard === 1);assert.equal(input(run).length, 0); }
    else { await waitFor('owner lost PC x forwarded', () => input(run).length === 1);assert.equal(input(run).toString(), 'x'); }
  }
});
test('T116/T117 native unreadable and malformed leases retain original expiry without extension', options, async t => {
  for (const kind of ['away-missing', 'state-unreadable', 'away-type', 'hash-type', 'expires-type']) {
    const run = await remoteLive(t, binary);remoteState(run, { expires: run.wall + 1000 });await waitFor('lease observed before corruption', () => json(run)?.pc_input_blocked);
    if (kind === 'away-missing') renameSync(join(run.dir, 'away.json'), join(run.dir, 'saved-away'));
    else if (kind === 'state-unreadable') chmodSync(join(run.dir, 'remote.json'), 0);
    else if (kind === 'away-type') publish(run, 'away.json', { on: 'true' });
    else remoteState(run, { expires: run.wall + 1000, [kind === 'hash-type' ? 'hash' : 'expires']: 3.5 });
    clock(run, run.wall + 999, run.mono);run.child.stdin.write('x');clock(run);
    await waitFor(`retained PC lease drops x: ${kind}`, () => json(run)?.pc_input_dropped.keyboard === 1);
    assert.equal(input(run).length, 0);clock(run, run.wall + 1, run.mono + 1);run.child.stdin.write('x');
    await waitFor(`original lease equality permits x: ${kind}`, () => input(run).length === 1);assert.equal(input(run).toString(), 'x');
    clock(run);await waitFor('expired lease status', () => !json(run)?.pc_input_blocked && json(run)?.input_epoch === 1);
  }
  const initial = await remoteLive(t, binary, 'clock', { state: { valid: true, expires: 'wrong' } });assert.equal(json(initial).pc_input_blocked, false);
});
test('T118 native PC ownership discards partial UTF8 and CSI tails but forwards focus and replies', options, async t => {
  for (const [prefix, tail] of [[Buffer.from([0xed]), Buffer.from([0x95, 0x9c])], [Buffer.from('\x1b['), Buffer.from('A')]]) {
    const run = await remoteLive(t, binary);run.child.stdin.write(prefix);clock(run);await waitFor('partial token before ownership', () => json(run)?.protocol_pending);
    remoteState(run);await waitFor('partial token PC boundary', () => json(run)?.pc_input_blocked && json(run)?.pc_input_dropped.unknown === 1);
    run.child.stdin.write(Buffer.concat([tail, Buffer.from('x\x1b[I\x1b[1;2R')]));clock(run);
    await waitFor('focus and reply forwarded under PC lease', () => input(run).length === 9);
    assert.equal(input(run).toString(), '\x1b[I\x1b[1;2R');assert.equal(json(run).input_epoch, 0);
  }
});
test('T155 native wall rollback faults remote control while original monotonic lease still expires', options, async t => {
  const run = await remoteLive(t, binary);remoteState(run, { expires: run.wall + 1000 });await waitFor('clock lease blocked', () => json(run)?.pc_input_blocked);
  clock(run, run.wall - 1, run.mono + 1);await waitFor('clock rollback faults', () => run.error().includes('PT_CONTROL_FAULT'));
  assert.equal(existsSync(run.socket), false);run.child.stdin.write('x');await delay(150);assert.equal(input(run).length, 0);
  clock(run, run.wall, run.mono + 1000);await delay(150);run.child.stdin.write('y');await waitFor('monotonic lease expiry after fault', () => input(run).includes(121));
  assert.equal(input(run).toString(), 'y');
});
test('T138 native control fault freezes existing PC lease and ignores later extensions', options, async t => {
  const run = await remoteLive(t, binary);remoteState(run, { expires: run.wall + 1000 });await waitFor('fault test PC lease', () => json(run)?.pc_input_blocked);
  publish(run, 'native-clock.txt', `${run.wall - 1} ${run.mono + 1}`, true);await waitFor('fault closes socket', () => run.error().includes('PT_CONTROL_FAULT') && !existsSync(run.socket));
  publish(run, 'remote.json', { valid: true, online: false, hash: 'b'.repeat(64), expires: run.wall + 50000, online_until: null });
  clock(run, run.wall, run.mono + 1100);run.child.stdin.write('x');await waitFor('fault ignores newly extended lease', () => input(run).length === 1);
  assert.equal(input(run).toString(), 'x');
});
test('T119 native POSIX PC ownership uses no desktop guard subprocess', options, async t => {
  const run = await remoteLive(t, binary);remoteState(run);await waitFor('POSIX PC block', () => json(run)?.pc_input_blocked);
  run.child.stdin.write('x');clock(run);await waitFor('POSIX PC x dropped', () => json(run)?.pc_input_dropped.keyboard === 1);assert.equal(input(run).length, 0);
  if (process.platform === 'linux') {
    const children = readFileSync(`/proc/${run.child.pid}/task/${run.child.pid}/children`, 'utf8').trim().split(/\s+/).map(Number);
    assert.deepEqual(children, [json(run).pid]);
  } else t.skip('⑫ Mac subprocess 실물 확인');
});
test('T118 native releasing PC ownership counts unfinished blocked tokens as PC drops', options, async t => {
  for (const [prefix, tail] of [[Buffer.from([0xed]), Buffer.from([0x95, 0x9c, 120])], [Buffer.from('\x1b['), Buffer.from('Ax')]]) {
    const run = await remoteLive(t, binary);remoteState(run);await waitFor('PC blocked before partial', () => json(run)?.pc_input_blocked);
    run.child.stdin.write(prefix);clock(run);await waitFor('blocked partial pending', () => json(run)?.protocol_pending);
    // Complete the old token within its fixed 150ms deadline, then tick status.
    publish(run, 'away.json', { on: false });run.child.stdin.write(tail);
    await waitFor('only fresh x crosses release', () => input(run).length === 1);assert.equal(input(run).toString(), 'x');
    clock(run);await waitFor('ownership released with partial discarded', () => !json(run)?.pc_input_blocked);
    assert.equal(json(run).pc_input_dropped.unknown, 1);assert.equal(json(run).lock_dropped.unknown ?? 0, 0);
  }
});
test('T154 native deny refuses a lock created after initial validation before commit', options, async t => {
  const run = await remoteLive(t, binary, 'deny-gate', { remote: false });publish(run, 'deny-request.json', request(run, 'late-lock'));
  await waitFor('deny final boundary gate', () => existsSync(join(run.dir, 'native-gate')));
  publish(run, 'lock.json', { id: 'late', nonce: 'N', until: run.wall + 20000 });publish(run, 'native-gate-release', '1', true);
  assert.equal((await receipt(run, 'deny', 'late-lock')).accepted, false);assert.equal(input(run).length, 0);
});
// 12-18 (KB B105, the Windows relay's interrupt-after-deny ported): Codex code mode keeps the turn after a denial ESC.
test('B105 native interrupt after its own deny: one ESC on fresh output within 3 s, once per denial', options, async t => {
  const interrupt = (run, id, fields = {}) => {
    const s = json(run);
    publish(run, 'interrupt-request.json', { id, nonce: 'N', pid: s.pid, type: 'interrupt-after-deny', expect_input_epoch: s.input_epoch,
      expect_output_bytes: statSync(join(run.dir, 'output.ansi')).size, expires_at: run.wall + 1000, ...fields });
    return receipt(run, 'interrupt', id);
  };
  const run = await remoteLive(t, binary, 'clock', { remote: false });
  assert.equal((await interrupt(run, 'no-denial')).accepted, false, 'nothing denied yet');
  assert.equal((await deny(run, 'D')).accepted, true);await waitFor('deny ESC', () => input(run).length === 1);
  assert.equal((await interrupt(run, 'same-screen')).accepted, false, 'no output since the denial');
  await output(run);
  for (const [i, fields] of [{ type: 'other' }, { nonce: 'other' }, { expect_input_epoch: 99 }, { expect_output_bytes: 1 }, { key: 'x' }].entries())
    assert.equal((await interrupt(run, `bad${i}`, fields)).accepted, false, JSON.stringify(fields));
  const epoch = json(run).input_epoch, written = await interrupt(run, 'go');
  assert.deepEqual([written.accepted, written.reason], [true, 'interrupt-written']);
  await waitFor('interrupt ESC', () => input(run).length === 2);assert.deepEqual(input(run), Buffer.from([27, 27]));
  clock(run);await waitFor('interrupt moves the key epoch', () => json(run).input_epoch === epoch + 1);
  await output(run);assert.equal((await interrupt(run, 'again')).accepted, false, 'one interrupt per denial');
  assert.deepEqual(input(run), Buffer.from([27, 27]));
  const late = await remoteLive(t, binary, 'clock', { remote: false });
  assert.equal((await deny(late, 'D')).accepted, true);await waitFor('late deny ESC', () => input(late).length === 1);
  clock(late, late.wall + 3100, late.mono + 3100);await output(late);
  assert.equal((await interrupt(late, 'late')).accepted, false, 'more than 3 s after the denial');
  assert.equal(input(late).length, 1);
});
