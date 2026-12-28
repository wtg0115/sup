import test from 'node:test';
import assert from 'node:assert/strict';
import { thresholdDecision as decide, quitDecision as quit, inputBox, keysAfter, COUNTDOWN_MS, BACKGROUND_WAIT_MS, AWAY_KEY_MS, FORCED_QUIET_MS } from './threshold-model.mjs';
const now = 2_000_000_000_000; // large enough that "ten minutes ago" is still a real time
const good = () => ({ threshold: 0, now, hasNext: true, alive: true, pending: null,
  transport: { alive: true, heartbeat_at: new Date(now).toISOString(), input_epoch: 0, last_output_at: now - 4000, last_big_output_at: 0 },
  observation: { phase: 'idle', observer_healthy: true, session_bound: true, usage_fresh: true, normal_stop_at: now - 4000, stop_background: 0, short: { used_percent: 0 } } });
test('zero threshold needs a real completed turn and a quiet live transport', () => { assert.equal(decide(good()).ready, true); });
test('initial idle and unknown usage cannot trigger switching', () => {
  for (const change of [{ normal_stop_at: null }, { usage_fresh: false }, { session_bound: false }, { phase: 'running' }, { observer_healthy: false }]) {
    const x = good(); Object.assign(x.observation, change); assert.equal(decide(x).ready, false);
  }
});
test('keyboard input, stale transport, pending and final backend disarm automatic exit', () => {
  for (const [change, reason] of [[{ input_epoch: 1 }, 'user-input'], [{ protocol_pending: true }, 'input-pending'], [{ alive: false }, 'transport-unavailable'],
    [{ exit_requested: true }, 'exit-requested'], [{ heartbeat_at: new Date(now - 2000).toISOString() }, 'transport-unavailable']]) {
    const x = good(); Object.assign(x.transport, change); assert.deepEqual(decide(x), { ready: false, reason });
  }
  assert.equal(decide({ ...good(), pending: 'switch' }).ready, false);
  assert.equal(decide({ ...good(), hasNext: false }).ready, false);
});
test('fresh output restarts the three second quiet interval', () => {
  // Within the post-Stop grace; later output is a new turn (see output-after-stop below).
  const x = good(); x.observation.normal_stop_at = now - 1000; x.transport.last_output_at = now - 500;
  assert.deepEqual(decide(x), { ready: false, reason: 'settling', remaining_ms: 2500 });
});
test('threshold is explicit and both usage windows are considered', () => {
  assert.equal(decide({ ...good(), threshold: null }).ready, false);
  assert.equal(decide({ ...good(), threshold: 90 }).ready, false);
  const x = good(); x.threshold = 90; x.observation.long = { used_percent: 94 }; assert.equal(decide(x).ready, true);
});
test('an open permission dialog holds even above the threshold', () => {
  const x = good(); x.observation.awaiting_permission = true;
  assert.deepEqual(decide(x), { ready: false, reason: 'awaiting-permission' });
});
test('small output after Stop only restarts the quiet interval (10-19 234909 tail)', () => {
  // Stop, status line +0.5 s, effort hint cleared +6.1 s: ready 3 s after the last frame, never blocked.
  const x = good(); x.observation.normal_stop_at = now - 7000; x.transport.last_output_at = now - 7000 + 6100;
  assert.deepEqual(decide(x), { ready: false, reason: 'settling', remaining_ms: 2100 });
  x.transport.last_output_at = now - 3000; assert.equal(decide(x).ready, true);
  assert.equal(quit(x).ready, true);
});
test('a large frame no input caused, later than the final render, is a new turn', () => {
  const x = good(); x.observation.normal_stop_at = now - 6000; x.transport.last_big_output_at = now - 6000 + 1501;
  assert.deepEqual(decide(x), { ready: false, reason: 'output-after-stop' });
  assert.equal(quit(x).reason, 'output-after-stop');
  x.transport.last_big_output_at = now - 6000 + 1500; assert.equal(decide(x).ready, true);
  // A relay that does not report large frames is not trusted to be quiet.
  delete x.transport.last_big_output_at; assert.equal(decide(x).reason, 'transport-unavailable');
});
test('real thresholds are per window and a window without a limit never triggers', () => {
  const x = good(); x.threshold = { short: 90, long: 95 };
  x.observation.short = { used_percent: 89 }; x.observation.long = { used_percent: 94 };
  assert.equal(decide(x).reason, 'below-threshold');
  x.observation.long = { used_percent: 95 }; assert.equal(decide(x).ready, true);
  x.threshold = { short: null, long: 99 }; x.observation.short = { used_percent: 100 }; assert.equal(decide(x).reason, 'below-threshold');
  for (const threshold of [null, {}, { short: null, long: null }, { short: 120 }, -1]) assert.deepEqual(decide({ ...good(), threshold }), { ready: false, reason: 'disabled' });
});
test('a requested quit waits for the same quiet completed turn but ignores usage', () => {
  const x = good(); x.observation.usage_fresh = false; x.observation.short = null;
  assert.deepEqual(quit(x), { ready: true, reason: 'quit', remaining_ms: 0 });
  for (const [part, change, reason] of [['transport', { input_epoch: 1 }, 'user-input'], ['observation', { awaiting_permission: true }, 'awaiting-permission'],
    ['observation', { phase: 'running' }, 'waiting-for-completed-turn']]) {
    const y = good(); Object.assign(y[part], change); assert.equal(quit(y).reason, reason);
  }
  const z = good(); z.observation.normal_stop_at = now - 1000; z.transport.last_output_at = now - 1000;
  assert.deepEqual(quit(z), { ready: false, reason: 'settling', remaining_ms: 2000 });
});
// 10-20 decision A: switching is off for a turn someone typed into, not for the CLI.
const typed = (x, { key, enter, submits }) => { Object.assign(x.transport, { input_epoch: 5, last_key_at: key, last_enter_at: enter }); x.observation.prompt_submits = submits; return x; };
test('the input line counts as empty only with no key at all or right after a plain Enter that submitted a typed prompt', () => {
  const t = (key, enter) => ({ input_epoch: 3, last_key_at: key, last_enter_at: enter });
  const o = submits => ({ prompt_submits: submits });
  assert.equal(inputBox({ input_epoch: 0 }, o([])), 'untouched');
  assert.equal(inputBox(t(1000, 1000), o([{ at: 1200, typed: true }])), 'submitted');
  assert.equal(inputBox(t(1500, 1000), o([{ at: 1200, typed: true }])), 'typed', 'a key after the Enter');
  assert.equal(inputBox(t(1000, 1000), o([])), 'typed', 'an Enter no prompt followed (a dialog answer, an empty line)');
  assert.equal(inputBox(t(1000, 1000), o([{ at: 1200, typed: false }])), 'typed', 'a background wake-up is not a submit');
  assert.equal(inputBox(t(1000, 1000), o([{ at: 1000 + 3001, typed: true }])), 'typed', 'a prompt long after the Enter');
  assert.equal(inputBox({ input_epoch: 3 }, o([{ at: 1, typed: true }])), 'typed', 'a relay without key times');
});
const submittedTurn = () => typed(good(), { key: now - 9000, enter: now - 9000, submits: [{ at: now - 8800, typed: true }] });
const stop = now - 4000; // good()'s normal_stop_at
const running = (left, ago) => ({ turn: stop, left, at: now - ago });
test('a submitted turn counts down before /exit; a typed one does not switch; quit skips the countdown', () => {
  assert.deepEqual(decide(submittedTurn()), { ready: false, reason: 'countdown', remaining_ms: COUNTDOWN_MS, countdown_ms: COUNTDOWN_MS,
    countdown: { turn: stop, left: COUNTDOWN_MS, at: now, epoch: 5 } });
  assert.deepEqual(decide({ ...submittedTurn(), countdown: running(COUNTDOWN_MS, 4000) }).countdown, { turn: stop, left: COUNTDOWN_MS - 4000, at: now, epoch: 5 });
  assert.equal(decide({ ...submittedTurn(), countdown: running(1000, 1000) }).ready, true);
  assert.equal(quit(submittedTurn()).ready, true);
  const dirty = typed(good(), { key: now - 5000, enter: now - 9000, submits: [{ at: now - 8800, typed: true }] });
  // 10-21: the cancel is remembered for the turn (clearing the line afterwards does not start it again).
  assert.deepEqual(decide({ ...dirty, countdown: running(1000, 1000) }), { ready: false, reason: 'user-input', countdown: { ...running(1000, 1000), cancelled: true } }, 'a key cancels the turn');
  assert.equal(quit(dirty).reason, 'user-input');
  // No key ever (first prompt from a file): no countdown, as before.
  assert.deepEqual(decide(good()), { ready: true, reason: 'threshold', remaining_ms: 0 });
});
// 10-21 decision: the countdown is a chance to cancel. It starts at once and the quiet interval runs inside it.
test('the countdown starts at Stop and runs through small frames; a still-busy screen only adds time at its end', () => {
  const busy = submittedTurn(); busy.observation.normal_stop_at = now - 1000; busy.transport.last_output_at = now - 200;
  const started = decide(busy);
  assert.equal(started.reason, 'countdown', 'not settling first: the screen is not quiet yet but the countdown runs');
  assert.deepEqual(started.countdown, { turn: now - 1000, left: COUNTDOWN_MS, at: now, epoch: 5 });
  // Status line, effort hint, focus repaint: small frames during the countdown never put time back.
  const later = { ...busy, countdown: { turn: now - 1000, left: 6000, at: now - 1000 } };
  assert.deepEqual([decide(later).reason, decide(later).countdown_ms], ['countdown', 5000]);
  // Counted out but the last frame was 0.2 s ago: wait for quiet only, the overlay stays at 0.
  const out = decide({ ...busy, countdown: { turn: now - 1000, left: 300, at: now - 300 } });
  assert.deepEqual([out.ready, out.reason, out.remaining_ms, out.countdown_ms], [false, 'settling', 2800, 0]);
  const quietNow = submittedTurn(); // Stop 4 s ago, last frame 4 s ago
  assert.equal(decide({ ...quietNow, countdown: running(0, 300) }).ready, true);
});
test('an unreadable relay status or a half-read input pauses the countdown; nothing transient starts it over', () => {
  for (const [change, reason] of [[{ heartbeat_at: new Date(now - 2000).toISOString() }, 'transport-unavailable'], [{ protocol_pending: true }, 'input-pending']]) {
    const x = submittedTurn(); Object.assign(x.transport, change);
    const d = decide({ ...x, countdown: running(6000, 1000) });
    assert.deepEqual([d.ready, d.reason, d.paused, d.countdown_ms, d.countdown], [false, reason, true, 6000, { turn: stop, left: 6000, at: now }], reason);
    // Resumed: counting goes on from where it stood.
    assert.equal(decide({ ...submittedTurn(), countdown: d.countdown }).countdown_ms, 6000);
    // Without a countdown running it is the plain hold it always was.
    assert.deepEqual(decide(x), { ready: false, reason });
  }
  const stale = submittedTurn(); stale.observation.usage_fresh = false;
  assert.deepEqual([decide({ ...stale, countdown: running(6000, 1000) }).paused, decide({ ...stale, countdown: running(6000, 1000) }).countdown_ms], [true, 6000]);
});
test('a new turn, a dialog, a large frame or background work ends the countdown; a new turn starts its own', () => {
  const next = submittedTurn(); next.observation.normal_stop_at = now - 3500;
  assert.equal(decide({ ...next, countdown: running(2000, 1000) }).countdown_ms, COUNTDOWN_MS, 'a later Stop is a new turn: a full countdown');
  const dialog = submittedTurn(); dialog.observation.awaiting_permission = true;
  const big = submittedTurn(); big.transport.last_big_output_at = stop + 2000;
  const bg = submittedTurn(); bg.observation.stop_background = 1;
  const runningTurn = submittedTurn(); runningTurn.observation.phase = 'running';
  for (const [name, x] of Object.entries({ dialog, big, bg, runningTurn })) {
    const d = decide({ ...x, countdown: running(2000, 1000) });
    assert.ok(!d.ready && d.countdown === undefined && d.countdown_ms === undefined, name + ' ' + JSON.stringify(d));
  }
});
test('a screen report older than the newest hook cannot be called quiet', () => {
  // 10-20: the relay skipped status writes that lost a race with a reader; /exit went out 0.05 s after a frame.
  const x = good(); x.observation.last_signal_at = now - 100; x.transport.heartbeat_at = new Date(now - 200).toISOString();
  assert.deepEqual(decide(x), { ready: false, reason: 'settling', remaining_ms: 100 });
  x.transport.heartbeat_at = new Date(now - 50).toISOString(); assert.equal(decide(x).ready, true);
});
// 10-20 decision B: a Stop with background tasks still running holds the switch up to 30 min; a usage window at 100% does not wait.
test('background tasks at Stop hold the switch and the quit; the limit or 30 minutes ends the wait and marks it forced', () => {
  const bg = (count, waited, used = 50) => { const x = good(); x.observation.stop_background = count; x.observation.normal_stop_at = now - waited; x.transport.last_output_at = x.transport.last_big_output_at = now - waited; x.observation.short = { used_percent: used }; return x; };
  assert.deepEqual(decide(bg(1, 60_000)), { ready: false, reason: 'background-running', background: 1, waited_ms: 60_000 });
  assert.equal(decide(bg(null, 60_000)).reason, 'background-running', 'a Stop without the field counts as running');
  assert.equal(quit(bg(2, 60_000)).reason, 'background-running');
  assert.deepEqual(decide(bg(2, 60_000, 100)).forced_background, { background: 2, why: 'limit' });
  assert.equal(quit(bg(2, 60_000, 100)).reason, 'background-running', 'usage does not end a quit\'s wait');
  const late = decide(bg(1, BACKGROUND_WAIT_MS));
  assert.deepEqual([late.ready, late.forced_background], [true, { background: 1, why: 'timeout' }]);
  assert.equal(quit(bg(1, BACKGROUND_WAIT_MS)).ready, true);
  assert.equal(decide(bg(0, 60_000)).forced_background, undefined);
});

