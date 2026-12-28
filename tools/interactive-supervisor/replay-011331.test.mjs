// 10-27 011331 replayed from its own record: Codex's signals (child-2/signals.jsonl), the relay's key fields (events.jsonl and
// the person's look at state.json) and the screen (child-2/pty/output.ansi). The two files read are copies in fixtures/captures
// (11-11; README there) — only states, reasons and lengths are compared.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { signalState } from './signal-adapter.mjs';
import { quitDecision, keysAfter } from './threshold-model.mjs';
import { Screen, readInputLine } from './screen-model.mjs';
import { inputShapes } from './cli-adapters.mjs';

const RUN = fileURLToPath(new URL('./fixtures/captures/20261027-011331-f1308d85/', import.meta.url));
const have = existsSync(join(RUN, 'child-2', 'signals.ndjson')) && existsSync(join(RUN, 'child-2', 'output.ansi'));
const at = s => Date.parse(s);
// events.jsonl: Codex spawned 16:14:38.799; its trust screen answered with Enter (input-disarm 16:15:16.216, shape enter, the
// first key) and seen closed 16:15:16.516; the first quit 16:20:20.823 (quit-decision user-input 16:20:20.837).
const SPAWN = at('2026-10-26T16:14:38.799Z'), TRUST_ENTER = at('2026-10-26T16:15:16.216Z'), QUIT = at('2026-10-26T16:20:20.837Z');
// The second key: the person's Enter on Codex's command-approval screen for `git commit` (rollout: asked 16:16:38.555, ran
// 16:17:00, wall time 21.4 s). state.json then: input_epoch 2, last_enter_at 16:16:59Z [재구성 — the milliseconds were not kept].
const APPROVAL_ENTER = at('2026-10-26T16:16:59.000Z');
// The key count when the trust screen was seen closed: one (the trust Enter).
const TRUST_BASE = { epoch: 1 };

function observation() {
  const rows = readFileSync(join(RUN, 'child-2', 'signals.ndjson'), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l))
    .filter(r => at(r.received_at) <= QUIT);
  return signalState('codex-signals', rows, { startedAt: SPAWN, now: QUIT, alive: true });
}
// The relay's status at the first quit [재구성]: the key fields are from the record; output times are not in it — the last
// frame 1 s after Stop and no large frame after Stop are assumed (Codex drew nothing until the person typed /exit at 16:24).
const transport = (o, keys) => ({ alive: true, pid: 28048, cols: 120, rows: 63, heartbeat_at: new Date(QUIT).toISOString(), protocol_pending: false,
  exit_requested: false, last_output_at: o.normal_stop_at + 1000, last_big_output_at: o.normal_stop_at - 1000, ...keys });
const TRUST_ONLY = { input_epoch: 1, last_key_at: TRUST_ENTER, last_enter_at: TRUST_ENTER };
const BOTH = { input_epoch: 2, last_key_at: APPROVAL_ENTER, last_enter_at: APPROVAL_ENTER };

test('011331: the Codex turn had ended normally when quit was pressed', { skip: !have }, () => {
  const o = observation();
  assert.deepEqual([o.phase, o.session_bound, o.observer_healthy, o.stop_background, o.awaiting_permission], ['idle', true, true, 0, false]);
  assert.equal(new Date(o.normal_stop_at).toISOString(), '2026-10-26T16:17:24.122Z');
  assert.ok(o.prompt_submits.every(p => !p.typed), 'the only prompt was the handoff one from the command line');
});

test('011331 ①: the Enter that answered the trust screen no longer holds the quit', { skip: !have }, () => {
  const o = observation(), decide = keys => quitDecision({ observation: o, transport: keys, now: QUIT, alive: true });
  assert.equal(decide(transport(o, TRUST_ONLY)).reason, 'user-input', 'control (the code that ran): the trust Enter counted as typing');
  assert.deepEqual(decide(keysAfter(transport(o, TRUST_ONLY), TRUST_BASE)), { ready: true, reason: 'quit', remaining_ms: 0 });
  // The approval Enter came after the trust screen closed: by the key times alone it is still a possible half-typed line.
  assert.equal(decide(keysAfter(transport(o, BOTH), TRUST_BASE)).reason, 'user-input', 'the 16:16:59 Enter is still a key after the base');
});

// The screen as it stood at the first quit: the capture up to the last frame before the person started typing /exit at
// 16:24 (Codex drew no input-line change between its Stop and that [추정 — the capture has no times]).
function screenAtQuit() {
  const text = readFileSync(join(RUN, 'child-2', 'output.ansi'), 'utf8'), shapes = inputShapes('codex');
  let screen = new Screen({ rows: 63, cols: 103 }), last = null;
  for (const part of text.split(/(?<=\x1b\[\?2026l)/)) {
    screen.feed(part); const x = readInputLine(screen, shapes);
    if (x.state === 'typed') break;
    if (x.state !== 'unknown') last = x;
  }
  return last;
}
test('011331 ②: with the input line read off the Codex screen, the quit is not held — the approval Enter included', { skip: !have }, () => {
  const o = observation(), screen = screenAtQuit();
  assert.deepEqual(screen, { state: 'empty', length: 0 }, 'the placeholder only');
  const decide = (keys, s) => quitDecision({ observation: o, transport: keys, now: QUIT, alive: true, screen: s });
  assert.deepEqual(decide(keysAfter(transport(o, BOTH), TRUST_BASE), screen), { ready: true, reason: 'quit', remaining_ms: 0 });
  assert.deepEqual(decide(transport(o, BOTH), screen), { ready: true, reason: 'quit', remaining_ms: 0 }, 'the empty screen decides even without the trust base');
  assert.equal(decide(transport(o, BOTH), { state: 'unknown', length: 0, why: 'no-box' }).reason, 'user-input', 'control (the code that ran): no box, the keys hold it');
});

// The three quits as the code that ran saw them: the box unreadable (no-box), both Enters counted, no trust base.
test('011331 ③: the second quit ends it even as the code that ran saw the screen; that code refused all three', { skip: !have }, () => {
  const o = observation(), t = transport(o, BOTH), NOBOX = { state: 'unknown', length: 0, why: 'no-box' };
  const press = force => quitDecision({ observation: o, transport: t, now: QUIT, alive: true, screen: NOBOX, force });
  assert.deepEqual([press(false), press(false), press(false)].map(d => d.reason), ['user-input', 'user-input', 'user-input'],
    'control: without a second-press force (only background work forced it then) every press was the same refusal');
  assert.equal(press(false).reason, 'user-input', 'first press');
  assert.deepEqual(press(true), { ready: true, reason: 'quit', remaining_ms: 0 }, 'second press: the last key was a plain Enter, /exit goes');
});
