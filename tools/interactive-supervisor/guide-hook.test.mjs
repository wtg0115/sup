// The usage warning (10-21): a PostToolUse hook in the run's own settings tells the model once a turn to finish its step,
// record it and end the turn when usage passes the warning line. Synthetic signals only; no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { usageWarning, runUsage, USAGE_FRESH_MS, AWAY_DENIAL } from './guide-hook.mjs';
import { startSession, sendCommand, atomicJson } from './runtime.mjs';
import { saveStore } from './preset-store.mjs';
import { INITIAL } from './preset-model.mjs';
import { prepareProvider } from './providers.mjs';

const GUIDE = fileURLToPath(new URL('./guide-hook.mjs', import.meta.url));
const warn = { short: 80, long: 85 }, threshold = { short: 90, long: 95 };

test('below the line: nothing; at it: once a turn; past the threshold in the same turn: once more', () => {
  assert.deepEqual(usageWarning({ usage: { short: 79, long: 84 }, warn, threshold, turn: 't1' }), { text: null, memory: null });
  const first = usageWarning({ usage: { short: 81, long: 40 }, warn, threshold, turn: 't1' });
  assert.equal(first.text, '[supervisor] 5시간 사용량 81%(전환 기준 90%). 지금 단계만 끝내고 .sup 기록을 갱신·커밋한 뒤 턴을 끝내라. 새 단계는 시작하지 마라.');
  assert.deepEqual(first.memory, { turn: 't1', level: 1 });
  assert.equal(usageWarning({ usage: { short: 85, long: 40 }, warn, threshold, turn: 't1', memory: first.memory }).text, null, 'not again in the same turn');
  const over = usageWarning({ usage: { short: 91, long: 40 }, warn, threshold, turn: 't1', memory: first.memory });
  assert.match(over.text, /^\[supervisor\] 5시간 사용량 91%\(전환 기준 90%\)\. 전환 기준을 넘었다\. 지금 단계만 끝내고/);
  assert.equal(usageWarning({ usage: { short: 99, long: 40 }, warn, threshold, turn: 't1', memory: over.memory }).text, null, 'and then not again');
  assert.ok(usageWarning({ usage: { short: 82, long: 40 }, warn, threshold, turn: 't2', memory: over.memory }).text, 'a new turn warns again');
  assert.match(usageWarning({ usage: { short: 81, long: 86 }, warn, threshold, turn: 't3' }).text, /5시간 사용량 81%\(전환 기준 90%\) · 주간 사용량 86%\(전환 기준 95%\)/);
  assert.equal(usageWarning({ usage: { short: null, long: null }, warn, threshold, turn: 't1' }).text, null, 'unknown usage never warns');
});

test('usage older than five minutes or from an expired window is unknown; the turn is the last prompt', () => {
  const now = Date.parse('2026-10-21T10:00:00Z');
  const status = (ago, short) => ({ kind: 'status', received_at: new Date(now - ago).toISOString(), short, long: null });
  assert.deepEqual(runUsage([status(1000, { used_percent: 81 }), { kind: 'UserPromptSubmit', received_at: 'p1' }], now), { usage: { short: 81, long: null }, turn: 'p1' });
  assert.equal(runUsage([status(USAGE_FRESH_MS + 1, { used_percent: 81 })], now).usage.short, null);
  assert.equal(runUsage([status(1000, { used_percent: 81, expired: true })], now).usage.short, null);
  assert.equal(runUsage([], now).turn, 'start');
});

test('as Claude Code runs it: one JSON answer, then silence in that turn; below the line nothing at all', () => {
  const run = mkdtempSync(join(tmpdir(), 'guide-warn-'));
  writeFileSync(join(run, 'guide.json'), JSON.stringify({ warn, threshold }));
  const rows = usage => [{ kind: 'UserPromptSubmit', received_at: new Date().toISOString() },
    { kind: 'status', received_at: new Date().toISOString(), short: { used_percent: usage, window_minutes: 300 }, long: null }];
  const hook = () => spawnSync(process.execPath, [GUIDE, run, 'PostToolUse'], { input: '{"hook_event_name":"PostToolUse"}', encoding: 'utf8' });
  writeFileSync(join(run, 'signals.jsonl'), rows(50).map(r => JSON.stringify(r)).join('\n') + '\n');
  assert.deepEqual([hook().status, hook().stdout], [0, '']);
  writeFileSync(join(run, 'signals.jsonl'), rows(83).map(r => JSON.stringify(r)).join('\n') + '\n');
  const first = hook();
  assert.equal(first.status, 0);
  const out = JSON.parse(first.stdout).hookSpecificOutput;
  assert.deepEqual([out.hookEventName, /5시간 사용량 83%/.test(out.additionalContext)], ['PostToolUse', true]);
  assert.equal(hook().stdout, '', 'once a turn');
  // A run without guide.json (no warning line set) prints nothing and never fails the tool call.
  const bare = mkdtempSync(join(tmpdir(), 'guide-bare-'));
  const r = spawnSync(process.execPath, [GUIDE, bare, 'PostToolUse'], { input: '{}', encoding: 'utf8' });
  assert.deepEqual([r.status, r.stdout], [0, '']);
});

