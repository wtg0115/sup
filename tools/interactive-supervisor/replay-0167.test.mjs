// Codex 0.167.0 (11-11 runs) replayed from fixtures cut out of the real captures (fixtures/captures, README there):
// its new folder-trust shape, and the "Approaching rate limits" model-switch question that held a quit (010527) and the first
// switch counted down on real thresholds (011450). Only states, reasons and kinds are compared — no text is logged.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { signalState } from './signal-adapter.mjs';
import { quitDecision, thresholdDecision } from './threshold-model.mjs';
import { Screen, readInputLine, readDialog } from './screen-model.mjs';
import { CLIS, DIALOGS, inputShapes } from './cli-adapters.mjs';

const FIX = fileURLToPath(new URL('./fixtures/captures/', import.meta.url));
// The windows these ran in: 120 columns (where the long lines wrap), 30 rows (the bottom row Codex moves to). [추정 — the
// relay's size is not kept after a run; the inferred 241 columns put the options side by side, which the screen never did]
const SIZE = { rows: 30, cols: 120 };
const codex = inputShapes('codex');
/** Each frame's dialog and input-line reading, one entry per change. dialogs: the table to read with. */
function frames(file, dialogs = DIALOGS) {
  const screen = new Screen(SIZE), out = [];
  for (const part of readFileSync(FIX + file, 'utf8').split(/(?<=\x1b\[\?2026l)/)) {
    screen.feed(part);
    const d = readDialog(screen, dialogs), key = d ? `${d.kind}/${d.selected}` : 'none';
    if (out.at(-1)?.key !== key) out.push({ key, line: readInputLine(screen, codex) });
  }
  return out;
}
// The table as it was before 11-11: the 0.163/0.164 trust shape only, no model-switch window.
const BEFORE = DIALOGS.filter(d => !(d.cli === 'codex' && (d.kind === 'model-switch-prompt' || d.options.includes('2. Back to Agent Command Center'))));

test('captured Codex status rows may change model and reasoning words without changing the input or dialog decision', () => {
  const raw = readFileSync(FIX + '20261111-010527-b877e6ac/child-2/model-switch.ansi', 'utf8');
  const original = new Screen(SIZE); let capture = '', checked = 0;
  for (const part of raw.split(/(?<=\x1b\[\?2026l)/)) {
    original.feed(part); capture += part;
    const row = Array.from({length: SIZE.rows}, (_, r) => r).find(r => /^\s+GPT-\S+\s+(?:xhigh|medium) ·/.test(original.text(r)));
    if (row === undefined || readInputLine(original, codex).state !== 'empty') continue;
    for (const words of ['MODEL-X low', 'MODEL-Y maximum']) {
      const changed = new Screen(SIZE); changed.feed(capture);
      const line = original.text(row).replace(/GPT-\S+\s+(?:xhigh|medium)/, words);
      changed.feed(`\x1b[${row + 1};1H\x1b[2K` + line);
      assert.deepEqual(readInputLine(changed, codex), readInputLine(original, codex));
      assert.deepEqual(readDialog(changed), readDialog(original));
    }
    checked++;
  }
  assert.ok(checked > 2, 'actual captured status rows were compared');
});

test('0.167.0 trust screen ("2. Back to Agent Command Center") is read, with the option the mark is on; the 0.164.0 shape still is', () => {
  assert.deepEqual(frames('20261111-010527-b877e6ac/child-2/trust.ansi').map(f => f.key),
    ['none', 'trust/1. Trust and continue', 'trust/2. Back to Agent Command Center', 'trust/1. Trust and continue', 'none']);
  assert.deepEqual(frames('20261111-010527-b877e6ac/child-2/trust.ansi', BEFORE).map(f => f.key), ['none'], 'control: the table before 11-11 never saw it');
  assert.ok(CLIS.codex.dialogs.some(d => d.kind === 'trust' && d.options.includes('2. Quit')), 'the 0.164.0 shape is kept');
});

test('the model-switch question is a holding window in both runs; read as a menu before', () => {
  for (const file of ['20261111-010527-b877e6ac/child-2/model-switch.ansi', '20261111-011450-ac42c94e/child-1/model-switch.ansi']) {
    const seen = frames(file), open = seen.filter(f => f.key !== 'none');
    assert.deepEqual(open.map(f => f.key), ['model-switch-prompt/null'], file + ': the mark stays on 1 (not matched, the model name changes)');
    assert.deepEqual(open[0].line, { state: 'unknown', length: 0, why: 'dialog', hold: 'model-switch-prompt' }, file);
    assert.deepEqual(seen.at(-1).line, { state: 'empty', length: 0 }, file + ': the box is back once it closed');
    const old = frames(file, BEFORE);
    assert.ok(old.every(f => f.key === 'none'), 'control: not a dialog before');
  }
});

// 010527: Codex spawned 16:06:08.331; its turn ended at 1:08 with the question on screen; quit pressed 16:09:41.604 (user-input),
// 16:10:10.553 (second press: awaiting-permission), 16:10:41.090 (quit, after the person had picked). events.jsonl.
const at = s => Date.parse(s);
const SPAWN = at('2026-11-10T16:06:08.331Z'), QUIT = at('2026-11-10T16:09:41.609Z');
function observation(now) {
  const rows = readFileSync(FIX + '20261111-010527-b877e6ac/child-2/signals.ndjson', 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    .filter(r => at(r.received_at) <= now);
  return signalState('codex-signals', rows, { startedAt: SPAWN, now, alive: true });
}
// The relay's status [재구성]: keys after the turn's prompt (the person answered the untrusted folder's screen with the arrow
// keys and Enter — disarm vk:37 at 16:06:29, the only keys the record has before the quit), quiet since the Stop.
const transport = (o, now) => ({ alive: true, pid: 35548, cols: 120, rows: 30, heartbeat_at: new Date(now).toISOString(), protocol_pending: false,
  exit_requested: false, input_epoch: 2, last_key_at: at('2026-11-10T16:06:31.000Z'), last_enter_at: at('2026-11-10T16:06:31.000Z'),
  last_output_at: o.normal_stop_at + 1000, last_big_output_at: o.normal_stop_at - 1000 });
const menuScreen = () => frames('20261111-010527-b877e6ac/child-2/model-switch.ansi').find(f => f.key !== 'none').line;
// As the code that ran read it: "› 1. Switch to …" stands where the box is, so it was a menu (011450 input-line why: menu).
const asBefore = () => ({ state: 'unknown', length: 0, why: 'menu' });

test('010527: a quit while the model-switch question is up waits under its name, pressed once or twice; it goes once it closes', () => {
  const o = observation(QUIT), t = transport(o, QUIT);
  assert.deepEqual([o.phase, o.session_bound, Number.isFinite(o.normal_stop_at)], ['idle', true, true], 'the turn had ended');
  const decide = (screen, force = false) => quitDecision({ observation: o, transport: t, now: QUIT, alive: true, screen, force });
  const menu = menuScreen();
  assert.equal(decide(menu).reason, 'model-switch-prompt', 'first press');
  assert.equal(decide(menu, true).reason, 'model-switch-prompt', 'second press');
  // control (the code that ran): the same screen read as a menu
  assert.equal(decide(asBefore(menu)).reason, 'user-input');
  assert.equal(decide(asBefore(menu), true).reason, 'awaiting-permission');
  const closed = frames('20261111-010527-b877e6ac/child-2/model-switch.ansi').at(-1).line;
  assert.deepEqual(decide(closed), { ready: true, reason: 'quit', remaining_ms: 0 }, 'the box empty again: /exit goes without another press');
});

// 011450: a countdown started at 16:54:37.032 on a real threshold; 0.3 s later the question was drawn and the reading was
// menu → user-input, which cancelled the turn for good. Now it names the window and the countdown is not marked cancelled.
test('011450: the question drawn during a countdown holds it under its name instead of cancelling the turn as typing', () => {
  const o = { observer_healthy: true, session_bound: true, phase: 'idle', normal_stop_at: 1000, usage_fresh: true, prompt_submits: [{ at: 0, typed: true }],
    short: null, long: { used_percent: 99 }, stop_background: 0, last_signal_at: 1000 };
  const now = 20_000, t = { alive: true, heartbeat_at: new Date(now).toISOString(), input_epoch: 4, last_key_at: 900, last_enter_at: 800, last_output_at: 1100, last_big_output_at: 1000 };
  const countdown = { turn: 1000, left: 9700, at: now - 300, epoch: 4 };
  const decide = screen => thresholdDecision({ threshold: { short: 95, long: 98 }, observation: o, transport: t, now, hasNext: true, pending: null, alive: true, countdown, screen });
  const menu = frames('20261111-011450-ac42c94e/child-1/model-switch.ansi').find(f => f.key !== 'none').line;
  const held = decide(menu);
  assert.equal(held.reason, 'model-switch-prompt');
  assert.ok(!held.countdown?.cancelled, 'not cancelled as a key would');
  const old = decide(asBefore(menu));
  assert.deepEqual([old.reason, old.countdown?.cancelled], ['user-input', true], 'control: the code that ran');
});
