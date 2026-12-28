import test from 'node:test';
import assert from 'node:assert/strict';
import { signalState, liveView } from './signal-adapter.mjs';
import { CLIS, versionInfo } from './cli-adapters.mjs';
const VERIFIED_VERSION = CLIS.codex.versions.verified[0];
const now = Date.parse('2026-10-18T00:00:00Z');
const row = (kind, fields = {}) => ({ schema: 1, source: 'claude', kind, session_key: 'current', received_at: new Date(now).toISOString(), ...fields });
const win = (minutes = 300) => ({ used_percent: 23, resets_at: now / 1000 + 3600, window_minutes: minutes });
const opts = { now, startedAt: now - 10, alive: true };
test('fresh Claude usage and busy/idle signals retain the active session only', () => {
  const rows = [row('SessionStart'), row('status', { short: win() }), row('UserPromptSubmit'), row('Stop', { session_key: 'old' })];
  const state = signalState('claude-signals', rows, opts);
  assert.equal(state.phase, 'running'); assert.equal(state.short.remaining_percent, 77); assert.equal(state.long, null);
  rows.push(row('Stop')); assert.equal(signalState('claude-signals', rows, opts).phase, 'idle');
});
test('Stop and SessionEnd hooks never release the terminal before actual child exit', () => {
  const rows = [row('SessionStart'), row('Stop'), row('SessionEnd')];
  assert.equal(signalState('claude-signals', rows, opts).terminal_released, false);
  assert.equal(signalState('claude-signals', rows, { ...opts, alive: false }).terminal_released, true);
});
test('stale, reset, future, malformed and exited readings cannot show a live percentage', () => {
  const rows = [row('SessionStart'), row('status', { short: win() })];
  for (const options of [{ ...opts, now: now + 91000 }, { ...opts, alive: false }]) assert.equal(signalState('claude-signals', rows, options).short, null);
  for (const value of [{ ...win(), resets_at: now / 1000 }, { ...win(), used_percent: -1 }, { ...win(), used_percent: '23' }])
    assert.equal(signalState('claude-signals', [row('SessionStart'), row('status', { short: value })], opts).short, null);
  assert.equal(signalState('claude-signals', [row('SessionStart'), row('status', { short: win(), received_at: new Date(now + 10000).toISOString() })], opts).short, null);
});
test('Codex weekly primary and missing short window stay separate; wrong pool stays unknown', () => {
  const start = row('SessionStart', { source: 'codex-observer', version: VERIFIED_VERSION });
  const usage = row('status', { source: 'codex-account-rpc', pools: [{ pool: 'codex', short: null, long: win(10080) }], ordinary_usage_allowed: true });
  const state = signalState('codex-signals', [start, usage], opts);
  assert.equal(state.short, null); assert.equal(state.long.used_percent, 23);
  usage.pools[0].pool = 'other'; assert.equal(signalState('codex-signals', [start, usage], opts).long, null);
});
test('old run evidence, observer faults and unsupported versions fail closed', () => {
  assert.equal(signalState('claude-signals', [row('SessionStart', { received_at: new Date(now - 10000).toISOString() }), row('status', { short: win() })], opts).usage_fresh, false);
  assert.equal(signalState('claude-signals', [row('SessionStart'), row('status', { short: win() }), row('ObserverError')], opts).short, null);
  // 10-27: an unknown version still fails closed, but at the runtime's gate (cli-adapters.mjs versions), not here: its signals
  // are kept as they are — they are the material for checking that version.
  const unknown = signalState('codex-signals', [row('SessionStart', { version: 'new' })], opts);
  assert.equal(unknown.observer_healthy, true); assert.equal(unknown.version, 'new');
  assert.equal(versionInfo('codex', unknown.version).verified, false);
});
test('dead manager heartbeat removes cached gauges from the view', () => {
  const snapshot = { running: true, heartbeat_at: new Date(now).toISOString(), observation: { short: win(), long: null, usage_fresh: true, observed_at: new Date(now).toISOString() } };
  assert.equal(liveView(snapshot, now).connected, true);
  const dead = liveView(snapshot, now + 6000); assert.equal(dead.connected, false); assert.equal(dead.observation.short, null);
  assert.equal(snapshot.observation.short.used_percent, 23);
  snapshot.observation.observed_at = new Date(now - 89000).toISOString();
  assert.equal(liveView(snapshot, now + 2000).observation.short, null);
});

