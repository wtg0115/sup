import { testRoot } from './test-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, symlinkSync, existsSync, readdirSync, chmodSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { control } from './schema-fixtures.mjs';
import { nativeSources, relayFiles } from './native-harness.mjs';

const source = fileURLToPath(new URL('.', import.meta.url));
let exe, builtExe, outerDriver;
test('build stage-two native relay', { skip: process.platform === 'win32' && 'native relay는 WSL에서 빌드', timeout: 10000 }, () => {
  mkdirSync(testRoot, { recursive: true, mode: 0o700 });
  const result = spawnSync('sh', [join(source, 'build.sh')], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  builtExe = result.stdout.trim();exe = builtExe;assert.ok(exe.startsWith(`${testRoot}/`));
  if (process.env.SUP_PTY_SANITIZE === '1') {
    const dir = mkdtempSync(`${testRoot}/relay-sanitize-`);exe = join(dir, 'relay');
    const flags = process.platform === 'darwin' ? ['-D_DARWIN_C_SOURCE'] : ['-D_POSIX_C_SOURCE=200809L', '-D_DEFAULT_SOURCE', '-D_GNU_SOURCE'];
    const sanitized = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', ...flags, '-fsanitize=address,undefined', '-g', ...['main.c', ...nativeSources].map(name => join(source, name)), ...(process.platform === 'darwin' ? [] : ['-lutil']), '-o', exe], { encoding: 'utf8', env: { ...process.env, TMPDIR: dir } });
    assert.equal(sanitized.status, 0, sanitized.stderr);
  }
});
test('T157/T159 build from spaced Korean path reuses the same inode', { skip: process.platform === 'win32' && 'POSIX build는 WSL에서 실행', timeout: 10000 }, () => {
  const before = statSync(builtExe);
  const cwd = mkdtempSync(`${testRoot}/공백 build-`), alias = join(cwd, '소스 경로');symlinkSync(source, alias, 'dir');
  const result = spawnSync('sh', [join(alias, 'build.sh')], { encoding: 'utf8', cwd });
  assert.equal(result.status, 0, result.stderr);assert.equal(result.stdout.trim(), builtExe);
  const after = statSync(builtExe);assert.equal(after.ino, before.ino);assert.equal(after.mtimeMs, before.mtimeMs);
});
function launch(mode) {
  const dir = mkdtempSync(`${testRoot}/run-`);
  const launch = { executable: process.execPath, args: [join(source, 'fake-cli.mjs'), mode, '공백 있는 인자', 'quote"inside', 'trailing\\', '', '한글'], cwd: dir, nonce: 'N', control };
  writeFileSync(join(dir, 'launch.json'), JSON.stringify(launch), { mode: 0o600 });
  const run = spawnSync(exe, [join(dir, 'launch.json')], { encoding: 'utf8', timeout: 8000 });
  return { dir, run, status: JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')) };
}
test('T001 native relay preserves argv cwd TTY and child pid without keys', { skip: process.platform === 'win32' && 'native relay는 WSL에서 실행', timeout: 10000 }, () => {
  const { dir, run, status } = launch('identity');assert.equal(run.status, 23, run.stderr);
  const child = JSON.parse(run.stdout.trim());
  assert.deepEqual(child.argv, ['공백 있는 인자', 'quote"inside', 'trailing\\', '', '한글']);
  assert.deepEqual(child.tty, [true, true, true]);assert.equal(child.cwd, dir);assert.equal(status.pid, child.pid);
  assert.deepEqual(child.received, []);
  assert.equal(status.alive, false);assert.equal(status.exit_code, 23);
  for (const key of ['cols', 'rows', 'protocol_pending', 'last_output_at', 'last_big_output_at', 'lock_until']) assert.equal(key in status, false, key);
  assert.equal(readFileSync(join(dir, 'output.ansi'), 'utf8'), run.stdout);
  const order = readFileSync(join(dir, 'output-order.ndjson'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(order.at(-1).end, Buffer.byteLength(run.stdout));
  assert.ok(order.every(chunk => chunk.cols === 120 && chunk.rows === 32));
});
test('T146/T151 native relay drains tail after stdin EOF without killing child', { skip: process.platform === 'win32' && 'native relay는 WSL에서 실행', timeout: 10000 }, () => {
  const { run } = launch('tail');assert.equal(run.status, 23, run.stderr);assert.equal(run.stdout, 'a'.repeat(4096));
});
test('T132/T152 independent raw output and actual TTY cleanup variants', { skip: process.platform === 'win32' && 'actual relay TTY는 WSL에서 실행', timeout: 10000 }, () => {
  const buildDir = mkdtempSync(`${testRoot}/outer-`), driver = join(buildDir, 'tty-driver');
  const flags = process.platform === 'darwin' ? ['-D_DARWIN_C_SOURCE'] : ['-D_POSIX_C_SOURCE=200809L', '-D_DEFAULT_SOURCE', '-D_GNU_SOURCE'];
  const build = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', ...flags, ...['platform.c', 'files.c', 'json.c', 'output.c', 'tty-driver.c'].map(name => join(source, name)), ...(process.platform === 'darwin' ? [] : ['-lutil']), '-o', driver], { encoding: 'utf8', env: { ...process.env, TMPDIR: buildDir } });
  assert.equal(build.status, 0, build.stderr);
  outerDriver = driver;
  const prefix = '\x1b[?2026l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[?2004l\x1b[?9001l';
  const suffix = '\x1b[?1l\x1b>\x1b[0m\x1b[?25h';
  for (const mode of ['kitty-set', 'kitty-none', 'all-modes']) {
    const dir = mkdtempSync(`${testRoot}/kitty-native-`), path = join(dir, 'launch.json');
    writeFileSync(path, JSON.stringify({ executable: process.execPath, args: [join(source, 'fake-cli.mjs'), mode], cwd: dir, nonce: 'N', control }), { mode: 0o600 });
    const run = spawnSync(driver, ['--outer-relay', exe, path], { encoding: 'utf8', timeout: 8000 });
    assert.equal(run.status, 0, run.stderr);
    const original = mode === 'all-modes' ? '\x1b[?2026h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h\x1b[?1015h\x1b[?1004h\x1b[?2004h\x1b[?9001h\x1b[>1u\x1b[?47h\x1b[?1047h\x1b[?1049h\x1b[=1u\x1b[>2u' : mode === 'kitty-set' ? '\x1b[=1u' : 'plain';
    const cleanup = mode === 'all-modes' ? prefix + '\x1b[<1u\x1b[=0u' + suffix + '\x1b[?1049l\x1b[?1047l\x1b[?47l\x1b[<1u\x1b[=0u\x1b[0m\x1b[?25h' : prefix + (mode === 'kitty-set' ? '\x1b[=0u' : '') + suffix;
    assert.equal(run.stdout, original + cleanup);
    assert.equal(readFileSync(join(dir, 'output.ansi'), 'utf8'), original);
    assert.equal(JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')).exit_code, 23);
  }
  const binaryDir = mkdtempSync(`${testRoot}/binary-`), binaryPath = join(binaryDir, 'launch.json');
  writeFileSync(binaryPath, JSON.stringify({ executable: process.execPath, args: [join(source, 'fake-cli.mjs'), 'binary-tail', driver], cwd: binaryDir, nonce: 'N', control }), { mode: 0o600 });
  const binary = spawnSync(exe, [binaryPath], { timeout: 8000 });assert.equal(binary.status, 23, binary.stderr.toString());
  const pattern = Buffer.from([0, 255, 237, 149, 156, 27, 91, 51, 49, 109, 10]);
  const expected = Buffer.concat([pattern, Buffer.alloc(8192, 65), pattern]);
  assert.deepEqual(binary.stdout, expected);assert.deepEqual(readFileSync(join(binaryDir, 'output.ansi')), expected);
  const binaryOrder = readFileSync(join(binaryDir, 'output-order.ndjson'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.ok(binaryOrder.length >= 2);assert.equal(binaryOrder.at(-1).end, expected.length);
});
test('T142 outer dimensions 20x5 and 1001 columns stay truthful', { skip: process.platform === 'win32' && 'POSIX size는 WSL에서 실행', timeout: 10000 }, () => {
  for (const [cols, rows] of [[20, 5], [1001, 24]]) {
    const dir = mkdtempSync(`${testRoot}/size-`), path = join(dir, 'launch.json');
    writeFileSync(path, JSON.stringify({ executable: process.execPath, args: [join(source, 'fake-cli.mjs'), 'dimensions'], cwd: dir, nonce: 'N', control }), { mode: 0o600 });
    const run = spawnSync(outerDriver, ['--outer-relay-size', exe, path, String(cols), String(rows)], { encoding: 'utf8', timeout: 8000 });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'output.ansi'), 'utf8')), { cols, rows });
    const order = readFileSync(join(dir, 'output-order.ndjson'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(order.every(chunk => chunk.cols === cols && chunk.rows === rows));
    if (cols > 1000) assert.ok(run.stdout.includes('PT_CONTROL_FAULT'));
  }
});
async function live(mode, config = {}, binary = exe, prefix = []) {
  const dir = mkdtempSync(`${testRoot}/live-`), path = join(dir, 'launch.json');
  writeFileSync(path, JSON.stringify({ executable: process.execPath, args: [join(source, 'fake-cli.mjs'), mode], cwd: dir, nonce: 'N', control, ...config }), { mode: 0o600 });
  const child = spawn(binary, [...prefix, path], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';child.stdout.on('data', bytes => { stdout += bytes.toString(); });child.stderr.on('data', bytes => { stderr += bytes.toString(); });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  for (let i = 0; !stdout.includes('READY') && i < 100; i++) await delay(20);
  assert.ok(stdout.includes('READY'), stderr);
  return { dir, child, closed, output: () => stdout, error: () => stderr };
}
async function waitFor(description, predicate) {
  for (let i = 0; i < 150; i++) { if (predicate()) return;await delay(10); }
  assert.fail(description);
}
const statusOf = run => JSON.parse(readFileSync(join(run.dir, 'status.json'), 'utf8'));
const orderOf = dir => readFileSync(join(dir, 'output-order.ndjson'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
async function outputChunk(run, id, length) {
  await waitFor('initial output status', () => statusOf(run).last_output_at > 0);
  const previousOutput = statusOf(run).last_output_at;
  const before = statSync(join(run.dir, 'output.ansi')).size;
  writeFileSync(join(run.dir, 'probe-command.tmp'), JSON.stringify({ id, length }));
  renameSync(join(run.dir, 'probe-command.tmp'), join(run.dir, 'probe-command.json'));
  await waitFor(`capture ${id}`, () => statSync(join(run.dir, 'output.ansi')).size === before + length);
  await waitFor(`status ${id}`, () => statusOf(run).last_output_at > previousOutput);
  assert.equal(orderOf(run.dir).at(-1).end - before, length, 'one native read of requested size');
}
const kinds = { keyboard: 0, key_up_or_modifier: 0, mouse_move: 0, mouse_click: 0, mouse_wheel: 0, focus: 0, terminal_reply: 0, unknown: 0, remote: 0 };
const discarded = { key_down: 0, key_up: 0, mouse: 0, focus: 0, other: 0 };
test('T136 running status exact fields and periodic heartbeat', { skip: process.platform === 'win32' && 'native status는 WSL에서 실행', timeout: 10000 }, async () => {
  const run = await live('record');
  try {
    const first = JSON.parse(readFileSync(join(run.dir, 'status.json'), 'utf8'));
    assert.deepEqual({ ...first, pid: 1, heartbeat_at: 'time', last_output_at: 0 }, {
      alive: true, pid: 1, heartbeat_at: 'time', cols: 120, rows: 32, input_epoch: 0, input_kinds: kinds,
      pc_input_blocked: false, pc_input_dropped: {}, disarm_kind: null, disarm_at: 0, disarm_shape: null,
      discarded_at_start: discarded, protocol_pending: false, last_output_at: 0, last_big_output_at: 0,
      last_key_at: 0, last_enter_at: 0, exit_requested: false, locked: false, lock_id: null, locked_at: 0, lock_end: null, lock_dropped: {}, lock_until: 0,
    });
    assert.ok(Number.isInteger(first.pid) && first.pid > 0);assert.ok(Number.isSafeInteger(first.last_output_at));
    assert.match(first.heartbeat_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
    await delay(220);const second = JSON.parse(readFileSync(join(run.dir, 'status.json'), 'utf8'));
    assert.ok(Date.parse(second.heartbeat_at) - Date.parse(first.heartbeat_at) >= 100);
  } finally { run.child.stdin.end(Buffer.from([4]));await run.closed; }
});
test('T137 final exit23 status preserves nonzero input metadata and exact fields', { skip: process.platform === 'win32' && 'native status는 WSL에서 실행', timeout: 10000 }, async () => {
  const run = await live('record23'), first = JSON.parse(readFileSync(join(run.dir, 'status.json'), 'utf8'));
  run.child.stdin.write('a');run.child.stdin.end();assert.deepEqual(await run.closed, { code: 23, signal: null });
  const final = JSON.parse(readFileSync(join(run.dir, 'status.json'), 'utf8'));
  assert.deepEqual(JSON.parse(readFileSync(join(run.dir, 'input-received.json'), 'utf8')), [97]);
  assert.ok(final.last_key_at > 0 && final.disarm_at === final.last_key_at);assert.ok(Number.isFinite(Date.parse(final.heartbeat_at)));
  assert.deepEqual({ ...final, heartbeat_at: 'time', last_key_at: 1, disarm_at: 1 }, {
    alive: false, pid: first.pid, heartbeat_at: 'time', input_epoch: 1, input_kinds: { ...kinds, keyboard: 1 },
    pc_input_blocked: false, pc_input_dropped: {}, disarm_kind: 'keyboard', disarm_at: 1, disarm_shape: 'char',
    discarded_at_start: discarded, last_key_at: 1, last_enter_at: 0, exit_requested: false, locked: false,
    lock_id: null, locked_at: 0, lock_end: null, lock_dropped: {}, exit_code: 23,
  });
});
test('T143/T148 manual UTF-8 splits and raw Ctrl+C preserve bytes', { skip: process.platform === 'win32' && 'native input은 WSL에서 실행', timeout: 10000 }, async () => {
  const run = await live('record'), text = Buffer.from('한');
  for (const byte of text) { run.child.stdin.write(Buffer.from([byte]));await delay(20); }
  for (let i = 0; !run.output().includes('한') && i < 50; i++) await delay(20);
  assert.ok(run.output().includes('한'));
  run.child.stdin.write(Buffer.from([3]));
  for (let i = 0; !run.output().includes('\x03') && i < 50; i++) await delay(20);
  run.child.stdin.write(Buffer.from([4]));run.child.stdin.end();
  assert.deepEqual(await run.closed, { code: 0, signal: null });
  assert.equal(run.output().replace(/^READY\r?\n/, ''), '한\x03\x04');
  assert.deepEqual(JSON.parse(readFileSync(join(run.dir, 'input-received.json'), 'utf8')), Array.from(Buffer.concat([text, Buffer.from([3, 4])])));
  const dir = mkdtempSync(`${testRoot}/isig-`), path = join(dir, 'launch.json');
  writeFileSync(path, JSON.stringify({ executable: process.execPath, args: [join(source, 'fake-cli.mjs'), 'isig-wait'], cwd: dir, nonce: 'N', control }), { mode: 0o600 });
  const isig = spawnSync(outerDriver, ['--outer-ctrl-c', exe, path], { encoding: 'utf8', timeout: 8000 });
  assert.equal(isig.status, 0, isig.stderr);assert.ok(isig.stdout.includes('SIGINT:1'));
  const final = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));assert.equal(final.exit_code, 130);assert.equal(final.input_epoch, 1);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'received.json'), 'utf8')), []);
});
test('T149 parent signals drain child tail and return 128+signal', { skip: process.platform === 'win32' && 'POSIX signal은 WSL에서 실행', timeout: 10000 }, async () => {
  for (const [signal, number] of [['SIGTERM', 15], ['SIGHUP', 1], ['SIGINT', 2]]) {
    const run = await live('signal-tail');run.child.kill(signal);
    assert.deepEqual(await run.closed, { code: 128 + number, signal: null });
    assert.equal(run.output().replace(/^READY\r?\n/, ''), `${signal}:1`);
    assert.equal(readFileSync(join(run.dir, 'output.ansi'), 'utf8'), run.output());
  }
});
test('T151 stdin EOF waits for output 500ms later', { skip: process.platform === 'win32' && 'POSIX EOF는 WSL에서 실행', timeout: 10000 }, () => {
  const { run, dir } = launch('delayed-tail');assert.equal(run.status, 23, run.stderr);assert.equal(run.stdout, 'LATE');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'eof-input.json'), 'utf8')), []);
});
test('T138/T153 observation faults preserve manual stream and cleanup', { skip: process.platform === 'win32' && 'POSIX I/O fault는 WSL에서 실행', timeout: 10000 }, async () => {
  const run = await live('broken-output');run.child.stdout.destroy();
  assert.deepEqual(await run.closed, { code: 23, signal: null });
  assert.ok(run.error().includes('PT_CONTROL_FAULT'));
  assert.ok(readFileSync(join(run.dir, 'output.ansi'), 'utf8').endsWith('TAIL'));
  const statusFault = await live('record');
  try {
    chmodSync(statusFault.dir, 0o500);
    for (let i = 0; !statusFault.error().includes('PT_CONTROL_FAULT') && i < 50; i++) await delay(20);
    assert.ok(statusFault.error().includes('PT_CONTROL_FAULT'));
    const frozen = readFileSync(join(statusFault.dir, 'status.json'), 'utf8');await delay(150);
    assert.equal(readFileSync(join(statusFault.dir, 'status.json'), 'utf8'), frozen);
    statusFault.child.stdin.write('x');
    for (let i = 0; !statusFault.output().includes('x') && i < 50; i++) await delay(20);
    assert.ok(statusFault.output().includes('x'));
    statusFault.child.stdin.end(Buffer.from([4]));assert.deepEqual(await statusFault.closed, { code: 0, signal: null });
    assert.equal((statusFault.error().match(/PT_CONTROL_FAULT/g) || []).length, 1);
  } finally { chmodSync(statusFault.dir, 0o700);statusFault.child.stdin.end(Buffer.from([4]));await statusFault.closed; }
});
test('T153 stdout pipe receives no terminal reset', { skip: process.platform === 'win32' && 'POSIX pipe는 WSL에서 실행', timeout: 10000 }, () => {
  for (const mode of ['kitty-set', 'kitty-none']) {
    const { dir, run } = launch(mode);assert.equal(run.status, 23, run.stderr);
    assert.equal(run.stdout, mode === 'kitty-set' ? '\x1b[=1u' : 'plain');
    assert.equal(readFileSync(join(dir, 'output.ansi'), 'utf8'), run.stdout);
  }
});
test('T139/T140 slow stdout keeps bounded backpressure and all 8MiB bytes', { skip: process.platform === 'win32' && 'POSIX backpressure는 WSL에서 실행', timeout: 10000 }, async () => {
  const dir = mkdtempSync(`${testRoot}/slow-`), path = join(dir, 'launch.json');
  writeFileSync(path, JSON.stringify({ executable: process.execPath, args: [join(source, 'fake-cli.mjs'), 'large-tail'], cwd: dir, nonce: 'N', control }), { mode: 0o600 });
  const child = spawn(exe, [path], { stdio: ['pipe', 'pipe', 'pipe'] });child.stdin.end();child.stdout.pause();
  const chunks = [];let error = '';child.stdout.on('data', chunk => chunks.push(chunk));child.stderr.on('data', bytes => { error += bytes; });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  const statusPath = join(dir, 'status.json');
  for (let i = 0; !existsSync(statusPath) && i < 100; i++) await delay(20);
  assert.ok(existsSync(statusPath));await delay(300);
  const during = JSON.parse(readFileSync(statusPath, 'utf8'));assert.equal(during.alive, true);
  assert.ok(Date.now() - Date.parse(during.heartbeat_at) < 1000);
  const partial = statSync(join(dir, 'output.ansi')).size;assert.ok(partial > 0 && partial < 8 * 1024 * 1024);
  child.stdout.resume();assert.deepEqual(await closed, { code: 23, signal: null });assert.equal(error, '');
  const received = Buffer.concat(chunks);assert.equal(received.length, 8 * 1024 * 1024);assert.ok(received.every(byte => byte === 97));
  assert.deepEqual(readFileSync(join(dir, 'output.ansi')), received);
  const order = readFileSync(join(dir, 'output-order.ndjson'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.equal(order.at(-1).end, received.length);
});
test('T147 descendant-held slave stops drain within two seconds', { skip: process.platform === 'win32' && 'POSIX slave 수명은 WSL에서 실행', timeout: 15000 }, () => {
  const start = performance.now(), { run, dir } = launch('hold-tail'), elapsed = performance.now() - start;
  assert.equal(run.status, 23, run.stderr);assert.equal(run.stdout, 'a'.repeat(4096));
  const holder = JSON.parse(readFileSync(join(dir, 'holder.json'), 'utf8'));assert.equal(holder.tty, true);
  assert.doesNotThrow(() => process.kill(holder.pid, 0));
  // Linux can report EIO/EOF after the session leader exits even while a
  // descendant holds the slave. The contract is an upper bound, not a delay.
  assert.ok(elapsed < 3500, `drain elapsed ${elapsed}`);
});
test('T159 unsupported OS, missing cc and compiler failure preserve existing binary', { skip: process.platform !== 'linux' && 'Linux build failure fixture이며 Mac variant는 ⑫', timeout: 10000 }, () => {
  const before = statSync(builtExe), oldBytes = readFileSync(builtExe), script = join(source, 'build.sh');
  const unsupported = mkdtempSync(`${testRoot}/unsupported-`);symlinkSync(outerDriver, join(unsupported, 'uname'));
  let run = spawnSync('/bin/sh', [script], { encoding: 'utf8', env: { ...process.env, PATH: `${unsupported}:/usr/bin:/bin`, PTY_TEST_OS: 'Unsupported' } });
  assert.notEqual(run.status, 0);assert.ok(run.stderr.includes('unsupported OS'));
  const absent = mkdtempSync(`${testRoot}/no-cc-`);symlinkSync(outerDriver, join(absent, 'uname'));symlinkSync('/usr/bin/dirname', join(absent, 'dirname'));
  run = spawnSync('/bin/sh', [script], { encoding: 'utf8', env: { ...process.env, PATH: absent, PTY_TEST_OS: 'Linux' } });
  assert.notEqual(run.status, 0);assert.ok(run.stderr.includes('cc 필요'));
  const failed = mkdtempSync(`${testRoot}/failed-cc-`);symlinkSync(outerDriver, join(failed, 'cc'));
  const scratch = () => readdirSync(testRoot).filter(name => name.startsWith('build-') || name.endsWith('.lock')).sort();
  const oldScratch = scratch();
  run = spawnSync('/bin/sh', [script], { encoding: 'utf8', env: { ...process.env, PATH: `${failed}:/usr/bin:/bin` } });
  assert.equal(run.status, 42, run.stderr);assert.deepEqual(scratch(), oldScratch);
  assert.deepEqual(readFileSync(builtExe), oldBytes);assert.equal(statSync(builtExe).ino, before.ino);
});
test('T141/T150 independent resize and stop/resume preserve terminal modes', { skip: process.platform === 'win32' && 'POSIX job control은 WSL에서 실행', timeout: 10000 }, () => {
  const dir = mkdtempSync(`${testRoot}/job-`), path = join(dir, 'launch.json');
  writeFileSync(path, JSON.stringify({ executable: process.execPath, args: [join(source, 'fake-cli.mjs'), 'stop-modes'], cwd: dir, nonce: 'N', control }), { mode: 0o600 });
  const run = spawnSync(outerDriver, ['--outer-job', exe, path], { encoding: 'utf8', timeout: 8000 });
  assert.equal(run.status, 0, run.stderr);assert.ok(run.stdout.includes('CONT:1:100x40'));
  assert.equal((run.stdout.match(/\x1b\[<1u/g) || []).length, 1);
  assert.equal((run.stdout.match(/\x1b\[=0u/g) || []).length, 1);
  assert.equal((run.stdout.match(/\x1b\[\?2026l/g) || []).length, 2);
  const capture = readFileSync(join(dir, 'output.ansi'), 'utf8');assert.ok(!capture.includes('\x1b[<1u') && !capture.includes('\x1b[=0u'));
  const resizedDir = mkdtempSync(`${testRoot}/resize-`), resizedPath = join(resizedDir, 'launch.json');
  writeFileSync(resizedPath, JSON.stringify({ executable: process.execPath, args: [join(source, 'fake-cli.mjs'), 'resize-once'], cwd: resizedDir, nonce: 'N', control }), { mode: 0o600 });
  const resized = spawnSync(outerDriver, ['--outer-resize', exe, resizedPath], { encoding: 'utf8', timeout: 8000 });
  assert.equal(resized.status, 0, resized.stderr);
  assert.ok(resized.stdout.includes('RESIZE:1:100x40'));
  const order = readFileSync(join(resizedDir, 'output-order.ndjson'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(JSON.parse(readFileSync(join(resizedDir, 'resize-input.json'), 'utf8')), []);
  assert.ok(order.some(chunk => chunk.cols === 80 && chunk.rows === 24));
  assert.deepEqual({ cols: order.at(-1).cols, rows: order.at(-1).rows }, { cols: 100, rows: 40 });
});
test('T131 queued TTY input is counted and discarded before relay starts', { skip: process.platform === 'win32' && 'POSIX TTY queue는 WSL에서 실행', timeout: 10000 }, () => {
  for (const [queued, field, count] of [[Buffer.from('abc'), 'key_down', 3], [Buffer.from('\x1b[<0;1;1M'), 'mouse', 1], [Buffer.from('\x1b[I'), 'focus', 1], [Buffer.from('\x1b['), 'other', 1], [Buffer.from([255]), 'other', 1]]) {
    const dir = mkdtempSync(`${testRoot}/queued-`), path = join(dir, 'launch.json');
    writeFileSync(path, JSON.stringify({ executable: process.execPath, args: [join(source, 'fake-cli.mjs'), 'once-record'], cwd: dir, nonce: 'N', control }), { mode: 0o600 });
    const run = spawnSync(outerDriver, ['--outer-queued', exe, path, queued.toString('hex')], { encoding: 'utf8', timeout: 8000 });
    assert.equal(run.status, 0, run.stderr);
    const final = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));
    assert.deepEqual(final.discarded_at_start, { ...discarded, [field]: count });assert.equal(final.input_epoch, 1);
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'received.json'), 'utf8')), [120]);
    assert.equal(readFileSync(join(dir, 'output.ansi'), 'utf8').replace(/^READY\r?\n/, ''), 'x');
  }
});

test('T133 native order retains epochs 7 and 8 across manual input without status polling', { skip: process.platform === 'win32' && 'native epoch는 WSL에서 실행', timeout: 10000 }, async () => {
  const run = await live('record');
  try {
    for (let epoch = 1; epoch <= 8; epoch++) {
      const key = String(epoch);run.child.stdin.write(key);
      await waitFor(`echo ${epoch}`, () => run.output().endsWith(key));
      const order = orderOf(run.dir), previous = order.at(-2).end, chunk = order.at(-1);
      assert.deepEqual(chunk, { end: previous + 1, epoch, rows: 32, cols: 120 });
    }
    const capture = readFileSync(join(run.dir, 'output.ansi'));
    const order = orderOf(run.dir);
    for (const epoch of [7, 8]) {
      const offset = capture.indexOf(String(epoch));
      const chunk = order.find(entry => entry.end > offset);
      assert.equal(chunk.epoch, epoch);assert.equal(chunk.rows, 32);assert.equal(chunk.cols, 120);
    }
    assert.ok(order.every((entry, i) => entry.end > (order[i - 1]?.end || 0)));
  } finally { run.child.stdin.end(Buffer.from([4]));await run.closed; }
});

test('T134 native 255 and separated 128 reads stay small; 256 after silence is big', { skip: process.platform === 'win32' && 'native output timing은 WSL에서 실행', timeout: 10000 }, async () => {
  for (const lengths of [[255], [128, 128], [256]]) {
    const run = await live('output-probe');
    try {
      await delay(1100);
      for (const [index, length] of lengths.entries()) {
        await outputChunk(run, index + 1, length);
        const status = statusOf(run);assert.equal(status.last_big_output_at, length === 256 ? status.last_output_at : 0);
        assert.equal(status.input_epoch, 0);
      }
    } finally { run.child.stdin.end(Buffer.from([4]));await run.closed; }
  }
});

test('T135 native resize restarts silence before a 256-byte output read', { skip: process.platform === 'win32' && 'native resize timing은 WSL에서 실행', timeout: 10000 }, () => {
  const dir = mkdtempSync(`${testRoot}/resize-timing-`), path = join(dir, 'launch.json');
  writeFileSync(path, JSON.stringify({ executable: process.execPath, args: [join(source, 'fake-cli.mjs'), 'resize-timing'], cwd: dir, nonce: 'N', control }), { mode: 0o600 });
  const run = spawnSync(outerDriver, ['--outer-resize', exe, path], { encoding: 'utf8', timeout: 8000 });
  assert.equal(run.status, 0, run.stderr);
  const status = JSON.parse(readFileSync(join(dir, 'resize-status.json'), 'utf8'));
  assert.equal(status.alive, true);assert.equal(status.cols, 100);assert.equal(status.rows, 40);
  assert.ok(status.last_output_at > 0);assert.equal(status.last_big_output_at, 0);
  assert.equal(status.input_epoch, 0);assert.deepEqual(status.input_kinds, kinds);
  assert.equal(status.last_key_at, 0);assert.equal(status.last_enter_at, 0);
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'resize-input.json'), 'utf8')), []);
  const capture = readFileSync(join(dir, 'output.ansi'), 'utf8');assert.equal(capture, 'READY\r\n' + 'A'.repeat(256));
  const order = orderOf(dir), chunk = order.at(-1);
  assert.equal(chunk.end - order.at(-2).end, 256);
  assert.equal(chunk.cols, 100);assert.equal(chunk.rows, 40);assert.equal(chunk.epoch, 0);
});