test('the runtime hands each CLI its warning line: config per backend, or the test override for both windows', async t => {
  const seen = [];
  for (const [warnings, warnAt] of [[{ 'claude-code': { short: 80, long: 85 }, codex: null }, null], [null, 10]]) {
    const root = mkdtempSync(join(tmpdir(), 'guide-runtime-')), folder = join(root, 'run'), presetsFile = join(root, 'presets.json');
    saveStore(presetsFile, { version: 1, slots: structuredClone(INITIAL), selected: 0, terminalMode: 'same-position' }, null);
    const children = []; t.after(() => { for (const c of children) if (c.exitCode === null) c.kill(); });
    const definition = { adapter: 'mock-signals', mockOptions: ['--controlled'] };
    const done = startSession({ folder, project: root, presetsFile, allowPipes: true, definitions: { 'claude-code': definition, codex: definition },
      thresholds: null, warnings, warnAt,
      prepareImpl: (def, opts) => { seen.push(opts.guide); return prepareProvider(def, opts); },
      spawnImpl: (cmd, args, opts) => { const c = spawn(cmd, args, { ...opts, stdio: 'ignore' }); children.push(c); return c; } });
    for (const deadline = Date.now() + 8000; Date.now() < deadline && !JSON.parse(readFileSync(join(folder, 'state.json'), 'utf8')).alive;) await new Promise(r => setTimeout(r, 20));
    const id = sendCommand(folder, 'quit');
    for (const deadline = Date.now() + 5000; Date.now() < deadline && !existsSync(join(folder, 'receipts', id + '.json'));) await new Promise(r => setTimeout(r, 20));
    atomicJson(join(folder, 'child-1', 'finish.json'), { code: 0 });
    await done;
  }
  assert.deepEqual(seen.map(g => ({ warn: g.warn, threshold: g.threshold })), [{ warn: { short: 80, long: 85 }, threshold: null }, { warn: { short: 10, long: 10 }, threshold: null }]);
  assert.ok(seen.every(g => /away.json$/.test(g.away_file)), 'and where the away-mode flag is');
});

// 10-25: under a test threshold the config warning line (80/85) sat above the test line (0), so the first tool call already
// said "over the switch line". A test threshold warns only with -Warn; the real thresholds keep their config line.
test('under a test threshold the warning comes only from -Warn; real thresholds keep the config warning line', async () => {
  const warnings = { 'claude-code': { short: 80, long: 85 }, codex: null }, real = { 'claude-code': { short: 90, long: 95 }, codex: null };
  const seen = [];
  for (const [autoThreshold, thresholds, warnAt] of [[0, null, null], [0, null, 1], [null, real, null], [null, real, 1]]) {
    const root = mkdtempSync(join(tmpdir(), 'guide-test-line-')), presetsFile = join(root, 'presets.json');
    saveStore(presetsFile, { version: 1, slots: structuredClone(INITIAL), selected: 0, terminalMode: 'same-position' }, null);
    const definition = { adapter: 'mock-signals' };
    // Only the guide handed to the first CLI is looked at: the CLI is never started.
    const state = await startSession({ folder: join(root, 'run'), project: root, presetsFile, allowPipes: true, definitions: { 'claude-code': definition, codex: definition },
      autoThreshold, thresholds, warnings, warnAt, ptyBridge: 'not-started',
      prepareImpl: (def, opts) => { seen.push({ warn: opts.guide.warn, threshold: opts.guide.threshold }); throw new Error('stop here'); } });
    assert.equal(state.phase, 'failed');
  }
  assert.deepEqual(seen, [
    { warn: null, threshold: { short: 0, long: 0 } },
    { warn: { short: 1, long: 1 }, threshold: { short: 0, long: 0 } },
    { warn: { short: 80, long: 85 }, threshold: { short: 90, long: 95 } },
    { warn: { short: 1, long: 1 }, threshold: { short: 90, long: 95 } },
  ]);
});

