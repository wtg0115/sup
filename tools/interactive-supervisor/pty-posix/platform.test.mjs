import { testRoot } from './test-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, statSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const source = fileURLToPath(new URL('.', import.meta.url));
let exe;
test('T001/T145/T146 forkpty identity, exec failure and exit drain probes', { skip: process.platform === 'win32' && 'POSIX forkpty는 WSL에서 실행', timeout: 10000 }, () => {
  mkdirSync(testRoot, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(`${testRoot}/platform-`);exe = join(dir, 'tty-driver');
  const flags = process.platform === 'darwin' ? ['-D_DARWIN_C_SOURCE'] : ['-D_POSIX_C_SOURCE=200809L', '-D_DEFAULT_SOURCE', '-D_GNU_SOURCE'];
  const files = process.env.SUP_PTY_EMPTY_FILES === '1' ? [] : [join(source, 'files.c'), join(source, 'json.c'), join(source, 'output.c')];
  const sanitize = process.env.SUP_PTY_SANITIZE === '1' ? ['-fsanitize=address,undefined', '-g'] : [];
  const result = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', ...sanitize, ...flags, join(source, 'platform.c'), ...files, join(source, 'tty-driver.c'), ...(process.platform === 'darwin' ? [] : ['-lutil']), '-o', exe], { encoding: 'utf8', env: { ...process.env, TMPDIR: dir } });
  assert.equal(result.status, 0, result.stderr);
  for (const mode of ['identity', 'tail']) {
    const run = spawnSync(exe, [process.execPath, join(source, 'fake-cli.mjs'), mode], { encoding: 'utf8', timeout: 8000 });
    assert.equal(run.status, 0, run.stderr);
    if (mode === 'identity') {
      const identity = JSON.parse(run.stdout.trim());
      assert.deepEqual(identity.argv, ['공백 있는 인자', 'quote"inside', 'trailing\\', '', '한글']);
      assert.deepEqual(identity.tty, [true, true, true]);
      assert.equal(identity.cwd, testRoot);
      assert.ok(identity.pid > 0);
    } else assert.equal(run.stdout, 'a'.repeat(4096));
  }
});

const fixedPrefix = '\x1b[?2026l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l\x1b[?1004l\x1b[?2004l\x1b[?9001l';
const fixedSuffix = '\x1b[?1l\x1b>\x1b[0m\x1b[?25h';
const runMode = (text, tty = false) => {
  const result = spawnSync(exe, [tty ? '--terminal' : '--mode', Buffer.from(text).toString('hex')], { encoding: 'utf8', timeout: 8000 });
  assert.equal(result.status, 0, result.stderr);return result.stdout;
};
test('T152(a) kitty = setting without push resets flags once and never pops', { skip: process.platform === 'win32' && 'POSIX TTY는 WSL에서 실행', timeout: 10000 }, () => {
  for (const setting of ['\x1b[=1u', '\x1b[=1;1u', '\x1b[=1;2u', '\x1b[=1;3u', '\x1b[=1u\x1b[=3u']) {
    const expected = fixedPrefix + '\x1b[=0u' + fixedSuffix;
    assert.equal(runMode(setting), expected);
    assert.equal(runMode(setting, true), 'RAW' + expected + 'RESTORED\r\n');
  }
});
test('T152(b) untouched kitty entry emits zero kitty bytes', { skip: process.platform === 'win32' && 'POSIX TTY는 WSL에서 실행', timeout: 10000 }, () => {
  for (const text of ['', '한글\x1b[31m', '\x1b[?1000h\x1b[?2004h']) {
    assert.equal(runMode(text), fixedPrefix + fixedSuffix);
    assert.equal(runMode(text, true), 'RAW' + fixedPrefix + fixedSuffix + 'RESTORED\r\n');
  }
});
test('T152 kitty depth and main/alt setting tracking probes', { skip: process.platform === 'win32' && 'POSIX mode tracker는 WSL에서 실행', timeout: 10000 }, () => {
  const rows = [
    ['\x1b[>1u\x1b[>2u', fixedPrefix + '\x1b[<2u\x1b[=0u' + fixedSuffix],
    ['\x1b[>1u\x1b[<u', fixedPrefix + fixedSuffix],
    ['\x1b[>1u\x1b[<99u', fixedPrefix + fixedSuffix],
    ['\x1b[=1u\x1b[>2u\x1b[<u', fixedPrefix + '\x1b[=0u' + fixedSuffix],
    ['\x1b[=1u\x1b[?1049h', fixedPrefix + fixedSuffix + '\x1b[?1049l\x1b[=0u\x1b[0m\x1b[?25h'],
    ['\x1b[?1049h\x1b[=1u', fixedPrefix + '\x1b[=0u' + fixedSuffix + '\x1b[?1049l\x1b[0m\x1b[?25h'],
    ['\x1b[>1u\x1b[?1049h\x1b[>2u', fixedPrefix + '\x1b[<1u\x1b[=0u' + fixedSuffix + '\x1b[?1049l\x1b[<1u\x1b[=0u\x1b[0m\x1b[?25h'],
    ['\x1b[?47h\x1b[?1047h\x1b[?1049h', fixedPrefix + fixedSuffix + '\x1b[?1049l\x1b[?1047l\x1b[?47l\x1b[0m\x1b[?25h'],
    ['\x1b]title;\x1b[=1u\x07', fixedPrefix + fixedSuffix],
  ];
  for (const [text, expected] of rows) assert.equal(runMode(text), expected);
});
test('T012/T013 safe snapshot, FIFO refusal and atomic inode probes', { skip: process.platform === 'win32' && 'POSIX file mode 검사는 WSL에서 실행', timeout: 10000 }, () => {
  const dir = mkdtempSync(`${testRoot}/files-`);
  const result = spawnSync(exe, ['--files', dir], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'files probe passed\n');
});
test('T142/T144 real outer TTY raw and exact termios/flags restore probes', { skip: process.platform === 'win32' && 'POSIX TTY 검사는 WSL에서 실행', timeout: 10000 }, () => {
  const result = spawnSync(exe, ['--terminal'], { encoding: 'utf8', timeout: 8000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, 'RAW\x1b[0mRESTORED\r\n');
});
test('T132/T133 raw capture bytes and chunk epoch/size probes', { skip: process.platform === 'win32' && 'POSIX capture는 WSL에서 실행', timeout: 10000 }, () => {
  const dir = mkdtempSync(`${testRoot}/capture-`);
  const result = spawnSync(exe, ['--capture-raw', dir], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(readFileSync(join(dir, 'output.ansi')), Buffer.from([0, 255, 237, 149, 156, 27, 91, 51, 49, 109, 10]));
  assert.deepEqual(readFileSync(join(dir, 'output-order.ndjson'), 'utf8').trim().split('\n').map(line => JSON.parse(line)), [
    { end: 5, epoch: 7, rows: 24, cols: 80 }, { end: 11, epoch: 8, rows: 40, cols: 100 },
  ]);
  for (const name of ['output.ansi', 'output-order.ndjson']) assert.equal(statSync(join(dir, name)).mode & 0o777, 0o600);
});
test('T134/T138 capture timing equality and external length fault probes', { skip: process.platform === 'win32' && 'POSIX capture는 WSL에서 실행', timeout: 10000 }, () => {
  const result = spawnSync(exe, ['--capture-timing', mkdtempSync(`${testRoot}/timing-`)], { encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  for (let kind = 0; kind <= 4; kind++) {
    const injected = spawnSync(exe, [`--capture-fault-${kind}`, mkdtempSync(`${testRoot}/capture-fault-`)], { encoding: 'utf8', timeout: 5000 });
    assert.equal(injected.status, 0, injected.stderr);
  }
});
test('T012 existing capture files survive failed setup untouched', { skip: process.platform === 'win32' && 'POSIX capture는 WSL에서 실행', timeout: 10000 }, () => {
  for (const name of ['output.ansi', 'output-order.ndjson']) {
    const dir = mkdtempSync(`${testRoot}/existing-`);writeFileSync(join(dir, name), 'ORIGINAL', { mode: 0o600 });
    const result = spawnSync(exe, ['--capture-existing', dir], { encoding: 'utf8', timeout: 5000 });
    assert.equal(result.status, 0, result.stderr);assert.equal(readFileSync(join(dir, name), 'utf8'), 'ORIGINAL');
  }
});

test('T157 mismatched uid is refused and replaced parent cannot redirect open directory writes', { skip: process.platform === 'win32' && 'POSIX uid/dirfd는 WSL에서 실행', timeout: 10000 }, () => {
  const dir = mkdtempSync(`${testRoot}/files-uid-`), binary = join(dir, 'files-test');
  const flags = process.platform === 'darwin' ? ['-D_DARWIN_C_SOURCE'] : ['-D_POSIX_C_SOURCE=200809L', '-D_DEFAULT_SOURCE', '-D_GNU_SOURCE'];
  const sanitize = process.env.SUP_PTY_SANITIZE === '1' ? ['-fsanitize=address,undefined', '-g'] : [];
  const build = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', ...flags, ...sanitize, join(source, 'files.test.c'), join(source, 'json.c'), '-o', binary], { encoding: 'utf8', env: { ...process.env, TMPDIR: dir } });
  assert.equal(build.status, 0, build.stderr);
  const run = spawnSync(binary, [dir], { encoding: 'utf8', timeout: 5000 });
  assert.equal(run.status, 0, run.stderr);assert.equal(run.stdout, 'uid and anchored parent passed\n');
  assert.equal(existsSync(join(dir, 'original', 'receipt.json')), false);
  assert.ok(existsSync(join(dir, 'moved', 'receipt.json')));
});