test('T135 native focus and wheel restart silence; locked discarded keyboard does not', { skip: process.platform === 'win32' && 'native input timing은 WSL에서 실행', timeout: 10000 }, async () => {
  for (const [bytes, kind, locked] of [['\x1b[I', 'focus', false], ['\x1b[<64;1;1M', 'mouse_wheel', false], ['x', 'keyboard', true]]) {
    const run = await live('output-probe', locked ? { lock_id: 'L', lock_until: Date.now() + 15000 } : {});
    try {
      await delay(1100);run.child.stdin.write(bytes);
      await waitFor(kind, () => (locked ? statusOf(run).lock_dropped[kind] : statusOf(run).input_kinds[kind]) === 1);
      await outputChunk(run, 1, 256);const status = statusOf(run);
      assert.equal(status.input_epoch, 0);assert.equal(status.last_big_output_at, locked ? status.last_output_at : 0);
    } finally { run.child.kill('SIGTERM');await run.closed; }
  }
});

let setupProbe;
test('build test-only setup/restore fault driver using production main', { skip: process.platform === 'win32' && 'POSIX setup는 WSL에서 빌드', timeout: 10000 }, () => {
  const dir = mkdtempSync(`${testRoot}/setup-probe-`);setupProbe = join(dir, 'setup-probe');
  const flags = process.platform === 'darwin' ? ['-D_DARWIN_C_SOURCE'] : ['-D_POSIX_C_SOURCE=200809L', '-D_DEFAULT_SOURCE', '-D_GNU_SOURCE'];
  const sanitize = process.env.SUP_PTY_SANITIZE === '1' ? ['-fsanitize=address,undefined', '-g'] : [];
  const build = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', ...flags, ...sanitize,
    ...['setup-probe.c', ...nativeSources].map(name => join(source, name)),
    ...(process.platform === 'darwin' ? [] : ['-lutil']), '-o', setupProbe], { encoding: 'utf8', env: { ...process.env, TMPDIR: dir } });
  assert.equal(build.status, 0, build.stderr);
});
function restoreRun({ mode = 'restore23', fault = 'production', layout = 'same', expected = 23, config = {} } = {}) {
  const dir = mkdtempSync(`${testRoot}/restore-`), path = join(dir, 'launch.json');
  writeFileSync(path, JSON.stringify({ executable: process.execPath, args: [join(source, 'fake-cli.mjs'), mode], cwd: dir, nonce: 'N', control, ...config }), { mode: 0o600 });
  const run = spawnSync(outerDriver, ['--outer-restore', fault === 'production' ? exe : setupProbe, path, fault, layout, String(expected)], { encoding: 'utf8', timeout: 10000 });
  assert.equal(run.status, 0, run.stderr);return { dir, run };
}
test('T144 native exit0/23 restore termios and shared fd flags on same and separate TTYs', { skip: process.platform === 'win32' && 'POSIX terminal restore는 WSL에서 실행', timeout: 10000 }, () => {
  for (const expected of [0, 23]) for (const layout of ['same', 'split']) {
    const { dir, run } = restoreRun({ mode: `restore${expected}`, expected, layout });
    assert.equal(run.stderr, '');assert.ok(run.stdout.startsWith('RESTORE\r\n'));
    assert.equal(readFileSync(join(dir, 'output.ansi'), 'utf8'), 'RESTORE\r\n');
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'received.json'), 'utf8')), []);
    assert.equal(JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')).exit_code, expected);
  }
});
test('T145 setup faults return125 restore partial state reap children and leak no fixture descriptors', { skip: process.platform === 'win32' && 'POSIX setup fault는 WSL에서 실행', timeout: 15000 }, () => {
  for (const fault of ['get0', 'get1', 'set0', 'set1', 'fork']) {
    const { dir } = restoreRun({ fault, layout: 'split', expected: 125 });
    assert.equal(existsSync(join(dir, 'received.json')), false);
    assert.equal(statSync(join(dir, 'output.ansi')).size, 0);
    assert.equal(existsSync(join(dir, 'status.json')), false);
  }
  for (const config of [{ cwd: '/no-such-pty-cwd' }, { executable: '/no-such-pty-exe' }]) {
    const { dir } = restoreRun({ fault: 'none', layout: 'split', expected: 125, config });
    assert.equal(statSync(join(dir, 'output.ansi')).size, 0);assert.equal(existsSync(join(dir, 'status.json')), false);
  }
});
test('T153 reset error and partial write still restore both TTYs without retry or capture bytes', { skip: process.platform === 'win32' && 'POSIX restore fault는 WSL에서 실행', timeout: 10000 }, () => {
  for (const fault of ['restore-error', 'restore-partial']) {
    const { dir, run } = restoreRun({ fault, layout: 'split' });
    assert.equal(run.stderr, '[PTY] PT_RESTORE_FAILED\n');
    assert.equal(run.stdout, 'RESTORE\r\n' + (fault === 'restore-partial' ? '\x1b[' : ''));
    assert.equal(readFileSync(join(dir, 'output.ansi'), 'utf8'), 'RESTORE\r\n');
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'received.json'), 'utf8')), []);
  }
});
test('T146 Linux master EIO drains all4096 tail bytes and preserves natural exit0/23', { skip: process.platform !== 'linux' && 'Linux EIO variant는 WSL, Mac EOF는⑫', timeout: 10000 }, () => {
  for (const expected of [0, 23]) {
    const { dir, run } = restoreRun({ fault: 'linux-eio', mode: expected === 0 ? 'tail0' : 'tail', expected });
    assert.equal(run.stderr, '');assert.ok(run.stdout.startsWith('a'.repeat(4096)));
    assert.equal(readFileSync(join(dir, 'output.ansi'), 'utf8'), 'a'.repeat(4096));
    assert.equal(JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')).exit_code, expected);
  }
});
test('T146 Mac master EOF drains natural exit tail', { skip: '⑫: Mac read=0와 clang native 실행은 친구 Mac에서 별도 검증' }, () => {});

test('T138 native capture/order faults and external length change freeze heartbeat but preserve manual input', { skip: process.platform === 'win32' && 'POSIX observation fault는 WSL에서 실행', timeout: 10000 }, async () => {
  for (const fault of ['capture-write', 'order-write', 'external-length']) {
    const run = await live('record', {}, fault === 'external-length' ? exe : setupProbe, fault === 'external-length' ? [] : [fault]);
    try {
      if (fault === 'external-length') {
        await waitFor('initial capture status', () => statusOf(run).last_output_at > 0);
        writeFileSync(join(run.dir, 'output.ansi'), 'EXTERNAL', { flag: 'a' });run.child.stdin.write('x');
      }
      await waitFor('control fault', () => run.error().includes('PT_CONTROL_FAULT'));
      const frozen = readFileSync(join(run.dir, 'status.json'), 'utf8');await delay(180);
      assert.equal(readFileSync(join(run.dir, 'status.json'), 'utf8'), frozen);
      run.child.stdin.write('z');await waitFor('manual z', () => run.output().endsWith('z'));
      run.child.stdin.end(Buffer.from([4]));assert.deepEqual(await run.closed, { code: 0, signal: null });
      assert.deepEqual(JSON.parse(readFileSync(join(run.dir, 'input-received.json'), 'utf8')), fault === 'external-length' ? [120, 122, 4] : [122, 4]);
      assert.equal((run.error().match(/PT_CONTROL_FAULT/g) || []).length, 1);
      assert.ok(!run.error().includes('EXTERNAL'));
    } finally { if (run.child.exitCode === null) run.child.stdin.end(Buffer.from([4]));await run.closed; }
  }
});

test('T154 native master read EINTR/EAGAIN retry without losing or duplicating tail', { skip: process.platform === 'win32' && 'POSIX read retry는 WSL에서 실행', timeout: 10000 }, () => {
  for (const fault of ['read-eintr', 'read-eagain']) {
    const { dir, run } = restoreRun({ fault, mode: 'tail' });
    assert.equal(run.stderr, '');assert.equal(readFileSync(join(dir, 'output.ansi'), 'utf8'), 'a'.repeat(4096));
    assert.ok(run.stdout.startsWith('a'.repeat(4096)));assert.equal(orderOf(dir).at(-1).end, 4096);
  }
});

test('T139 native stdout backlog preserves heartbeat lock expiry manual input and parent signal', { skip: process.platform === 'win32' && 'POSIX backlog는 WSL에서 실행', timeout: 10000 }, async () => {
  const dir = mkdtempSync(`${testRoot}/backlog-`), path = join(dir, 'launch.json');
  writeFileSync(path, JSON.stringify({ executable: outerDriver, args: ['--backlog-child'], cwd: dir, nonce: 'N', control, lock_id: 'L', lock_until: Date.now() + 1200 }), { mode: 0o600 });
  const child = spawn(exe, [path], { stdio: ['pipe', 'pipe', 'pipe'] });
  const chunks = [];let error = '';child.stdout.on('data', chunk => chunks.push(chunk));child.stdout.pause();child.stderr.on('data', bytes => { error += bytes; });
  const closed = new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
  const statusPath = join(dir, 'status.json');
  try {
    await waitFor('locked status', () => existsSync(statusPath));assert.equal(JSON.parse(readFileSync(statusPath, 'utf8')).locked, true);
    child.stdin.write('q');
    await waitFor('backpressure', () => statSync(join(dir, 'output.ansi')).size >= 1024 * 1024);
    const partial = statSync(join(dir, 'output.ansi')).size;assert.ok(partial < 2 * 1024 * 1024);
    await waitFor('lock expiry while blocked', () => JSON.parse(readFileSync(statusPath, 'utf8')).locked === false);
    const during = JSON.parse(readFileSync(statusPath, 'utf8'));assert.equal(during.lock_dropped.keyboard, 1);
    assert.ok(Date.now() - Date.parse(during.heartbeat_at) < 500);
    child.stdin.write('x');await waitFor('manual x during backlog', () => readFileSync(join(dir, 'large-input.json'), 'utf8') === '[120]');
    assert.deepEqual(JSON.parse(readFileSync(join(dir, 'large-input.json'), 'utf8')), [120]);
    child.kill('SIGTERM');child.stdout.resume();assert.deepEqual(await closed, { code: 143, signal: null });assert.equal(error, '');
    const bytes = Buffer.concat(chunks), expected = Buffer.concat([Buffer.from('READY\n'), Buffer.alloc(8 * 1024 * 1024, 97), Buffer.from('SIGTERM:1')]);
    assert.equal(bytes.length, expected.length);assert.ok(bytes.equals(expected), 'backlog stdout byte mismatch');
    assert.ok(readFileSync(join(dir, 'output.ansi')).equals(expected), 'backlog capture byte mismatch');
    assert.equal(orderOf(dir).at(-1).end, expected.length);
  } finally { if (child.exitCode === null) child.kill('SIGTERM');child.stdout.resume();child.stdin.end();await closed; }
});

test('T150 locked key queued while stopped stays discarded after resume and resize', { skip: process.platform === 'win32' && 'POSIX job input은 WSL에서 실행', timeout: 10000 }, () => {
  const dir = mkdtempSync(`${testRoot}/job-locked-`), path = join(dir, 'launch.json');
  writeFileSync(path, JSON.stringify({ executable: process.execPath, args: [join(source, 'fake-cli.mjs'), 'stop-modes'], cwd: dir, nonce: 'N', control, lock_id: 'L', lock_until: Date.now() + 10000 }), { mode: 0o600 });
  const run = spawnSync(outerDriver, ['--outer-job-locked', exe, path], { encoding: 'utf8', timeout: 8000 });
  assert.equal(run.status, 0, run.stderr);assert.ok(run.stdout.includes('CONT:1:100x40'));
  const final = JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8'));
  assert.equal(final.input_epoch, 0);assert.deepEqual(final.lock_dropped, { keyboard: 1 });
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'stop-input.json'), 'utf8')), []);
});