// 10-25 221302: the CLI is told .sup/ is already excluded only when the runtime's excludeSup put it there (or found it).
test('the runtime tells each CLI whether .sup/ is already in .git/info/exclude', async () => {
  const seen = [];
  for (const repo of [true, false]) {
    const root = mkdtempSync(join(tmpdir(), 'guide-sup-')), presetsFile = join(root, 'presets.json'), project = join(root, 'p');
    mkdirSync(project); if (repo) spawnSync('git', ['init', '-q'], { cwd: project });
    saveStore(presetsFile, { version: 1, slots: structuredClone(INITIAL), selected: 0, terminalMode: 'same-position' }, null);
    const definition = { adapter: 'mock-signals' };
    await startSession({ folder: join(root, 'run'), project, presetsFile, allowPipes: true, definitions: { 'claude-code': definition, codex: definition },
      prepareImpl: (def, opts) => { seen.push(opts.guide.sup_excluded); throw new Error('stop here'); } });
  }
  assert.deepEqual(seen, [true, false]);
});

// 10-21 decision: away mode denies what would wait for a person, never allows; off, the dialog shows and holds as before.
test('the PermissionRequest hook denies only in away mode, notes the tool name, and never answers allow', () => {
  const run = mkdtempSync(join(tmpdir(), 'guide-away-')), flag = join(run, 'away.json');
  writeFileSync(join(run, 'guide.json'), JSON.stringify({ warn: null, threshold: null, away_file: flag }));
  const hook = input => spawnSync(process.execPath, [GUIDE, run, 'PermissionRequest'], { input: JSON.stringify({ hook_event_name: 'PermissionRequest', tool_name: 'Bash', tool_input: { command: 'SECRET-COMMAND' }, ...input }), encoding: 'utf8' });
  writeFileSync(flag, JSON.stringify({ on: false }));
  assert.deepEqual([hook().status, hook().stdout], [0, ''], 'off: nothing — the dialog shows');
  assert.ok(!existsSync(join(run, 'denials.jsonl')));
  writeFileSync(flag, JSON.stringify({ on: true }));
  const r = hook();
  assert.equal(r.status, 0);
  assert.deepEqual(JSON.parse(r.stdout), { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: AWAY_DENIAL } } });
  assert.equal(AWAY_DENIAL, "supervisor 자리 비움이라 승인이 필요한 명령은 거절됨 — 승인 없이 할 수 있는 방법을 쓰거나, 이 단계는 건너뛰고 .sup/progress.md에 '못 함: <단계>'를 남기고 다음으로");
  const noted = readFileSync(join(run, 'denials.jsonl'), 'utf8');
  assert.match(noted, /"tool":"Bash"/); assert.doesNotMatch(noted, /SECRET-COMMAND/, 'the tool name only, never its input');
  // An unreadable flag is off, and nothing anywhere answers allow.
  writeFileSync(flag, '{ broken');
  assert.equal(hook().stdout, '');
  assert.doesNotMatch(readFileSync(GUIDE, 'utf8'), /behavior: 'allow'|"allow"/);
  // A usage line that is not set: PostToolUse stays silent with the same guide.json.
  assert.equal(spawnSync(process.execPath, [GUIDE, run, 'PostToolUse'], { input: '{}', encoding: 'utf8' }).stdout, '');
});

// 11-04: the warning also leaves a row for the runtime — the turn it was given in (that turn's end is a switch point) and the
// usage it was given at (beside the switch's usage it measures the real margin). Silence leaves nothing.
test('a warning given leaves one warnings.jsonl row with its turn and usage; no warning, no row', () => {
  const run = mkdtempSync(join(tmpdir(), 'guide-warned-'));
  writeFileSync(join(run, 'guide.json'), JSON.stringify({ warn: { short: 92, long: 96 }, threshold: { short: 95, long: 98 } }));
  const prompt = new Date().toISOString();
  const rows = usage => [{ kind: 'UserPromptSubmit', received_at: prompt },
    { kind: 'status', received_at: new Date().toISOString(), short: { used_percent: usage, window_minutes: 300 }, long: null }];
  const hook = () => spawnSync(process.execPath, [GUIDE, run, 'PostToolUse'], { input: '{}', encoding: 'utf8' });
  const warnings = () => { try { return readFileSync(join(run, 'warnings.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)); } catch { return []; } };
  writeFileSync(join(run, 'signals.jsonl'), rows(91).map(r => JSON.stringify(r)).join('\n') + '\n');
  hook(); assert.deepEqual(warnings(), [], 'below the line: no row');
  writeFileSync(join(run, 'signals.jsonl'), rows(93).map(r => JSON.stringify(r)).join('\n') + '\n');
  hook(); hook();
  const got = warnings();
  assert.equal(got.length, 1, 'once a turn, as the warning itself');
  assert.deepEqual({ turn: got[0].turn, level: got[0].level, usage: got[0].usage, warn: got[0].warn }, { turn: prompt, level: 1, usage: { short: 93, long: null }, warn: { short: 92, long: 96 } });
});