// 10-21 decision: a second quit during the background wait ends it anyway. Only that wait is skipped.
test('a forced quit skips the background wait and says the work was cut off; windows, a running turn and quiet still hold', () => {
  const bgTurn = () => { const x = good(); x.observation.stop_background = 2; return x; };
  assert.equal(quit(bgTurn()).reason, 'background-running');
  assert.deepEqual(quit({ ...bgTurn(), force: true }), { ready: true, reason: 'quit', remaining_ms: 0, forced_background: { background: 2, why: 'quit-forced' } });
  for (const [part, change, reason] of [['transport', { input_epoch: 1 }, 'unreadable-line'], ['observation', { awaiting_permission: true }, 'awaiting-permission'],
    ['transport', { last_output_at: now - 500 }, 'settling']]) {
    const y = bgTurn(); Object.assign(y[part], change); assert.equal(quit({ ...y, force: true }).reason, reason, reason);
  }
  assert.deepEqual(quit({ ...good(), force: true }), { ready: true, reason: 'quit', remaining_ms: 0 }, 'nothing to cut off');
});

// 10-21 decision: the input line read off the screen (screen-model) beside the key times.
const EMPTY = { state: 'empty', length: 0 }, TYPED = { state: 'typed', length: 7 }, UNKNOWN = { state: 'unknown', length: 0 };
test('an empty line on screen lets a turn go that the key times would hold; a key during its countdown still cancels', () => {
  // Typed, then Backspace to nothing: the key times say "typed" (the last key was not an Enter).
  const cleared = () => typed(good(), { key: now - 9000, enter: now - 20000, submits: [{ at: now - 19800, typed: true }] });
  assert.equal(decide(cleared()).reason, 'user-input', 'without the screen: held as before');
  assert.equal(decide({ ...cleared(), screen: UNKNOWN }).reason, 'user-input', 'an unread screen: the key times');
  const d = decide({ ...cleared(), screen: EMPTY });
  assert.deepEqual([d.reason, d.countdown_ms], ['countdown', COUNTDOWN_MS], 'empty: counted down like a submitted turn — someone was there');
  // A dialog answered with Enter (no prompt followed it): the same.
  const answered = typed(good(), { key: now - 9000, enter: now - 9000, submits: [] });
  assert.equal(decide({ ...answered, screen: EMPTY }).reason, 'countdown');
  // A key after the countdown began cancels the turn even though the line is still empty, and it stays cancelled.
  const keyed = cleared(); keyed.transport.input_epoch = 6;
  const cancelled = decide({ ...keyed, screen: EMPTY, countdown: d.countdown });
  assert.deepEqual([cancelled.reason, cancelled.countdown.cancelled], ['user-input', true]);
  assert.equal(decide({ ...keyed, screen: EMPTY, countdown: cancelled.countdown }).reason, 'user-input');
  // quit: empty is empty.
  assert.equal(quit({ ...cleared(), screen: EMPTY }).ready, true);
});
test('words on screen hold the turn while a person is near; away or idle 10 minutes they go into the handoff first', () => {
  const recent = () => typed(good(), { key: now - 9000, enter: now - 20000, submits: [{ at: now - 19800, typed: true }] });
  assert.deepEqual(decide({ ...recent(), screen: TYPED }), { ready: false, reason: 'user-input', typed: 7 });
  const awayMode = decide({ ...recent(), screen: TYPED, away: true });
  assert.deepEqual([awayMode.ready, awayMode.draft], [true, 7], 'away mode: switch, moving 7 cells of draft');
  const idle = typed(good(), { key: now - AWAY_KEY_MS, enter: now - AWAY_KEY_MS - 1000, submits: [] });
  assert.deepEqual([decide({ ...idle, screen: TYPED }).ready, decide({ ...idle, screen: TYPED }).draft], [true, 7], 'no key for 10 minutes');
  const nineMinutes = typed(good(), { key: now - AWAY_KEY_MS + 60_000, enter: 1, submits: [] });
  assert.equal(decide({ ...nineMinutes, screen: TYPED }).reason, 'user-input');
  // Words typed with no key ever recorded (the screen sees them, the keys do not): treated as unattended.
  assert.equal(decide({ ...good(), screen: TYPED }).draft, 7);
  // A quit has no handoff to move them into: held, even away.
  assert.equal(quit({ ...recent(), screen: TYPED }).reason, 'user-input');
  assert.equal(quit({ ...idle, screen: TYPED }).reason, 'user-input');
  // Control: an empty screen never drafts.
  assert.equal(decide({ ...idle, screen: EMPTY }).draft, undefined);
});
// 10-27 011331: the Enter that answered Codex's folder-trust screen counted as typing and held three quits. Keys up to the
// moment the screen closed are counted out; a key after it counts as before.
test('keys that answered a folder-trust screen are not input-line keys; keys after it still are', () => {
  const answered = () => typed(good(), { key: now - 60_000, enter: now - 60_000, submits: [] });
  assert.equal(quit(answered()).reason, 'user-input', 'control: counted as typing without the base');
  const base = { epoch: 5 }; // typed() leaves the count at 5, the same as when the screen closed
  assert.deepEqual(quit({ ...answered(), transport: keysAfter(answered().transport, base) }), { ready: true, reason: 'quit', remaining_ms: 0 });
  assert.equal(decide({ ...answered(), transport: keysAfter(answered().transport, base) }).ready, true, 'the switch counts the same way');
  const later = answered(); Object.assign(later.transport, { input_epoch: 6, last_key_at: now - 5000 });
  assert.equal(quit({ ...later, transport: keysAfter(later.transport, base) }).reason, 'user-input', 'a key after the screen closed');
  assert.equal(keysAfter(later.transport, base).input_epoch, 1);
  assert.equal(keysAfter(later.transport, null), later.transport, 'no base: unchanged');
  assert.equal(keysAfter(later.transport, { epoch: 9 }), later.transport, 'a base above the count (another relay) is ignored');
});
// 10-27 decision: a second quit ends the CLI whatever held the first — words seen in the box are cleared first (only their
// length is known here), an unreadable box goes if the last key was a plain Enter. Windows and a running turn still hold.
test('a forced quit: the key times no longer hold it, seen words are cleared first, windows and unreadable words still hold', () => {
  const MENU = { state: 'unknown', length: 0, why: 'menu' }, DIALOG = { state: 'unknown', length: 0, why: 'dialog' }, NOBOX = { state: 'unknown', length: 0, why: 'no-box' };
  // 011331: the last key a plain Enter no typed prompt followed (a window answered), the box unreadable.
  const answered = () => typed(good(), { key: now - 60_000, enter: now - 60_000, submits: [] });
  assert.equal(quit({ ...answered(), screen: NOBOX }).reason, 'user-input', 'control: the first press holds');
  assert.deepEqual(quit({ ...answered(), screen: NOBOX, force: true }), { ready: true, reason: 'quit', remaining_ms: 0 });
  // Words on screen, a person near or away: cleared, then /exit.
  const recent = () => typed(good(), { key: now - 9000, enter: now - 20000, submits: [{ at: now - 19800, typed: true }] });
  assert.deepEqual(quit({ ...recent(), screen: TYPED, force: true }), { ready: true, reason: 'quit', remaining_ms: 0, clear: 7 });
  assert.equal(quit({ ...good(), screen: TYPED, force: true }).clear, 7, 'no key recorded, words on screen');
  assert.equal(quit({ ...recent(), screen: EMPTY, force: true }).clear, undefined, 'nothing to clear');
  // Cannot see the words and the last key was a character: nothing can be cleared and the relay would refuse /exit.
  assert.equal(quit({ ...recent(), screen: NOBOX, force: true }).reason, 'unreadable-line');
  assert.equal(quit({ ...recent(), force: true }).reason, 'unreadable-line', 'no screen at all');
  // Still held: a selection window on screen, a dialog, a permission request, a running turn, the quiet interval.
  assert.equal(quit({ ...recent(), screen: MENU, force: true }).reason, 'awaiting-permission');
  assert.equal(quit({ ...good(), screen: DIALOG, force: true }).reason, 'awaiting-permission');
  const asking = recent(); asking.observation.awaiting_permission = true;
  assert.equal(quit({ ...asking, screen: TYPED, force: true }).reason, 'awaiting-permission');
  const running = recent(); running.observation.phase = 'running';
  assert.equal(quit({ ...running, screen: TYPED, force: true }).reason, 'waiting-for-completed-turn');
  const busy = recent(); busy.transport.last_output_at = now - 500;
  assert.deepEqual(quit({ ...busy, screen: TYPED, force: true }), { ready: false, reason: 'settling', remaining_ms: 2500, clear: 7 });
  // The switch is unchanged: a typed line still holds it.
  assert.equal(decide({ ...recent(), screen: TYPED }).reason, 'user-input');
});