test('T149 native TERM HUP INT restore real terminal after forwarding one signal', { skip: process.platform === 'win32' && 'POSIX signal restore는 WSL에서 실행', timeout: 10000 }, () => {
  for (const [signal, number] of [['SIGTERM', 15], ['SIGHUP', 1], ['SIGINT', 2]]) {
    const dir = mkdtempSync(`${testRoot}/signal-restore-`), path = join(dir, 'launch.json');
    writeFileSync(path, JSON.stringify({ executable: process.execPath, args: [join(source, 'fake-cli.mjs'), 'signal-tail'], cwd: dir, nonce: 'N', control }), { mode: 0o600 });
    const run = spawnSync(outerDriver, ['--outer-signal', exe, path, 'split', String(number)], { encoding: 'utf8', timeout: 8000 });
    assert.equal(run.status, 0, run.stderr);assert.equal(run.stderr, '');
    assert.equal(readFileSync(join(dir, 'output.ansi'), 'utf8').replace(/^READY\r?\n/, ''), `${signal}:1`);
    assert.equal(JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')).exit_code, 128 + number);
  }
});

test('T157 fresh build and actual relay run from spaced Korean source and executable paths', { skip: process.platform === 'win32' && 'POSIX fresh build는 WSL에서 실행', timeout: 10000 }, () => {
  const dir = mkdtempSync(`${testRoot}/새 빌드-`), copied = join(dir, '소스 경로');mkdirSync(copied);
  for (const name of relayFiles) {
    let bytes = readFileSync(join(source, name));
    if (name === 'main.c') bytes = Buffer.concat([bytes, Buffer.from(`\n/* fresh fixture ${dir} */\n`)]);
    writeFileSync(join(copied, name), bytes, { mode: 0o600 });
  }
  const build = spawnSync('sh', [join(copied, 'build.sh')], { cwd: dir, encoding: 'utf8', timeout: 8000 });
  assert.equal(build.status, 0, build.stderr);const fresh = build.stdout.trim();assert.notEqual(fresh, builtExe);
  assert.ok(fresh.startsWith(`${testRoot}/`));assert.equal(statSync(fresh).mode & 0o777, 0o700);
  const alias = join(dir, '중계기 공백');symlinkSync(fresh, alias);
  const launchPath = join(dir, '실행 설정.json');
  writeFileSync(launchPath, JSON.stringify({ executable: process.execPath, args: [join(source, 'fake-cli.mjs'), 'restore23'], cwd: dir, nonce: 'N', control }), { mode: 0o600 });
  const run = spawnSync(outerDriver, ['--outer-restore', alias, launchPath, 'production', 'split', '23'], { encoding: 'utf8', timeout: 8000 });
  assert.equal(run.status, 0, run.stderr);assert.equal(run.stderr, '');
  assert.equal(readFileSync(join(dir, 'output.ansi'), 'utf8'), 'RESTORE\r\n');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, 'received.json'), 'utf8')), []);
  assert.equal(JSON.parse(readFileSync(join(dir, 'status.json'), 'utf8')).exit_code, 23);
});
function fileLock(run, value) {
  const temporary = join(run.dir, 'lock-fixture.tmp');
  writeFileSync(temporary, JSON.stringify(value), { mode: 0o600 });
  renameSync(temporary, join(run.dir, 'lock.json'));
}
const childInput = run => {
  const bytes = readFileSync(join(run.dir, 'input-received.json'), 'utf8');
  return bytes ? JSON.parse(bytes) : [];
};
async function stopRecorder(run) {
  if (run.child.exitCode === null) run.child.kill('SIGTERM');
  await run.closed;
}
async function acquire(run, id = 'L', until = Date.now() + 5000) {
  fileLock(run, { id, nonce: 'N', until });
  await waitFor(`lock ${id}`, () => statusOf(run).locked && statusOf(run).lock_id === id);
}
async function release(run, id = 'L') {
  fileLock(run, { id, nonce: 'N', release: true });
  await waitFor(`release ${id}`, () => !statusOf(run).locked);
}

