import { testRoot } from './test-root.mjs';
// Native fixtures only. All binaries, compiler temporaries and control files stay in scratch.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { control } from './schema-fixtures.mjs';
export const source = fileURLToPath(new URL('.', import.meta.url));
// One list for every native build and fresh-copy fixture.
export const nativeSources = ['platform.c', 'ipc.c', 'files.c', 'json.c', 'input.c', 'output.c', 'control.c'];
export const relayFiles = ['relay.h', 'main.c', ...nativeSources, 'build.sh'];
export const options = { skip: process.platform === 'win32' && '⑩ native fixture는 WSL에서 실행', timeout: 30000 };
export function build(probe) {
  mkdirSync(testRoot, { recursive: true, mode: 0o700 });
  const scratch = mkdtempSync(`${testRoot}/native-build-`), binary = join(scratch, 'probe');
  const flags = process.platform === 'darwin' ? ['-D_DARWIN_C_SOURCE'] : ['-D_POSIX_C_SOURCE=200809L', '-D_DEFAULT_SOURCE', '-D_GNU_SOURCE'];
  const result = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', ...flags,
    ...(process.env.SUP_PTY_SANITIZE === '1' ? ['-fsanitize=address,undefined', '-g'] : []),
    ...[probe, ...nativeSources].map(name => join(source, name)),
    ...(process.platform === 'darwin' ? [] : ['-lutil']), '-o', binary], { encoding: 'utf8', env: { ...process.env, TMPDIR: scratch } });
  assert.equal(result.status, 0, result.stderr);return binary;
}
export function publish(run, name, value, raw = false) {
  const temporary = join(run.dir, 'native-harness.tmp');
  writeFileSync(temporary, raw ? value : JSON.stringify(value), { mode: 0o600 });renameSync(temporary, join(run.dir, name));
}
export function clock(run, wall = run.wall, mono = run.mono + 100) {
  run.wall = wall;run.mono = mono;publish(run, 'native-clock.txt', `${wall} ${mono}`, true);
}
export const json = (run, name = 'status.json') => { try { return JSON.parse(readFileSync(join(run.dir, name), 'utf8')); } catch { return null; } };
export const input = run => { try { return readFileSync(join(run.dir, 'native-input.bin')); } catch { return Buffer.alloc(0); } };
export const bytes = run => { try { return statSync(join(run.dir, 'output.ansi')).size; } catch { return 0; } };
export async function waitFor(description, predicate) {
  for (let count = 0; count < 400; count++) { if (predicate()) return;await delay(10); }
  assert.fail(description);
}
export async function live(t, binary, kind = 'clock', additions = {}) {
  const dir = mkdtempSync(`${testRoot}/native-run-`), path = join(dir, 'launch.json');
  const run = { dir, path, kind, wall: 10000, mono: 10000, command: 0 };
  publish(run, 'launch.json', { executable: process.execPath, args: [join(source, 'native-cli.mjs')], cwd: dir, nonce: 'N', control, ...additions });
  const child = spawn(binary, [kind, dir, path], { stdio: ['pipe', 'pipe', 'pipe'] });
  let output = '', error = '';
  child.stdout.on('data', bytes => { output += bytes.toString(); });child.stderr.on('data', bytes => { error += bytes.toString(); });
  Object.assign(run, { child, output: () => output, error: () => error, closed: new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal }))) });
  t.after(async () => {
    publish(run, 'native-gate-release', '1', true);publish(run, 'native-child.json', { id: ++run.command, exit: true });child.stdout.resume();
    if (!await Promise.race([run.closed, delay(2500).then(() => null)])) { child.kill('SIGTERM');clock(run, run.wall, run.mono + 3000);await run.closed; }
  });
  await waitFor('fake native CLI READY', () => output.includes('READY') && json(run)?.alive);
  clock(run);await waitFor('native READY capture status', () => json(run)?.last_output_at > 0 && bytes(run) > 0);
  return run;
}
export async function send(run, bytes, epoch) {
  run.child.stdin.write(bytes);clock(run);await waitFor(`native input epoch ${epoch}`, () => json(run)?.input_epoch === epoch);
}
export async function seven(run) { let epoch = 0;for (const byte of ['a', 'b', 'c', 'd', 'e', 'f', '\r']) await send(run, byte, ++epoch); }
export async function lock(run, id = 'L', until = run.wall + 20000) {
  publish(run, 'lock.json', { id, nonce: 'N', until });clock(run);
  await waitFor(`native lock ${id}`, () => json(run)?.locked && json(run)?.lock_id === id);
}
export async function receipt(run, name, id) {
  await waitFor(`${name} receipt ${id}`, () => json(run, `${name}-receipt.json`)?.id === id);return json(run, `${name}-receipt.json`);
}
export async function exit(run) {
  const status = json(run);
  publish(run, 'exit-request.json', { id: 'exit', nonce: 'N', pid: status.pid, type: 'normal-exit', expect_input_epoch: status.input_epoch, expires_at: run.wall + 1400 });
  await waitFor('native exit text', () => input(run).includes(Buffer.from('/exit')));
  clock(run, run.wall + 300, run.mono + 300);
  assert.equal((await receipt(run, 'exit', 'exit')).accepted, true);
  await waitFor('native exit status', () => json(run)?.exit_requested);
}
export function boundary(run, id, fields = {}) {
  const state = json(run);
  return { id, nonce: 'N', pid: state.pid, lock_id: state.lock_id, type: 'background-exit', screen_hash: 'a'.repeat(64),
    expect_input_epoch: state.input_epoch, expect_output_at: state.last_output_at, expect_output_bytes: bytes(run),
    expires_at: run.wall + 1400, ...fields };
}
export async function output(run, length = 1) {
  const before = bytes(run), id = ++run.command;
  publish(run, 'native-child.json', { id, length });
  await waitFor('native child output acknowledged', () => json(run, 'native-child-ack.json')?.id === id);
  await waitFor('native new capture bytes', () => bytes(run) === before + length);
  const previous = statSync(join(run.dir, 'status.json')).mtimeMs;
  clock(run);await waitFor('native new capture status', () => statSync(join(run.dir, 'status.json')).mtimeMs !== previous);
}