// 11-04 (KB B32's hole): the usage warning tells the model to finish its step and end the turn; that turn ended below the
// threshold and waited for a next prompt that, with nobody there, never came. A warned turn now switches at its own end, by
// the same turn-end rules — countdown, a key, a dialog, background work. The threshold stays the latest line, for a turn
// the warning never reached.
test('a warned turn switches below the threshold, by the same turn-end rules', () => {
  const real = x => { x.threshold = { short: 95, long: 98 }; x.observation.short = { used_percent: 92 }; return x; };
  assert.equal(decide(real(good())).reason, 'below-threshold', 'control: the same turn, not warned');
  assert.deepEqual(decide({ ...real(good()), warned: true }), { ready: true, reason: 'warned', remaining_ms: 0 });
  const over = real(good()); over.observation.short = { used_percent: 95 };
  assert.equal(decide({ ...over, warned: true }).reason, 'threshold', 'over the line, the line is the reason');
  // A submitted turn counts down first, and a key during it cancels that turn.
  const turn = () => real(submittedTurn());
  assert.equal(decide({ ...turn(), warned: true }).reason, 'countdown');
  const keyed = turn(); keyed.transport.input_epoch = 6;
  assert.equal(decide({ ...keyed, warned: true, countdown: { ...running(COUNTDOWN_MS, 4000), epoch: 5 } }).reason, 'user-input');
  // Words in the box, background work, an open dialog, a still-busy screen: held as below a crossed threshold.
  const typedNow = typed(real(good()), { key: now - 9000, enter: now - 9500, submits: [] });
  assert.equal(decide({ ...typedNow, warned: true }).reason, 'user-input');
  const bg = real(good()); bg.observation.stop_background = 1;
  assert.equal(decide({ ...bg, warned: true }).reason, 'background-running');
  const dialog = real(good()); dialog.observation.awaiting_permission = true;
  assert.equal(decide({ ...dialog, warned: true }).reason, 'awaiting-permission');
  const busy = real(good()); busy.observation.normal_stop_at = now - 1000; busy.transport.last_output_at = now - 500;
  assert.equal(decide({ ...busy, warned: true }).reason, 'settling');
  // No threshold for this CLI: nothing switches, warned or not.
  assert.equal(decide({ ...good(), threshold: null, warned: true }).reason, 'disabled');
});

