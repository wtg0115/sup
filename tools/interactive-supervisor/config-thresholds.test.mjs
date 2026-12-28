// 11-04 decision (KB B32, B34): sup's own switch thresholds and warning lines, per backend, in config/backends.json `interactive`.
// The headless core's probe.threshold is frozen with it (v0.1) and no longer read here. Codex gets a 5-hour line too: it is used
// when the usage RPC gives a 300-minute window and never decides anything when it does not (11-10: only the weekly one was seen).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { configThresholds, configWarnings } from './cli.mjs';
import { thresholdDecision } from './threshold-model.mjs';
import { usageFromRpc } from './codex-live-model.mjs';

const REAL = fileURLToPath(new URL('../../config/backends.json', import.meta.url));
const project = mkdtempSync(join(tmpdir(), 'config-thresholds-'));

test('the real config: Claude and Codex 5-hour 95% / weekly 98%, warning lines 92% / 96%', () => {
  assert.deepEqual(configThresholds(REAL, project), { 'claude-code': { short: 95, long: 98 }, codex: { short: 95, long: 98 } });
  assert.deepEqual(configWarnings(REAL, project), { 'claude-code': { short: 92, long: 96 }, codex: { short: 92, long: 96 } });
  // The frozen headless values stay where they were and are not what sup uses.
  const claude = JSON.parse(readFileSync(REAL, 'utf8')).backends.find(b => b.id === 'claude-code');
  assert.deepEqual(claude.probe.threshold, { short: 0.90, long: 0.95 });
});

test('a backend without an interactive block has no threshold and no warning, whatever its probe says', () => {
  const cfg = JSON.parse(readFileSync(REAL, 'utf8'));
  for (const b of cfg.backends) delete b.interactive;
  const file = join(project, 'no-interactive.json'); writeFileSync(file, JSON.stringify(cfg));
  assert.deepEqual(configThresholds(file, project), { 'claude-code': null, codex: null });
  assert.deepEqual(configWarnings(file, project), { 'claude-code': null, codex: null });
});

test('a wrong interactive block stops the run instead of switching at a wrong line', () => {
  const bad = [
    { threshold: { short: 95, long: 0.98 } },                                   // a percent where a fraction goes
    { threshold: { short: 0.95 } },                                              // a window missing
    { threshold: { short: 0.95, long: 0.98 }, warn: { short: 0.96, long: 0.9 } }, // a warning line over its threshold
    { threshold: { short: 0, long: 0.98 } },
    'on',
  ];
  for (const interactive of bad) {
    const cfg = JSON.parse(readFileSync(REAL, 'utf8')); cfg.backends[1].interactive = interactive;
    const file = join(project, 'bad.json'); writeFileSync(file, JSON.stringify(cfg));
    assert.throws(() => configThresholds(file, project), /interactive/, JSON.stringify(interactive));
    assert.throws(() => configWarnings(file, project), /interactive/, JSON.stringify(interactive));
  }
});

// The same decision the runtime makes, on what Codex's usage RPC returned.
const now = Date.parse('2026-11-10T03:00:00Z');
const turn = observation => ({ threshold: { short: 95, long: 98 }, now, hasNext: true, alive: true, pending: null,
  transport: { alive: true, heartbeat_at: new Date(now).toISOString(), input_epoch: 0, last_output_at: now - 4000, last_big_output_at: 0 },
  observation: { phase: 'idle', observer_healthy: true, session_bound: true, usage_fresh: true, normal_stop_at: now - 4000, stop_background: 0, ...observation } });
// The codex pool of what the RPC returned (the one liveState reads).
const rpc = windows => usageFromRpc({ rateLimits: { limitId: 'codex', primary: windows[0] ?? null, secondary: windows[1] ?? null } }, now).pools[0];
const win = (mins, used) => ({ windowDurationMins: mins, usedPercent: used, resetsAt: Math.floor(now / 1000) + 3600 });

test('Codex: a 300-minute window from the RPC is judged at 95%; none, and only the weekly line decides', () => {
  const weeklyOnly = rpc([win(10080, 97)]);
  assert.equal(weeklyOnly.short, null, 'no 300-minute window: no 5-hour reading');
  assert.equal(thresholdDecision(turn({ short: weeklyOnly.short, long: weeklyOnly.long })).reason, 'below-threshold');
  const weeklyOver = rpc([win(10080, 98)]);
  assert.equal(thresholdDecision(turn({ short: weeklyOver.short, long: weeklyOver.long })).ready, true);
  const both = rpc([win(300, 95), win(10080, 40)]);
  assert.equal(both.short.used_percent, 95);
  assert.equal(thresholdDecision(turn({ short: both.short, long: both.long })).ready, true, 'the 5-hour window at its line switches');
  const under = rpc([win(300, 94), win(10080, 40)]);
  assert.equal(thresholdDecision(turn({ short: under.short, long: under.long })).reason, 'below-threshold');
});
