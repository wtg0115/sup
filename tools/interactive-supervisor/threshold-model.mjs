// Automatic switching is off for a turn someone typed into, not for the whole CLI (10-20 decision).
// The test run and the real run differ only in the threshold.
// Output after Stop only restarts the 3 s quiet interval: the after-response UI keeps drawing small frames
// (10-19 234909: status line Stop+0.5 s, an effort hint cleared at Stop+6.1 s) and that blocked /exit for good.
// New turns are told by the hooks. The backup for a missed hook is a large frame no input caused (relay
// `last_big_output_at`) later than this after Stop; the final answer itself is drawn just after the Stop hook.
export const OUTPUT_GRACE_MS = 1500;
// A typed prompt's hook comes this soon after its Enter [추정 — the Enter-to-hook gap was not measured; hook start ~0.1 s].
export const SUBMIT_WINDOW_MS = 3000;
// After a turn a person submitted, the overlay counts down this long before /exit; any key cancels that turn.
export const COUNTDOWN_MS = 10_000;
// A Stop that reported background tasks is not the end of the work: /exit would clean them up (docs). Wait for the
// wake-up turn, at most this long (10-20 decision B), unless a usage window is already at 100%.
export const BACKGROUND_WAIT_MS = 30 * 60_000;
// A person who has not touched a key this long is away (10-21 decision): a half-written line is moved into the handoff.
export const AWAY_KEY_MS = 10 * 60_000;
const atLimit = o => ['short', 'long'].some(k => Number.isFinite(o[k]?.used_percent) && o[k].used_percent >= 100);
// null: hold. { background, why }: go anyway, and say in the handoff that background work was cut off.
// The Stop's count is null when the CLI sent no field (2.1.281 always sends one) — unknown counts as running.
function backgroundHold(o, now, { limitForces }) {
  const count = o.stop_background;
  if (count === 0) return { hold: false, forced: null };
  const waited = now - o.normal_stop_at, limit = limitForces && atLimit(o);
  if (!limit && waited < BACKGROUND_WAIT_MS) return { hold: true, decision: { ready: false, reason: 'background-running', background: count ?? null, waited_ms: waited } };
  return { hold: false, forced: { background: count ?? null, why: limit ? 'limit' : 'timeout' } };
}
const percent = n => Number.isFinite(n) && n >= 0 && n <= 100;
// A number applies to both windows (test runs). An object gives each window its own limit; a missing one never triggers.
export function thresholdLimits(threshold) {
  if (percent(threshold)) return { short: threshold, long: threshold };
  if (!threshold || typeof threshold !== 'object') return null;
  const limits = { short: percent(threshold.short) ? threshold.short : null, long: percent(threshold.long) ? threshold.long : null };
  return limits.short === null && limits.long === null ? null : limits;
}
// Is the CLI's input line empty? Its text cannot be read, so it is inferred from key times without content:
// untouched (no key ever), submitted (the last key was a plain Enter and a typed prompt's hook followed it),
// otherwise typed — a half-written line may be there, so /exit must not be sent. Unknown counts as typed.
export function inputBox(t, o) {
  if (t?.input_epoch === 0) return 'untouched';
  if (!Number.isFinite(t?.last_key_at) || !Number.isFinite(t?.last_enter_at) || t.last_enter_at <= 0) return 'typed';
  if (t.last_key_at !== t.last_enter_at) return 'typed';
  const matched = (o?.prompt_submits ?? []).some(p => p.typed && p.at >= t.last_enter_at - 250 && p.at <= t.last_enter_at + SUBMIT_WINDOW_MS);
  return matched ? 'submitted' : 'typed';
}
// 10-27 011331: Codex's folder-trust screen was answered with Enter and that key counted as typing in the input line. Keys
// while a CLI's own folder-trust screen is open, and the one that closes it, went to that screen, not the input line.
// base: { epoch } — the relay's key count when the screen was seen closed (runtime). Keys are counted again from there;
// none since reads as untouched. The relay's own fields stay as they are (an /exit request carries its real count).
export function keysAfter(t, base) {
  if (!t || !Number.isFinite(base?.epoch) || !Number.isFinite(t.input_epoch) || t.input_epoch < base.epoch) return t;
  const epoch = t.input_epoch - base.epoch;
  return { ...t, input_epoch: epoch, ...(epoch === 0 ? { last_key_at: 0, last_enter_at: 0 } : {}) };
}
// What the screen says about the input line (screen-model readInputLine: { state: empty|typed|unknown, length }) beside
// the key times (10-21 decision). empty → it is empty, whatever the keys suggest (Backspace cleared it, a dialog was
// answered with Enter): 'cleared', which counts down like a submitted turn. typed → someone's words are there: held,
// unless the person is away (away mode, or no key for AWAY_KEY_MS) — then 'draft': moved into the handoff, cleared, and
// only then /exit. unknown or no screen → the key times alone, as before.
function lineBox(t, o, { screen, away, now }) {
  const keys = inputBox(t, o);
  if (screen?.state === 'typed') {
    const idle = !(t?.last_key_at > 0) || now - t.last_key_at >= AWAY_KEY_MS;
    return away || idle ? 'draft' : 'typed';
  }
  if (screen?.state === 'empty' && keys === 'typed') return 'cleared';
  return keys;
}
// The CLI finished a turn normally, its input line is empty, no dialog is open and the screen has been quiet for 3 s.
function quietTurn({ observation: o, transport: t, now, screen = null, away = false, force = false }) {
  if (!t || !Number.isFinite(Date.parse(t.heartbeat_at)) || now - Date.parse(t.heartbeat_at) > 1500 || Date.parse(t.heartbeat_at) > now + 1000 || !t.alive)
    return { ready: false, reason: 'transport-unavailable' };
  if (t.protocol_pending) return { ready: false, reason: 'input-pending' };
  if (t.exit_requested) return { ready: false, reason: 'exit-requested' };
  if (o?.awaiting_permission) return { ready: false, reason: 'awaiting-permission' };
  // A CLI window sup never answers (screen-model hold, 11-11): named by its kind, not taken for typing or for a menu.
  if (screen?.why === 'dialog' && screen.hold) return { ready: false, reason: screen.hold };
  if (o?.observer_error) return { ready: false, reason: 'observer-error' };
  const box = lineBox(t, o, { screen, away, now });
  if (box === 'typed' && !force) return { ready: false, reason: 'user-input', ...(screen?.state === 'typed' ? { typed: screen.length } : {}) };
  if (!o?.observer_healthy || !o.session_bound || o.phase !== 'idle' || !Number.isFinite(o.normal_stop_at))
    return { ready: false, reason: 'waiting-for-completed-turn' };
  // A relay that does not report large frames cannot back up the hooks, so it never counts as quiet.
  if (!Number.isFinite(t.last_big_output_at)) return { ready: false, reason: 'transport-unavailable' };
  if (t.last_big_output_at > o.normal_stop_at + OUTPUT_GRACE_MS) return { ready: false, reason: 'output-after-stop' };
  const quietAt = Math.max(o.normal_stop_at, t.last_output_at ?? now);
  // The relay skips a status write that loses a race with a reader, and the runtime may hold a value up to 1 s old.
  // A screen report older than the newest hook may miss frames drawn since (10-20: /exit went out 0.05 s after a frame).
  const behind = Number.isFinite(o.last_signal_at) && Date.parse(t.heartbeat_at) < o.last_signal_at;
  return { ready: true, remaining_ms: Math.max(behind ? 100 : 0, 3000 - (now - quietAt)), box };
}
// The countdown is a person's chance to cancel, not a wait for a still screen (10-21 decision). It starts the moment a
// submitted turn has ended over the threshold with no dialog and no background work; the 3 s quiet interval runs inside
// it, and only after it ends does a still-busy screen add time. These reasons only stop its clock — the relay's status
// could not be read, or an input sequence is half in — they say nothing about the turn. Anything else starts it over
// for the turn it belongs to (a key cancels that turn, a new turn, a dialog, a large frame, background work).
const PAUSES = new Set(['transport-unavailable', 'input-pending']);
// countdown: { turn, left, at } — the caller's memory of this turn's countdown (null before): the Stop it belongs to,
// the time left and when that was last counted. Each decision returns the next one; a decision without it ends it.
// warned: the turn that ended got the usage warning (11-04, KB B32). It was told to finish its step and end, so its end is
// the switch point even below the threshold — by the same rules (countdown, keys, dialogs, background work, the lock). The
// threshold stays the latest line, for a turn the warning never reached.
export function thresholdDecision({ threshold, observation: o, transport: t, now, hasNext, pending, alive, countdown = null, screen = null, away = false, warned = false }) {
  const limits = thresholdLimits(threshold);
  if (!limits) return { ready: false, reason: 'disabled' };
  if (!alive || !hasNext || pending) return { ready: false, reason: 'inactive' };
  // Paused: the time left stays, the clock restarts from now.
  const paused = d => countdown ? { ...d, countdown: { ...countdown, at: now }, countdown_ms: countdown.left, paused: true } : d;
  const quiet = quietTurn({ observation: o, transport: t, now, screen, away });
  const sameTurn = !!countdown && countdown.turn === o?.normal_stop_at;
  // A key cancels that turn for good: remembered, so clearing the line afterwards does not start it again.
  if (quiet.reason === 'user-input' && sameTurn) return { ...quiet, countdown: { ...countdown, cancelled: true } };
  if (!quiet.ready) return PAUSES.has(quiet.reason) ? paused(quiet) : quiet;
  // A familiar binary fingerprint cannot prove every future screen. Never turn an unread screen into permission to exit.
  // null is the legacy mock/no-screen input; an actual reader reports unknown explicitly.
  if (screen?.state === 'unknown') return { ready: false, reason: 'screen-unread' };
  if (sameTurn && countdown.cancelled) return { ready: false, reason: 'user-input', countdown };
  // The status line's usage aged out during a running countdown is not a new turn either.
  if (!o.usage_fresh) return paused({ ready: false, reason: 'waiting-for-completed-turn' });
  const over = ['short', 'long'].some(k => limits[k] !== null && Number.isFinite(o[k]?.used_percent) && o[k].used_percent >= limits[k]);
  if (!over && !warned) return { ready: false, reason: 'below-threshold' };
  const bg = backgroundHold(o, now, { limitForces: true });
  if (bg.hold) return bg.decision;
  const go = { ready: true, reason: over ? 'threshold' : 'warned', remaining_ms: 0, ...(bg.forced ? { forced_background: bg.forced } : {}),
    ...(quiet.box === 'draft' ? { draft: screen.length } : {}) };
  // A turn without any key (first prompt from a file, a wake-up) — or a person away — switches after the quiet interval.
  if (quiet.box !== 'submitted' && quiet.box !== 'cleared') return quiet.remaining_ms ? { ready: false, reason: 'settling', remaining_ms: quiet.remaining_ms } : go;
  // Any key once the countdown runs cancels the turn — the screen being empty does not change that (10-21 decision).
  if (sameTurn && Number.isFinite(countdown.epoch) && t.input_epoch !== countdown.epoch)
    return { ready: false, reason: 'user-input', countdown: { ...countdown, cancelled: true } };
  const left = sameTurn ? Math.max(0, countdown.left - Math.max(0, now - countdown.at)) : COUNTDOWN_MS;
  const next = { turn: o.normal_stop_at, left, at: now, epoch: sameTurn && Number.isFinite(countdown.epoch) ? countdown.epoch : t.input_epoch };
  if (left) return { ready: false, reason: 'countdown', remaining_ms: left, countdown_ms: left, countdown: next };
  if (quiet.remaining_ms) return { ready: false, reason: 'settling', remaining_ms: quiet.remaining_ms, countdown_ms: 0, countdown: next };
  // Kept on a go too: the check again after the input lock (10-21) must not start the countdown over.
  return { ...go, countdown: next };
}
// 12-01 225526·231859: a forced quit waited for good when no turn had ever ended (no prompt sent, or a turn whose end never
// came — Codex with its payment cut). A forced quit only (user decision 12-01): with no completed turn it goes on what the
// screen shows — an input line (empty or with words, no menu or dialog) and no output for this long. Codex and Claude redraw
// their elapsed time every second while a turn runs, so a running turn never gets here. The runtime still reads the process
// tree afresh before /exit (forced_no_turn); a new process or an unread tree holds. The automatic switch never uses this.
export const FORCED_QUIET_MS = 10_000;
function noTurnQuit(hold, t, now, screen) {
  if ((screen?.state !== 'empty' && screen?.state !== 'typed') || screen.why === 'menu' || screen.why === 'dialog') return hold;
  if (!Number.isFinite(t?.last_output_at) || now - t.last_output_at < FORCED_QUIET_MS) return hold;
  return { ready: true, reason: 'quit-forced-no-turn', remaining_ms: 0, forced_no_turn: true, ...(screen.state === 'typed' ? { clear: screen.length } : {}) };
}
// A requested quit sends /exit only at the same safe point as a switch. Usage does not matter and there is no
// countdown — a person asked for it — but a possibly half-typed input line still blocks it.
// screen: as for a switch, except that a quit has no handoff to move a half-written line into — 'draft' holds too.
// force: quit pressed a second time (10-27 decision: whatever held the first — words in the box, a box that cannot be read,
// the key times, background work) or `sup quit -Force`. It ends the CLI anyway: words seen in the box are cleared first
// (clear: their length — a quit has no handoff, they go nowhere) and background work is cut off (said in the log). It never
// skips a permission or selection window (the person closes it), a turn still running or the quiet interval. Nor can it clear
// what it cannot see: an unreadable box whose last key was not a plain Enter holds — the relay would refuse /exit then too.
export function quitDecision({ observation, transport, now, alive, force = false, screen = null }) {
  if (!alive) return { ready: false, reason: 'inactive' };
  if (force && (screen?.why === 'menu' || screen?.why === 'dialog')) return { ready: false, reason: screen.hold ?? 'awaiting-permission' };
  const quiet = quietTurn({ observation, transport, now, screen, force });
  if (!quiet.ready) return force && quiet.reason === 'waiting-for-completed-turn' ? noTurnQuit(quiet, transport, now, screen) : quiet;
  let clear = null;
  if (quiet.box === 'typed' || quiet.box === 'draft') {
    if (!force) return { ready: false, reason: 'user-input', typed: screen.length };
    if (screen?.state === 'typed') clear = screen.length;
    else if (!(transport.last_enter_at > 0 && transport.last_key_at === transport.last_enter_at)) return { ready: false, reason: 'unreadable-line' };
  }
  // "Work is never cut off" holds for background tasks too; usage does not matter to a quit, so only the wait limit ends it.
  const bg = backgroundHold(observation, now, { limitForces: false });
  if (bg.hold && !force) return bg.decision;
  const cut = bg.hold ? { forced_background: { background: bg.decision.background, why: 'quit-forced' } } : bg.forced ? { forced_background: bg.forced } : {};
  return { ready: quiet.remaining_ms === 0, reason: quiet.remaining_ms ? 'settling' : 'quit', remaining_ms: quiet.remaining_ms, ...cut, ...(clear ? { clear } : {}) };
}
