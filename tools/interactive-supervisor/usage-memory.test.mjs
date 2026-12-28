import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rememberUsage, usageView, previousClaude, MEMORY_STALE_MS } from './usage-memory.mjs';
import { startSession, sendCommand, atomicJson } from './runtime.mjs';
import { prepareProvider } from './providers.mjs';
import { spawn } from 'node:child_process';
const now = Date.parse('2026-11-12T03:00:00Z');
const window = (minutes, n = 40) => ({ window_minutes: minutes, used_percent: n, resets_at: now / 1000 + 300 });
const observation = { usage_fresh: true, observed_at: new Date(now).toISOString(), short: window(300), long: window(10080) };
test('usage memory keeps both backends, reset times and the last fresh reading', () => {
  let m = rememberUsage({}, 'claude-code', observation);
  m = rememberUsage(m, 'codex', { ...observation, short: null });
  assert.equal(m['claude-code'].short.resets_at, now / 1000 + 300);
  assert.equal(m.codex.short, null);
  assert.deepEqual(rememberUsage(m, 'claude-code', { ...observation, usage_fresh: false }), m);
  assert.deepEqual(rememberUsage(m, 'claude-code', { ...observation, observed_at: new Date(now - 1).toISOString() }), m);
});
test('both usage labels expose missing Codex five-hour window, reset expiry and stale age honestly', () => {
  const m = rememberUsage(rememberUsage({}, 'claude-code', observation), 'codex', { ...observation, short: window(60) });
  const view = usageView(m, now);
  assert.match(view.claude, /Claude.*5시간.*40%.*풀림/s);
  assert.match(view.codex, /Codex.*5시간: 정보 없음/s);
  assert.doesNotMatch(JSON.stringify(view), /resets_at|short|long/);
  assert.match(usageView(m, now + MEMORY_STALE_MS + 1).claude, /낡은 값/);
  assert.match(usageView(m, now + 301000).claude, /지난 창.*현재 사용량 모름/);
});
test('previous runs recover latest Claude status without treating old or future data as fresh', () => {
  const root = mkdtempSync(join(tmpdir(), 'usage-history-'));
  const run = join(root, 'old', 'child-1', 'collector'); mkdirSync(run, { recursive: true });
  const rows = [ { schema: 1, source: 'claude', kind: 'SessionStart', session_key: 'a', received_at: new Date(now - 1000).toISOString() },
    { schema: 1, source: 'claude', kind: 'status', session_key: 'a', received_at: new Date(now).toISOString(), short: window(300), long: window(10080) },
    { schema: 1, source: 'claude', kind: 'status', session_key: 'a', received_at: new Date(now + 50000).toISOString(), short: window(300,99) } ];
  writeFileSync(join(run, 'signals.jsonl'), rows.map(r => JSON.stringify(r)).join('\n') + '\n{partial');
  assert.equal(previousClaude(root, now)['claude-code'].short.used_percent, 40);
  assert.match(usageView(previousClaude(root, now + MEMORY_STALE_MS + 50001), now + MEMORY_STALE_MS + 50001).claude, /낡은 값/);
  const runtime = readFileSync(new URL('./runtime.mjs', import.meta.url), 'utf8');
  assert.match(runtime, /kind: 'usage-memory'/);
  assert.match(runtime, /usage_memory:/);
  assert.match(readFileSync(new URL('./Overlay.cs', import.meta.url), 'utf8'), /usage_labels/);
});
test('a session retains Claude usage after switching to Codex and logs recovered readings', async t => {
  const root = mkdtempSync(join(tmpdir(), 'usage-session-')), folder = join(root, 'run');
  const children = []; t.after(() => children.forEach(c => { if (c.exitCode === null) c.kill(); }));
  const definition = { adapter: 'mock-signals', mockOptions: ['--controlled'] };
  const done = startSession({ folder, project: root, allowPipes: true, returnAtMinutes: 0.001,
    definitions: { 'claude-code': definition, codex: definition },
    prepareImpl: async (def, options) => {
      const p = await prepareProvider(def, options), at = Date.now();
      const codex = options.childDir.endsWith('child-2');
      p.adapter = codex ? 'codex-signals' : 'claude-signals';
      p.rows.push({ schema: 1, source: codex ? 'codex-observer' : 'claude', kind: 'SessionStart', session_key: 's', received_at: new Date(at).toISOString() });
      const w = m => ({ window_minutes: m, used_percent: codex ? 12 : 37, resets_at: at / 1000 + 3600 });
      p.rows.push({ schema: 1, source: codex ? 'codex-account-rpc' : 'claude', kind: 'status', session_key: 's', received_at: new Date(at).toISOString(),
        short: w(300), long: w(10080), pools: [{ pool: 'codex', short: null, long: w(10080) }] });
      if (codex) for (const kind of ['TurnStart', 'UserPromptSubmit', 'Stop'])
        p.rows.push({ schema: 1, source: 'codex-observer', kind, session_key: 's', turn_key: 'turn1', received_at: new Date(at).toISOString(), prompt_shape: 'text' });
      return p;
    }, spawnImpl: (cmd, args, opts) => { const c = spawn(cmd, args, { ...opts, stdio: 'ignore' }); children.push(c); return c; } });
  const state = () => { try { return JSON.parse(readFileSync(join(folder, 'state.json'), 'utf8')); } catch { return null; } };
  const wait = async fn => { const end = Date.now() + 8000; while (Date.now() < end) { if (fn()) return; await new Promise(r => setTimeout(r, 25)); } throw new Error('session condition missing'); };
  await wait(() => state()?.usage_memory?.['claude-code']);
  sendCommand(folder, 'switch'); await wait(() => state()?.pending === 'switch');
  atomicJson(join(folder, 'child-1', 'finish.json'), { code: 0 });
  await wait(() => state()?.usage_memory?.codex);
  assert.equal(state().usage_memory['claude-code'].short.used_percent, 37);
  assert.match(state().usage_labels.codex, /5시간: 정보 없음/);
  assert.match(readFileSync(join(folder, 'events.jsonl'), 'utf8'), /"kind":"usage-memory"/);
  await wait(() => readFileSync(join(folder, 'events.jsonl'), 'utf8').includes('"kind":"return-decision"'));
  await new Promise(r => setTimeout(r, 500));
  const returns = readFileSync(join(folder, 'events.jsonl'), 'utf8').trim().split('\n').map(JSON.parse).filter(r => r.kind === 'return-decision');
  assert.equal(returns.length, 1); assert.equal(returns[0].reason, 'wait-short'); assert.equal(returns[0].record_only, true);
  assert.equal(returns[0].test_at,null);assert.equal(state().return_test_at,null,'manual departure never starts ReturnAt');
  assert.equal(state().backend, 'codex'); assert.equal(state().pending, null); assert.equal(children.length, 2);
  sendCommand(folder, 'quit'); await wait(() => state()?.pending === 'quit');
  atomicJson(join(folder, 'child-2', 'finish.json'), { code: 0 }); await done;
});