test('verified Codex account usage is visible before the first conversation without inventing a session', () => {
  const ready = row('ObserverReady', { source: 'codex-observer', session_key: undefined, version: VERIFIED_VERSION });
  const usage = row('status', { source: 'codex-account-rpc', session_key: undefined,
    pools: [{ pool: 'codex', short: null, long: win(10080) }], ordinary_usage_allowed: true });
  const state = signalState('codex-signals', [ready, usage], opts);
  assert.equal(state.phase, 'awaiting-prompt');
  assert.equal(state.session_bound, false); assert.equal(state.observer_healthy, false);
  assert.equal(state.long.used_percent, 23); assert.equal(state.short, null);
  assert.equal(state.terminal_released, false); assert.equal(state.automatic_switching, false);
  assert.equal(signalState('codex-signals', [usage], opts).long, null);
  // 10-27: the version is the runtime's call — a session of a version off the verified list still shows its usage. A meter
  // that could not start shows none and says so.
  const later = row('SessionStart', { source: 'codex-observer', version: '0.164.0' });
  assert.equal(signalState('codex-signals', [ready, later, usage], opts).long.used_percent, 23);
  assert.equal(signalState('codex-signals', [ready, later, usage], opts).version, '0.164.0');
  const down = signalState('codex-signals', [row('MeterUnavailable', { source: 'codex-observer', session_key: undefined }), ready, usage], opts);
  assert.equal(down.long, null); assert.equal(down.meter_unavailable, true);
  assert.equal(signalState('codex-signals', [ready, usage], opts).meter_unavailable, false);
  assert.equal(signalState('codex-signals', [ready, usage, row('ObserverError')], opts).long, null);
  assert.equal(signalState('codex-signals', [ready, usage, row('UsageUnavailable')], opts).long, null);
});

test('Claude version comes from its bound status line when SessionStart has no version', () => {
  const state = signalState('claude-signals', [row('SessionStart'),
    row('status', { version: '2.1.281', short: win() }),
    row('status', { session_key: 'unrelated', version: 'other' })], opts);
  assert.equal(state.version, '2.1.281');
});

test('automatic handoff requires a completed prompt; new input and failure revoke it', () => {
  const rows=[row('SessionStart'),row('Stop')];
  assert.equal(signalState('claude-signals',rows,opts).normal_stop_at,null);
  rows.push(row('UserPromptSubmit'),row('Stop'));
  assert.equal(signalState('claude-signals',rows,opts).normal_stop_at,now);
  rows.push(row('UserPromptSubmit'));
  assert.equal(signalState('claude-signals',rows,opts).normal_stop_at,null);
  rows.push(row('StopFailure'),row('Stop'));
  assert.equal(signalState('claude-signals',rows,opts).normal_stop_at,null);
});
test('Codex completion evidence matches the actual active turn', () => {
  const r=(kind,fields={})=>row(kind,{source:'codex-live-rollout',...fields});
  const rows=[r('SessionStart',{version:VERIFIED_VERSION}),r('TurnStart',{turn_key:'a'}),r('UserPromptSubmit'),r('Stop',{turn_key:'b'})];
  assert.equal(signalState('codex-signals',rows,opts).normal_stop_at,null);
  rows.push(r('Stop',{turn_key:'a'})); assert.equal(signalState('codex-signals',rows,opts).normal_stop_at,now);
  rows.push(r('TurnStart',{turn_key:'c'})); assert.equal(signalState('codex-signals',rows,opts).normal_stop_at,null);
});
test('a tool call or dialog after Stop revokes it; the new turn\'s own Stop re-arms', () => {
  const base = () => [row('SessionStart'), row('UserPromptSubmit'), row('Stop')];
  for (const extra of [row('PreToolUse'), row('PermissionRequest'), row('Notification', { notification_type: 'permission_prompt' }),
    row('Notification', { notification_type: 'other' })]) {
    const s = signalState('claude-signals', [...base(), extra], opts);
    assert.equal(s.normal_stop_at, null); assert.equal(s.phase, 'running');
  }
  const idle = signalState('claude-signals', [...base(), row('Notification', { notification_type: 'idle_prompt' })], opts);
  assert.equal(idle.normal_stop_at, now); assert.equal(idle.awaiting_permission, false);
  // A turn woken without a prompt still counts once it completes.
  assert.equal(signalState('claude-signals', [...base(), row('PreToolUse'), row('Stop')], opts).normal_stop_at, now);
});
test('an open dialog is reported until the turn ends, never after exit', () => {
  const rows = [row('SessionStart'), row('UserPromptSubmit'), row('PreToolUse')];
  assert.equal(signalState('claude-signals', rows, opts).awaiting_permission, false);
  rows.push(row('PermissionRequest')); assert.equal(signalState('claude-signals', rows, opts).awaiting_permission, true);
  rows.push(row('PreToolUse')); assert.equal(signalState('claude-signals', rows, opts).awaiting_permission, true);
  assert.equal(signalState('claude-signals', rows, { ...opts, alive: false }).awaiting_permission, false);
  rows.push(row('Stop')); assert.equal(signalState('claude-signals', rows, opts).awaiting_permission, false);
});
