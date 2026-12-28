import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startSession, sendCommand, atomicJson } from './runtime.mjs';
const read = p => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
async function wait(fn) { const end = Date.now() + 8000; while (Date.now() < end) { const r = fn(); if (r) return r; await new Promise(r => setTimeout(r, 20)); } throw new Error('remote runtime timeout'); }
async function run(t, remoteConfig) {
  const project = mkdtempSync(join(tmpdir(), 'remote-runtime-')), folder = join(project, 'run'), children = [];
  t.after(() => { for (const c of children) if (c.exitCode === null) c.kill(); });
  const definition = { adapter: 'mock-signals', mockOptions: ['--controlled'] };
  const done = startSession({ folder, project, allowPipes: true, remoteConfig, definitions: { 'claude-code': definition, codex: definition }, spawnImpl(cmd, args, opts) { const c = spawn(cmd, args, { ...opts, stdio: 'ignore' }); children.push(c); return c; } });
  await wait(() => read(join(folder, 'state.json'))?.alive);
  const command = async fields => { const id = sendCommand(folder, 'remote', fields); return await wait(() => read(join(folder, 'receipts', id + '.json'))); };
  const finish = async () => { atomicJson(join(folder, 'child-1', 'finish.json'), { code: 0 }); return await done; };
  return { folder, project, command, finish };
}
test('remote disabled does not create remote state, events or a listener and existing commands still work', async t => {
  const s = await run(t, { enabled: false });
  const status = await s.command({ action: 'status' }); assert.equal(status.ok, true); assert.equal(status.enabled, false);
  assert.ok(!existsSync(join(s.project, 'remote'))); assert.ok(!readdirSync(s.folder).some(n => n.startsWith('remote')));
  assert.ok(!readFileSync(join(s.folder, 'events.jsonl'), 'utf8').includes('remote-'));
  sendCommand(s.folder, 'quit'); await s.finish();
});
test('PC commands start pair list and stop remote; quit closes it without waiting for the child', async t => {
  const s = await run(t);
  const on = await s.command({ action: 'on', settings: { origin: 'https://sup.example.ts.net', host: '127.0.0.1', port: 0 } });
  assert.equal(on.ok, true); assert.equal(on.enabled, true);
  const bad = await s.command({ action: 'pair', codeHash: 'bad' }); assert.equal(bad.ok, false);
  assert.equal((await s.command({ action: 'devices' })).devices.length, 0);
  assert.equal((await s.command({ action: 'pair', codeHash: 'a'.repeat(64) })).ok, true);
  const page = await fetch('http://127.0.0.1:' + on.port); assert.equal(page.status, 401); await page.text();
  sendCommand(s.folder, 'quit');
  await wait(() => read(join(s.folder, 'state.json'))?.quit_requested);
  await assert.rejects(() => fetch('http://127.0.0.1:' + on.port));
  assert.equal((await s.command({ action: 'on', settings: { origin: 'https://sup.example.ts.net', port: 0 } })).ok, false);
  await s.finish();
});
test('ending sup closes an enabled listener even without a quit command', async t => {
  const s = await run(t), on = await s.command({ action: 'on', settings: { origin: 'https://sup.example.ts.net', port: 0 } });
  assert.equal(on.enabled, true); await s.finish();
  await assert.rejects(() => fetch('http://127.0.0.1:' + on.port));
});
test('remote CLI uses the local queue and prints the pairing code without storing its plaintext', async t => {
  const s = await run(t);
  await s.command({ action: 'on', settings: { origin: 'https://sup.example.ts.net', port: 0 } });
  const result = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./cli.mjs', import.meta.url)), 'remote', '--action', 'pair', '--run', s.folder], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; for (const stream of [child.stdout, child.stderr]) stream.on('data', b => out += b.toString()); child.on('error', reject); child.on('exit', code => resolve({ code, out }));
  });
  assert.equal(result.code, 0, result.out); const code = result.out.match(/폰 등록 코드\(3분·한 번만\): ([A-Za-z0-9_-]+)/)?.[1]; assert.ok(code);
  for (const name of readdirSync(join(s.folder, 'commands'))) assert.ok(!readFileSync(join(s.folder, 'commands', name), 'utf8').includes(code));
  await s.finish();
});