test('T016/T021 native file lock drops x and release forwards only fresh y', { skip: process.platform === 'win32', timeout: 10000 }, async () => {
  const run = await live('record');
  try {
    await acquire(run);const locked = statusOf(run);
    run.child.stdin.write('x');await waitFor('dropped x', () => statusOf(run).lock_dropped.keyboard === 1);
    assert.deepEqual(childInput(run), []);assert.equal(statusOf(run).input_epoch, 0);
    await release(run);assert.equal(statusOf(run).lock_end, 'released');
    assert.equal(statusOf(run).locked_at, locked.locked_at);
    run.child.stdin.write('y');await waitFor('received y', () => childInput(run).length === 1);
    assert.deepEqual(childInput(run), [121]);assert.equal(statusOf(run).lock_id, 'L');
  } finally { await stopRecorder(run); }
});

test('T017 native malformed lock identity never blocks manual x', { skip: process.platform === 'win32', timeout: 10000 }, async () => {
  for (const fields of [{ id: 'L', nonce: 'OTHER' }, { nonce: 'N' }, { id: '', nonce: 'N' }, { id: 7, nonce: 'N' }]) {
    const run = await live('record');
    try {
      fileLock(run, { ...fields, until: Date.now() + 5000 });await delay(150);
      run.child.stdin.write('x');await waitFor('manual x', () => childInput(run).length === 1);
      assert.equal(statusOf(run).locked, false);assert.deepEqual(childInput(run), [120]);
      await acquire(run, 'fresh');
    } finally { await stopRecorder(run); }
  }
});

