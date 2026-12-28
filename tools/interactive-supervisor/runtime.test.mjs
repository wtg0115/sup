import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { startSession, sendCommand, atomicJson, processWaitText } from './runtime.mjs';
import { saveStore } from './preset-store.mjs';
import { INITIAL } from './preset-model.mjs';
const wait = async fn => {
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) { const result = fn(); if (result) return result; await new Promise(r => setTimeout(r, 20)); }
  throw new Error('Expected event was not observed');
};
const read = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };

test('process wait message shows at most two counted image names and remaining count',()=>{
  assert.equal(processWaitText(2,['node.exe']),'작업 프로세스 2개 대기(node.exe 외 1) · 조용하면 30초마다 다시 확인');
  const text=processWaitText(4,['node.exe','powershell.exe','third.exe']);
  assert.match(text,/node\.exe · powershell\.exe 외 2/);assert.doesNotMatch(text,/third/);
  assert.equal(processWaitText(0,[]).includes('()'),false);
});
test('twenty real child-process handovers wait for exit, persist commands and preserve the active chain', async t => {
  for (let attempt = 0; attempt < 20; attempt++) {
    const root = mkdtempSync(join(tmpdir(), 'interactive-runtime-')), folder = join(root, 'run'), presetsFile = join(root, 'presets.json');
    saveStore(presetsFile, { version: 1, slots: structuredClone(INITIAL), selected: 0, terminalMode: 'same-position' }, null);
    const children = []; t.after(() => { for (const child of children) if (child.exitCode === null) child.kill(); });
    const definition = { adapter: 'mock-signals', mockOptions: ['--controlled'] };
    const done = startSession({ folder, project: root, presetsFile, allowPipes: true,
      definitions: { 'claude-code': definition, codex: definition },
      spawnImpl: (cmd, args, opts) => { assert.equal(opts.stdio, 'inherit'); assert.equal(opts.shell, false); assert.equal(opts.detached, false);
        const child = spawn(cmd, args, { ...opts, stdio: 'ignore' }); children.push(child); return child; } });
    const stateFile = join(folder, 'state.json');
    await wait(() => read(stateFile)?.alive);
    assert.equal(read(stateFile).preset_name, 'Claude 먼저');
    assert.equal('presets' in read(stateFile), false);
    assert.equal('presets_file' in read(stateFile), false);
    if (attempt === 0) {
      // The queue must keep working after its per-poll batch limit is exceeded.
      const ids = Array.from({ length: 70 }, () => sendCommand(folder, 'cancel'));
      await wait(() => ids.every(id => read(join(folder, 'receipts', id + '.json'))));
      assert.equal(children.length, 1);
    }
    const id = sendCommand(folder, 'switch');
    await wait(() => read(join(folder, 'receipts', id + '.json'))?.ok);
    assert.equal(children.length, 1); assert.equal(children[0].exitCode, null);
    // Re-delivering the same request file cannot spawn twice.
    assert.equal(read(stateFile).phase, 'awaiting-exit');
    // Atomic: mock-cli polls this file every 20 ms and a torn read would exit 1 (1/20 failed under load, 10-19).
    atomicJson(join(folder, 'child-1', 'finish.json'), { code: 0 });
    await wait(() => read(stateFile)?.generation === 2 && read(stateFile)?.alive);
    assert.equal(children.length, 2); assert.equal(children[0].exitCode, 0);
    assert.equal(read(stateFile).backend, 'codex'); assert.equal(read(stateFile).handoff.has_transcript, false);
    // A switch asked for by a command is manual; a run without a transcript says so on the first line.
    if (attempt === 0) {
      const note = readFileSync(join(folder, 'handoff-1.md'), 'utf8');
      assert.match(note, /^!!! 이전 세션의 대화 기록을 못 읽었다/); assert.match(note, /^# 수동 전환 인계$/m);
    }
    const exitId = sendCommand(folder, 'quit'); await wait(() => read(join(folder, 'receipts', exitId + '.json'))?.ok);
    atomicJson(join(folder, 'child-2', 'finish.json'), { code: 0 });
    assert.equal((await done).phase, 'stopped'); assert.equal(read(stateFile).running, false);
    assert.throws(() => sendCommand(folder, 'switch'), /연결/);
    assert.ok(children.every(child => child.exitCode === 0));
  }
});

test('failed snapshot replacement removes only its temporary file', () => {
  const root = mkdtempSync(join(tmpdir(), 'atomic-state-')), destination = join(root, 'occupied');
  mkdirSync(destination); writeFileSync(join(destination, 'keep.txt'), 'keep');
  assert.throws(() => atomicJson(destination, { value: 1 }));
  assert.deepEqual(readdirSync(root), ['occupied']);
  assert.equal(readFileSync(join(destination, 'keep.txt'), 'utf8'), 'keep');
});

// 10-19 18:28: the run ended but state.json kept running=true. A reader holding the file (overlay, a VM share)
// makes the replace fail with EPERM; the last write of a run has no next heartbeat to repair it.
test('a snapshot replace waits out a reader that holds the file open', { skip: process.platform !== 'win32' }, async () => {
  const root = mkdtempSync(join(tmpdir(), 'atomic-busy-')), file = join(root, 'state.json');
  atomicJson(file, { running: true });
  const holder = spawn(process.execPath, ['-e', `const fs=require('fs');const fd=fs.openSync(${JSON.stringify(file)},'r');process.stdout.write('open');setTimeout(()=>fs.closeSync(fd),400)`], { stdio: ['ignore', 'pipe', 'ignore'] });
  await new Promise(r => holder.stdout.once('data', r));
  atomicJson(file, { running: false });
  assert.equal(read(file).running, false);
  assert.deepEqual(readdirSync(root), ['state.json']);
  await new Promise(r => holder.once('exit', r));
});
