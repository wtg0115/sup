import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { memoryRequest } from './remote-control.mjs';
import { processDelta } from './process-model.mjs';
import { ProcessWatch } from './process-watch.mjs';
import { startSession, sendCommand, atomicJson } from './runtime.mjs';

const read = f => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return null; } };
async function until(fn) {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) { const result = fn(); if (result) return result; await new Promise(r => setTimeout(r, 20)); }
  throw new Error('platform injection timeout');
}

test('platform implementations can be imported independently', () => {
  for (const file of ['platform-windows.mjs', 'platform-posix.mjs', 'platform.mjs', 'process-model.mjs', 'platform-process.mjs']) {
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(new URL(file, import.meta.url).href)})`],
      { encoding: 'utf8', timeout: 5000, windowsHide: true });
    assert.equal(result.status, 0, file + ': ' + result.stderr);
  }
});

test('platform contract injection controls IPC guard and process rules', async t => {
  const root = mkdtempSync(join(tmpdir(), 'platform-u1-'));
  const endpoint = process.platform === 'win32' ? '\\\\.\\pipe\\u1-' + randomUUID() : join(root, 'ipc');
  const server = createServer(socket => socket.once('data', bytes => {
    assert.deepEqual(JSON.parse(bytes.toString()), { type: 'probe' });
    socket.end('{"ok":true}\n');
  }));
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(endpoint, resolve); });
  t.after(() => new Promise(resolve => server.close(resolve)));
  const paths = [];
  assert.deepEqual(await memoryRequest('arbitrary-id', { type: 'probe' }, {
    platform: { relayEndpoint(relay, id) { paths.push([relay, id]); return { kind: 'test', path: endpoint, id }; } }, relay: 'owned', timeout: 500,
  }), { ok: true });
  assert.deepEqual(paths, [['owned', 'arbitrary-id']]);

  const { windowsPlatform } = await import('./platform-windows.mjs');
  const customRules = Object.freeze({ ...windowsPlatform.processRules({}),
    imageKey: name => name, isConsole: p => p.name === 'custom-console', isShell: p => p.name === 'custom-shell',
    isDisplayConsole: name => name === 'custom-console', allowIdleShell: () => true,
  });
  const base = { ok: true, at: 1000, root: { pid: 1, ppid: 0, started_at: 1 }, processes: [] };
  const end = { ...base, at: 4000, processes: [
    { pid: 2, ppid: 1, started_at: 101, name: 'custom-shell', cpu_ms: 3 },
    { pid: 3, ppid: 2, started_at: 102, name: 'custom-console', cpu_ms: 0 },
  ] };
  assert.equal(processDelta(base, end, { previous: { ...end, at: 2000 }, rules: customRules }).count, 0);
  const watch = new ProcessWatch(async () => end, () => {}, { rules: () => customRules });
  watch.base = base; watch.end = end; watch.previous = { ...end, at: 2000 };
  assert.deepEqual(watch.countedNames(), []);

  const folder = join(root, 'run'), children = []; let callbacks, starts = 0, closes = 0, reads = 0, prepared = 0;
  const platform = { ...windowsPlatform,
    prepareRunDirectory(...args) { if(!args[1]?.parent)prepared++; else assert.equal(dirname(args[0]),args[1].parent); return windowsPlatform.prepareRunDirectory(...args); },
    startDesktopGuard(args) { starts++; assert.equal(args.managerPid, process.pid); return { close() { closes++; } }; },
    readDesktopStatus() { reads++; return { injected: true }; },
  };
  const definition = { adapter: 'mock-signals', mockOptions: ['--controlled'] };
  const done = startSession({ folder, project: root, allowPipes: true, ptyBridge: 'injected', platform,
    definitions: { 'claude-code': definition, codex: definition },
    remoteFactory(options) { callbacks = options; return { command: async () => ({ ok: true }), close: async () => {} }; },
    spawnImpl(cmd, args, opts) {
      const child = spawn(process.execPath, [fileURLToPath(new URL('./mock-pty.mjs', import.meta.url)), ...args], { ...opts, stdio: 'ignore' });
      children.push(child); return child;
    },
  });
  t.after(async () => { atomicJson(join(folder, 'child-1', 'pty', 'finish.json'), { code: 0 }); await done; });
  t.after(() => { for (const child of children) if (child.exitCode === null) child.kill(); });
  await until(() => read(join(folder, 'state.json'))?.alive);
  const id = sendCommand(folder, 'remote', { action: 'on' });
  await until(() => read(join(folder, 'receipts', id + '.json')));
  const session = { valid: true, hash: 'a'.repeat(64), expires: Date.now() + 60000 };
  callbacks.onSession(session); assert.equal(starts, 1);
  assert.deepEqual(callbacks.getView().desktop, { injected: true }); assert.equal(reads, 1);
  callbacks.onSession({ ...session, valid: false }); assert.equal(closes, 1); assert.equal(prepared, 1);
});

test('common orchestration contains no Windows implementation knowledge', () => {
  for (const file of ['runtime.mjs', 'remote-control.mjs', 'process-model.mjs', 'process-watch.mjs',
    'platform-process.mjs', 'folder-trust.mjs', 'run-finder.mjs', 'cli-markers.mjs', 'cli-adapters.mjs', 'cli.mjs', '../../hooks/extract.mjs']) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /process\.platform|conhost|\.exe['"]|Get-CimInstance|powershell\.exe|remote-desktop\.json|--remote-guard|C--automation|codex-win32|pc-windows-msvc|\\\\\.\\pipe\\|resolve\([^\n]*toLowerCase\(|replace\([^\n]*toLowerCase\(/, file);
  }
});