test('T018 native expired and overlong file lock is refused', { skip: process.platform === 'win32', timeout: 10000 }, async () => {
  for (const offset of [-1, 0, 61000]) {
    const run = await live('record');
    try {
      fileLock(run, { id: 'bad', nonce: 'N', until: Date.now() + offset });await delay(150);
      assert.equal(statusOf(run).locked, false);
      run.child.stdin.write('x');await waitFor('manual x', () => childInput(run).length === 1);
      assert.deepEqual(childInput(run), [120]);await acquire(run, 'fresh');
    } finally { await stopRecorder(run); }
  }
});

test('T019 native file lock cannot extend or replay after expiry and another id', { skip: process.platform === 'win32', timeout: 10000 }, async () => {
  const run = await live('record');
  try {
    const until = Date.now() + 700;await acquire(run, 'L', until);
    fileLock(run, { id: 'L', nonce: 'N', until: Date.now() + 5000 });await delay(180);
    assert.equal(statusOf(run).lock_until, until);
    await waitFor('original expiry', () => !statusOf(run).locked);
    assert.equal(statusOf(run).lock_end, 'expired');
    await acquire(run, 'M');await release(run, 'M');
    for (const id of ['M', 'L']) {
      fileLock(run, { id, nonce: 'N', until: Date.now() + 5000 });await delay(180);
      assert.equal(statusOf(run).locked, false);assert.equal(statusOf(run).lock_id, 'M');
    }
    run.child.stdin.write('x');await waitFor('manual x', () => childInput(run).length === 1);
    assert.deepEqual(childInput(run), [120]);
  } finally { await stopRecorder(run); }
});

