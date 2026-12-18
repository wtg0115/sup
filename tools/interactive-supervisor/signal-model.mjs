import { SIGNAL_CHANNELS } from './cli-adapters.mjs';
import { createHash } from 'node:crypto';

const EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'Stop', 'StopFailure', 'SessionEnd']);
const ERRORS = new Set(['rate_limit', 'overloaded', 'authentication_failed', 'oauth_org_not_allowed',
  'account_on_hold', 'billing_error', 'invalid_request', 'model_not_found', 'server_error',
  'max_output_tokens', 'cloud_credential_error', 'unknown']);
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const finite = value => typeof value === 'number' && Number.isFinite(value);
const key = value => typeof value === 'string' && value.length > 0
  ? createHash('sha256').update(value).digest('hex').slice(0, 20) : null;

export function windowReading(value, percentField, minutes, nowMs) {
  if (!object(value) || !finite(value[percentField]) || value[percentField] < 0 || value[percentField] > 100) return null;
  const reset = value.resets_at;
  if (!finite(reset) || reset <= 0) return null;
  return { used_percent: value[percentField], window_minutes: minutes,
    resets_at: reset, expired: reset * 1000 <= nowMs };
}

export function claudeRecord(input, kind, nowMs = Date.now()) {
  if (!object(input)) throw new Error('Expected a JSON object');
  if (kind !== 'status' && (!EVENTS.has(kind) || input.hook_event_name !== kind)) {
    throw new Error('Hook event does not match the configured event');
  }
  const limits = object(input.rate_limits) ? input.rate_limits : {};
  return {
    schema: 1, source: 'claude', received_at: new Date(nowMs).toISOString(), kind,
    session_key: key(input.session_id),
    has_transcript_path: typeof input.transcript_path === 'string' && input.transcript_path.length > 0,
    version: typeof input.version === 'string' && /^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(input.version) ? input.version : null,
    short: windowReading(limits.five_hour, 'used_percentage', 300, nowMs),
    long: windowReading(limits.seven_day, 'used_percentage', 10080, nowMs),
    error: kind === 'StopFailure' ? (ERRORS.has(input.error) ? input.error : 'unknown') : null,
    stop_hook_active: typeof input.stop_hook_active === 'boolean' ? input.stop_hook_active : null,
  };
}

// Turn-activity hooks used only by the interactive supervisor's auto-exit guard. They say that a turn
// is running or a dialog is open; tool names and inputs are never kept. claudeRecord still rejects them.
const ACTIVITY = new Set(['PreToolUse', 'PermissionRequest', 'Notification']);
const NOTIFICATIONS = new Set(['permission_prompt', 'idle_prompt', 'elicitation_dialog', 'auth_success']);
export function claudeActivityRecord(input, kind, nowMs = Date.now()) {
  if (!object(input) || !ACTIVITY.has(kind) || input.hook_event_name !== kind) throw new Error('Hook event does not match the configured event');
  return { schema: 1, source: 'claude', received_at: new Date(nowMs).toISOString(), kind, session_key: key(input.session_id),
    notification_type: kind === 'Notification' ? (NOTIFICATIONS.has(input.notification_type) ? input.notification_type : 'other') : null };
}

export function statusText(record) {
  const show = value => value && !value.expired ? `${Math.round(value.used_percent)}%` : '?';
  return `5h ${show(record.short)} | 7d ${show(record.long)}`;
}

export function codexRecord(input) {
  if (!object(input) || input.type !== 'event_msg' || input.payload?.type !== 'token_count') return null;
  const limits = input.payload.rate_limits;
  const observedMs = Date.parse(input.timestamp);
  if (!object(limits) || !Number.isFinite(observedMs)) return null;
  const windows = [limits.primary, limits.secondary]
    .filter(value => object(value) && finite(value.window_minutes) && value.window_minutes > 0)
    .map(value => windowReading(value, 'used_percent', value.window_minutes, observedMs)).filter(Boolean);
  return { schema: 1, source: 'codex-rollout', observed_at: new Date(observedMs).toISOString(),
    // A pool other than the shared codex pool must not silently become the account-wide gauge.
    pool: limits.limit_id === SIGNAL_CHANNELS.rollout.pool ? 'codex' : limits.limit_id == null ? 'unspecified' : 'other',
    windows, short: windows.find(value => value.window_minutes === 300) ?? null,
    long: windows.find(value => value.window_minutes === 10080) ?? null };
}

export function assessClaude(records) {
  const sessions = new Map();
  for (const record of records) {
    if (record?.schema !== 1 || record.source !== SIGNAL_CHANNELS.hooks.source || !record.session_key) continue;
    if (!sessions.has(record.session_key)) sessions.set(record.session_key, []);
    sessions.get(record.session_key).push(record);
  }
  const evidence = [...sessions.values()].map(rows => {
    let started = false;
    let promptSeen = false;
    let stopAfterPrompt = false;
    for (const row of rows) {
      if (row.kind === 'SessionStart') started = true;
      if (row.kind === 'UserPromptSubmit') promptSeen = true;
      if (row.kind === 'Stop' && promptSeen && row.stop_hook_active !== true) stopAfterPrompt = true;
    }
    const readings = rows.filter(row => row.kind === 'status');
    const shortSeen = readings.some(row => row.short && !row.short.expired);
    const longSeen = readings.some(row => row.long && !row.long.expired);
    return { session_key: rows[0].session_key, session_start: started,
      prompt_seen: promptSeen, stop_after_prompt: stopAfterPrompt,
      short_seen: shortSeen, long_seen: longSeen,
      session_end: rows.some(row => row.kind === 'SessionEnd'),
      failures: rows.filter(row => row.kind === 'StopFailure').map(row => row.error),
      rate_limit_signal: rows.some(row => row.kind === 'StopFailure' && row.error === 'rate_limit'),
      status_samples: readings.length,
      // This is evidence of side-channel signals, never proof of safe terminal switching.
      signal_gate: started && stopAfterPrompt && (shortSeen || longSeen) ? 'pass' : 'incomplete',
      both_windows: shortSeen && longSeen };
  });
  return { schema: 1, gate: evidence.some(row => row.signal_gate === 'pass') ? 'pass' : 'incomplete',
    sessions: evidence,
    usage_signal: evidence.some(row => row.short_seen || row.long_seen) ? 'observed' : 'missing',
    rate_limit_signal: evidence.some(row => row.rate_limit_signal) ? 'observed' : 'not-observed',
    normal_stop_signal: evidence.some(row => row.stop_after_prompt) ? 'observed' : 'not-observed',
    automatic_switching: 'not-tested', terminal_rendering: 'requires-visual-check' };
}
