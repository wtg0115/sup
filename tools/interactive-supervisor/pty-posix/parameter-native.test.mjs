import { testRoot } from './test-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, symlinkSync, renameSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { options, build, source, publish, clock, json, input, bytes, seven, lock, exit, receipt, boundary, waitFor } from './native-harness.mjs';
import { remoteLive, remoteState, request, session, wire } from './remote-harness.mjs';
import { control, policy, proof, metadata } from './schema-fixtures.mjs';
let binary, production, commands, transactions;
test('build final native parameter and lifecycle recorders', options, () => {
  binary = build('completion-probe.c');production = build('main.c');commands = build('command-probe.c');transactions = build('remote-probe.c');
});
function startup(change = x => x, extraArgs = null, setup = () => {}) {
  const dir = mkdtempSync(`${testRoot}/startup-`), run = { dir }, path = join(dir, 'launch.json');
  const launch = change({ executable: process.execPath, args: [join(source, 'native-cli.mjs')], cwd: dir, nonce: 'N', control });
  publish(run, 'launch.json', launch);setup(run);
  const result = spawnSync(production, extraArgs ?? [path], { encoding: 'utf8', timeout: 5000, env: { ...process.env, SUP_PTY_SOCKET: join(dir, 'r.sock') } });
  assert.equal(result.status, 125, result.stderr);assert.equal(existsSync(join(dir, 'native-child-pid.txt')), false);assert.equal(existsSync(join(dir, 'native-input.bin')), false);
  return run;
}
test('T002 missing launch fields and zero or two path arguments never spawn a child', options, () => {
  startup(undefined, []);startup(undefined, ['/missing', '/second']);
  for (const key of ['executable', 'cwd', 'nonce', 'control', 'args']) {
    const run = startup(value => { delete value[key];return value; });assert.equal(existsSync(join(run.dir, 'output.ansi')), false);
  }
});
test('T004 invalid fixed commands delay and key settings fail before spawn', options, () => {
  const cases = [...['exit', '/a1', '/A', '/a b', '/abcdefghijklmnop'].flatMap(text => [{ exit_text: text }, { ps_text: text }]),
    { enter_delay_ms: 49 }, { enter_delay_ms: 1001 }, { enter_key: 10 }, { clear_home: 1 }, { clear_erase: 9 }];
  for (const fields of cases) startup(value => ({ ...value, control: { ...control, ...fields } }));
});
test('T012 actual startup preserves existing capture and order originals and refuses launch symlinks', options, () => {
  for (const name of ['output.ansi', 'output-order.ndjson']) {
    const run = startup(undefined, null, run => publish(run, name, 'ORIGINAL', true));assert.equal(readFileSync(join(run.dir, name), 'utf8'), 'ORIGINAL');
  }
  const dir = mkdtempSync(`${testRoot}/launch-link-`), run = { dir }, target = join(dir, 'original.json');
  publish(run, 'original.json', { executable: process.execPath, args: [join(source, 'native-cli.mjs')], cwd: dir, nonce: 'N', control });
  const before = readFileSync(target), link = join(dir, 'launch.json');symlinkSync(target, link);
  const result = spawnSync(production, [link], { encoding: 'utf8', timeout: 5000 });assert.equal(result.status, 125);assert.deepEqual(readFileSync(target), before);assert.equal(existsSync(join(dir, 'native-child-pid.txt')), false);
});

