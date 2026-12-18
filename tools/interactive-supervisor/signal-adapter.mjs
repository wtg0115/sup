import { profileFor, SIGNAL_CHANNELS } from './cli-adapters.mjs';
import { liveState } from './codex-live-model.mjs';
const FRESH = 90_000;
// A tool call or an open dialog means a turn is running, even one that started without a prompt
// (a finished background command wakes Claude). `idle_prompt` is the idle state itself.
const activity = r => r.kind === 'PreToolUse' || r.kind === 'PermissionRequest' || (r.kind === 'Notification' && r.notification_type !== 'idle_prompt');
const dialog = r => activity(r) && r.kind !== 'PreToolUse';
function cleanWindow(value, minutes, now) {
  if (!value || value.window_minutes !== minutes || !Number.isFinite(value.used_percent) || value.used_percent < 0 || value.used_percent > 100
      || !Number.isFinite(value.resets_at) || value.resets_at * 1000 <= now || value.expired) return null;
  return { used_percent: value.used_percent, remaining_percent: 100 - value.used_percent,
    resets_at: value.resets_at, window_minutes: minutes };
}
export function signalState(adapter, rows, { startedAt, now, alive }) {
  // A run-specific file is required. Earlier sessions and future-dated rows are never active evidence.
  const profile=profileFor(adapter);
  const valid = rows.filter(r => r?.schema === 1 && Date.parse(r.received_at) >= startedAt - 1000 && Date.parse(r.received_at) <= now + 1000);
  const session = valid.find(r => r.kind === 'SessionStart' && r.session_key);
  const same = valid.filter(r => r.session_key === session?.session_key || r.source === SIGNAL_CHANNELS.rollout.rpc || r.kind === 'UsageUnavailable' || r.kind === 'ObserverError');
  let phase = 'unknown', usage = null, healthy = !!session, meterHealthy = false, version = null, error = null, awaiting = false;
  // The Codex usage meter could not start (10-27): no usage is shown and the runtime turns switching off for this child.
  const meterDown = valid.some(r => r.kind === 'MeterUnavailable');
  if (profile?.signals.mode === 'rollout') {
    const state = liveState(same, now);
    phase = state.phase; usage = state.usage; version = state.cli_version;
    // The version is not judged here (10-27): signals of any version are kept; the runtime decides with cli-adapters.mjs.
    healthy = healthy && state.observer_healthy; error = state.last_error;
    const ready = valid.find(r => r.source === SIGNAL_CHANNELS.rollout.observer && r.kind === 'ObserverReady');
    // The account meter exists before the CLI persists its first conversation; being ready never makes a lifecycle event.
    meterHealthy = state.observer_healthy && !meterDown && (!!session || !!ready);
    if (!session && ready) phase = 'awaiting-prompt';
  } else if (profile?.signals.mode === 'hooks') {
    phase = session ? 'idle' : 'starting'; version = session?.version ?? null;
    for (const r of same) {
      if (r.source !== profile.signals.source || !session || r.session_key !== session.session_key) continue;
      if (r.kind === 'UserPromptSubmit') { phase = 'running'; error = null; awaiting = false; }
      if (activity(r)) phase = 'running';
      // Cleared only when the turn ends; approving a tool fires no hook we observe.
      if (dialog(r)) awaiting = true;
      if (r.kind === 'Stop' && r.stop_hook_active !== true) { phase = 'idle'; awaiting = false; }
      if (r.kind === 'StopFailure') { phase = 'failed'; error = r.error; awaiting = false; }
      if (r.kind === 'SessionEnd') { phase = 'ending'; awaiting = false; }
      if (r.kind === 'status') {
        usage = { observed_at: r.received_at, short: r.short, long: r.long };
        if (typeof r.version === 'string') version = r.version;
      }
    }
    healthy = healthy && !same.some(r => r.kind === 'ObserverError');
    meterHealthy = healthy;
  } else if (adapter === 'mock-signals') {
    phase = session ? 'idle' : 'starting'; healthy = true;
  } else throw new Error('Unknown signal adapter');
  const measured = Date.parse(usage?.observed_at), fresh = alive && meterHealthy && Number.isFinite(measured) && now - measured <= FRESH && measured <= now + 1000;
  const short = fresh ? cleanWindow(usage.short, 300, now) : null, long = fresh ? cleanWindow(usage.long, 10080, now) : null;
  // stopBackground: the background task count the turn-ending Stop reported. Claude Code 2.1.281 always sends the
  // field; a Claude Stop without it is unknown (null). Codex has no such tasks.
  let normalStopAt = null, turn = null, prompted = false, stopBackground = null;
  // Prompt submissions, newest last: `typed` only for a text prompt (not a background wake-up, not unknown).
  const submits = [];
  for (const r of same) {
    if (!session || r.session_key !== session.session_key) continue;
    if (r.kind === 'UserPromptSubmit') submits.push({ at: Date.parse(r.received_at), typed: r.prompt_shape === 'text' });
    if (r.kind === 'UserPromptSubmit' || activity(r)) { prompted = true; normalStopAt = null; }
    if (r.kind === 'TurnStart') { turn = r.turn_key; normalStopAt = null; }
    if (['StopFailure','Interrupt','SessionEnd'].includes(r.kind)) { normalStopAt = null; prompted = false; turn = null; }
    if (r.kind === 'Stop' && r.stop_hook_active !== true && prompted
        && (profile?.signals.mode === 'hooks' || (profile?.signals.needsTurnKey && turn && r.turn_key === turn))) {
      normalStopAt = Date.parse(r.received_at); prompted = false; turn = null;
      stopBackground = Number.isInteger(r.background_tasks) && r.background_tasks >= 0 ? r.background_tasks : profile?.signals.mode === 'hooks' ? null : 0;
    }
  }
  // The first observer fault, as a category. One fault disables automatic switching for this child for good.
  const fault = same.find(r => r.kind === 'ObserverError');
  return { phase: alive ? phase : 'exited', observer_healthy: healthy, session_bound: !!session, version,
    observer_error: fault ? (typeof fault.reason === 'string' ? fault.reason : 'unknown') : null,
    // The newest hook row: a screen report older than this cannot vouch for what was drawn since.
    last_signal_at: same.reduce((m, r) => Math.max(m, Date.parse(r.received_at) || 0), 0) || null,
    normal_stop_at: alive && phase === 'idle' ? normalStopAt : null, stop_background: normalStopAt === null ? null : stopBackground, awaiting_permission: alive && awaiting, prompt_submits: submits.slice(-20),
    short, long, observed_at: fresh ? usage.observed_at : null, usage_fresh: fresh && !!(short || long),
    error, meter_unavailable: meterDown, terminal_released: !alive, automatic_switching: false };
}
export function liveView(snapshot, now = Date.now()) {
  const age = now - Date.parse(snapshot?.heartbeat_at);
  const connected = Number.isFinite(age) && age >= -1000 && age <= 5000 && snapshot?.running === true;
  const view = structuredClone(snapshot ?? { running: false });
  view.connected = connected;
  if (!connected && view.observation) Object.assign(view.observation, { short: null, long: null, usage_fresh: false });
  if (connected && view.observation) {
    const measured = Date.parse(view.observation.observed_at);
    if (!Number.isFinite(measured) || now - measured > FRESH || measured > now + 1000)
      Object.assign(view.observation, { short: null, long: null, usage_fresh: false });
    view.observation.short = cleanWindow(view.observation.short, 300, now);
    view.observation.long = cleanWindow(view.observation.long, 10080, now);
  }
  return view;
}
