import { SIGNAL_CHANNELS } from './cli-adapters.mjs';
import { createHash } from 'node:crypto';
import { codexRecord, windowReading } from './signal-model.mjs';

// The spike's own pin (tools/interactive-spike/codex-live.mjs). sup reads cli-adapters.mjs versions, not this.
export const VERIFIED_VERSION = '0.163.0';
export const FRESH_MS = 90_000;
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v);
export const privateKey = v => typeof v === 'string' && v.length > 0
  ? createHash('sha256').update(v).digest('hex').slice(0, 20) : null;
const pool = id => id === SIGNAL_CHANNELS.rollout.pool ? 'codex' : id == null ? 'unspecified' : `other-${privateKey(id)}`;
const reached = new Set(['rate_limit_reached', 'workspace_owner_credits_depleted',
  'workspace_member_credits_depleted', 'workspace_owner_usage_limit_reached', 'workspace_member_usage_limit_reached']);

// Only metering fields survive. Account ids, plan details, messages and credits do not.
export function usageFromRpc(result, now = Date.now()) {
  if (!object(result)) throw new Error('Invalid usage response');
  const multi = object(result.rateLimitsByLimitId);
  const entries = multi ? Object.entries(result.rateLimitsByLimitId) : [[result.rateLimits?.limitId, result.rateLimits]];
  const pools = entries.filter(([, v]) => object(v)).map(([id, value]) => {
    const windows = [value.primary, value.secondary].filter(v => object(v) && Number.isFinite(v.windowDurationMins) && v.windowDurationMins > 0)
      .map(v => windowReading({ used_percent: v.usedPercent, resets_at: v.resetsAt }, 'used_percent', v.windowDurationMins, now)).filter(Boolean);
    const mismatch = multi && value.limitId != null && value.limitId !== id;
    return { pool: mismatch ? 'invalid-pool' : pool(id), windows,
      short: windows.find(v => v.window_minutes === 300) ?? null,
      long: windows.find(v => v.window_minutes === 10080) ?? null,
      limit_reached: reached.has(value.rateLimitReachedType) ? value.rateLimitReachedType : null };
  });
  return { schema: 1, source: 'codex-account-rpc', kind: 'status', received_at: new Date(now).toISOString(),
    pools, ordinary_usage_allowed: typeof result.ordinaryUsageAllowed === 'boolean' ? result.ordinaryUsageAllowed : null };
}

export function classifyError(info) {
  if (['rateLimitExceeded', 'usageLimitExceeded', 'rate_limit_exceeded', 'usage_limit_exceeded'].includes(info)) return 'rate_limit';
  if (['unauthorized', 'authentication_failed'].includes(info)) return 'authentication_failed';
  if (['serverOverloaded', 'server_overloaded'].includes(info)) return 'overloaded';
  if (['contextWindowExceeded', 'context_window_exceeded', 'sessionBudgetExceeded', 'session_budget_exceeded'].includes(info)) return 'context_limit';
  if (object(info)) {
    for (const k of ['httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected', 'responseTooManyFailedAttempts',
      'http_connection_failed', 'response_stream_connection_failed', 'response_stream_disconnected', 'response_too_many_failed_attempts']) {
      const status = info[k]?.httpStatusCode ?? info[k]?.http_status_code;
      if (status === 429) return 'rate_limit';
      if (status === 401 || status === 403) return 'authentication_failed';
    }
  }
  return 'unknown';
}

export function rolloutSignal(input, session, now = Date.now()) {
  if (!object(input) || input.type !== 'event_msg' || !object(input.payload) || !session) return null;
  const observed = Date.parse(input.timestamp);
  if (!Number.isFinite(observed) || observed < session.started_ms - 2000 || observed > now + 10_000) return null;
  const p = input.payload;
  const base = { schema: 1, source: 'codex-live-rollout', received_at: new Date(now).toISOString(),
    observed_at: new Date(observed).toISOString(), session_key: session.key, turn_key: privateKey(p.turn_id) };
  if (p.type === 'task_started') return { ...base, kind: 'TurnStart' };
  if (p.type === 'user_message' || (p.type === 'item_completed' && p.item?.type === 'UserMessage'))
    return { ...base, kind: 'UserPromptSubmit' };
  if (p.type === 'task_complete') return p.error != null
    ? { ...base, kind: 'StopFailure', error: classifyError(p.error?.codex_error_info ?? p.error?.codexErrorInfo ?? p.error) }
    : { ...base, kind: 'Stop' };
  if (p.type === 'turn_aborted') return { ...base, kind: 'Interrupt' };
  if (p.type === 'error') return { ...base, kind: 'StopFailure', error: classifyError(p.codex_error_info ?? p.error?.codex_error_info) };
  if (p.type === 'token_count') {
    const value = codexRecord(input);
    if (!value) return null;
    return { ...base, kind: 'rollout-status', pool: value.pool,
      short: value.short, long: value.long };
  }
  return null;
}