for (const settings of [
  { exit_text: '/bye', ps_text: '/jobs', enter_delay_ms: 350, clear_erase: 8 },
  { exit_text: '/a', ps_text: '/a', enter_delay_ms: 50, clear_erase: 8 },
  { exit_text: '/abcdefghijklmno', ps_text: '/abcdefghijklmno', enter_delay_ms: 1000, clear_erase: 127 },
]) test(`T003/T005 native fixed byte plans honor delay ${settings.enter_delay_ms} and erase ${settings.clear_erase}`, options, async t => {
  for (const kind of ['exit', 'ps']) {
    const run = await remoteLive(t, commands, 'observe', { remote: false, realClock: true, launch: { control: { ...control, ...settings } } });
    if (kind === 'ps') await lock(run, 'L', Date.now() + 20000);
    const current = request(run, 'configured'), value = { id: 'configured', nonce: 'N', pid: current.pid, expect_input_epoch: 0, expires_at: current.expires_at,
      ...(kind === 'exit' ? { type: 'normal-exit', line_seen_empty: true } : { lock_id: 'L', line_seen_empty: true }) };
    // Initial epoch zero is an empty line; ps additionally requires its lock.
    publish(run, `${kind}-request.json`, value);assert.equal((await receipt(run, kind, 'configured')).accepted, true);
    const text = settings[`${kind}_text`];await waitFor('configured whole command', () => input(run).length === text.length + 1);assert.equal(input(run).toString(), text + '\r');
    const writes = readFileSync(join(run.dir, 'command-writes.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(writes.length, 2);assert.equal(writes[0].count, text.length);assert.equal(writes[1].count, 1);assert.equal(writes[1].text, false);
    assert.ok(writes[1].mono - writes[0].mono >= settings.enter_delay_ms);
  }
  const run = await remoteLive(t, binary, 'clock', { remote: false, launch: { control: { ...control, ...settings } } });await lock(run);
  publish(run, 'clear-request.json', { id: 'erase', nonce: 'N', lock_id: 'L', backspaces: 2 });assert.equal((await receipt(run, 'clear', 'erase')).accepted, true);
  await waitFor('configured erase bytes', () => input(run).length === 3);assert.deepEqual(input(run), Buffer.from([5, settings.clear_erase, settings.clear_erase]));
});

test('T013 request tmp and mismatched state stay inert until the complete atomic rename', options, async t => {
  const run = await remoteLive(t, binary, 'clock', { remote: false });await seven(run);await lock(run);await exit(run);const before = input(run);
  publish(run, 'confirm-state.json', boundary(run, 'old'));publish(run, 'confirm-request.json', boundary(run, 'refused'));
  assert.equal((await receipt(run, 'confirm', 'refused')).accepted, false);
  const value = boundary(run, 'new');publish(run, 'confirm-state.json', value);publish(run, 'request.tmp', value);
  await delay(150);assert.deepEqual(input(run), before);renameSync(join(run.dir, 'request.tmp'), join(run.dir, 'confirm-request.json'));
  assert.equal((await receipt(run, 'confirm', 'new')).accepted, true);await waitFor('one CR after atomic rename', () => input(run).length === before.length + 1);assert.equal(input(run).subarray(before.length).toString(), '\r');
});
test('T003 command delay is anchored after the whole actual text write completes', options, async t => {
  const run = await remoteLive(t, commands, 'before-text-delay', { remote: false, realClock: true, launch: { control: { ...control, enter_delay_ms: 350 } } });
  const q = request(run, 'slow-text');publish(run, 'exit-request.json', { id: q.id, nonce: 'N', pid: q.pid, type: 'normal-exit', expect_input_epoch: 0, expires_at: q.expires_at });
  assert.equal((await receipt(run, 'exit', q.id)).accepted, true);await waitFor('slow actual command', () => input(run).toString() === '/exit\r');
  const writes = readFileSync(join(run.dir, 'command-writes.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
  const elapsed = writes[1].mono - writes[0].mono;console.log('transaction-summary', JSON.stringify({ case: 'after-text-command-delay', elapsed_ms: elapsed }));
  assert.equal(writes.length, 2);assert.ok(elapsed >= 350, `actual text-to-CR delay ${elapsed}`);
});

test('T014 native full runtime metadata accepts valid proof and rejects unknown or mistyped audit values', options, async t => {
  const run = await remoteLive(t, binary);await seven(run);remoteState(run);await waitFor('metadata PC lease', () => json(run)?.pc_input_blocked);
  for (const [id, fields, accepted] of [['full', {}, true], ['extra', { extra: true }, false], ['type', { classification: true }, false]]) {
    const current = request(run, id), window = `W-${id}`, expiry = run.wall + 10000;
    const m = { ...metadata, pid: current.pid, expect_input_epoch: current.expect_input_epoch, expect_output_at: current.expect_output_at, expect_output_bytes: current.expect_output_bytes, window_expires_at: expiry, step_up_done: true };
    publish(run, 'approval-state.json', { ...policy, id: window, pid: current.pid, input_epoch: current.expect_input_epoch, last_output_at: current.expect_output_at, outputBytes: current.expect_output_bytes, expires_at: expiry });
    publish(run, 'phone-decision.json', { ...proof, ...m, window_id: window, decision_id: `V-${id}` });
    const before = input(run);publish(run, 'approve-request.json', { ...current, ...m, type: 'remote-approval', window_id: window, decision_id: `V-${id}`, screen_hash: policy.screen_hash, session_hash: session, choice: 'once', ...fields });
    assert.equal((await receipt(run, 'approve', id)).accepted, accepted);
    if (accepted) { await waitFor('full metadata single y', () => input(run).length === before.length + 1);assert.equal(input(run).subarray(before.length).toString(), 'y');clock(run);await waitFor('metadata epoch advanced', () => json(run)?.input_epoch === 8); }
    else assert.deepEqual(input(run), before);
  }
});

test('T018/T023 native lock bounds and independent inclusive expiry preserve exact manual bytes', options, async t => {
  for (const offset of [-1, 0, 60001, 1, 60000]) {
    const run = await remoteLive(t, binary, 'clock', { remote: false }), stamp = run.mono;
    publish(run, 'lock.json', { id: 'bound', nonce: 'N', until: run.wall + offset });await delay(150);
    run.child.stdin.write('x');await waitFor('boundary x read', () => json(run, 'native-read.json')?.bytes === 1);await delay(30);
    assert.equal(input(run).toString(), offset > 0 && offset <= 60000 ? '' : 'x');
    if (offset > 0 && offset <= 60000) { clock(run, run.wall + offset, stamp + offset);run.child.stdin.write('y');await waitFor('equality releases manual y', () => input(run).toString() === 'y'); }
  }
  for (const which of ['wall', 'mono']) {
    const run = await remoteLive(t, binary, 'clock', { remote: false, launch: { lock_id: 'L', lock_until: 20000 } });
    const deadline = 20000;clock(run, which === 'wall' ? deadline : 10001, which === 'mono' ? deadline : run.mono + 1);
    run.child.stdin.write('x');await waitFor('either clock equality unlocks', () => input(run).toString() === 'x');
  }
});

test('T029 simultaneous PC lease and input lock count PC drops before lock drops', options, async t => {
  const run = await remoteLive(t, binary);await lock(run);remoteState(run);await waitFor('both ownership barriers', () => json(run)?.locked && json(run)?.pc_input_blocked);
  run.child.stdin.write('x\x1b[<0;1;1M');clock(run);await waitFor('PC wins dropped attribution', () => json(run)?.pc_input_dropped.mouse_click === 1);
  assert.equal(json(run).pc_input_dropped.keyboard, 1);assert.deepEqual(json(run).lock_dropped, {});assert.equal(input(run).length, 0);
  publish(run, 'lock.json', { id: 'L', nonce: 'N', release: true });clock(run);await waitFor('input lock released independently', () => !json(run)?.locked && json(run)?.pc_input_blocked);
  run.child.stdin.write('y');clock(run);await waitFor('PC still blocks after lock release', () => json(run)?.pc_input_dropped.keyboard === 2);assert.equal(input(run).length, 0);
  publish(run, 'away.json', { on: false });clock(run);await waitFor('PC released', () => !json(run)?.pc_input_blocked);
  run.child.stdin.write('z');clock(run);await waitFor('fresh manual z', () => input(run).toString() === 'z');assert.equal(json(run).input_epoch, 1);
});

async function readPC(run, value) {
  const count = (json(run, 'native-read.json')?.bytes ?? 0) + Buffer.byteLength(value);
  run.child.stdin.write(value);await waitFor('native PC read observed', () => json(run, 'native-read.json')?.bytes === count);
  return json(run, 'native-read.json');
}
async function feed(run, value, epoch, added = Buffer.byteLength(value)) {
  const before = input(run).length, stamp = await readPC(run, value);clock(run, run.wall + 1, run.mono + 100);
  await waitFor('native classified and forwarded token', () => input(run).length === before + added && json(run)?.input_epoch === epoch && json(run)?.protocol_pending === false);
  return stamp;
}
test('T120 native keyboard shape epoch and first disarm remain stable across later input', options, async t => {
  for (const [text, shape] of [['a', 'char'], ['abc', 'text:3'], ['한', 'char'], ['\b', 'backspace'], ['\x7f', 'backspace'], ['\t', 'tab']]) {
    const run = await remoteLive(t, binary, 'clock', { remote: false });await feed(run, text, 1);
    assert.deepEqual(input(run), Buffer.from(text));assert.equal(json(run).input_kinds.keyboard, 1);assert.equal(json(run).disarm_shape, shape);assert.equal(json(run).disarm_kind, 'keyboard');
    const first = { at: json(run).disarm_at, shape: json(run).disarm_shape };await feed(run, 'z', 2);
    assert.equal(json(run).input_kinds.keyboard, 2);assert.deepEqual({ at: json(run).disarm_at, shape: json(run).disarm_shape }, first);
  }
});
test('T121 native modified Enter cannot authorize exit until another real plain CR', options, async t => {
  const run = await remoteLive(t, binary, 'clock', { remote: false });await feed(run, 'a\r', 2);assert.equal(json(run, 'native-queues.json').plain_enter_epoch, 2);
  await feed(run, '\x1b[13;2u', 3);assert.equal(json(run, 'native-queues.json').plain_enter_epoch, 2);const before = input(run);
  const current = request(run, 'modified');publish(run, 'exit-request.json', { id: 'modified', nonce: 'N', pid: current.pid, type: 'normal-exit', expect_input_epoch: 3, expires_at: current.expires_at });
  assert.equal((await receipt(run, 'exit', 'modified')).accepted, false);assert.deepEqual(input(run), before);
  await feed(run, '\r', 4);assert.equal(json(run, 'native-queues.json').plain_enter_epoch, 4);await exit(run);
  assert.equal(input(run).toString(), 'a\r\x1b[13;2u\r/exit\r');
});
test('T122 native 149ms pending becomes one ESC or unknown token at exactly 150ms', options, async t => {
  for (const [text, kind, shape] of [['\x1b', 'keyboard', 'esc'], ['\x1b[', 'unknown', 'unknown']]) {
    const run = await remoteLive(t, binary, 'clock', { remote: false }), stamp = await readPC(run, text);
    clock(run, run.wall, stamp.mono + 149);await waitFor('149ms still protocol pending', () => json(run)?.protocol_pending);assert.equal(input(run).length, 0);
    const q = request(run, 'pending');publish(run, 'exit-request.json', { id: q.id, nonce: 'N', pid: q.pid, type: 'normal-exit', expect_input_epoch: 0, expires_at: q.expires_at });
    assert.equal((await receipt(run, 'exit', 'pending')).accepted, false);assert.equal(input(run).length, 0);
    clock(run, run.wall, stamp.mono + 150);await waitFor('150ms raw pending token forwarded once', () => input(run).length === Buffer.byteLength(text));assert.deepEqual(input(run), Buffer.from(text));
    clock(run, run.wall, stamp.mono + 250);await waitFor('pending token classified', () => json(run)?.input_epoch === 1);
    assert.equal(json(run).input_kinds[kind], 1);assert.equal(json(run).disarm_shape, shape);assert.equal(json(run).protocol_pending, false);
    publish(run, 'exit-request.json', { ...q, id: 'after', expect_input_epoch: 1, expect_output_at: undefined, expect_output_bytes: undefined, type: 'normal-exit' });
    assert.equal((await receipt(run, 'exit', 'after')).accepted, false);assert.deepEqual(input(run), Buffer.from(text));
  }
});
test('T123/T130 native VT keyboard and conservative Win32 CSI advance epoch without key-up events', options, async t => {
  const run = await remoteLive(t, binary, 'clock', { remote: false }), tokens = ['\x1b[A', '\x1b[1;5A', '\x1b[15~', '\x1bOP', '\x1bx', '\x1b[65;30;97;1;0;1_'];let epoch = 0;
  for (const text of tokens) await feed(run, text, ++epoch);
  assert.equal(input(run).toString(), tokens.join(''));assert.equal(json(run).input_kinds.keyboard, 6);assert.equal(json(run).input_kinds.key_up_or_modifier, 0);assert.equal(json(run).input_kinds.terminal_reply, 0);
});
test('T124–127 native mouse focus and complete reply allowlists preserve epoch and refresh input time', options, async t => {
  const tokens = [
    ...[35, 32, 0, 64, 81, 192].map((code, i) => [`\x1b[<${code};20;30M`, ['mouse_move', 'mouse_move', 'mouse_click', 'mouse_wheel', 'mouse_wheel', 'mouse_click'][i]]),
    [Buffer.from([27, 91, 77, 67, 200, 150]), 'mouse_move'], [Buffer.from([27, 91, 77, 32, 200, 150]), 'mouse_click'],
    ['\x1b[I', 'focus'], ['\x1b[O', 'focus'],
    ...['\x1b[12;40R', '\x1b[?61;6c', '\x1b[0n', '\x1b[?997;1n', '\x1b[?5u', '\x1b[?2026;2$y',
      ...[4, 10, 11, 12].flatMap(code => [`\x1b]${code};${code === 4 ? '1;' : ''}color\x07`, `\x1b]${code};${code === 4 ? '1;' : ''}color\x1b\\`]), '\x1bP>|version\x1b\\'].map(text => [text, 'terminal_reply']),
  ];
  for (const locked of [false, true]) {
    const run = await remoteLive(t, binary, 'clock', { remote: false });if (locked) await lock(run);
    let expected = Buffer.alloc(0);const counts = {};
    for (const [text, kind] of tokens) {
      const drop = locked && kind.startsWith('mouse'), field = drop ? 'lock_dropped' : 'input_kinds', key = `${field}-${kind}`, previousTime = json(run, 'native-queues.json').last_input_mono;
      const stamp = await readPC(run, text);clock(run, run.wall + 1, run.mono + 100);counts[key] = (counts[key] ?? 0) + 1;
      await waitFor('passive native category', () => json(run)?.[field]?.[kind] === counts[key]);
      if (!drop) { expected = Buffer.concat([expected, Buffer.from(text)]);await waitFor('passive raw bytes', () => input(run).length === expected.length);assert.ok(json(run, 'native-queues.json').last_input_mono >= stamp.mono); }
      else assert.equal(json(run, 'native-queues.json').last_input_mono, previousTime);
      assert.deepEqual(input(run), expected);assert.equal(json(run).input_epoch, 0);assert.equal(json(run).disarm_kind, null);
    }
    const old = input(run), stamp = await readPC(run, '\x1b]9;private\x07');clock(run, run.wall + 1, stamp.mono + 100);
    await waitFor('unknown OSC classified', () => (locked ? json(run)?.lock_dropped.unknown : json(run)?.input_kinds.unknown) === 1);
    assert.deepEqual(input(run), locked ? old : Buffer.concat([old, Buffer.from('\x1b]9;private\x07')]));assert.equal(json(run).input_epoch, locked ? 0 : 1);
  }
});
test('T128 native every split boundary waits for completion and forwards the exact original token once', options, async t => {
  const run = await remoteLive(t, binary, 'clock', { remote: false });let epoch = 0, serial = 0, expected = Buffer.alloc(0);
  for (const [text, keyboard] of [['\x1b[12;40R', false], ['\x1b[200~', true], ['\x1b[<0;20;30M', false], ['한', true]]) {
    const token = Buffer.from(text);
    for (let cut = 1; cut < token.length; cut++) {
      const before = input(run);await readPC(run, token.subarray(0, cut));clock(run, run.wall + 1, run.mono + 100);
      await waitFor('split protocol pending', () => json(run)?.protocol_pending);assert.deepEqual(input(run), before);
      if (!serial++) {
        const q = request(run, 'split');publish(run, 'exit-request.json', { id: q.id, nonce: 'N', pid: q.pid, type: 'normal-exit', expect_input_epoch: epoch, expires_at: q.expires_at });
        assert.equal((await receipt(run, 'exit', q.id)).accepted, false);assert.deepEqual(input(run), before);
      }
      if (keyboard) epoch++;await feed(run, token.subarray(cut), epoch, token.length);expected = Buffer.concat([expected, token]);assert.deepEqual(input(run), expected);assert.equal(json(run).protocol_pending, false);
    }
  }
});
test('T129 native unknown overflow and invalid UTF-8 preserve unlocked bytes and drop locked bytes', options, async t => {
  const big = Buffer.alloc(256, 49);big[0] = 27;big[1] = 91;
  for (const locked of [false, true]) {
    const run = await remoteLive(t, binary, 'clock', { remote: false });if (locked) await lock(run);let count = 0, expected = Buffer.alloc(0);
    for (const token of [big, Buffer.from('\x1b[999999999999999999999999999999R'), Buffer.from([255])]) {
      await readPC(run, token);clock(run, run.wall + 1, run.mono + 100);count++;
      await waitFor('unknown native token', () => (locked ? json(run)?.lock_dropped.unknown : json(run)?.input_kinds.unknown) === count);
      if (!locked) expected = Buffer.concat([expected, token]);await waitFor('unknown raw ownership', () => input(run).length === expected.length);assert.deepEqual(input(run), expected);
      assert.equal(json(run).input_epoch, locked ? 0 : count);
    }
    if (!locked) {
      const q = request(run, 'unknown');publish(run, 'exit-request.json', { id: q.id, nonce: 'N', pid: q.pid, type: 'normal-exit', expect_input_epoch: count, expires_at: q.expires_at });
      assert.equal((await receipt(run, 'exit', q.id)).accepted, false);assert.deepEqual(input(run), expected);
    }
  }
});
test('T154 actual child exit and pending file or IPC arrive together without another key or wait', { ...options, skip: process.platform !== 'linux' && 'actual zombie 관측은 Linux fixture; Mac variant는 ⑫' }, async t => {
  for (const channel of ['file', 'ipc']) {
    const run = await remoteLive(t, binary);if (channel === 'file') await lock(run);
    else { remoteState(run);await waitFor('exit collision lease', () => json(run)?.pc_input_blocked); }
    const before = input(run), pid = json(run).pid, q = request(run, 'exit-collision');let connection;
    assert.equal(Number(readFileSync(join(run.dir, 'native-child-pid.txt'), 'utf8')), pid);
    assert.ok(readFileSync(`/proc/${pid}/cmdline`).includes(Buffer.from('native-cli.mjs')));
    assert.equal(run.child.kill('SIGSTOP'), true);
    try {
      if (channel === 'file') publish(run, 'clear-request.json', { id: q.id, nonce: 'N', lock_id: 'L', backspaces: 2 });
      else connection = await wire(run, [JSON.stringify({ ...q, type: 'remote-input', session_hash: session, normal_input: true, text: 'forbidden', submit: false }) + '\n']);
      process.kill(pid, 'SIGTERM');await waitFor('real child zombie while relay stopped', () => {
        try { const state = readFileSync(`/proc/${pid}/stat`, 'utf8');return state.slice(state.lastIndexOf(')') + 2).startsWith('Z '); } catch { return false; }
      });
    } finally { run.child.kill('SIGCONT'); }
    assert.equal((await run.closed).code, 143);if (connection) assert.equal(await connection.closed, '');assert.deepEqual(input(run), before);assert.equal(run.error(), '');
  }
});
test('T154 real child exit after confirmed paste prefix prevents every remaining write syscall', options, async t => {
  const run = await remoteLive(t, transactions, 'wire-child-exit');await seven(run);remoteState(run);await waitFor('prefix exit lease', () => json(run)?.pc_input_blocked);
  const before = input(run), q = request(run, 'prefix-exit'), connection = await wire(run, [JSON.stringify({ ...q, type: 'remote-input', session_hash: session, normal_input: true, text: 'remaining-body', submit: false }) + '\n']);
  const result = JSON.parse(await connection.closed);assert.equal(result.accepted, false);assert.equal(result.input_epoch, 8);assert.equal(result.paste_id, null);assert.ok(run.error().includes('PT_CONTROL_FAULT'));
  assert.equal((await run.closed).code, 143);const calls = readFileSync(join(run.dir, 'native-plan-writes.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(calls.length, 1);assert.equal(calls[0].written, 5);
  const consumed = input(run).subarray(before.length);assert.ok(consumed.length <= 5);assert.deepEqual(consumed, Buffer.from('\x1b[200').subarray(0, consumed.length));
});
