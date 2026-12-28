import { testRoot } from './test-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { constants, mkdirSync, mkdtempSync, openSync, closeSync, writeSync, readFileSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { control } from './schema-fixtures.mjs';
import { options, build, source, publish, clock, json, input, bytes, waitFor, seven } from './native-harness.mjs';
import { remoteLive, remoteState, request, session, wire } from './remote-harness.mjs';
let binary, peer, completion;
test('build final native boundary recorder and real peer credential probe', options, () => {
  binary = build('remote-probe.c');completion = build('completion-probe.c');mkdirSync(testRoot, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(`${testRoot}/peer-build-`);peer = join(dir, 'peer');
  const flags = process.platform === 'darwin' ? ['-D_DARWIN_C_SOURCE'] : ['-D_POSIX_C_SOURCE=200809L', '-D_DEFAULT_SOURCE', '-D_GNU_SOURCE'];
  const result = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', ...flags, ...(process.env.SUP_PTY_SANITIZE === '1' ? ['-fsanitize=address,undefined', '-g'] : []),
    join(source, 'peer-probe.c'), ...(process.platform === 'darwin' ? [] : ['-lutil']), '-o', peer], { encoding: 'utf8', env: { ...process.env, TMPDIR: dir } });
  assert.equal(result.status, 0, result.stderr);
});

async function paste(run, id, text) {
  const connection = await wire(run, [JSON.stringify({ ...request(run, id), type: 'remote-input', session_hash: session, normal_input: true, text, submit: false }) + '\n']);
  return JSON.parse(await connection.closed);
}

test('T138 capture order status and receipt faults freeze remote ownership without killing the CLI', options, async t => {
  for (const kind of ['capture-error', 'order-error', 'status-error', 'receipt-error', 'capture-tamper']) {
    const run = await remoteLive(t, completion, kind);await seven(run);remoteState(run, { expires: run.wall + 2000, online_until: run.wall + 2000 });
    await waitFor('fault fixture PC lease', () => json(run)?.pc_input_blocked);const before = input(run);
    publish(run, 'native-io-fault', '1', true);
    if (kind === 'capture-tamper') {
      const fd = openSync(join(run.dir, 'output.ansi'), 'a');writeSync(fd, Buffer.from('external'));closeSync(fd);
      publish(run, 'native-child.json', { id: ++run.command, length: 1 });
    } else if (kind === 'capture-error' || kind === 'order-error') publish(run, 'native-child.json', { id: ++run.command, length: 1 });
    else if (kind === 'receipt-error') {
      // A live remote session refuses deny; fail only persistence of that refusal.
      publish(run, 'deny-request.json', request(run, 'fault-receipt'));
    }
    clock(run);await waitFor(`CONTROL_FAULT ${kind}`, () => run.error().includes('PT_CONTROL_FAULT'));
    await waitFor('fault closes remote listener', () => !existsSync(run.socket));
    const frozen = readFileSync(join(run.dir, 'status.json'));assert.ok(alive(json(run).pid));
    run.child.stdin.write('x');clock(run);await delay(150);assert.deepEqual(input(run), before);
    publish(run, 'clear-request.json', { id: 'after-fault', nonce: 'N', lock_id: 'L', backspaces: 2 });
    clock(run, run.wall + 2001, run.mono + 2001);run.child.stdin.write('x');
    await waitFor('manual input after frozen lease expires', () => input(run).length === before.length + 1);
    assert.equal(input(run).subarray(before.length).toString(), 'x');assert.deepEqual(readFileSync(join(run.dir, 'status.json')), frozen);
    assert.ok(alive(json(run).pid));
  }
});

test('T110 native privacy T140 echo retention and T143 remote Korean preserve exact UTF-8', options, async t => {
  for (const echo of [false, true]) {
    const run = await remoteLive(t, completion);await seven(run);remoteState(run);await waitFor('privacy lease', () => json(run)?.pc_input_blocked);
    const id = ++run.command;publish(run, 'native-child.json', { id, echo });await waitFor('echo setting acknowledged', () => json(run, 'native-child-ack.json')?.id === id);
    const before = input(run), text = 'REMOTE_PRIVATE_한글 가나다';assert.equal((await paste(run, `echo-${echo}`, text)).accepted, true);
    const expected = Buffer.from('\x1b[200~' + text + '\x1b[201~');await waitFor('exact remote Korean', () => input(run).length === before.length + expected.length);
    assert.deepEqual(input(run).subarray(before.length), expected);
    if (echo) await waitFor('CLI echo captured', () => readFileSync(join(run.dir, 'output.ansi')).includes(Buffer.from(text)));
    else { await delay(100);assert.equal(readFileSync(join(run.dir, 'output.ansi')).includes(Buffer.from(text)), false); }
    assert.equal(run.error().includes(text), false);
    for (const name of readdirSync(run.dir)) {
      const path = join(run.dir, name);if (!statSync(path).isFile() || ['output.ansi', 'native-input.bin'].includes(name)) continue;
      assert.equal(readFileSync(path).includes(Buffer.from(text)), false, `private text leaked into ${name}`);
    }
    publish(run, 'native-child.json', { id: ++run.command, exit: true });assert.equal((await run.closed).code, 23);
    assert.ok(existsSync(join(run.dir, 'output-order.ndjson')));assert.equal(readFileSync(join(run.dir, 'output.ansi')).includes(Buffer.from(text)), echo);
  }
});