// 12-01 225526·231859: a second quit waited forever when no turn had ended. Forced only, and only on what the screen shows.
test('a forced quit with no completed turn goes on an input line and ten quiet seconds; a running screen, a window or a plain quit hold', () => {
  const noTurn = (screen, quietMs = FORCED_QUIET_MS) => { const x = good(); x.observation.normal_stop_at = null; x.observation.phase = 'running';
    x.transport.last_output_at = now - quietMs; return { ...x, force: true, screen }; };
  assert.deepEqual(quit(noTurn(TYPED)), { ready: true, reason: 'quit-forced-no-turn', remaining_ms: 0, forced_no_turn: true, clear: 7 });
  assert.deepEqual(quit(noTurn(EMPTY)), { ready: true, reason: 'quit-forced-no-turn', remaining_ms: 0, forced_no_turn: true });
  assert.equal(quit(noTurn(TYPED, 2000)).reason, 'waiting-for-completed-turn', 'output two seconds ago: a turn may be running');
  assert.equal(quit(noTurn(TYPED, FORCED_QUIET_MS - 1)).reason, 'waiting-for-completed-turn');
  assert.equal(quit(noTurn(UNKNOWN)).reason, 'waiting-for-completed-turn', 'no input line read off the screen');
  assert.equal(quit(noTurn({ state: 'unknown', why: 'menu', length: 0 })).ready, false, 'a menu');
  assert.equal(quit(noTurn({ state: 'unknown', why: 'dialog', hold: 'trust-prompt', length: 0 })).reason, 'trust-prompt');
  assert.equal(quit(noTurn(null)).reason, 'waiting-for-completed-turn', 'no screen at all');
  const noOutput = noTurn(EMPTY); delete noOutput.transport.last_output_at; assert.equal(quit(noOutput).reason, 'waiting-for-completed-turn');
  assert.equal(quit({ ...noTurn(EMPTY), force: false }).reason, 'waiting-for-completed-turn', 'the first quit never');
  for (const [part, change, reason] of [['observation', { awaiting_permission: true }, 'awaiting-permission'], ['observation', { observer_error: 'x' }, 'observer-error'],
    ['transport', { protocol_pending: true }, 'input-pending'], ['transport', { exit_requested: true }, 'exit-requested'], ['transport', { alive: false }, 'transport-unavailable']]) {
    const y = noTurn(EMPTY); Object.assign(y[part], change); assert.equal(quit(y).reason, reason, reason);
  }
  const sw = noTurn(EMPTY); assert.equal(decide(sw).ready, false, 'the automatic switch never uses it');
});