test('T020/T022 native replacement resets drops and rejects wrong release variants', { skip: process.platform === 'win32', timeout: 10000 }, async () => {
  const run = await live('record');
  try {
    await acquire(run, 'L');run.child.stdin.write('q');
    await waitFor('L dropped q', () => statusOf(run).lock_dropped.keyboard === 1);
    const previousAt = statusOf(run).locked_at;await acquire(run, 'M');
    assert.ok(statusOf(run).locked_at > previousAt);assert.deepEqual(statusOf(run).lock_dropped, {});
    const variants = [{ id: 'L', nonce: 'N', release: true }, { id: 'M', nonce: 'OTHER', release: true },
      { id: 'M', nonce: 'N', release: 'true' }, { id: 'M', nonce: 'N', release: false }];
    for (const [index, value] of variants.entries()) {
      fileLock(run, value);await delay(120);assert.equal(statusOf(run).locked, true);
      run.child.stdin.write('x');await waitFor('M drop', () => statusOf(run).lock_dropped.keyboard === index + 1);
    }
    assert.deepEqual(childInput(run), []);await release(run, 'M');
    run.child.stdin.write('y');await waitFor('manual y', () => childInput(run).length === 1);
    assert.deepEqual(childInput(run), [121]);
  } finally { await stopRecorder(run); }
});