test('T139 full bounded output queue continues lease expiry and preserves all eight MiB in order', options, async t => {
  const run = await remoteLive(t, completion);remoteState(run, { expires: run.wall + 10000, online_until: run.wall + 10000 });
  await waitFor('backlog lease', () => json(run)?.pc_input_blocked);const before = bytes(run), beforeOutput = Buffer.byteLength(run.output());run.child.stdout.pause();
  publish(run, 'native-child.json', { id: ++run.command, length: 8 * 1024 * 1024 });
  await waitFor('bounded stdout queue almost full', () => { clock(run);const q = json(run, 'native-queues.json');return q?.queued > q?.capacity - 8192; });
  const queue = json(run, 'native-queues.json');assert.equal(queue.capacity, 1024 * 1024);assert.ok(queue.queued <= queue.capacity);
  const forbidden = paste(run, 'while-output-full', 'must-not-write');await delay(50);clock(run, run.wall + 1501, run.mono + 1501);
  assert.equal((await forbidden).accepted, false);assert.equal(input(run).length, 0);
  run.child.stdin.write('Q');clock(run);await waitFor('backlog still classifies blocked PC', () => json(run)?.pc_input_dropped.keyboard === 1);assert.equal(input(run).length, 0);
  clock(run, run.wall + 10001, run.mono + 10001);await waitFor('lease expires while output full', () => !json(run)?.pc_input_blocked);
  run.child.stdin.write('x');clock(run);await waitFor('manual input classified under backlog', () => json(run)?.input_epoch === 1);
  // The fixture's synchronous 8 MiB write blocks its own JS input callback.
  // The relay must keep processing input and expiry before the consumer resumes.
  assert.ok(bytes(run) < before + 8 * 1024 * 1024);run.child.stdout.resume();
  await waitFor('all eight MiB captured', () => bytes(run) === before + 8 * 1024 * 1024);
  await waitFor('all eight MiB forwarded', () => Buffer.byteLength(run.output()) === beforeOutput + 8 * 1024 * 1024);
  await waitFor('manual input reaches CLI after its blocked write returns', () => input(run).toString() === 'x');
  const captured = readFileSync(join(run.dir, 'output.ansi'));assert.deepEqual(captured.subarray(before), Buffer.alloc(8 * 1024 * 1024, 65));
  assert.deepEqual(Buffer.from(run.output()), captured);
  publish(run, 'native-child.json', { id: ++run.command, exit: true });assert.equal((await run.closed).code, 23);
  assert.equal(bytes(run), before + 8 * 1024 * 1024);assert.ok(existsSync(join(run.dir, 'output-order.ndjson')));
});

test('T142 oversized native terminal rejects all automatic control and still carries manual input', options, async t => {
  const run = await remoteLive(t, completion, 'wide', { initialFault: true });
  assert.ok(run.error().includes('PT_CONTROL_FAULT'));assert.equal(json(run).cols, 1001);assert.equal(existsSync(run.socket), false);
  publish(run, 'deny-request.json', request(run, 'wide-deny'));run.child.stdin.write('x');
  await waitFor('manual x despite oversized terminal', () => input(run).toString() === 'x');await delay(150);assert.equal(input(run).toString(), 'x');
  assert.equal(json(run, 'deny-receipt.json'), null);
});