export function liveState(rows, now = Date.now()) {
  const session = rows.find(r => r.kind === 'SessionStart');
  const key = session?.session_key;
  let phase = session ? 'idle' : 'starting';
  let activeTurn = null, normalStop = false, interrupted = false, promptSeen = false, turnSeen = false;
  let ended = false, exitCode = null, failure = null, usage = null, issue = false;
  for (const r of rows) {
    if (r.kind === 'ObserverError') issue = true;
    if (r.kind === 'status' && r.source === SIGNAL_CHANNELS.rollout.rpc) usage = r;
    if (r.kind === 'UsageUnavailable') usage = null;
    if (!key || r.session_key !== key) continue;
    if (r.kind === 'UserPromptSubmit' && activeTurn && (!r.turn_key || r.turn_key === activeTurn)) promptSeen = true;
    if (r.kind === 'TurnStart' && r.turn_key) { phase = 'running'; activeTurn = r.turn_key; turnSeen = true; failure = null; }
    if (r.kind === 'StopFailure' && (!r.turn_key || r.turn_key === activeTurn)) { phase = 'failed'; failure = r.error; }
    if (r.kind === 'Interrupt' && activeTurn && (!r.turn_key || r.turn_key === activeTurn)) {
      interrupted = true; phase = 'interrupted'; activeTurn = null;
    }
    if (r.kind === 'Stop' && r.turn_key && r.turn_key === activeTurn && !failure) {
      normalStop = true; phase = 'idle'; activeTurn = null;
    }
    if (r.kind === 'SessionEnd') { ended = true; phase = 'exited'; exitCode = r.exit_code; }
  }
  const measured = usage ? Date.parse(usage.received_at) : NaN;
  const fresh = Number.isFinite(measured) && measured <= now + 1000 && now - measured <= FRESH_MS;
  const selected = fresh ? usage.pools.find(p => p.pool === SIGNAL_CHANNELS.rollout.pool) ?? usage.pools.find(p => p.pool === 'unspecified') : null;
  const valid = v => v && v.resets_at * 1000 > now && !v.expired ? v : null;
  const short = valid(selected?.short), long = valid(selected?.long);
  const allowed = fresh ? usage.ordinary_usage_allowed : null;
  return { schema: 1, generated_at: new Date(now).toISOString(), backend: 'codex', session_key: key ?? null, phase,
    cli_version: session?.version ?? null, version_verified: session?.version === VERIFIED_VERSION,
    turn_started: turnSeen, prompt_seen: promptSeen, normal_stop_seen: normalStop, interrupt_seen: interrupted,
    session_ended: ended, exit_code: exitCode, last_error: failure,
    usage: { source: 'account/rateLimits/read', fresh, observed_at: fresh ? usage.received_at : null,
      valid_until: fresh ? new Date(Math.min(measured + FRESH_MS, ...[short,long].filter(Boolean).map(w=>w.resets_at * 1000))).toISOString() : null,
      short, long, ordinary_usage_allowed: allowed, limit_reached: selected?.limit_reached ?? null },
    observer_healthy: !issue,
    // Quota exhaustion is not proof of a failed turn; a normal Stop is not process exit.
    terminal_released: ended && exitCode === 0,
    automatic_switching: 'not-implemented' };
}

export function assessCodex(rows) {
  const endMs = rows.length ? Date.parse(rows.at(-1).received_at) : Date.now();
  const state = liveState(rows, Number.isFinite(endMs) ? endMs : Date.now());
  const observed = rows.some(r => r.kind === 'status' && r.pools?.some(p =>
    ['codex', 'unspecified'].includes(p.pool) && [p.short,p.long].some(v => v && !v.expired)));
  const normal = state.normal_stop_seen && state.turn_started && state.prompt_seen;
  return { schema: 1, gate: state.version_verified && state.observer_healthy && normal && observed && state.session_ended && state.exit_code === 0 ? 'pass' : 'incomplete',
    usage_signal: observed ? 'observed' : 'not-observed', normal_stop_signal: normal ? 'observed' : 'not-observed',
    rate_limit_failure: rows.some(r => r.kind === 'StopFailure' && r.error === 'rate_limit') ? 'observed' : 'not-observed',
    live_before_exit: rows.some(r => r.kind === 'Stop' && r.process_alive === true),
    state, lifecycle_interface: 'version-pinned-local-rollout', usage_interface: 'official-app-server-rpc' };
}