test('T024 native launch lock accepts matching file release without replaying its id', { skip: process.platform === 'win32', timeout: 10000 }, async () => {
  const run = await live('record', { lock_id: 'initial', lock_until: Date.now() + 5000 });
  try {
    run.child.stdin.write('x');await waitFor('initial drop', () => statusOf(run).lock_dropped.keyboard === 1);
    assert.equal(statusOf(run).input_epoch, 0);assert.deepEqual(childInput(run), []);
    await release(run, 'initial');
    fileLock(run, { id: 'initial', nonce: 'N', until: Date.now() + 5000 });await delay(180);
    assert.equal(statusOf(run).locked, false);
    run.child.stdin.write('y');await waitFor('fresh y', () => childInput(run).length === 1);
    assert.deepEqual(childInput(run), [121]);
  } finally { await stopRecorder(run); }
});

test('T025 native invalid launch lock pairs return125 before spawning', { skip: process.platform === 'win32', timeout: 10000 }, () => {
  for (const pair of [{ lock_id: 'L' }, { lock_until: Date.now() + 5000 },
    { lock_id: 'L', lock_until: Date.now() }, { lock_id: 'L', lock_until: Date.now() + 61000 }]) {
    const dir = mkdtempSync(`${testRoot}/invalid-launch-lock-`), path = join(dir, 'launch.json');
    writeFileSync(path, JSON.stringify({ executable: process.execPath, args: [join(source, 'fake-cli.mjs'), 'record'], cwd: dir, nonce: 'N', control, ...pair }), { mode: 0o600 });
    const run = spawnSync(exe, [path], { timeout: 2000 });
    assert.equal(run.status, 125, run.stderr.toString());assert.equal(run.stdout.length, 0);
    assert.equal(existsSync(join(dir, 'input-received.json')), false);
  }
});