test('T143 byte-split manual Korean round trips through actual PTY capture and stdout', options, async t => {
  const run = await remoteLive(t, completion), id = ++run.command;
  publish(run, 'native-child.json', { id, echo: true });await waitFor('manual echo enabled', () => json(run, 'native-child-ack.json')?.id === id);
  const before = bytes(run), start = Buffer.byteLength(run.output()), text = Buffer.from('한글 가나다');
  for (const byte of text) { run.child.stdin.write(Buffer.from([byte]));await delay(5); }
  await waitFor('whole manual Korean delivered and echoed', () => input(run).length === text.length && bytes(run) === before + text.length);
  assert.deepEqual(input(run), text);assert.deepEqual(readFileSync(join(run.dir, 'output.ansi')).subarray(before), text);
  assert.deepEqual(Buffer.from(run.output()).subarray(start), text);
});
test('T109/T115 real socket peer UID mismatch and credential lookup failure refuse access', options, () => {
  const result = spawnSync(peer, [], { encoding: 'utf8', timeout: 5000 });assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout.includes('other UID and lookup failure refused'));
});
function alive(pid) { try { process.kill(pid, 0);return true; } catch { return false; } }
test('T114 actual manager death releases PC lease and preserves independent input lock', options, async t => {
  for (const locked of [false, true]) {
    const dir = mkdtempSync(`${testRoot}/manager-death-`), fifo = join(dir, 'pc.fifo');
    const made = spawnSync('mkfifo', ['-m', '600', fifo], { encoding: 'utf8' });assert.equal(made.status, 0, made.stderr);
    const pc = openSync(fifo, constants.O_RDWR | constants.O_NONBLOCK), out = openSync(join(dir, 'relay-stdout.bin'), 'wx', 0o600), err = openSync(join(dir, 'relay-stderr.txt'), 'wx', 0o600);
    const manager = spawn(process.execPath, [join(source, 'manager-fixture.mjs'), binary, dir], { stdio: ['ignore', 'pipe', 'pipe', pc, out, err] });
    const managerClosed = new Promise(resolve => manager.once('close', resolve));let message = '', managerError = '';
    manager.stdout.on('data', data => { message += data.toString(); });manager.stderr.on('data', data => { managerError += data.toString(); });
    const run = { dir, wall: 10000, mono: 10000, command: 0 }, socket = join(dir, 'r.sock');let relay = 0;
    t.after(async () => {
      publish(run, 'native-child.json', { id: ++run.command, exit: true });
      if (relay && json(run)?.alive) {
        try {
          await waitFor('owned relay orderly exit', () => json(run)?.alive === false);
        } catch {
          let owned = false;try { owned = readFileSync(`/proc/${relay}/cmdline`).includes(Buffer.from(binary)); } catch {}
          if (owned) process.kill(relay, 'SIGTERM');
        }
      }
      if (manager.exitCode === null && manager.signalCode === null) manager.kill('SIGTERM');await managerClosed;
      closeSync(pc);closeSync(out);closeSync(err);
    });
    publish(run, 'away.json', { on: true });publish(run, 'remote.json', { valid: true, online: false, hash: 'b'.repeat(64), expires: 30000, online_until: null });
    publish(run, 'launch.json', { executable: process.execPath, args: [join(source, 'native-cli.mjs')], cwd: dir, nonce: 'N', control,
      remote_control: { pipe: 'fixture', state_file: join(dir, 'remote.json'), away_file: join(dir, 'away.json'), manager_pid: manager.pid, approval_profile: null, approval_verified: false },
      ...(locked ? { lock_id: 'L', lock_until: 11000 } : {}) });
    // This environment belongs only to the fixture manager and its child.
    // manager-fixture uses the launch directory's private r.sock.
    publish(run, 'manager-go', '1', true);await waitFor('actual manager reports relay pid', () => message.includes('\n'));
    relay = JSON.parse(message.trim()).relay_pid;
    await waitFor(`manager relay alive ${managerError}`, () => json(run)?.alive && json(run)?.pc_input_blocked);
    assert.ok(existsSync(socket));assert.ok(alive(json(run).pid));
    manager.kill('SIGTERM');await managerClosed;clock(run);
    await waitFor('real parent death releases PC and closes socket', () => !json(run)?.pc_input_blocked && !existsSync(socket));
    assert.ok(alive(json(run).pid));writeSync(pc, Buffer.from('x'));clock(run);
    if (locked) {
      await waitFor('input lock still active after actual owner death', () => json(run)?.lock_dropped.keyboard === 1);assert.equal(input(run).length, 0);
      clock(run, 11001, 12001);writeSync(pc, Buffer.from('x'));
    }
    await waitFor('manual x reaches CLI after real owner death', () => input(run).length === 1);assert.equal(input(run).toString(), 'x');
    publish(run, 'native-child.json', { id: ++run.command, exit: true });await waitFor('orphan relay exits normally', () => json(run)?.alive === false);
    assert.equal(json(run).exit_code, 23);
  }
});
