import { testRoot } from './test-root.mjs';
// Node generates the same wire JSON and AF_UNIX stream as the future adapter.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { connect } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { control } from './schema-fixtures.mjs';
import { source, publish, clock, json, bytes, waitFor } from './native-harness.mjs';
export const session = 'b'.repeat(64);
export async function remoteLive(t, binary, kind = 'clock', settings = {}) {
  const dir = mkdtempSync(`${testRoot}/remote-run-`), path = join(dir, 'launch.json');
  const run = { dir, path, kind, wall: settings.native || settings.realClock ? Date.now() : 10000, mono: 10000, command: 0, socket: join(dir, 'r.sock'), native: !!settings.native, realClock: !!settings.realClock };
  const remote = { pipe: 'fixture', state_file: join(dir, 'remote.json'), away_file: join(dir, 'away.json'),
    manager_pid: process.pid, approval_profile: 'command-confirm', approval_verified: true, ...settings.remoteFields };
  publish(run, 'remote.json', { valid: false, online: false, hash: null, expires: null, online_until: null, ...settings.state });
  publish(run, 'away.json', { on: true });
  publish(run, 'launch.json', { executable: process.execPath, args: [join(source, 'native-cli.mjs')], cwd: dir, nonce: 'N', control,
    ...(settings.remote === false ? {} : { remote_control: remote }),
    ...(settings.deny === false ? {} : { away_deny: { away_file: join(dir, 'away.json'), hook_calls_file: join(dir, 'hooks.ndjson') } }), ...settings.launch });
  const child = spawn(binary, [...(settings.prefixArgs ?? []), ...(settings.native ? [path] : [kind, dir, path])], { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, SUP_PTY_SOCKET: settings.socket ?? run.socket } });
  let output = '', error = '';
  child.stdout.on('data', data => { output += data.toString(); });child.stderr.on('data', data => { error += data.toString(); });
  Object.assign(run, { child, output: () => output, error: () => error, closed: new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal }))) });
  t.after(async () => {
    publish(run, 'native-gate-release', '1', true);publish(run, 'native-child.json', { id: ++run.command, exit: true });child.stdout.resume();
    if (!await Promise.race([run.closed, delay(2500).then(() => null)])) { child.kill('SIGTERM');clock(run, run.wall, run.mono + 3000);await run.closed; }
  });
  if (settings.startupFailure) { assert.equal((await run.closed).code, 125, error);return run; }
  await waitFor('native remote fixture READY', () => output.includes('READY') && json(run)?.alive);
  if (settings.initialFault) return run;
  clock(run);await waitFor('remote READY capture status', () => json(run)?.last_output_at > 0 && bytes(run) > 0);
  return run;
}
export function remoteState(run, fields = {}) {
  publish(run, 'remote.json', { valid: true, online: true, hash: session, expires: run.wall + 20000, online_until: run.wall + 10000, ...fields });clock(run);
}
export function request(run, id, fields = {}) {
  if (run.native || run.realClock) run.wall = Date.now();
  const state = json(run);
  return { id, nonce: 'N', pid: state.pid, type: 'deny-approval', expect_input_epoch: state.input_epoch,
    expect_output_at: state.last_output_at, expect_output_bytes: bytes(run), expires_at: run.wall + 1400, ...fields };
}
export async function wire(run, chunks, end = false) {
  const socket = connect(run.socket);let response = '';
  socket.setEncoding('utf8');socket.on('data', data => { response += data; });
  const closed = new Promise(resolve => { socket.on('error', () => {});socket.once('close', () => resolve(response)); });
  await new Promise((resolve, reject) => { socket.once('connect', resolve);socket.once('error', reject); });
  for (const chunk of chunks) { socket.write(chunk);await delay(5); }
  if (end) socket.end();
  return { socket, closed };
}