test('T026/T027 native lock drops paste and clicks but forwards exact reply and focus', { skip: process.platform === 'win32', timeout: 10000 }, async () => {
  const run = await live('record');
  try {
    await acquire(run);run.child.stdin.write('a');
    await waitFor('a drop', () => statusOf(run).lock_dropped.keyboard === 1);
    run.child.stdin.write('\x1b[<0;1;1M\x1b[<0;1;1m\x1b[200~abc\x1b[201~');
    await waitFor('paste and mouse drops', () => statusOf(run).lock_dropped.keyboard === 4 && statusOf(run).lock_dropped.mouse_click === 2);
    assert.deepEqual(childInput(run), []);
    const reply = '\x1b[12;40R\x1b[I\x1b[O';run.child.stdin.write(reply);
    await waitFor('reply and focus', () => childInput(run).length === Buffer.byteLength(reply));
    await waitFor('passive counters', () => statusOf(run).input_kinds.focus === 2);
    assert.deepEqual(childInput(run), Array.from(Buffer.from(reply)));
    assert.equal(statusOf(run).input_kinds.terminal_reply, 1);assert.equal(statusOf(run).input_epoch, 0);
  } finally { await stopRecorder(run); }
});

test('T028 native lock release and replacement discard partial CSI and UTF8 tails', { skip: process.platform === 'win32', timeout: 10000 }, async () => {
  for (const transition of ['release', 'replace']) for (const [head, tail] of [[Buffer.from('\x1b['), Buffer.from('A')], [Buffer.from([0xed]), Buffer.from([0x95, 0x9c])]]) {
    const run = await live('record', { lock_id: 'L', lock_until: Date.now() + 5000 });
    try {
      run.child.stdin.write(head);await waitFor('partial prefix', () => statusOf(run).protocol_pending);
      fileLock(run, transition === 'release' ? { id: 'L', nonce: 'N', release: true } : { id: 'M', nonce: 'N', until: Date.now() + 5000 });
      run.child.stdin.write(tail);
      await waitFor('ownership boundary and token consumed', () => (transition === 'release' ? !statusOf(run).locked : statusOf(run).lock_id === 'M') && !statusOf(run).protocol_pending);
      assert.deepEqual(childInput(run), []);assert.equal(statusOf(run).lock_dropped.unknown, 1);
      if (transition === 'replace') await release(run, 'M');
      run.child.stdin.write('x');await waitFor('fresh x', () => childInput(run).length === 1);
      assert.deepEqual(childInput(run), [120]);
    } finally { await stopRecorder(run); }
  }
});

test('T012 native lock symlink is refused without changing its target', { skip: process.platform === 'win32', timeout: 10000 }, async () => {
  const run = await live('record');
  try {
    const target = join(run.dir, 'original-lock.json'), original = JSON.stringify({ id: 'L', nonce: 'N', until: Date.now() + 5000 });
    writeFileSync(target, original, { mode: 0o600 });symlinkSync(target, join(run.dir, 'lock.json'));
    await delay(150);run.child.stdin.write('x');await waitFor('manual x', () => childInput(run).length === 1);
    assert.equal(statusOf(run).locked, false);assert.equal(readFileSync(target, 'utf8'), original);
    await acquire(run, 'fresh');assert.equal(readFileSync(target, 'utf8'), original);
  } finally { await stopRecorder(run); }
});

test('T158 Mac clang native build', { skip: '⑫: 이번 범위는 WSL Ubuntu 빌드이며 Mac clang은 별도 검증' }, () => {});
test('T160 Mac Terminal human verification', { skip: '⑫: 친구 Mac의 IME·resize·잠금·원격·quit/confirm 사람 실물은 별도 검증' }, () => {});
