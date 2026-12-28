import { DEFAULT_CONTROL } from './cli-adapters.mjs';
// Which terminal input disarms the one-shot /exit. Real SupervisorPty.exe, real ConPTY, input bytes shaped
// like what a terminal sends. Only keyboard input may disarm (10-19 decision: mouse must stay usable).
// SUPERVISOR_PTY_EXE runs the same cases against another build (negative control).
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';

const executable = process.env.SUPERVISOR_PTY_EXE || fileURLToPath(new URL('./runtime/bin/SupervisorPty.exe', import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const read = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
const PAUSE = new Int32Array(new SharedArrayBuffer(4));
async function until(fn, ms = 10000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { const x = fn(); if (x) return x; await sleep(50); }
  throw new Error('PTY fixture timeout');
}
const win32 = (vk, sc, uc, down, mods = 0) => `\x1b[${vk};${sc};${uc};${down};${mods};1_`;
const sum = kinds => Object.values(kinds ?? {}).reduce((a, b) => a + b, 0);

// nested: an outer relay plays the terminal, so the inner relay reads a real console the way it does in a
// run (conhost turns keys into win32-input-mode records and wraps unmapped VT such as mouse reports).
const FIXTURE = `process.stdin.setRawMode(true);let s='';process.stdin.on('data',b=>{s+=b;if(s.includes('/exit\\r'))process.exit(0)});console.log('READY');`;
// innerDelayMs (nested only): the outer console exists that long before the inner relay starts; `early` is typed then.
async function relay(t, { nested = false, fixture = FIXTURE, innerDelayMs = 0, early = null, launch = {} } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'supervisor-pty-input-')), inner = join(dir, 'inner'), outer = join(dir, 'outer');
  mkdirSync(inner); mkdirSync(outer);
  writeFileSync(join(dir, 'fixture.mjs'), fixture);
  const nonce = randomUUID();
  writeFileSync(join(inner, 'launch.json'), JSON.stringify({ executable: process.execPath, args: [join(dir, 'fixture.mjs')], cwd: dir, control: DEFAULT_CONTROL, nonce, ...launch }));
  // The wrapper never reads stdin, so what is typed meanwhile stays queued in the outer console.
  writeFileSync(join(dir, 'late.mjs'), `import { spawn } from 'node:child_process';
setTimeout(() => spawn(${JSON.stringify(executable)}, [${JSON.stringify(join(inner, 'launch.json'))}], { stdio: 'inherit' }).on('exit', c => process.exit(c ?? 1)), ${innerDelayMs});`);
  const outerArgs = innerDelayMs ? { executable: process.execPath, args: [join(dir, 'late.mjs')] } : { executable, args: [join(inner, 'launch.json')] };
  writeFileSync(join(outer, 'launch.json'), JSON.stringify({ ...outerArgs, cwd: dir, control: DEFAULT_CONTROL, nonce: randomUUID() }));
  const child = spawn(executable, [join(nested ? outer : inner, 'launch.json')], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let output = ''; child.stdout.on('data', b => output += b); child.stderr.resume();
  if (early) { await sleep(Math.min(300, innerDelayMs / 3)); child.stdin.write(early); }
  const closed = new Promise(r => child.once('close', r));
  // The relay replaces status.json atomically; a read that lands on the replace sees nothing (B56·B57 :164/:368 null).
  // Retry briefly instead of handing null to the caller.
  const status = () => { for (let i = 0; i < 25; i++) { const value = read(join(inner, 'status.json')); if (value) return value; Atomics.wait(PAUSE, 0, 0, 20); } return null; };
  await until(() => status() && /READY/.test(output));
  // An input still pending after 2 s is judged as it stands (the old build parks win32 records there).
  const settle = async () => { await sleep(250); try { return await until(() => { const s = status(); return s && !s.protocol_pending ? s : null; }, 2000); } catch { return status(); } };
  return {
    status, closed, dir, nonce,
    // Writes one input and waits until the relay has classified it.
    async send(text) {
      const before = sum(status()?.input_kinds);
      child.stdin.write(Buffer.isBuffer(text) ? text : Buffer.from(text, 'latin1'));
      // A build without kind counts (the negative control) is judged on input_epoch alone.
      if (status()?.input_kinds) await until(() => sum(status()?.input_kinds) > before); else await sleep(600);
      return settle();
    },
    async exit() {
      const s = await until(status);
      writeFileSync(join(inner, 'exit-request.json'), JSON.stringify({ id: randomUUID(), nonce, pid: s.pid, type: 'normal-exit', expect_input_epoch: s.input_epoch, expires_at: Date.now() + 1000 }));
      await until(() => existsSync(join(inner, 'exit-receipt.json')));
      return read(join(inner, 'exit-receipt.json'));
    },
    end() { child.stdin.write('/exit\r'); },
    // Writes input without waiting for it to be counted (a locked relay keeps it out of input_kinds).
    write(text) { child.stdin.write(Buffer.isBuffer(text) ? text : Buffer.from(text, 'latin1')); },
  };
}

const PASSIVE = {
  'mouse move (SGR, no button)': ['\x1b[<35;20;10M', 'mouse_move'],
  'mouse drag (SGR)': ['\x1b[<32;21;10M', 'mouse_move'],
  'mouse click press (SGR)': ['\x1b[<0;20;10M', 'mouse_click'],
  'mouse click release (SGR)': ['\x1b[<0;20;10m', 'mouse_click'],
  'wheel up (SGR)': ['\x1b[<64;20;10M', 'wheel'],
  'wheel down with Ctrl (SGR)': ['\x1b[<81;20;10M', 'wheel'],
  'mouse move (legacy, coordinates above 127)': ['\x1b[M' + String.fromCharCode(32 + 35, 200, 150), 'mouse_move'],
  'mouse click (legacy)': ['\x1b[M' + String.fromCharCode(32, 52, 42), 'mouse_click'],
  'focus in': ['\x1b[I', 'focus'],
  'focus out': ['\x1b[O', 'focus'],
  'cursor position reply': ['\x1b[12;40R', 'terminal_reply'],
  'device attributes reply': ['\x1b[?61;6;7;22;23;24;28;32;42c', 'terminal_reply'],
  'theme change notice (?997)': ['\x1b[?997;1n', 'terminal_reply'],
  'XTVERSION reply (DCS)': ['\x1bP>|WindowsTerminal 1.22\x1b\\', 'terminal_reply'],
  'kitty keyboard flags reply': ['\x1b[?5u', 'terminal_reply'],
  'background color reply (OSC 11)': ['\x1b]11;rgb:0c0c/0c0c/0c0c\x1b\\', 'terminal_reply'],
  'mode report (DECRPM)': ['\x1b[?2026;2$y', 'terminal_reply'],
  'win32 key release': [win32(65, 30, 97, 0), 'key_up_or_modifier'],
  'win32 Shift alone': [win32(16, 42, 0, 1, 16), 'key_up_or_modifier'],
  'win32 Hangul toggle alone': [win32(21, 114, 0, 1), 'key_up_or_modifier'],
  'win32-wrapped mouse move (Vk=0 characters)': [[...'\x1b[<35;10;5M'].map(c => win32(0, 0, c.charCodeAt(0), 1) + win32(0, 0, c.charCodeAt(0), 0)).join(''), 'mouse_move'],
};
const ACTIVE = {
  'letter': 'a',
  'Korean text (UTF-8)': Buffer.from('한', 'utf8'),
  'Enter': '\r',
  'Esc alone': '\x1b',
  'arrow key': '\x1b[A',
  'Ctrl+arrow': '\x1b[1;5C',
  'F1 (SS3)': '\x1bOP',
  'bracketed paste': '\x1b[200~pasted text\x1b[201~',
  'win32 letter press': win32(65, 30, 97, 1),
  'win32 Enter press': win32(13, 28, 13, 1),
  'win32 Esc press': win32(27, 1, 27, 1),
  'win32 arrow press': win32(38, 72, 0, 1),
  'win32 IME composition key': win32(229, 0, 0, 1),
};

// One fresh relay per case: a disarm is permanent, so a shared relay would hide every later case.
test('mouse, focus, terminal replies and key releases never disarm; the exit request still goes through', { skip: process.platform !== 'win32', timeout: 90000 }, async t => {
  assert.ok(existsSync(executable), 'Run Build-Pty.ps1 first');
  const disarmed = [], miscounted = [], cases = Object.entries(PASSIVE);
  for (let i = 0; i < cases.length; i += 7) await Promise.all(cases.slice(i, i + 7).map(async ([name, [text, kind]]) => {
    const r = await relay(t), s = await r.send(text);
    if (s.input_epoch !== 0) disarmed.push(name);
    if (s.input_kinds?.[kind] !== 1) miscounted.push(name);
    if (s.input_epoch === 0 && !(await r.exit()).accepted) disarmed.push(name + ' (exit refused)');
    else if (s.input_epoch !== 0) r.end();
    await Promise.race([r.closed, sleep(10000)]);
  }));
  assert.deepEqual({ disarmed: disarmed.sort(), miscounted: miscounted.sort() }, { disarmed: [], miscounted: [] });
});

test('every kind of keyboard input disarms and the first one is recorded', { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
  const r = await relay(t), missed = [];
  for (const [name, text] of Object.entries(ACTIVE)) {
    const before = (await until(r.status)).input_epoch, s = await r.send(text);
    if (!(s.input_epoch > before) || s.input_kinds?.unknown !== 0) missed.push(name);
  }
  assert.deepEqual(missed, []);
  const s = r.status();
  assert.equal(s.disarm_kind, 'keyboard'); assert.ok(Math.abs(s.disarm_at - Date.now()) < 60000);
  assert.equal((await r.exit()).accepted, false);
  r.end(); assert.equal(await Promise.race([r.closed, sleep(10000).then(() => 'timeout')]), 0);
});

// 10-20 decision: automatic switching is off for a turn, not for the CLI. The relay takes /exit only when no key
// came since the runtime decided (the request's key count) and the last key was a plain Enter.
test('after typing, /exit is taken only right after a plain Enter and only with the key count the decision saw', { skip: process.platform !== 'win32', timeout: 90000 }, async t => {
  const exitWith = async (r, fields = {}) => {
    const s = await until(() => r.status()), id = randomUUID();
    writeFileSync(join(r.dir, 'inner', 'exit-request.json'), JSON.stringify({ id, nonce: r.nonce, pid: s.pid, type: 'normal-exit', expect_input_epoch: s.input_epoch, expires_at: Date.now() + 1000, ...fields }));
    return until(() => { const x = read(join(r.dir, 'inner', 'exit-receipt.json')); return x?.id === id ? x : null; });
  };
  const cases = {
    'a then Enter': [['a', '\r'], true],
    'win32 a then Enter': [[win32(65, 30, 97, 1), win32(13, 28, 13, 1)], true],
    'a, Enter, then b': [['a', '\r', 'b'], false],
    'win32 Shift+Enter': [[win32(65, 30, 97, 1), win32(13, 28, 13, 1, 16)], false],
    'Enter then a mouse move': [['a', '\r', '\x1b[<35;20;10M'], true],
  };
  const wrong = {};
  await Promise.all(Object.entries(cases).map(async ([name, [inputs, expected]]) => {
    const r = await relay(t); for (const text of inputs) await r.send(text);
    const got = (await exitWith(r)).accepted; if (got !== expected) wrong[name] = got;
    if (!got) r.end(); await Promise.race([r.closed, sleep(10000)]);
  }));
  assert.deepEqual(wrong, {});
  // A key between the decision and the relay's check: the stale count refuses it; a fresh request may ask again.
  const r = await relay(t); await r.send('a'); await r.send('\r');
  const stale = r.status().input_epoch - 1;
  assert.equal((await exitWith(r, { expect_input_epoch: stale })).accepted, false);
  const s = r.status(); assert.ok(s.last_key_at > 0 && s.last_key_at === s.last_enter_at, JSON.stringify(s));
  assert.equal((await exitWith(r)).accepted, true);
  assert.equal(await Promise.race([r.closed, sleep(10000).then(() => 'timeout')]), 0);
});

// 10-19 233446: a key 0.18 s after spawn, before the CLI was up, disarmed the run. Input queued before the relay
// reads is dropped, not forwarded and not counted; only its record kinds are kept.
const RECORDER = `import { appendFileSync } from 'node:fs'; import { join } from 'node:path';
process.stdin.setRawMode(true); let s=''; process.stdin.on('data', b => { s += b; appendFileSync(join(import.meta.dirname, 'received'), b); if (s.includes('/exit\\r')) process.exit(0); });
console.log('READY');`;
test('input queued before the relay starts is dropped, never forwarded or counted', { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
  const r = await relay(t, { nested: true, innerDelayMs: 1500, early: 'abc', fixture: RECORDER });
  const s = r.status();
  assert.equal(s.input_epoch, 0, JSON.stringify(s.input_kinds));
  assert.ok(s.discarded_at_start?.key_down >= 3, JSON.stringify(s.discarded_at_start));
  assert.equal((await r.exit()).accepted, true);
  assert.equal(await Promise.race([r.closed, sleep(10000).then(() => 'timeout')]), 0);
  assert.equal(readFileSync(join(r.dir, 'received'), 'latin1'), '/exit\r', 'the CLI got only the /exit');
});

// The first disarming input is described without its content.
const SHAPES = { 'a': 'char', 'abc': 'text:3', '\r': 'enter', '\x7f': 'backspace', '\x1b[A': 'csi:A', '\x1b': 'esc',
  [win32(13, 28, 13, 1)]: 'enter', [win32(38, 72, 0, 1)]: 'vk:38', [win32(65, 30, 97, 1)]: 'char', [win32(8, 14, 8, 1)]: 'backspace' };
test('the first disarming input is kept as a shape', { skip: process.platform !== 'win32', timeout: 90000 }, async t => {
  const wrong = {}, cases = Object.entries(SHAPES);
  for (let i = 0; i < cases.length; i += 5) await Promise.all(cases.slice(i, i + 5).map(async ([text, shape]) => {
    const r = await relay(t), s = await r.send(text);
    if (s.disarm_shape !== shape) wrong[JSON.stringify(text)] = s.disarm_shape;
    r.end(); await Promise.race([r.closed, sleep(10000)]);
  }));
  assert.deepEqual(wrong, {});
  const korean = await relay(t), s = await korean.send(Buffer.from('한', 'utf8'));
  assert.equal(s.disarm_shape, 'char'); korean.end();
});

// The relay stamps a large read that no input or resize caused (the backup for a missed hook, KB B28).
// The fixture prints on request: a small frame, or a large one (2000 varied characters).
const PRINTER = `import { existsSync, unlinkSync } from 'node:fs'; import { join } from 'node:path';
process.stdin.setRawMode(true); let s=''; process.stdin.on('data', b => { s += b; if (s.includes('/exit\\r')) process.exit(0); });
const big = Array.from({ length: 2000 }, (_, i) => String.fromCharCode(33 + (i * 7) % 90)).join('');
setInterval(() => { for (const n of ['small', 'big']) { const f = join(import.meta.dirname, n); if (existsSync(f)) { unlinkSync(f); process.stdout.write(n === 'big' ? big + '\\r\\n' : 's\\r\\n'); } } }, 20);
console.log('READY');`;
test('a large frame is stamped unless input came just before it', { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
  const r = await relay(t, { fixture: PRINTER });
  const print = async kind => { const before = (await until(r.status)).last_output_at; writeFileSync(join(r.dir, kind), ''); await until(() => r.status()?.last_output_at > before); await sleep(300); return until(r.status); };
  await sleep(1200);
  const start = r.status().last_big_output_at;
  assert.ok(Number.isFinite(start), 'relay reports last_big_output_at');
  let s = await print('small');
  assert.equal(s.last_big_output_at, start, 'a small frame is not large');
  s = await print('big');
  const stamped = s.last_big_output_at;
  assert.ok(stamped > start && Math.abs(stamped - Date.now()) < 2000, 'a large frame with no input before it is stamped');
  await sleep(1200);
  await r.send('\x1b[<64;20;10M');
  s = await print('big');
  assert.equal(s.last_big_output_at, stamped, 'a large frame right after a wheel input is a repaint, not counted');
  await sleep(1200);
  s = await print('big');
  assert.ok(s.last_big_output_at > stamped, 'control: once input is a second old, a large frame counts again');
  r.end(); assert.equal(await Promise.race([r.closed, sleep(10000).then(() => 'timeout')]), 0);
});

test('through a real console: wrapped mouse reports pass, a typed key disarms', { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
  const r = await relay(t, { nested: true });
  // The outer console receives these as a terminal would send them and re-encodes them for the inner relay.
  for (const text of ['\x1b[<35;10;5M', '\x1b[<0;10;5M', '\x1b[<0;10;5m', '\x1b[<65;10;5M', '\x1b[I']) await r.send(text);
  let s = r.status();
  assert.equal(s.input_epoch, 0, JSON.stringify(s.input_kinds));
  assert.deepEqual([s.input_kinds.mouse_move, s.input_kinds.mouse_click, s.input_kinds.wheel, s.input_kinds.focus], [1, 2, 1, 1]);
  s = await r.send('x');
  assert.ok(s.input_epoch > 0); assert.equal(s.disarm_kind, 'keyboard');
  r.end(); assert.equal(await Promise.race([r.closed, sleep(10000).then(() => 'timeout')]), 0);
});

// 10-21: during a countdown the after-response UI keeps drawing and a minimized/restored terminal repaints. Sizes from the
// 10-19 captures (B28.1): status line 68 B, effort hint cleared 41 B, completion line 113 B, the largest after-response
// frame 135 B; a permission dialog's first frame 1081 B. None of the small ones, and no repaint right after a focus
// report, may count as a large frame (a large one would end the countdown as a new turn).
const SIZED = `import { existsSync, readdirSync, unlinkSync } from 'node:fs'; import { join } from 'node:path';
process.stdin.setRawMode(true); let s=''; process.stdin.on('data', b => { s += b; if (s.includes('/exit\\r')) process.exit(0); });
setInterval(() => { for (const n of readdirSync(import.meta.dirname).filter(n => /^n\\d+$/.test(n))) { unlinkSync(join(import.meta.dirname, n));
  const bytes = Number(n.slice(1)); process.stdout.write(Array.from({ length: bytes - 2 }, (_, i) => String.fromCharCode(33 + (i * 7) % 90)).join('') + '\\r\\n'); } }, 20);
console.log('READY');`;
test('after-response frames at their real sizes and a repaint after focus are never large frames', { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
  const r = await relay(t, { fixture: SIZED });
  const print = async bytes => { const before = r.status().last_output_at; writeFileSync(join(r.dir, 'n' + bytes), ''); await until(() => r.status()?.last_output_at > before); await sleep(300); return r.status(); };
  await sleep(1200);
  const start = r.status().last_big_output_at;
  for (const bytes of [68, 41, 113, 135]) assert.equal((await print(bytes)).last_big_output_at, start, bytes + ' B is an after-response frame');
  await sleep(1200);
  await r.send('\x1b[O'); await r.send('\x1b[I');
  assert.equal((await print(1081)).last_big_output_at, start, 'a repaint right after focus out/in is not a new turn');
  await sleep(1200);
  const s = await print(1081);
  assert.ok(s.last_big_output_at > start, 'control: the same 1081 B frame with no input before it is large');
  assert.equal(s.input_epoch, 0, 'focus never disarms');
  r.end(); assert.equal(await Promise.race([r.closed, sleep(10000).then(() => 'timeout')]), 0);
});

// 10-21 decision: a switch is one piece no input may enter. lock.json { id, nonce, until } locks, { release: true } unlocks.
const lockWith = async (r, fields) => {
  const id = randomUUID();
  writeFileSync(join(r.dir, 'inner', 'lock.json'), JSON.stringify({ id, nonce: r.nonce, until: Date.now() + 20000, ...fields }));
  await until(() => r.status()?.locked && r.status().lock_id === id);
  return id;
};
const unlock = async (r, id) => {
  writeFileSync(join(r.dir, 'inner', 'lock.json'), JSON.stringify({ id, nonce: r.nonce, release: true }));
  await until(() => r.status()?.locked === false);
};
const dropped = s => sum(s?.lock_dropped);
// Waits until the relay has dealt with what was written: counted it as passed or as dropped.
const settled = async (r, before) => until(() => { const s = r.status(); return s && sum(s.input_kinds) + dropped(s) > before && !s.protocol_pending ? s : null; });
const exitNow = async r => {
  const s = await until(() => r.status()), id = randomUUID();
  writeFileSync(join(r.dir, 'inner', 'exit-request.json'), JSON.stringify({ id, nonce: r.nonce, pid: s.pid, type: 'normal-exit', expect_input_epoch: s.input_epoch, expires_at: Date.now() + 1000 }));
  return until(() => { const x = read(join(r.dir, 'inner', 'exit-receipt.json')); return x?.id === id ? x : null; });
};

test('PTY exit fixture waits through a missing status snapshot without weakening the native exit guard', { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
  const r = await relay(t), original = r.status;
  let missing = true;
  r.status = () => { if (missing) { missing = false; return null; } return original(); };
  assert.equal((await exitNow(r)).accepted, true);
  assert.equal(await Promise.race([r.closed, sleep(10000).then(() => 'timeout')]), 0);
});
test('while locked, keys, clicks and paste never reach the CLI or count as typing; terminal replies and focus pass as they would unlocked', { skip: process.platform !== 'win32', timeout: 90000 }, async t => {
  const r = await relay(t, { fixture: RECORDER });
  const id = await lockWith(r);
  for (const text of ['a', '\x1b[<0;20;10M', '\x1b[<0;20;10m', '\x1b[200~pasted\x1b[201~', win32(66, 48, 98, 1)]) {
    const before = sum(r.status().input_kinds) + dropped(r.status()); r.write(text); await settled(r, before);
  }
  let s = r.status();
  assert.equal(s.input_epoch, 0, 'nothing typed counts');
  // a, win32 b, and the paste as its start marker, its text and its end marker.
  assert.deepEqual(s.lock_dropped, { keyboard: 5, mouse_click: 2 }, 'counted by kind only');
  // What passes: the same bytes an unlocked relay would hand on for these replies.
  const passing = ['\x1b[12;40R', '\x1b[I', '\x1b[O'];
  for (const text of passing) { const before = sum(r.status().input_kinds) + dropped(r.status()); r.write(text); await settled(r, before); }
  s = r.status();
  assert.deepEqual([s.input_kinds.terminal_reply, s.input_kinds.focus, s.input_epoch], [1, 2, 0]);
  await unlock(r, id);
  assert.equal(r.status().lock_end, 'released');
  assert.equal((await exitNow(r)).accepted, true);
  assert.equal(await Promise.race([r.closed, sleep(10000).then(() => 'timeout')]), 0);
  const locked = readFileSync(join(r.dir, 'received'), 'latin1');
  // Control: the same passing input to an unlocked relay. Whatever the console makes of it must match byte for byte.
  const c = await relay(t, { fixture: RECORDER });
  for (const text of passing) await c.send(text);
  assert.equal((await exitNow(c)).accepted, true);
  assert.equal(await Promise.race([c.closed, sleep(10000).then(() => 'timeout')]), 0);
  assert.equal(locked, readFileSync(join(c.dir, 'received'), 'latin1'), 'locked: only the replies and /exit, exactly as unlocked');
  assert.ok(!/a|b|pasted/.test(locked), JSON.stringify(locked));
});
test('a lock ends on its own at its limit; a relay can start locked until it is released', { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
  const r = await relay(t);
  await lockWith(r, { until: Date.now() + 900 });
  await until(() => r.status()?.locked === false);
  assert.equal(r.status().lock_end, 'expired');
  const s = await r.send('a');
  assert.equal(s.input_epoch, 1, 'after the limit typing counts again');
  r.end(); await Promise.race([r.closed, sleep(10000)]);
  // The next CLI before it is ready (launch.json lock_id / lock_until).
  const next = await relay(t, { fixture: RECORDER, launch: { lock_id: 'launch-1', lock_until: Date.now() + 20000 } });
  assert.equal(next.status().locked, true);
  const before = dropped(next.status()); next.write('zz'); await until(() => dropped(next.status()) > before);
  await unlock(next, 'launch-1');
  assert.equal((await exitNow(next)).accepted, true);
  assert.equal(await Promise.race([next.closed, sleep(10000).then(() => 'timeout')]), 0);
  assert.equal(readFileSync(join(next.dir, 'received'), 'latin1'), '/exit\r', 'keys typed while it started locked never arrived');
});
// Measured 10-21: the relay already holds its input lock through the 300 ms between /exit and Enter (the wait for
// paste detection), so a key there is pushed behind the Enter, never into the command. Where it does get through is
// after the Enter while the CLI is still ending — into whatever is on screen then (a confirm dialog after a forced
// /exit, B28.4). The fixture here takes 1.5 s to end after /exit, as Claude Code does with its end hooks [추정 — not timed].
const LINGER = `import { appendFileSync } from 'node:fs'; import { join } from 'node:path';
process.stdin.setRawMode(true); let s=''; process.stdin.on('data', b => { s += b; appendFileSync(join(import.meta.dirname, 'received'), b); if (s.includes('/exit\\r')) setTimeout(() => process.exit(0), 1500); });
console.log('READY');`;
test('a key while the CLI is ending after /exit: dropped under the lock, delivered without it', { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
  const typeWhileEnding = async (r, lock) => {
    if (lock) await lockWith(r);
    const receipt = exitNow(r); await sleep(120); r.write('y');
    const accepted = (await receipt).accepted;
    await sleep(400); r.write('x');
    await Promise.race([r.closed, sleep(10000)]);
    return { accepted, received: readFileSync(join(r.dir, 'received'), 'latin1') };
  };
  const [locked, open] = await Promise.all([typeWhileEnding(await relay(t, { fixture: LINGER }), true), typeWhileEnding(await relay(t, { fixture: LINGER }), false)]);
  assert.deepEqual(locked, { accepted: true, received: '/exit\r' }, 'locked: the CLI got exactly /exit and Enter');
  // Control: the key in the gap came after the Enter (not inside the command), and the later one reached the ending CLI.
  assert.deepEqual(open, { accepted: true, received: '/exit\ryx' }, 'without the lock both keys reach the ending CLI');
});

// 10-21 screen reading: the runtime clears a half-written line it moved into the handoff, and may send /exit over a line it
// saw empty on screen. Both only under the input lock.
test('the line clear and the seen-empty exit work only under the lock', { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
  const clearWith = async (r, fields) => {
    const id = randomUUID();
    writeFileSync(join(r.dir, 'inner', 'clear-request.json'), JSON.stringify({ id, nonce: r.nonce, backspaces: 4, ...fields }));
    return until(() => { const x = read(join(r.dir, 'inner', 'clear-receipt.json')); return x?.id === id ? x : null; });
  };
  const exitWith = async (r, fields = {}) => {
    const s = r.status(), id = randomUUID();
    writeFileSync(join(r.dir, 'inner', 'exit-request.json'), JSON.stringify({ id, nonce: r.nonce, pid: s.pid, type: 'normal-exit', expect_input_epoch: s.input_epoch, expires_at: Date.now() + 1000, ...fields }));
    return until(() => { const x = read(join(r.dir, 'inner', 'exit-receipt.json')); return x?.id === id ? x : null; });
  };
  const r = await relay(t, { fixture: RECORDER });
  assert.ok(Number.isFinite(r.status().cols) && Number.isFinite(r.status().rows), 'the relay reports the terminal size');
  await r.send('abc');
  // Unlocked: no clear, and a "seen empty" request over a line whose last key was not Enter is refused as before.
  assert.equal((await clearWith(r, { lock_id: 'none' })).accepted, false);
  assert.equal((await exitWith(r, { line_seen_empty: true })).accepted, false, 'seen-empty means nothing without the lock');
  const id = await lockWith(r);
  assert.equal((await clearWith(r, { lock_id: 'another' })).accepted, false, 'only for the lock that is held');
  assert.equal((await clearWith(r, { lock_id: id })).accepted, true);
  assert.equal((await exitWith(r)).accepted, false, 'control: still refused without the seen-empty mark');
  assert.equal((await exitWith(r, { line_seen_empty: true })).accepted, true);
  assert.equal(await Promise.race([r.closed, sleep(10000).then(() => 'timeout')]), 0);
  // The CLI got the typing, then Ctrl+E and four Backspaces, then /exit — nothing else.
  assert.equal(readFileSync(join(r.dir, 'received'), 'latin1'), 'abc\x05\x7f\x7f\x7f\x7f/exit\r');
});

// 10-25 221703: after /exit Claude asks "Background work is running" and waits. On a forced end the runtime asks the relay
// for one Enter — taken only after this relay typed /exit, and only under the lock that is held.
const CONFIRM = `import { appendFileSync } from 'node:fs'; import { join } from 'node:path';
process.stdin.setRawMode(true); let s=''; process.stdin.on('data', b => { s += b; appendFileSync(join(import.meta.dirname, 'received'), b); if (s.includes('/exit\\r\\r')) process.exit(0); });
console.log('READY');`;
test('R05 native draft clear marks its own repaint as input echo', {skip:process.platform!=='win32',timeout:30000},async t=>{
 const fixture="process.stdin.setRawMode(true);process.stdin.on('data',b=>{if(b.includes(127))console.log('CLEAR_ECHO'+'x'.repeat(512));});console.log('READY');";
 const r=await relay(t,{fixture}),lock_id=await lockWith(r);await sleep(1300);const before=r.status(),size=readFileSync(join(r.dir,'inner','output.ansi')).length,id=randomUUID();
 writeFileSync(join(r.dir,'inner','clear-request.json'),JSON.stringify({id,nonce:r.nonce,lock_id,backspaces:4}));
 await until(()=>read(join(r.dir,'inner','clear-receipt.json'))?.id===id);await until(()=>readFileSync(join(r.dir,'inner','output.ansi')).length>size);await until(()=>r.status().last_output_at>before.last_output_at);
 assert.equal(r.status().last_big_output_at,before.last_big_output_at,'clear repaint is not spontaneous new work');
});
test('the confirm Enter after /exit: only after /exit, only under the lock that sent it, once per id', { skip: process.platform !== 'win32', timeout: 60000 }, async t => {
  const confirmWith = async (r, fields) => {
    const id = randomUUID();
    const s=r.status(),q={id,nonce:r.nonce,pid:s.pid,type:'background-exit',screen_hash:'a'.repeat(64),expect_input_epoch:s.input_epoch,expect_output_at:s.last_output_at,expect_output_bytes:readFileSync(join(r.dir,'inner','output.ansi')).length,expires_at:Date.now()+1500,...fields};
    writeFileSync(join(r.dir,'inner','confirm-state.json'),JSON.stringify(q));
    writeFileSync(join(r.dir, 'inner', 'confirm-request.json'), JSON.stringify(q));
    return until(() => { const x = read(join(r.dir, 'inner', 'confirm-receipt.json')); return x?.id === id ? x : null; });
  };
  const r = await relay(t, { fixture: CONFIRM });
  const id = await lockWith(r);
  assert.equal((await confirmWith(r, { lock_id: id })).accepted, false, 'before /exit: refused');
  assert.equal((await exitNow(r)).accepted, true);
  assert.equal((await confirmWith(r, { lock_id: 'another' })).accepted, false, 'another lock: refused');
  assert.equal((await confirmWith(r, { lock_id: id, nonce: 'wrong' })).accepted, false, 'another run: refused');
  assert.equal((await confirmWith(r, { lock_id: id })).accepted, true);
  assert.equal(await Promise.race([r.closed, sleep(10000).then(() => 'timeout')]), 0);
  assert.equal(readFileSync(join(r.dir, 'received'), 'latin1'), '/exit\r\r', 'the CLI got /exit, Enter and the one confirm Enter — nothing else');
});

test('R09 native background confirm refuses each changed screen boundary before sending Enter', {skip:process.platform!=='win32',timeout:60000},async t=>{
 const r=await relay(t,{fixture:CONFIRM}),lock_id=await lockWith(r);assert.equal((await exitNow(r)).accepted,true);
 const s=r.status(),base={nonce:r.nonce,pid:s.pid,lock_id,type:'background-exit',screen_hash:'b'.repeat(64),expect_input_epoch:s.input_epoch,expect_output_at:s.last_output_at,expect_output_bytes:readFileSync(join(r.dir,'inner','output.ansi')).length};
 for(const change of [{expect_input_epoch:base.expect_input_epoch+1},{expect_output_at:base.expect_output_at-1},{expect_output_bytes:base.expect_output_bytes+1},{screen_hash:'c'.repeat(64)},{expires_at:Date.now()-1},{expires_at:Date.now()+60000},{pid:1},{type:'remote-approval'},{key:'y'}]){
  const id=randomUUID(),policy={...base,id,expires_at:Date.now()+1500};writeFileSync(join(r.dir,'inner','confirm-state.json'),JSON.stringify(policy));
  writeFileSync(join(r.dir,'inner','confirm-request.json'),JSON.stringify({...policy,...change}));
  const result=await until(()=>{const x=read(join(r.dir,'inner','confirm-receipt.json'));return x?.id===id?x:null});assert.equal(result.accepted,false,JSON.stringify(change));
 }
 assert.equal(readFileSync(join(r.dir,'received'),'latin1'),'/exit\r');
});

const BOUNDARY_RECORDER = `import { appendFileSync } from 'node:fs';import { join } from 'node:path';
process.stdin.setRawMode(true);process.stdin.on('data',b=>appendFileSync(join(import.meta.dirname,'received'),b));console.log('READY');`;
async function boundaryRequest(r, kind, fields = {}, id = randomUUID()) {
  const s = await until(r.status), q = { id, nonce:r.nonce, pid:s.pid, lock_id:s.lock_id,
    expect_input_epoch:s.input_epoch, expect_output_at:s.last_output_at,
    expect_output_bytes:readFileSync(join(r.dir,'inner','output.ansi')).length,
    expires_at:Date.now()+1500, ...fields };
  if (kind === 'confirm') writeFileSync(join(r.dir,'inner','confirm-state.json'),JSON.stringify(q));
  writeFileSync(join(r.dir,'inner',`${kind}-request.json`),JSON.stringify(q));
  return until(()=>{const x=read(join(r.dir,'inner',`${kind}-receipt.json`));return x?.id===id?x:null;});
}
const confirmBoundary = r => boundaryRequest(r,'confirm',{type:'background-exit',screen_hash:'d'.repeat(64)});
test('U02 confirm rejects a replacement lock after exit', {skip:process.platform!=='win32',timeout:30000},async t=>{
  const r=await relay(t,{fixture:BOUNDARY_RECORDER}),first=await lockWith(r);
  assert.equal((await exitNow(r)).accepted,true);
  await unlock(r,first);await lockWith(r);
  assert.equal((await confirmBoundary(r)).accepted,false);
  await sleep(200);assert.equal(readFileSync(join(r.dir,'received'),'latin1'),'/exit\r');
});
test('U04 confirm sends only one Enter per exit even with fresh ids and states', {skip:process.platform!=='win32',timeout:30000},async t=>{
  const r=await relay(t,{fixture:BOUNDARY_RECORDER});await lockWith(r);
  assert.equal((await exitNow(r)).accepted,true);assert.equal((await confirmBoundary(r)).accepted,true);
  assert.equal((await confirmBoundary(r)).accepted,false);
  await sleep(200);assert.equal(readFileSync(join(r.dir,'received'),'latin1'),'/exit\r\r');
});
test('U02 lock expiry during command delay blocks Enter and later clear in the same tick', {skip:process.platform!=='win32',timeout:30000},async t=>{
  const r=await relay(t,{fixture:BOUNDARY_RECORDER,launch:{control:{...DEFAULT_CONTROL,enter_delay_ms:1000}}});
  await lockWith(r,{until:Date.now()+700});
  // Both candidates are present before the loop. clear is examined after the delayed ps.
  writeFileSync(join(r.dir,'inner','clear-request.json'),JSON.stringify({id:'late-clear',nonce:r.nonce,lock_id:r.status().lock_id,backspaces:1}));
  assert.equal((await boundaryRequest(r,'ps',{line_seen_empty:true})).accepted,false);
  const clear=await until(()=>read(join(r.dir,'inner','clear-receipt.json')));
  assert.equal(clear.accepted,false);await sleep(200);
  assert.equal(readFileSync(join(r.dir,'received'),'latin1'),'/ps');
});
test('U04 processed clear ids reject A B A replay', {skip:process.platform!=='win32',timeout:30000},async t=>{
  const r=await relay(t,{fixture:BOUNDARY_RECORDER});await lockWith(r);
  for(const id of ['A','B'])assert.equal((await boundaryRequest(r,'clear',{backspaces:1},id)).accepted,true);
  const path=join(r.dir,'inner','clear-request.json'),q=read(path);
  writeFileSync(path,JSON.stringify({...q,id:'A'}));await sleep(500);
  assert.equal(read(join(r.dir,'inner','clear-receipt.json')).id,'B','replayed request is not processed again');
  assert.equal(readFileSync(join(r.dir,'received'),'latin1'),'\x05\x7f\x05\x7f');
});
test('U04 exit text remains committed when its delayed Enter loses the lock', {skip:process.platform!=='win32',timeout:30000},async t=>{
  const r=await relay(t,{fixture:BOUNDARY_RECORDER,launch:{control:{...DEFAULT_CONTROL,enter_delay_ms:1000}}});
  await lockWith(r,{until:Date.now()+700});
  assert.equal((await boundaryRequest(r,'exit',{type:'normal-exit',line_seen_empty:true})).accepted,false);
  await until(()=>r.status()?.exit_requested===true);
  assert.equal(readFileSync(join(r.dir,'received'),'latin1'),'/exit','the text is committed but Enter is withheld');
  await lockWith(r);assert.equal((await confirmBoundary(r)).accepted,false,'incomplete exit cannot authorize confirm');
  assert.equal(readFileSync(join(r.dir,'received'),'latin1'),'/exit');
});
test('U04 every file request kind remembers refused A B A ids', {skip:process.platform!=='win32',timeout:30000},async t=>{
  const r=await relay(t,{fixture:BOUNDARY_RECORDER});await lockWith(r);
  for(const kind of ['exit','ps','deny','approve','confirm']){
    for(const id of ['A','B'])assert.equal((await boundaryRequest(r,kind,{nonce:'wrong'},id)).accepted,false);
    const path=join(r.dir,'inner',`${kind}-request.json`),q=read(path);
    writeFileSync(path,JSON.stringify({...q,id:'A'}));await sleep(350);
    assert.equal(read(join(r.dir,'inner',`${kind}-receipt.json`)).id,'B',kind);
  }
});
