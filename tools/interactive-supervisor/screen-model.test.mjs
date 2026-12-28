// The screen model reads the CLI's input line (10-21). Real captures are copies in fixtures/captures (11-11: before, they were
// read in place from runtime/sessions and skipped on a machine without them); only states and lengths are compared — the one
// text checked is "/exit", which the relay itself typed. Synthetic screens cover the rest.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Screen, inferSize, readInputLine, readInputText, readDialog, cellWidth, ScreenTail } from './screen-model.mjs';
import { inputShapes } from './cli-adapters.mjs';

const FIXTURES = fileURLToPath(new URL('./fixtures/captures/', import.meta.url));
const capture = (run, child) => FIXTURES + run + '/' + child + '/output.ansi';
/** Replays a capture frame by frame (frames end at ESC[?2026l); returns the readings that changed, and the screen at each. */
function replay(file) {
  const text = readFileSync(file, 'utf8'), screen = new Screen(inferSize(text)), seen = [];
  for (const part of text.split(/(?<=\x1b\[\?2026l)/)) {
    screen.feed(part);
    const x = readInputLine(screen), key = x.state + ':' + x.length;
    if (key !== seen.at(-1)?.key) seen.push({ key, ...x, text: x.state === 'typed' ? readInputText(screen) : null });
  }
  return seen;
}
const has = (run, child) => existsSync(capture(run, child));

test('R04 huge CSI insert delete and erase counts are bounded by remaining columns',()=>{
 for(const op of ['@','P','X'])for(const count of ['200000','9'.repeat(400)])for(const col of [1,4,8]){
  const s=new Screen({rows:2,cols:8});s.feed('ABCDEFGH');
  assert.doesNotThrow(()=>s.feed(`\x1b[1;${col}H\x1b[${count}${op}`),op+count.slice(0,10));
  assert.equal(s.text(0),'ABCDEFGH'.slice(0,col-1));assert.ok(s.g.line(0).length<=8);assert.equal(s.text(1),'');
 }
});
test('R04 bounded character edits preserve ordinary counts and the last column',()=>{
 for(const [op,expected] of [['@','ABC  DEF'],['P','ABCFGH'],['X','ABC  FGH']]){
  const s=new Screen({rows:2,cols:8});s.feed(`ABCDEFGH\x1b[1;4H\x1b[2${op}`);assert.equal(s.text(0),expected);
  s.feed(`\x1b[1;8H\x1b[0${op}`);assert.ok(s.g.line(0).length<=8);
 }
});

test('10-21 124438 (a person typed the turn): the grey placeholder reads empty, typing reads as growing lengths', { skip: !has('20261021-124438-5cfe8240', 'child-1') }, () => {
  const seen = replay(capture('20261021-124438-5cfe8240', 'child-1'));
  assert.equal(seen[0].state, 'unknown', 'before the box is drawn');
  assert.equal(seen[1].state, 'empty', 'the first box holds only the dim placeholder');
  const typed = seen.filter(x => x.state === 'typed').map(x => x.length);
  assert.ok(typed.length > 5 && Math.max(...typed) >= 9, JSON.stringify(typed));
  assert.ok(seen.some((x, i) => i > 1 && x.state === 'empty'), 'empty again after the prompt went out');
});

test('10-19·10-21 runs with the first prompt from a file: the box was empty until the relay typed /exit', () => {
  const runs = [['20261021-123946-f260a04f', 'child-1'], ['20261021-124740-0c66fdc9', 'child-1'], ['20261019-233537-6cbc3f64', 'child-1'], ['20261019-182850-d8d640a5', 'child-1']]
    .filter(([r, c]) => has(r, c));
  if (!runs.length) return;
  for (const [r, c] of runs) {
    const seen = replay(capture(r, c)), typed = seen.filter(x => x.state === 'typed');
    assert.ok(seen.some(x => x.state === 'empty'), r);
    assert.equal(typed.at(-1)?.text, '/exit', r + ' ' + JSON.stringify(typed.map(x => x.length)));
    assert.equal(typed.at(-1).length, 5);
  }
});

// Codex 0.163.0 (10-27): its own box shape from cli-adapters.mjs — the last bold "› " row, a blank row, the status line. The
// captures carry no size; 63×103 is the window they ran in (Codex clears rows with 103 spaces; the Claude child's rules are 103).
const CODEX = { rows: 63, cols: 103 };
/** Each frame's reading with what else is on screen: a dialog, Codex's command-approval window, its work line. Replayed once per run and shape (CPU: the PTY tests time themselves). */
const replayed = new Map();
function codexFrames(run, shapes = inputShapes('codex')) {
  const key = run + JSON.stringify(shapes);
  if (!replayed.has(key)) replayed.set(key, replayCodex(run, shapes));
  return replayed.get(key);
}
// only(i): read frame i at all (the rest are fed, not read — null).
function replayCodex(run, shapes, only = null) {
  const text = readFileSync(capture(run, 'child-2'), 'utf8'), screen = new Screen(CODEX), out = [];
  for (const part of text.split(/(?<=\x1b\[\?2026l)/)) {
    screen.feed(part);
    if (only && !only(out.length)) { out.push(null); continue; }
    const rows = Array.from({ length: screen.rows }, (_, r) => screen.text(r)), x = readInputLine(screen, shapes);
    // The trust screen by its title row (readDialog itself is checked in the dialog tests below; once per frame is enough here).
    out.push({ ...x, dialog: rows.some(t => t.includes('Trust this folder? Codex can')) ? 'trust' : null, approval: rows.some(t => t.includes('Would you like to run the following command?')),
      working: rows.some(t => /Working \(\d/.test(t)), text: x.state === 'typed' ? readInputText(screen, shapes) : null });
  }
  return out;
}
const changes = frames => frames.map(x => (x.state === 'typed' ? x.length : x.state + (x.why ? ':' + x.why : ''))).filter((k, i, a) => k !== a[i - 1]);
test('10-27 Codex captures: the trust and approval windows are not the box, the box reads empty while it works and after', () => {
  const runs = ['20261025-221302-92f6c774', '20261025-221451-96f6677b', '20261027-011331-f1308d85'].filter(r => has(r, 'child-2'));
  for (const run of runs) {
    const frames = codexFrames(run);
    assert.ok(frames.filter(x => x.dialog === 'trust').every(x => x.state === 'unknown' && x.why === 'menu'), run + ' trust screen: a selection window');
    assert.ok(frames.filter(x => x.approval).every(x => x.state === 'unknown' && x.why === 'menu'), run + ' approval window: a selection window');
    assert.ok(frames.some(x => x.state === 'empty'), run + ' the placeholder reads empty');
    assert.ok(frames.filter(x => x.working).every(x => x.state === 'empty' || x.why === 'no-box'), run + ' working: empty, or no box mid-repaint');
    assert.ok(!frames.some(x => x.state === 'typed' && !/^\/(e(x(it?)?)?)?$/.test(x.text)), run + ' nothing typed but the /exit the person typed at the end');
  }
  if (has('20261027-011331-f1308d85', 'child-2')) {
    const frames = codexFrames('20261027-011331-f1308d85');
    assert.ok(frames.some(x => x.approval) && frames.filter(x => x.working && x.state === 'empty').length > 1000);
    // After the turn (16:17:24) until the person typed: the last full screen before "/" reads empty.
    const first = frames.findIndex(x => x.state === 'typed');
    assert.equal(frames.slice(0, first).filter(x => x.state !== 'unknown').at(-1).state, 'empty');
    assert.deepEqual(changes(frames.slice(first)).slice(0, 5), [1, 2, 3, 4, 5]);
    assert.equal(frames.find(x => x.length === 5).text, '/exit');
  }
});
test('10-21 124438 Codex child (a person typed 79 characters and erased them): typed lengths up and down, then empty', { skip: !has('20261021-124438-5cfe8240', 'child-2') }, () => {
  const seen = changes(codexFrames('20261021-124438-5cfe8240'));
  const peak = seen.indexOf(79);
  assert.deepEqual(seen.slice(0, 4), ['unknown:no-box', 'empty', 1, 2]);
  assert.ok(peak > 0 && seen.indexOf('empty', peak) > peak, 'Backspace to nothing reads empty again');
  assert.deepEqual(seen.slice(-7), ['empty', 1, 2, 3, 4, 5, 'unknown:no-box'], '/exit typed, then Codex ended');
});
test("the box shape is the CLI's: read with Claude's, a Codex screen has no box (as the code that ran read it)", { skip: !has('20261027-011331-f1308d85', 'child-2') }, () => {
  // Every tenth frame of those where Codex's own shape finds the box (reading all frames cost the PTY tests their timing).
  const run = '20261027-011331-f1308d85', boxed = codexFrames(run).map(x => x.state !== 'unknown');
  const read = replayCodex(run, inputShapes('claude'), i => boxed[i] && i % 10 === 0).filter(Boolean);
  assert.ok(read.length > 200, String(read.length));
  assert.deepEqual([...new Set(read.map(x => x.state))], ['unknown']);
});
// [합성] Codex screens in the captured shape: the bold mark, a blank row, the status line. No real capture holds several lines,
// wide characters or a sent prompt left alone at the bottom.
const codexDraw = rows => { const s = new Screen({ rows: 12, cols: 40 }); s.feed('\x1b[2J' + rows.map((r, i) => (r === null ? '' : `\x1b[${i + 1};1H` + r)).join('')); return s; };
const BOLD = t => '\x1b[1m›\x1b[22m ' + t, STATUS = '  \x1b[38;2;246;226;183mmodel\x1b[m · C:\\p';
test('[합성] Codex box: empty, typed, several lines, wide characters, a menu, a sent prompt in the history', () => {
  const codex = inputShapes('codex'), at = rows => [...Array(12 - rows.length).fill(null), ...rows];
  assert.deepEqual(readInputLine(codexDraw(at([BOLD('\x1b[2mAsk Codex to do anything\x1b[22m'), '', STATUS])), codex), { state: 'empty', length: 0 });
  assert.deepEqual(readInputLine(codexDraw(at([BOLD('hello'), '', STATUS])), codex), { state: 'typed', length: 5 });
  const multi = codexDraw(at([BOLD('first line'), '  second', '', STATUS]));
  assert.deepEqual(readInputLine(multi, codex), { state: 'typed', length: 15 });
  assert.equal(readInputText(multi, codex), 'first line\n  second');
  assert.deepEqual(readInputLine(codexDraw(at([BOLD('한글'), '', STATUS])), codex), { state: 'typed', length: 2 });
  assert.deepEqual(readInputLine(codexDraw(at(['› 1. Yes, proceed (y)', '  2. No (esc)', '', '  Press enter to confirm'])), codex), { state: 'unknown', length: 0, why: 'menu' });
  // A sent prompt (dim mark) with the box not drawn this frame: not read as typed.
  assert.equal(readInputLine(codexDraw(at(['\x1b[1m\x1b[2m›\x1b[22m sent prompt', '', STATUS])), codex).state, 'unknown');
  assert.equal(readInputLine(codexDraw(at([BOLD('sent'), '', '• output', '• more output', '', STATUS])), codex).state, 'unknown', 'more than the status line below');
  assert.equal(readInputText(codexDraw(at(['› 1. Trust and continue', '', 'enter'])), codex), null);
});

// Synthetic screens in the captured shape: rule, "❯ " row(s), rule.
const COLS = 40, RULE = '─'.repeat(COLS);
const draw = rows => { const s = new Screen({ rows: 12, cols: COLS }); s.feed('\x1b[2J' + rows.map((r, i) => `\x1b[${i + 4};1H` + r).join('')); return s; };
test('empty, typed, several lines, a grey suggestion, a menu, wide characters', () => {
  assert.deepEqual(readInputLine(draw([RULE, '❯ ', RULE])), { state: 'empty', length: 0 });
  assert.deepEqual(readInputLine(draw([RULE, '❯ \x1b[2mTry "refactor"\x1b[22m', RULE])), { state: 'empty', length: 0 }, 'dim placeholder');
  assert.deepEqual(readInputLine(draw([RULE, '❯ \x1b[38;2;153;153;153mfix the tests\x1b[39m', RULE])), { state: 'empty', length: 0 }, 'grey suggestion');
  assert.deepEqual(readInputLine(draw([RULE, '❯ hello', RULE])), { state: 'typed', length: 5 });
  const multi = draw([RULE, '❯ first line', '  second', RULE]);
  assert.deepEqual(readInputLine(multi), { state: 'typed', length: 15 });
  assert.equal(readInputText(multi), 'first line\n  second');
  assert.deepEqual(readInputLine(draw([RULE, '❯ 한글', RULE])), { state: 'typed', length: 2 }, 'two wide characters, two characters');
  assert.equal(readInputText(draw([RULE, '❯ 한글 ok', RULE])), '한글 ok');
  assert.equal(readInputLine(draw([RULE, '❯ 1. Yes', '  2. No', RULE])).state, 'unknown', 'a selection menu is not an input line');
  assert.equal(readInputLine(draw(['no box here'])).state, 'unknown');
  assert.equal(readInputText(draw(['no box here'])), null);
  assert.deepEqual([cellWidth(0x41), cellWidth(0xac00), cellWidth(0x0301), cellWidth(0x276f)], [1, 2, 0, 1]);
});

test('a full-width rule wraps the next character onto the next row, a colour change in between or not (ConPTY draws it so)', () => {
  const s = new Screen({ rows: 6, cols: 10 });
  s.feed('\x1b[2;1H' + '─'.repeat(10) + '\x1b[m❯ x\r\n' + '─'.repeat(10));
  assert.deepEqual([s.text(1), s.text(2), s.text(3)], ['─'.repeat(10), '❯ x', '─'.repeat(10)]);
  assert.deepEqual(readInputLine(s), { state: 'typed', length: 1 });
  // A size from the moves alone would be too narrow; the rules give the width (10-21 124438: 86 vs 103).
  assert.deepEqual(inferSize('\x1b[5;20H' + '─'.repeat(50)), { rows: 10, cols: 50 });
});

test('the tail follows a growing file, across a read boundary inside a character and inside an escape', () => {
  const bytes = Buffer.from('\x1b[2J\x1b[4;1H' + RULE + '\x1b[5;1H❯ 한\x1b[6;1H' + RULE, 'utf8');
  const tail = new ScreenTail('x');
  const cut = bytes.indexOf(Buffer.from('한', 'utf8')) + 1; // inside the three bytes of 한
  const chunks = [bytes.subarray(0, 5), bytes.subarray(5, cut), bytes.subarray(cut)];
  let i = 0;
  for (const _ of chunks) tail.poll({ rows: 12, cols: COLS }, () => chunks[i++]);
  assert.deepEqual(readInputLine(tail.screen), { state: 'typed', length: 1 }, 'one character, though it takes two cells');
  assert.equal(tail.offset, bytes.length);
  assert.equal(new ScreenTail('x').poll(null, () => bytes), null, 'no size, no screen');
});

test('each poll reports the byte sizes of the frames it read (cut at the synchronized-frame end), for the limit observation', () => {
  const frame = body => Buffer.from('\x1b[?2026h' + body + '\x1b[?2026l', 'utf8');
  const a = frame('abc'), b = frame('한글'), tail = new ScreenTail('x');
  const chunks = [Buffer.concat([a, b, Buffer.from('xy')]), null];
  let i = 0;
  tail.poll({ rows: 5, cols: 20 }, () => chunks[i++]);
  assert.deepEqual(tail.frames, [a.length, b.length, 2]);
  tail.poll({ rows: 5, cols: 20 }, () => chunks[i++]);
  assert.deepEqual(tail.frames, [], 'nothing new, nothing reported');
});

// 10-25: the dialogs sup must see — Codex's and Claude's folder trust, Claude's background-work confirm after /exit. Only the
// kind and the marked option are compared (the dialogs' own words); the captures are 63×103 (the Codex ones carry no size).
const dialogs = (file, size) => {
  const text = readFileSync(file, 'utf8'), screen = new Screen(size ?? inferSize(text)), seen = [];
  for (const part of text.split(/(?<=\x1b\[\?2026l)/)) {
    screen.feed(part); const d = readDialog(screen), key = d ? `${d.kind}/${d.cli}/${d.selected}` : 'none';
    if (key !== seen.at(-1)) seen.push(key);
  }
  return seen;
};
const CODEX_SIZE = { rows: 63, cols: 103 };
test('10-25 221302·221451 Codex child: the trust screen is read, with the option the mark is on', { skip: !has('20261025-221302-92f6c774', 'child-2') || !has('20261025-221451-96f6677b', 'child-2') }, () => {
  // 221302: the lock let keys through only after it expired, the mark moved to Quit and Codex quit. 221451: the person chose Trust.
  assert.deepEqual(dialogs(capture('20261025-221302-92f6c774', 'child-2'), CODEX_SIZE), ['none', 'trust/codex/1. Trust and continue', 'trust/codex/2. Quit', 'none']);
  assert.deepEqual(dialogs(capture('20261025-221451-96f6677b', 'child-2'), CODEX_SIZE), ['none', 'trust/codex/1. Trust and continue', 'none']);
});
test('10-25 Claude children: the trust screen, and the background-work confirm after /exit (221703)', { skip: !has('20261025-221302-92f6c774', 'child-1') || !has('20261025-221703-d65429e3', 'child-1') }, () => {
  assert.deepEqual(dialogs(capture('20261025-221302-92f6c774', 'child-1')), ['none', 'trust/claude/No, exit', 'trust/claude/Yes, I trust this folder', 'none']);
  assert.deepEqual(dialogs(capture('20261025-221703-d65429e3', 'child-1')), ['none', 'background-exit/claude/1. Exit and stop tasks', 'none']);
});
test('a dialog needs its title and every option as rows of their own: quoted words are not one', () => {
  const s = rows => { const x = new Screen({ rows: 12, cols: 60 }); x.feed('\x1b[2J' + rows.map((r, i) => `\x1b[${i + 2};1H` + r).join('')); return x; };
  assert.deepEqual(readDialog(s(['  Background work is running', '  ❯ 1. Exit and stop tasks', '    2. Move to background and exit', '    3. Stay'])),
    { kind: 'background-exit', cli: 'claude', selected: '1. Exit and stop tasks' });
  assert.deepEqual(readDialog(s(['  Background work is running', '    1. Exit and stop tasks', '    2. Move to background and exit', '  ❯ 3. Stay'])).selected, '3. Stay');
  assert.equal(readDialog(s(['● It said "Background work is running" and offered "1. Exit and stop tasks", "2. Move to background and exit", "3. Stay".'])), null);
  assert.equal(readDialog(s(['  Background work is running', '  ❯ 1. Exit and stop tasks'])), null, 'an option missing');
  assert.equal(readDialog(s(['❯ hello'])), null);
});
