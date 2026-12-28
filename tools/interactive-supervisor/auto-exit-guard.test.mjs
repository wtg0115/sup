// Automatic /exit must never reach a permission dialog. The real runtime loop runs here with a
// fake provider (scripted hook rows) and mock-pty.mjs (scripted screen output); no model is called.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, statSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startSession, sendCommand, FORCED_EXIT_WAIT_MS } from './runtime.mjs';
import { saveStore } from './preset-store.mjs';
import { INITIAL } from './preset-model.mjs';
import { Screen, readDialog, readInputLine } from './screen-model.mjs';
import { CLIS, inputShapes, versionInfo } from './cli-adapters.mjs';
const VERIFIED_VERSION = CLIS.codex.versions.verified[0];

const MOCK_PTY = fileURLToPath(new URL('./mock-pty.mjs', import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));
const read = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return null; } };
async function until(fn, ms = 8000) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) { const x = fn(); if (x) return x; await sleep(20); }
  throw new Error('Expected event was not observed');
}

// One supervised Claude child. `steps` are [ms after the child is live, action] pairs.
// linger: the first CLI takes /exit but keeps running (a confirm dialog); its state is read after FORCED_EXIT_WAIT_MS.
// lockDelay: the relay takes that long to hold an input lock (10-21); a huge value never holds.
// The input box as ConPTY draws it (10-21 screen reading): a rule, "❯ " and the text, a rule. faint: a grey placeholder.
const SCREEN = { rows: 12, cols: 40 };
const boxFrame = (text, faint = false) => '\x1b[?2026h\x1b[2J\x1b[8;1H' + '─'.repeat(SCREEN.cols) + '\x1b[9;1H❯ '
  + (faint ? '\x1b[2m' + text + '\x1b[22m' : text) + '\x1b[K\x1b[10;1H' + '─'.repeat(SCREEN.cols) + '\x1b[?2026l';
// box: { repaint } — the relay reports a size and draws output.ansi; repaint is what the CLI draws after a clear (null: nothing).
// next: called with the next CLI's provider when it is prepared (its rows can be scripted); nextAdapter: that CLI's adapter;
// settleMs: how long the next CLI runs before the scenario ends it.
// nextScreen: { text, size } — what the next CLI draws as soon as it is up (a real capture). trust: the Codex folder-trust reader.
// exitScreen: { text, size } — what the first CLI draws once it takes /exit (with linger: a confirm dialog); an answered confirm ends it.
// firstScreen: { text, size } — the first CLI's folder-trust screen (a real capture), drawn by the action 'drawTrust'.
// versions / allowUnverified: what --version gave before the run and -AllowUnverified (10-27). claudeVersion: the version the
// first CLI reports on its status line.
// codexFirst: sup-codex order (Codex → Claude): the first child is Codex, its rows Codex-shaped (account RPC usage,
// TurnStart/Stop by turn key, a Stop without a background count). usage then is its weekly window.
async function scenario(steps, { watchMs, threshold = 0, thresholds = null, sample = null, watchNotice = false, linger = false, lockDelay = 0, box = null, next = null, nextAdapter = 'claude-signals', settleMs = 0,
  nextScreen = null, trust = () => ({ trusted: true, level: 'trusted', path: null }), exitScreen = null, firstScreen = null, gitProject = false, versions = null, allowUnverified = false, claudeVersion = null,
  codexFirst = false, psFrame = null, boundTranscript = null, commandCount = null, processRead = async()=>({ok:false}), clearChange=null,clearDelay=0, noPrompt=false }) {
  const after = { attention: new Set(), trust_warning: new Set() };
  const notices = new Set();
  const root = mkdtempSync(join(tmpdir(), 'auto-exit-guard-')), folder = join(root, 'run'), presetsFile = join(root, 'presets.json');
  saveStore(presetsFile, { version: 1, slots: structuredClone(INITIAL), selected: codexFirst ? 1 : 0, terminalMode: 'same-position' }, null);
  const firstAdapter = codexFirst ? 'codex-signals' : 'claude-signals';
  // gitProject: the project is a git repository, so the runtime's excludeSup puts .sup/ in its .git/info/exclude.
  if (gitProject) spawnSync('git', ['init', '-q'], { cwd: root });
  const providers = [], children = [];
  const prepareImpl = async (def, { childDir }) => {
    mkdirSync(childDir, { recursive: true });
    const p = { command: 'mock', args: [], adapter: providers.length ? nextAdapter : firstAdapter, startedAt: Date.now(), rows: [], run: childDir,
      poll() {}, commandCount:()=>commandCount, close: async () => {}, transcript: () => boundTranscript };
    if (boundTranscript) writeFileSync(join(childDir, 'binding.json'), JSON.stringify({ transcript: boundTranscript }));
    providers.push(p); if (providers.length === 2 && next) next(p); return p;
  };
  const done = startSession({ folder, project: root, start: codexFirst ? 'codex' : 'claude', allowPipes: true, autoThreshold: thresholds ? null : threshold, thresholds, ptyBridge: 'mock-pty',
    definitions: codexFirst ? { codex: { adapter: 'codex-signals' }, 'claude-code': { adapter: nextAdapter } } : { 'claude-code': { adapter: 'claude-signals' }, codex: { adapter: nextAdapter } },
    prepareImpl, trustImpl: trust, versions, allowUnverified, processReadImpl: processRead,
    spawnImpl: (cmd, args, opts) => { const c = spawn(process.execPath, [MOCK_PTY, ...args], { ...opts, stdio: 'ignore' }); children.push(c); return c; } });
  const pty = join(folder, 'child-1', 'pty');
  await until(() => read(join(folder, 'state.json'))?.alive && read(join(pty, 'status.json'))?.alive);
  if (linger) writeFileSync(join(pty, 'linger.json'), '{}');
  if (lockDelay) writeFileSync(join(pty, 'lock-delay.json'), JSON.stringify({ ms: lockDelay }));
  if (exitScreen) { writeFileSync(join(pty, 'screen-size.json'), JSON.stringify(exitScreen.size)); writeFileSync(join(pty, 'exit-repaint.ansi'), exitScreen.text);if(exitScreen.race)writeFileSync(join(pty,'confirm-repaint.ansi'),exitScreen.race); }
  if (firstScreen) writeFileSync(join(pty, 'screen-size.json'), JSON.stringify(firstScreen.size));
  if (box) {
    if(clearDelay)writeFileSync(join(pty,'clear-delay.json'),JSON.stringify({ms:clearDelay}));
    writeFileSync(join(pty, 'screen-size.json'), JSON.stringify(SCREEN));
    if (box.repaint) writeFileSync(join(pty, "clear-repaint.ansi"), box.repaint);
  }
  if (psFrame) { writeFileSync(join(pty, 'screen-size.json'), JSON.stringify(psFrame.size)); appendFileSync(join(pty, 'output.ansi'), psFrame.initial); if (psFrame.result) writeFileSync(join(pty, 'ps-repaint.ansi'), psFrame.result); }
  const t0 = Date.now(), p = providers[0];
  const row = (kind, fields = {}) => p.rows.push({ schema: 1, source: 'claude', kind, session_key: 'k', received_at: new Date().toISOString(), ...fields });
  const usage = { used_percent: 50, resets_at: Date.now() / 1000 + 3600, window_minutes: 300 };
  const codexStatus = used => p.rows.push({ schema: 1, source: 'codex-account-rpc', kind: 'status', received_at: new Date().toISOString(), ordinary_usage_allowed: true,
    pools: [{ pool: 'codex', short: null, long: { used_percent: used, window_minutes: 10080, resets_at: Date.now() / 1000 + 86400, expired: false }, limit_reached: null }] });
  if (codexFirst) { row('SessionStart'); codexStatus(50); row('UserPromptSubmit'); row('TurnStart', { turn_key: 't1' }); }
  else { row('SessionStart'); row('status', { short: usage, ...(claudeVersion ? { version: claudeVersion } : {}) }); if (!noPrompt) row('UserPromptSubmit'); }
  const marks = {}, screen = { at: 0, big_at: 0 }, keys = { input_epoch: 0, input_kinds: {}, disarm_kind: null, disarm_at: 0, last_key_at: 0, last_enter_at: 0 };
  const typeKey = enter => {
    const at = Date.now(); if (!keys.input_epoch) Object.assign(keys, { disarm_kind: 'keyboard', disarm_at: at });
    keys.input_epoch++; keys.input_kinds.keyboard = (keys.input_kinds.keyboard ?? 0) + 1; keys.last_key_at = at; if (enter) keys.last_enter_at = at;
    writeFileSync(join(pty, 'input.json'), JSON.stringify(keys));
  };
  const actions = {
    // 2.1.281 always sends background_tasks (an empty list when none, 10-19 test 3).
    stop: () => codexFirst ? row('Stop', { turn_key: 't1' }) : row('Stop', { stop_hook_active: false, background_tasks: 0, background_types: [], session_crons: 0 }),
    // A usage window at its limit.
    full: () => row('status', { short: { ...usage, used_percent: 100 } }),
    bgstop: () => row('Stop', { stop_hook_active: false, background_tasks: 1, background_types: ['shell'], session_crons: 0 }),
    prompt: () => row('UserPromptSubmit', { prompt_shape: 'text' }),
    // The status line reports usage over a real threshold (90%).
    over: () => codexFirst ? codexStatus(99) : row('status', { short: { ...usage, used_percent: 95 } }),
    // The sidebar's "switch to the next AI" (the person's switch).
    manual: () => sendCommand(folder, 'switch'),
    gap: () => writeFileSync(join(pty, 'gap.json'), JSON.stringify({ until: Date.now() + 600 })),
    longgap: () => writeFileSync(join(pty, 'gap.json'), JSON.stringify({ until: Date.now() + 2500 })),
    observer: () => p.rows.push({ schema: 1, kind: 'ObserverError', reason: 'wrong-project', hook: 'PreToolUse', received_at: new Date().toISOString() }),
    pretool: () => row('PreToolUse'),
    permission: () => row('PermissionRequest'),
    notify: () => row('Notification', { notification_type: 'permission_prompt' }),
    idle: () => row('Notification', { notification_type: 'idle_prompt' }),
    // A small frame (after-response UI, spinner, blink) and a large one no input caused (a dialog, a new turn).
    output: () => { screen.at = Date.now(); writeFileSync(join(pty, 'output-at.json'), JSON.stringify(screen)); },
    psblink: () => {
      appendFileSync(join(pty, 'output.ansi'), '\x1b[?25h');
      writeFileSync(join(pty, 'output-at.json'), JSON.stringify({ ...read(join(pty, 'output-at.json')), at: Date.now() }));
    },
    big: () => { screen.at = screen.big_at = Date.now(); writeFileSync(join(pty, 'output-at.json'), JSON.stringify(screen)); },
    // The relay classified input as mouse/focus only: nothing disarmed.
    mouse: () => { Object.assign(keys.input_kinds, { mouse_move: 40, wheel: 3, focus: 1 }); writeFileSync(join(pty, 'input.json'), JSON.stringify(keys)); },
    // Minimizing or restoring the terminal: a focus report only (no key).
    focus: () => { keys.input_kinds.focus = (keys.input_kinds.focus ?? 0) + 1; writeFileSync(join(pty, 'input.json'), JSON.stringify(keys)); },
    // What the CLI draws in its input box (appended to the relay's output.ansi).
    drawTyped: () => appendFileSync(join(pty, 'output.ansi'), boxFrame('hello')),
    drawEmpty: () => appendFileSync(join(pty, 'output.ansi'), boxFrame('Try "fix lint errors"', true)),
    // The folder-trust screen (firstScreen), and a screen after it with no input box to read (unreadable, as Codex's was).
    drawTrust: () => appendFileSync(join(pty, 'output.ansi'), firstScreen.text),
    // A selection window drawn where the box is ("❯ 1. Yes"): a permission or choice the person has to make.
    drawMenu: () => appendFileSync(join(pty, 'output.ansi'), boxFrame('1. Yes')),
    drawBusy: () => appendFileSync(join(pty, 'output.ansi'), '\x1b[?2026h\x1b[2J\x1b[1;1H● working\x1b[?2026l'),
    // Typed eleven minutes ago and left alone (no key since): the person is away.
    oldkey: () => { const at = Date.now() - 11 * 60_000; Object.assign(keys, { input_epoch: keys.input_epoch + 1, disarm_kind: 'keyboard', disarm_at: at, last_key_at: at });
      keys.input_kinds.keyboard = (keys.input_kinds.keyboard ?? 0) + 1; writeFileSync(join(pty, 'input.json'), JSON.stringify(keys)); },
    // A typed character, and a plain Enter (the relay's last_enter_at). A person's submit is 'enter' then 'prompt'.
    key: () => typeKey(false),
    enter: () => typeKey(true),
    // A finished background task waking Claude: a prompt hook whose prompt is a <task-notification>.
    wake: () => row('UserPromptSubmit', { prompt_shape: 'task-notification' }),
    // The overlay buttons / "sup off" and "sup quit".
    off: () => sendCommand(folder, 'auto-off'),
    quit: () => sendCommand(folder, 'quit'),
    // `sup quit -Force`: end without waiting for background work.
    quitforce: () => sendCommand(folder, 'quit', { force: true }),
    // Away mode (overlay toggle / `sup away on`), and a permission request the CLI's hook denied in it.
    away: () => sendCommand(folder, 'away', { on: true }),
    deny: () => appendFileSync(join(p.run, 'denials.jsonl'), JSON.stringify({ at: new Date().toISOString(), tool: 'Bash' }) + '\n'),
    // The usage warning the CLI's PostToolUse hook gave in this turn (guide-hook warnings.jsonl, 11-04): usage 93%, the turn is
    // the last prompt's. The status line says the same 93%.
    warn: () => { row('status', { short: { ...usage, used_percent: 93 } });
      const turn = p.rows.filter(r => r.kind === 'UserPromptSubmit').at(-1)?.received_at ?? 'start';
      appendFileSync(join(p.run, 'warnings.jsonl'), JSON.stringify({ at: new Date().toISOString(), turn, level: 1, usage: { short: 93, long: null },
        warn: { short: 92, long: 96 }, threshold: { short: 95, long: 98 } }) + '\n'); },
    // The turn failed on the usage limit (B28.5): only observed, nothing decided on it.
    limit: () => row('StopFailure', { error: 'rate_limit' }),
    // Waits until the runtime has asked the relay for the input lock, and one relay tick more (it reads lock.json every 50 ms).
    // A key before the relay has the lock is ordinary typing — the check again then rightly finds user-input.
    waitlock: () => until(() => existsSync(join(folder, 'events.jsonl')) && /"kind":"input-lock"/.test(readFileSync(join(folder, 'events.jsonl'), 'utf8')), 15000).then(() => sleep(200)),
    waitclear: async()=>{await until(()=>read(join(pty,'clear-request.json')),15000);if(clearChange==='newstop'){actions.wake();actions.stop();}else if(clearChange)actions[clearChange]();},
  };
  for (const [ms, name] of steps) { await sleep(Math.max(0, t0 + ms - Date.now())); await actions[name](); marks[name] = Date.now() - t0; }
  if (watchNotice) { while (Date.now() < t0 + watchMs) { const s = read(join(folder, 'state.json')); if (s?.instruction) notices.add(s.instruction); await sleep(100); } }
  const request = join(pty, 'exit-request.json');
  while (Date.now() < t0 + watchMs && !existsSync(request)) { if (sample) { const s = read(join(folder, 'state.json')); if (s) sample(s, Date.now() - t0); } await sleep(20); }
  const exitAt = existsSync(request) ? statSync(request).mtimeMs - t0 : null;
  const snapshot = read(join(folder, 'state.json')), decision = snapshot?.auto_decision, notice = snapshot?.instruction;
  const events = () => readFileSync(join(folder, 'events.jsonl'), 'utf8');
  let lingered = null;
  if (linger && exitAt !== null) { await sleep(FORCED_EXIT_WAIT_MS + 1500); lingered = read(join(folder, 'state.json')); writeFileSync(join(pty, 'finish.json'), '{"code":0}'); }
  // Shut down whatever is running: a switched session has a second child; a quit session ends by itself.
  if (exitAt !== null && /auto-exit-request/.test(events())) { await until(() => read(join(folder, 'state.json'))?.generation === 2 && read(join(folder, 'child-2', 'pty', 'status.json'))?.alive);
    if (nextScreen) { const next2 = join(folder, 'child-2', 'pty'); writeFileSync(join(next2, 'screen-size.json'), JSON.stringify(nextScreen.size)); appendFileSync(join(next2, 'output.ansi'), nextScreen.text); }
    for (const end = Date.now() + settleMs; Date.now() < end; await sleep(100)) {
      const s = read(join(folder, 'state.json')); if (s?.attention?.text) after.attention.add(s.attention.text); if (s?.trust_warning) after.trust_warning.add(s.trust_warning);
    }
  }
  if (exitAt !== null && /quit-exit-request/.test(events())) { const end = await done; return { exitAt, decision, notice, notices: [...notices], marks, snapshot, end, events: events(), folder, lingered, after }; }
  const live = read(join(folder, 'state.json'));
  let quit; try { quit = sendCommand(folder, 'quit'); } catch (e) { throw new Error(e.message + ' ' + JSON.stringify({ exitAt, running: live?.running, phase: live?.phase, hb: live?.heartbeat_at, now: new Date().toISOString(), problem: live?.last_problem })); } await until(() => read(join(folder, 'receipts', quit + '.json')));
  writeFileSync(join(folder, `child-${live.generation}`, 'pty', 'finish.json'), '{"code":0}');
  const end = await done;
  return { exitAt, decision, notice, notices: [...notices], marks, snapshot, end, events: events(), folder, lingered, after };
}

const BASE = [[0, 'output'], [200, 'stop'], [300, 'output']];
test('R05 switch and quit recheck turn identity idle permission and output after clearing a draft',async()=>{
 const cases=['wake','newstop','permission','big'].flatMap(clearChange=>['switch','quit'].map(purpose=>({clearChange,purpose})));
 const results=await Promise.all(cases.map(({clearChange,purpose})=>scenario([...BASE,[500,'oldkey'],[600,'drawTyped'],[700,purpose==='switch'?'away':'quitforce'],[750,'waitclear']],{watchMs:6500,box:{repaint:boxFrame('',false)},clearDelay:400,clearChange})));
 for(let i=0;i<cases.length;i++){assert.equal(results[i].exitAt,null,JSON.stringify(cases[i]));assert.ok(eventsOf(results[i]).some(e=>e.kind==='input-unlock'&&/recheck/.test(e.why)),JSON.stringify(cases[i]));}
});
test('R05 the clear echo alone still permits a safe switch and forced quit',async()=>{
 for(const purpose of ['switch','quit']){const r=await scenario([...BASE,[500,'oldkey'],[600,'drawTyped'],[700,purpose==='switch'?'away':'quitforce']],{watchMs:6500,box:{repaint:boxFrame('',false)},clearDelay:400});assert.notEqual(r.exitAt,null,purpose);}
});
test('R05 quit clear fresh decision audit precedes exit and records only reason and ready',async()=>{
 const cases=[null,'wake','permission','big','newstop'];
 const results=await Promise.all(cases.map(clearChange=>scenario([...BASE,[500,'oldkey'],[600,'drawTyped'],[700,'quitforce'],...(clearChange?[[750,'waitclear']]:[])],{watchMs:6500,box:{repaint:boxFrame('',false)},clearDelay:400,clearChange})));
 for(let i=0;i<cases.length;i++){
  const events=eventsOf(results[i]),fresh=events.filter(e=>e.kind==='quit-clear-decision');assert.equal(fresh.length,1,String(cases[i]));
  assert.deepEqual(Object.keys(fresh[0]).sort(),['at','kind','ready','reason','run_id']);assert.equal(typeof fresh[0].reason,'string');assert.equal(fresh[0].ready,cases[i]===null,String(cases[i]));
  const exit=events.findIndex(e=>e.kind==='quit-exit-request');if(cases[i]===null)assert.ok(exit>events.indexOf(fresh[0]));else assert.equal(exit,-1,String(cases[i]));
 }
});
test('Stop followed by a new turn and a static permission dialog never sends /exit', async () => {
  const [positive, pretool, permission, notify, outputOnly, nextStop, idle] = await Promise.all([
    scenario(BASE, { watchMs: 6500 }),
    scenario([...BASE, [1000, 'pretool'], [1200, 'output']], { watchMs: 6500 }),
    scenario([...BASE, [1000, 'permission'], [1200, 'output']], { watchMs: 6500 }),
    scenario([...BASE, [1000, 'notify'], [1200, 'output']], { watchMs: 6500 }),
    // No hook at all (observer missed it): a large frame well after Stop.
    scenario([...BASE, [2000, 'big']], { watchMs: 6500 }),
    // The new turn ends normally: its own Stop re-arms the switch.
    scenario([...BASE, [1000, 'pretool'], [1100, 'output'], [2500, 'stop'], [2600, 'output']], { watchMs: 8000 }),
    // "Waiting for your input" is the idle state we switch from, not a new turn.
    scenario([...BASE, [1000, 'idle']], { watchMs: 6500 }),
  ]);
  // Every scenario is judged before failing, so a red run shows the whole matrix.
  const verdict = {
    'control: quiet completed turn switches': positive.exitAt !== null && positive.exitAt >= 3300,
    'PreToolUse after Stop blocks': pretool.exitAt === null && !/auto-exit-request/.test(pretool.events),
    'PermissionRequest after Stop blocks': permission.exitAt === null && !/auto-exit-request/.test(permission.events),
    'permission Notification after Stop blocks': notify.exitAt === null && !/auto-exit-request/.test(notify.events),
    'large frame after Stop blocks': outputOnly.exitAt === null && !/auto-exit-request/.test(outputOnly.events),
    'next Stop re-arms': nextStop.exitAt !== null && nextStop.exitAt >= nextStop.marks.stop + 3000 - 50,
    'idle_prompt Notification does not block': idle.exitAt !== null,
  };
  const exits = Object.fromEntries(Object.entries({ positive, pretool, permission, notify, outputOnly, nextStop, idle }).map(([k, r]) => [k, r.exitAt && Math.round(r.exitAt)]));
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], 'exit request ms after child start: ' + JSON.stringify(exits));
});

// 10-19 234909 (the real failure): Stop 23:49:15.63, status line +0.5 s, the effort hint cleared +6.1 s (41-byte frame),
// no key. The old rule blocked both the switch and three quit presses until the next Stop, which never came.
const TAIL = [[0, 'output'], [200, 'stop'], [700, 'output'], [6300, 'output']];
// Tests 1-2: a permission dialog's first frame was 1081-1130 bytes, then a "●" blink every ~0.6 s while it stayed open.
const DIALOG = [...BASE, [2000, 'big'], ...[2600, 3200, 3800, 4400, 5000, 5600, 6200, 6800, 7400, 8000].map(ms => [ms, 'output'])];
test('after-response frames only restart the quiet interval; a dialog drawn without a hook still holds', async () => {
  const real = { 'claude-code': { short: 90, long: 95 }, codex: null };
  const [tail, tailQuit, dialog, dialogQuit] = await Promise.all([
    // In 234909 usage stayed below the line; here it crosses it (with its status line redraw) before the last frame.
    scenario([...TAIL, [6000, 'output'], [6150, 'over']], { watchMs: 11000, thresholds: real }),
    scenario([...TAIL, [1000, 'quit']], { watchMs: 11000, thresholds: real }),
    scenario(DIALOG, { watchMs: 9000 }),
    scenario([...DIALOG, [1000, 'quit']], { watchMs: 9000, thresholds: real, watchNotice: true }),
  ]);
  const quiet = r => r.exitAt !== null && r.exitAt >= r.marks.output + 3000 - 50 && r.exitAt <= r.marks.output + 3000 + 900;
  const verdict = {
    'tail: switch 3 s after the last small frame': quiet(tail) && /auto-exit-request/.test(tail.events),
    'tail: quit sends /exit 3 s after the last small frame': quiet(tailQuit) && /quit-exit-request/.test(tailQuit.events),
    'dialog without a hook: no switch': dialog.exitAt === null && dialog.decision?.reason === 'output-after-stop',
    'dialog without a hook: quit not sent and the reason is said': dialogQuit.exitAt === null
      && dialogQuit.notices.includes('종료 요청됨 · /exit 보류: 응답 뒤 큰 화면 변화 · 새 턴인지 기다림'),
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ tail: [tail.exitAt, tail.marks.output, tail.decision],
    tailQuit: [tailQuit.exitAt, tailQuit.notice], dialog: [dialog.exitAt, dialog.decision], dialogQuit: [dialogQuit.exitAt, dialogQuit.notices] }));
});
test('a quit that cannot be sent for 20 s asks for a typed /exit', async () => {
  const r = await scenario([...BASE, [2000, 'big'], [2100, 'quit']], { watchMs: 24500, thresholds: { 'claude-code': { short: 90, long: 95 }, codex: null } });
  assert.equal(r.exitAt, null);
  assert.equal(r.notice, '종료 요청 20초째 /exit를 못 보냈어(응답 뒤 큰 화면 변화 · 새 턴인지 기다림) · CLI에서 직접 /exit를 쳐 줘');
});

test('a permission dialog in the first turn blocks /exit even above the threshold', async () => {
  const [first, afterStop] = await Promise.all([
    scenario([[0, 'output'], [500, 'pretool'], [600, 'permission'], [700, 'notify'], [800, 'output']], { watchMs: 5500 }),
    scenario([...BASE, [1000, 'pretool'], [1100, 'permission'], [1200, 'output']], { watchMs: 6500, threshold: 10 }),
  ]);
  const verdict = {
    'first-turn dialog blocks': first.exitAt === null,
    'post-Stop dialog above threshold blocks': afterStop.exitAt === null,
    'reason is awaiting-permission': afterStop.decision?.reason === 'awaiting-permission',
    'notice names the permission wait': /권한/.test(afterStop.notice ?? ''),
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [],
    JSON.stringify({ first: [first.exitAt, first.decision?.reason], afterStop: [afterStop.exitAt, afterStop.decision?.reason, afterStop.notice] }));
});

test('only a disarming input stops the switch; the first one and every reason change are logged', async () => {
  const [mouse, key] = await Promise.all([
    scenario([[0, 'output'], [100, 'mouse'], [200, 'stop'], [300, 'output'], [1500, 'mouse']], { watchMs: 6500 }),
    // Stop at 700 ms, not 200: the runtime polls every 300 ms, and a Stop before its first poll skipped the first reason
    // (10-25: failed on HEAD too, 4 of 4 in a row).
    scenario([[0, 'output'], [700, 'stop'], [800, 'output'], [1500, 'key']], { watchMs: 6500 }),
  ]);
  const lines = text => text.trim().split('\n').map(l => JSON.parse(l));
  const reasons = r => lines(r.events).filter(e => e.kind === 'auto-decision').map(e => e.reason);
  const disarms = r => lines(r.events).filter(e => e.kind === 'input-disarm');
  const verdict = {
    'mouse-only input still switches': mouse.exitAt !== null && disarms(mouse).length === 0,
    'a key stops the switch': key.exitAt === null && !/auto-exit-request/.test(key.events),
    'first disarm logged once with its kind': disarms(key).length === 1 && disarms(key)[0].input === 'keyboard' && Number.isFinite(Date.parse(disarms(key)[0].input_at)),
    'notice names keyboard input and this turn': /^키보드 입력 \d\d:\d\d:\d\d · 입력창에 쓰던 글이 있을 수 있어 이번 턴은 자동 전환 안 함/.test(key.notice ?? ''),
    // A busy machine may poll before the relay's first status (12-18 Windows, 993 s full run): one leading
    // transport-unavailable is that start-up pause, not a reason change. Anything after it must still match exactly.
    'reason changes logged in order, no repeats': JSON.stringify(reasons(key).slice(reasons(key)[0] === 'transport-unavailable' ? 1 : 0)) === JSON.stringify(['waiting-for-completed-turn', 'settling', 'user-input']),
    // After /exit goes out the next reason (inactive) may already be logged (10-21: the input lock adds a poll before it).
    'switching run logs its path to ready': reasons(mouse).includes('threshold') && reasons(mouse).indexOf('settling') < reasons(mouse).indexOf('threshold'),
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ key: [key.notice, reasons(key)], mouse: [mouse.exitAt, reasons(mouse)] }));
});

test('real thresholds per backend, turning switching off, and a quit that waits for a quiet turn', async () => {
  const real = { 'claude-code': { short: 90, long: 95 }, codex: null };
  const [below, over, off, quit, quitTyped, quitBusy] = await Promise.all([
    scenario(BASE, { watchMs: 5000, thresholds: real }),
    scenario(BASE, { watchMs: 6500, thresholds: { 'claude-code': { short: 50, long: null }, codex: null } }),
    scenario([...BASE, [500, 'off']], { watchMs: 5000, threshold: 0 }),
    scenario([...BASE, [500, 'quit']], { watchMs: 6500, thresholds: real }),
    scenario([...BASE, [400, 'key'], [500, 'quit']], { watchMs: 5000, thresholds: real }),
    // Quit asked while the next turn is running: nothing is sent until that turn ends quietly.
    scenario([...BASE, [1000, 'pretool'], [1100, 'quit'], [3000, 'stop'], [3100, 'output']], { watchMs: 9000, thresholds: real }),
  ]);
  const verdict = {
    'below the real threshold: no switch': below.exitAt === null && below.decision?.reason === 'below-threshold',
    'status line names the real thresholds': below.snapshot?.auto_status?.text === '자동 전환 켜짐 · 5시간 90% · 주간 95%' && below.snapshot.automatic_switching === true,
    'over the real threshold: switch': over.exitAt !== null && /auto-exit-request/.test(over.events),
    'auto-off: no switch, overlay told to close, CLI untouched': off.exitAt === null && off.snapshot?.overlay_close === true && off.snapshot.alive === true
      && off.snapshot.auto_status?.text === '자동 전환 꺼짐 · 사용자가 끔',
    'quit: /exit at the quiet completed turn, run stops without a next CLI': quit.exitAt !== null && quit.exitAt >= 3200 && quit.end?.phase === 'stopped' && quit.end.generation === 1,
    'quit after typing: never sends /exit, says a second press clears and ends': quitTyped.exitAt === null && /한 번 더 누르면 쓰던 글을 지우고 끝내$/.test(quitTyped.notice ?? ''),
    'quit during a running turn waits for its Stop': quitBusy.exitAt !== null && quitBusy.exitAt >= quitBusy.marks.stop + 3000 - 50,
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ below: [below.exitAt, below.decision, below.snapshot?.auto_status],
    over: over.exitAt, off: [off.exitAt, off.snapshot?.auto_status], quit: [quit.exitAt, quit.end?.phase], quitTyped: [quitTyped.exitAt, quitTyped.notice], quitBusy: [quitBusy.exitAt, quitBusy.marks] }));
});

// 10-20 decision B (B27.3 design): a turn that ends with background work still running is not done. Before, a wake-up
// later than 3 s after Stop came too late: /exit went out while the command ran (reproduced in 1e4de27).
// Test 3 timing: Stop background_tasks=1 at 00:34:45, the command ended 8.4 s later, the wake-up prompt 0.2 s after that.
const BG = [[0, 'output'], [200, 'bgstop'], [300, 'output']];
test('a Stop with background tasks waits for the wake-up turn; the limit goes anyway and the handoff says what was cut off', async () => {
  const real = { 'claude-code': { short: 90, long: 95 }, codex: null };
  const [late, limit, quit, linger] = await Promise.all([
    scenario([...BG, [8600, 'wake'], [8800, 'output'], [9500, 'stop'], [9600, 'output']], { watchMs: 14000 }),
    scenario([...BG, [1000, 'output'], [1000, 'full']], { watchMs: 7000, thresholds: real }),
    scenario([...BG, [500, 'quit']], { watchMs: 6000, thresholds: real, watchNotice: true }),
    // /exit taken but the CLI does not end (a confirm dialog would look like this): nothing more is typed, the overlay says so.
    scenario([...BG, [1000, 'output'], [1000, 'full']], { watchMs: 7000, thresholds: real, linger: true }),
  ]);
  const handoff = r => { try { return readFileSync(join(r.folder, 'handoff-1.md'), 'utf8'); } catch { return ''; } };
  const verdict = {
    'held through the 8 s background run, switched 3 s after the wake-up turn ended': late.exitAt !== null && late.exitAt >= late.marks.output + 3000 - 50,
    'the wait was logged as background-running': /"reason":"background-running"/.test(late.events),
    'the handoff after a normal wake-up says nothing was cut off': !/끊긴 작업/.test(handoff(late)),
    'at 100% usage: no wait': limit.exitAt !== null && limit.exitAt < 5000 && /"forced_background":\{"background":1,"why":"limit"\}/.test(limit.events),
    'the handoff names the cut-off count only': /## 끊긴 작업\n백그라운드 작업 1개가 돌다 끊김 — transcript 확인\n/.test(handoff(limit)),
    // 10-21: the runtime hands its reason to the handoff; the title used to say "수동 전환 인계" whatever happened.
    'at 100%: the handoff title and the log say limit': /^# 자동 전환 인계 — 사용량 한도 100%$/m.test(handoff(limit)) && /"switch_reason":"limit","usage":\{"short":100,"long":null\}/.test(limit.events),
    'a normal switch: the handoff title says the threshold': /^# 자동 전환 인계 — 사용량 기준 도달$/m.test(handoff(late)) && /"switch_reason":"threshold"/.test(late.events),
    'quit waits for background tasks and says why': quit.exitAt === null && quit.notices.includes('종료 요청됨 · 백그라운드 작업 1개 대기 · 한 번 더 누르면 바로 종료(작업은 끊김)'),
    'a forced /exit that does not end is reported, nothing more sent': linger.exitAt !== null && /Enter를 더 보내지 않으니/.test(linger.lingered?.last_problem ?? ''),
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ late: [late.exitAt, late.marks], limit: limit.exitAt, quit: [quit.exitAt, quit.notices],
    linger: [linger.exitAt, linger.lingered?.last_problem], handoff: handoff(limit).slice(0, 300) }));
});
test('the overlay names the background wait', async () => {
  const r = await scenario(BG, { watchMs: 5000 });
  assert.equal(r.exitAt, null);
  assert.equal(r.notice, '백그라운드 작업 1개 대기 · 자동 전환 보류 (0분째, 최대 30분)');
});

test('an observer fault says automatic switching is off and why, instead of waiting forever', async () => {
  const r = await scenario([...BASE, [400, 'observer']], { watchMs: 5000 });
  const decisions = r.events.trim().split('\n').map(l => JSON.parse(l)).filter(e => e.kind === 'auto-decision');
  assert.equal(r.exitAt, null);
  assert.equal(r.snapshot?.auto_status?.text, '자동 전환 꺼짐 · 감지 오류(wrong-project)');
  assert.equal(r.notice, '자동 전환 꺼짐 · 감지 오류(wrong-project)');
  assert.deepEqual(decisions.at(-1), { ...decisions.at(-1), reason: 'observer-error', observer_error: 'wrong-project' });
});

// 10-19 test 2: transport went null for 1-2 s three times; the status line flipped to "waiting". Reproduced with
// fast reads of the real relay (537 of 223k reads failed with ENOENT/EBUSY while it replaced status.json).
test('a short gap in the relay status keeps the last value; a long one still shows the transport as gone', async () => {
  const seen = { short: [], long: [] };
  // No Stop here, so nothing switches; only the transport field is watched.
  const [short, long] = await Promise.all([
    scenario([[0, 'output'], [500, 'gap']], { watchMs: 2500, sample: (s, at) => { if (at > 520 && at < 1100) seen.short.push(s.transport === null); } }),
    scenario([[0, 'output'], [500, 'longgap']], { watchMs: 3500, sample: (s, at) => { if (at > 2200 && at < 2900) seen.long.push(s.transport === null); } }),
  ]);
  assert.ok(seen.short.length > 5 && seen.short.every(gone => !gone), JSON.stringify(seen.short));
  assert.ok(seen.long.length > 5 && seen.long.some(gone => gone), JSON.stringify(seen.long));
  assert.equal(short.exitAt, null); assert.equal(long.exitAt, null);
});

// 10-20 decision A: switching is off for the turn someone typed into, not for the whole CLI. A turn a person
// submitted with Enter counts down 10 s on the overlay; a key cancels that turn. A possibly half-typed input line never gets /exit.
test('per-turn switching: countdown after a submitted turn, a key cancels it, typed and dialog-answered turns hold, the next submitted turn switches', async () => {
  const SUBMIT = [[0, 'output'], [100, 'enter'], [300, 'prompt'], [500, 'output'], [800, 'stop'], [900, 'output']];
  const [human, cancelled, again, wakeTyped, dialog, quit] = await Promise.all([
    scenario(SUBMIT, { watchMs: 15500, watchNotice: true }),
    scenario([...SUBMIT, [6000, 'key']], { watchMs: 16000 }),
    scenario([[0, 'output'], [100, 'enter'], [300, 'prompt'], [1000, 'key'], [2000, 'stop'], [2100, 'output'],
      [6000, 'enter'], [6200, 'prompt'], [7000, 'stop'], [7100, 'output']], { watchMs: 22000 }),
    // The first prompt came from a file; a half-typed line, then a background task wakes Claude and its turn ends.
    scenario([[0, 'output'], [200, 'stop'], [300, 'output'], [1000, 'key'], [2000, 'wake'], [3000, 'stop'], [3100, 'output']], { watchMs: 9000 }),
    // A dialog answered with Enter: no prompt followed that Enter, so whether the line is empty is not known.
    scenario([[0, 'output'], [100, 'enter'], [300, 'prompt'], [1000, 'permission'], [2000, 'enter'], [4000, 'stop'], [4100, 'output']], { watchMs: 18000 }),
    scenario([...SUBMIT, [1000, 'quit']], { watchMs: 8000, thresholds: { 'claude-code': { short: 90, long: 95 }, codex: null } }),
  ]);
  const between = (r, from, to) => r.exitAt !== null && r.exitAt >= from && r.exitAt <= to;
  const verdict = {
    // 10-21: the quiet interval runs inside the countdown (was 3 s quiet, then 10 s).
    'submitted turn: /exit 10 s after Stop': between(human, 800 + 10000 - 100, 800 + 10000 + 1200),
    'submitted turn: the overlay counted down': human.notices.some(n => /^사람이 보낸 턴이 끝남 · \d+초 뒤 다음 AI로 넘김/.test(n)),
    'a key during the countdown cancels the turn': cancelled.exitAt === null && cancelled.decision?.reason === 'user-input',
    'typed after submit holds that turn; the next submitted turn switches': between(again, 7000 + 10000 - 100, 7000 + 10000 + 1200),
    'half-typed line before a wake-up turn: no switch': wakeTyped.exitAt === null && wakeTyped.decision?.reason === 'user-input',
    'dialog answered by key: that turn holds': dialog.exitAt === null && dialog.decision?.reason === 'user-input',
    'quit after a submitted turn: no countdown': between(quit, 900 + 3000 - 50, 900 + 3000 + 900) && /quit-exit-request/.test(quit.events),
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ human: [human.exitAt, human.notices], cancelled: [cancelled.exitAt, cancelled.decision],
    again: again.exitAt, wakeTyped: [wakeTyped.exitAt, wakeTyped.decision], dialog: [dialog.exitAt, dialog.decision], quit: quit.exitAt }));
});

// 10-21 decision: the countdown is a person's chance to cancel. It starts when the submitted turn ends over the threshold
// (no dialog, no background work), the 3 s quiet interval runs inside it, and only a key, a new turn, a dialog, a large
// frame or background work starts it over. 10-21 124438: settling took 5.3 s before the 10 s even began (Stop+15.5 s).
const SUBMITTED = [[0, 'output'], [100, 'enter'], [300, 'prompt'], [500, 'output'], [800, 'stop'], [900, 'output']];
test('the countdown runs from Stop through small frames, focus and a status gap; it only counts down', async () => {
  const seconds = [];
  const [calm, frames, gap] = await Promise.all([
    scenario(SUBMITTED, { watchMs: 14000 }),
    // 234909's after-response frames (status line +0.5 s, effort hint cleared +6.1 s) and a minimize/restore (focus + repaint).
    scenario([...SUBMITTED, [1300, 'output'], [3000, 'focus'], [3100, 'output'], [5000, 'focus'], [5050, 'output'], [6900, 'output']],
      { watchMs: 15000, sample: s => { const m = /자동 전환 (\d+)초 뒤/.exec(s.auto_status?.text ?? ''); if (m) seconds.push(Number(m[1])); } }),
    // The relay status could not be read for 2.5 s in the middle of the countdown.
    scenario([...SUBMITTED, [4000, 'longgap']], { watchMs: 16000 }),
  ]);
  // Slack: polls every 0.3 s, the input lock adds a poll (10-21), and the full suite runs these under load. The old rule took 14 s+.
  const near = (r, at, slack) => r.exitAt !== null && r.exitAt >= at - 100 && r.exitAt <= at + slack;
  const verdict = {
    'quiet turn: /exit 10 s after Stop (not 3 + 10)': near(calm, 800 + 10000, 1500),
    'small frames and focus: still 10 s after Stop': near(frames, 800 + 10000, 1500) && /auto-exit-request/.test(frames.events),
    'the overlay number never went up': seconds.length > 5 && seconds.every((n, i) => i === 0 || n <= seconds[i - 1]),
    'a status gap pauses, it does not start over': near(gap, 800 + 10000, 2500 + 1800) && /"reason":"transport-unavailable"/.test(gap.events),
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ calm: calm.exitAt, frames: frames.exitAt, gap: gap.exitAt, seconds }));
});
test('a key, a new turn, a dialog or a large frame during the countdown starts it over or holds the turn', async () => {
  const [key, turn, dialog, big] = await Promise.all([
    scenario([...SUBMITTED, [4000, 'key']], { watchMs: 14000 }),
    scenario([...SUBMITTED, [3000, 'enter'], [3200, 'prompt'], [3300, 'pretool'], [5000, 'stop'], [5100, 'output']], { watchMs: 17500 }),
    scenario([...SUBMITTED, [3000, 'permission'], [3100, 'output']], { watchMs: 14000 }),
    scenario([...SUBMITTED, [3000, 'big']], { watchMs: 14000 }),
  ]);
  const verdict = {
    'a key cancels that turn': key.exitAt === null && key.decision?.reason === 'user-input',
    'a new turn gets its own full countdown': turn.exitAt !== null && turn.exitAt >= turn.marks.stop + 10000 - 100,
    'a dialog holds': dialog.exitAt === null && dialog.decision?.reason === 'awaiting-permission',
    'a large frame no input caused holds': big.exitAt === null && big.decision?.reason === 'output-after-stop',
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ key: [key.exitAt, key.decision], turn: [turn.exitAt, turn.marks.stop],
    dialog: [dialog.exitAt, dialog.decision], big: [big.exitAt, big.decision] }));
});

// 10-21 decision: lock → check again → /exit+Enter → next CLI ready → unlock. The mock relay holds the lock lockDelay ms late,
// so what happens between the ask and the hold can be played.
test('the input lock: keys in it are dropped and the switch goes; a frame in it stops the switch; a lock that never holds is let go', async () => {
  const texts = new Set();
  const [keys, frame, never] = await Promise.all([
    scenario([...BASE, [3000, 'waitlock'], [3000, 'key']], { watchMs: 9000, lockDelay: 800, sample: s => { if (s.input_lock) texts.add(s.auto_status?.text); } }),
    scenario([...BASE, [3000, 'waitlock'], [3000, 'big']], { watchMs: 8000, lockDelay: 1500 }),
    scenario(BASE, { watchMs: 8000, lockDelay: 999999 }),
  ]);
  const lines = text => text.trim().split('\n').map(l => JSON.parse(l));
  const of = (r, kind) => lines(r.events).filter(e => e.kind === kind);
  const launch2 = read(join(keys.folder, 'child-2', 'pty', 'launch.json'));
  const verdict = {
    'a key typed while locked does not stop the switch': keys.exitAt !== null && /auto-exit-request/.test(keys.events) && !/auto-exit-refused/.test(keys.events),
    'its kind is counted when the lock ends with the CLI': of(keys, 'input-unlock').some(e => e.purpose === 'switch' && e.why === 'cli-ended' && e.dropped?.keyboard === 1),
    'the overlay said the input was locked': [...texts].some(t => /^전환 중 · 입력 잠김 · \d+초 남음$/.test(t ?? '')),
    'the next CLI starts locked': !!launch2?.lock_id && launch2.lock_until > Date.now() - 60000 && of(keys, 'input-lock').some(e => e.purpose === 'next' && e.generation === 2),
    'a large frame while locking: checked again, unlocked, nothing sent': frame.exitAt === null && of(frame, 'input-unlock').some(e => e.why === 'recheck:output-after-stop'),
    'a lock that never holds: let go after 2 s, that turn not switched': never.exitAt === null && of(never, 'input-unlock').some(e => e.why === 'not-confirmed')
      && never.snapshot?.last_problem === '입력 잠금을 확인 못 해 이번 턴은 넘기지 않아',
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ keys: [keys.exitAt, of(keys, 'input-unlock'), [...texts], launch2],
    frame: [frame.exitAt, of(frame, 'input-unlock')], never: [never.exitAt, of(never, 'input-unlock'), never.snapshot?.last_problem] }));
});

// 10-21 decision: a quit waiting for background work ends at once on a second press (or `sup quit -Force`), still at a safe point.
test('quit pressed twice during the background wait ends the CLI; the option does the same; an unreadable line after a character key still holds', async () => {
  const real = { 'claude-code': { short: 90, long: 95 }, codex: null };
  const [twice, option, typed, once] = await Promise.all([
    scenario([...BG, [500, 'quit'], [2000, 'quit']], { watchMs: 8000, thresholds: real }),
    scenario([...BG, [500, 'quitforce']], { watchMs: 8000, thresholds: real }),
    scenario([...BG, [400, 'key'], [500, 'quit'], [2000, 'quit']], { watchMs: 7000, thresholds: real }),
    scenario([...BG, [500, 'quit']], { watchMs: 7000, thresholds: real }),
  ]);
  const lines = text => text.trim().split('\n').map(l => JSON.parse(l));
  const sent = r => lines(r.events).find(e => e.kind === 'quit-exit-request');
  const verdict = {
    'second press: /exit at the quiet point, logged as cut off': twice.exitAt !== null && twice.end?.phase === 'stopped'
      && sent(twice)?.forced_background?.why === 'quit-forced' && lines(twice.events).some(e => e.kind === 'quit-force' && e.by === 'second-press'),
    'the option: the same without a second press': option.exitAt !== null && lines(option.events).some(e => e.kind === 'quit-force' && e.by === 'option'),
    'a box it cannot read, last key a character: a forced quit still holds (10-27: nothing it can clear)': typed.exitAt === null && lines(typed.events).some(e => e.kind === 'quit-decision' && e.reason === 'unreadable-line'),
    'control: one press keeps waiting': once.exitAt === null,
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ twice: [twice.exitAt, sent(twice)], option: option.exitAt, typed: typed.exitAt, once: once.exitAt }));
});

// 10-21 decision: the input line is read off the screen. Words there and a person near: held. Away (no key for 10 min):
// moved into the handoff and the overlay, cleared, seen empty, then /exit. Empty on screen: goes even if the keys say typed.
test('the input line on screen: held with a person near, moved and cleared when they are away, empty goes', async () => {
  const drafts = [];
  const [near, away, stuck, cleared, unseen] = await Promise.all([
    scenario([[0, 'output'], [50, 'drawTyped'], [100, 'key'], [200, 'stop'], [300, 'output']], { watchMs: 6000, box: {} }),
    scenario([[0, 'output'], [50, 'drawTyped'], [60, 'oldkey'], [200, 'stop'], [300, 'output']], { watchMs: 9000, box: { repaint: boxFrame('Try "x"', true) },
      sample: s => { if (s.draft) drafts.push(s.draft); } }),
    scenario([[0, 'output'], [50, 'drawTyped'], [60, 'oldkey'], [200, 'stop'], [300, 'output']], { watchMs: 9000, box: { repaint: null } }),
    // Typed after the submit, then Backspace to nothing: the keys say "typed", the screen says empty.
    scenario([[0, 'output'], [100, 'enter'], [300, 'prompt'], [500, 'output'], [600, 'key'], [650, 'drawEmpty'], [800, 'stop'], [900, 'output']], { watchMs: 14000, box: {} }),
    // Control: the same without a screen to read — the key times hold it.
    scenario([[0, 'output'], [100, 'enter'], [300, 'prompt'], [500, 'output'], [600, 'key'], [800, 'stop'], [900, 'output']], { watchMs: 12000 }),
  ]);
  const lines = text => text.trim().split('\n').map(l => JSON.parse(l));
  const of = (r, kind) => lines(r.events).filter(e => e.kind === kind);
  const note = r => { try { return readFileSync(join(r.folder, 'handoff-1.md'), 'utf8'); } catch { return ''; } };
  const verdict = {
    'near: held, the reason is the typed line': near.exitAt === null && near.decision?.reason === 'user-input' && near.decision.typed === 5,
    'the line is logged as state and length only': of(near, 'input-line').some(e => e.state === 'typed' && e.length === 5) && !/hello/.test(near.events),
    'away: switched after the clear': away.exitAt !== null && /"draft_moved":true/.test(away.events),
    'away: the words went to a draft file, the handoff and the overlay': readFileSync(join(away.folder, 'draft-1.txt'), 'utf8') === 'hello'
      && /## 사용자가 쓰다 만 입력[^\n]*\n사람이 보낸 지시가 아니다[^\n]*\n`+text\nhello\n/.test(note(away)) && drafts.some(d => d.text === 'hello' && d.chars === 5),
    'away: no content in the run log': of(away, 'input-draft').some(e => e.chars === 5 && e.lines === 1) && !/hello/.test(away.events),
    'a clear that does not show on screen: nothing sent, unlocked, said': stuck.exitAt === null && of(stuck, 'input-unlock').some(e => e.why === 'draft-clear-failed')
      && /쓰다 만 글을 지우지 못해/.test(stuck.snapshot?.last_problem ?? ''),
    'empty on screen though the keys say typed: counted down and switched': cleared.exitAt !== null && cleared.exitAt >= 800 + 10000 - 100,
    'control: without the screen the same turn is held': unseen.exitAt === null && unseen.decision?.reason === 'user-input',
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ near: [near.exitAt, near.decision, of(near, 'input-line')],
    away: [away.exitAt, of(away, 'input-draft'), of(away, 'input-unlock'), drafts.length], stuck: [stuck.exitAt, of(stuck, 'input-unlock'), stuck.snapshot?.last_problem],
    cleared: [cleared.exitAt, cleared.decision], unseen: [unseen.exitAt, unseen.decision] }));
});

// 10-21 decision: away mode. The CLI's hook denies permission requests (guide-hook.test); the runtime turns its notes into
// run-log lines and an overlay count, and a line typed just now is moved out like an idle one.
test('away mode: the flag file, the denials in the log and on the overlay, and a fresh line moved into the handoff', async () => {
  const [denials, fresh] = await Promise.all([
    scenario([...BASE, [100, 'away'], [400, 'deny'], [600, 'deny']], { watchMs: 6000 }),
    scenario([[0, 'output'], [50, 'drawTyped'], [100, 'key'], [150, 'away'], [200, 'stop'], [300, 'output']], { watchMs: 9000, box: { repaint: boxFrame('Try "x"', true) } }),
  ]);
  const lines = text => text.trim().split('\n').map(l => JSON.parse(l));
  const of = (r, kind) => lines(r.events).filter(e => e.kind === kind);
  const flag = JSON.parse(readFileSync(join(denials.folder, 'away.json'), 'utf8'));
  const verdict = {
    'the command sets the flag the hook reads': flag.on === true && of(denials, 'away').some(e => e.on === true),
    'each denial is one log line with the tool name': of(denials, 'away-denied').length === 2 && of(denials, 'away-denied').every(e => e.tool === 'Bash'),
    'the overlay gets the count': denials.snapshot?.away === true && denials.snapshot?.away_denials?.count === 2 && denials.snapshot.away_denials.last_tool === 'Bash',
    'away: a line typed a moment ago is moved, cleared, and the switch goes': fresh.exitAt !== null && readFileSync(join(fresh.folder, 'draft-1.txt'), 'utf8') === 'hello',
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ flag, denied: of(denials, 'away-denied'), snap: [denials.snapshot?.away, denials.snapshot?.away_denials],
    fresh: [fresh.exitAt, of(fresh, 'input-draft'), of(fresh, 'input-unlock')] }));
});

// 10-25 (173101 as the person told it): a person's turn counts down, a key during it holds that turn, then away mode is
// turned on — the later, explicit signal that they left. The hold is lifted and the turn judged again: the typed line is
// moved into the handoff, cleared, and the switch goes. Without away mode the same turn stays held (control).
test('away mode turned on after a key held the countdown lifts that hold: the line is moved out and the switch goes', async () => {
  const PERSON = [[0, 'output'], [50, 'drawEmpty'], [100, 'enter'], [300, 'prompt'], [500, 'output'], [800, 'stop'], [900, 'output'], [2500, 'key'], [2550, 'drawTyped']];
  const [later, held] = await Promise.all([
    scenario([...PERSON, [4500, 'away']], { watchMs: 11000, box: { repaint: boxFrame('Try "x"', true) } }),
    scenario(PERSON, { watchMs: 11000, box: {} }),
  ]);
  const lines = text => text.trim().split('\n').map(l => JSON.parse(l));
  const of = (r, kind) => lines(r.events).filter(e => e.kind === kind);
  const reasons = r => of(r, 'auto-decision').map(e => e.reason);
  const verdict = {
    'the key held the countdown first': reasons(later).indexOf('countdown') >= 0 && reasons(later).indexOf('user-input') > reasons(later).indexOf('countdown'),
    'away on lifted it (logged)': of(later, 'away').some(e => e.on === true && e.rearmed === true),
    'then the line was moved and cleared, and the switch went after away': later.exitAt !== null && later.exitAt >= later.marks.away
      && readFileSync(join(later.folder, 'draft-1.txt'), 'utf8') === 'hello' && /"draft_moved":true/.test(later.events),
    'control: without away mode the turn stays held': held.exitAt === null && held.decision?.reason === 'user-input',
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ later: [later.exitAt, later.marks, reasons(later), of(later, 'away'), of(later, 'input-unlock')],
    held: [held.exitAt, held.decision] }));
});

// 10-25: the next CLI's lock was let go 22–279 ms after Codex started — when our observer was ready, not the CLI. It now
// holds until the CLI's own session starts (Codex: its first conversation; Claude: SessionStart), at most LOCK_MS.
test('the next CLI stays locked until its own session starts, not until the observer is ready', async () => {
  const at = () => new Date().toISOString();
  const codex = p => {
    p.rows.push({ schema: 1, source: 'codex-observer', kind: 'ObserverReady', version: VERIFIED_VERSION, received_at: at() });
    setTimeout(() => p.rows.push({ schema: 1, source: 'codex', kind: 'SessionStart', session_key: 'c', version: VERIFIED_VERSION, received_at: at() }), 1500);
  };
  const claude = p => setTimeout(() => p.rows.push({ schema: 1, source: 'claude', kind: 'SessionStart', session_key: 'n', received_at: at() }), 1500);
  const [toCodex, toClaude] = await Promise.all([
    scenario(BASE, { watchMs: 6000, next: codex, nextAdapter: 'codex-signals', settleMs: 3000 }),
    scenario(BASE, { watchMs: 6000, next: claude, settleMs: 3000 }),
  ]);
  const unlock = r => r.events.trim().split('\n').map(l => JSON.parse(l)).find(e => e.kind === 'input-unlock' && e.purpose === 'next');
  const verdict = {
    'Codex: held past its observer, let go when its session started': unlock(toCodex)?.why === 'ready' && unlock(toCodex).held_ms >= 1400 && unlock(toCodex).held_ms < 5000,
    'Claude: the same at SessionStart': unlock(toClaude)?.why === 'ready' && unlock(toClaude).held_ms >= 1400 && unlock(toClaude).held_ms < 5000,
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ codex: unlock(toCodex), claude: unlock(toClaude) }));
});

// 10-21: observation only. After a StopFailure the frames the CLI draws are logged as sizes and times (B28.5 waits for a
// real limit to decide). And the last usage stays for the overlay while no CLI reports one.
test('a usage-limit failure is followed by frame sizes in the log, no content; the last usage outlives the CLI that sent it', async () => {
  const gen2 = [];
  const [limit, switched] = await Promise.all([
    scenario([[0, 'output'], [100, 'limit'], [400, 'drawTyped'], [900, 'drawTyped'], [1400, 'drawEmpty']], { watchMs: 3000, box: {} }),
    scenario(BASE, { watchMs: 6000, sample: s => { if (s.generation === 2) gen2.push(s.last_usage); } }),
  ]);
  const lines = text => text.trim().split('\n').map(l => JSON.parse(l));
  const of = (r, kind) => lines(r.events).filter(e => e.kind === kind);
  const frames = of(limit, 'limit-frames');
  const after = read(join(switched.folder, 'state.json'));
  const verdict = {
    'the failure and its category': of(limit, 'stop-failure').some(e => e.error === 'rate_limit'),
    'frames after it: sizes and times only': frames.length >= 2 && frames.every(e => Array.isArray(e.frames) && e.frames.every(Number.isInteger) && e.since_ms >= 0)
      && !/hello|fix lint/.test(limit.events),
    'nothing decided on it': limit.exitAt === null || /auto-exit-request/.test(limit.events) === false,
    'the overlay keeps the last usage': limit.snapshot?.last_usage?.short?.used_percent === 50 && Number.isFinite(Date.parse(limit.snapshot.last_usage.observed_at)),
    'with the next CLI not reporting yet, the last usage is still there': (gen2.some(u => u?.short?.used_percent === 50) || after?.last_usage?.short?.used_percent === 50),
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ failures: of(limit, 'stop-failure'), frames, last: limit.snapshot?.last_usage, gen2: gen2.slice(0, 2), after: after?.last_usage }));
});

// Real 10-25·10-27 captures, copied into fixtures/captures (11-11; README there).
const CAPTURES = fileURLToPath(new URL('./fixtures/captures/', import.meta.url));
const capture = (run, child) => join(CAPTURES, run, child, 'output.ansi');
const CAPTURE_SIZE = { rows: 63, cols: 103 };
/** The capture up to the end of the first frame that shows a dialog of this kind. */
function upToDialog(file, kind) {
  const text = readFileSync(file, 'utf8'), screen = new Screen(CAPTURE_SIZE); let at = 0;
  for (const part of text.split(/(?<=\x1b\[\?2026l)/)) { screen.feed(part); at += part.length; if (readDialog(screen)?.kind === kind) return text.slice(0, at); }
  throw new Error('no ' + kind + ' dialog in ' + file);
}
const eventsOf = r => r.events.trim().split('\n').map(l => JSON.parse(l));

test('next Codex hook review releases the startup lock for the person and never sends exit',async()=>{
  const text='\x1b[2J\x1b[H'+['Hooks need review','2 hooks are new or changed.','Hooks can run outside the sandbox after you trust them.','','› 1. Review hooks','2. Trust all and continue',"3. Continue without trusting (hooks won't run)"].join('\r\n')+'\x1b[?2026l';
  const r=await scenario(BASE,{watchMs:6000,nextAdapter:'codex-signals',settleMs:2500,nextScreen:{text,size:{rows:30,cols:103}}});
  const events=eventsOf(r),unlock=events.find(e=>e.kind==='input-unlock'&&e.purpose==='next');
  assert.equal(unlock?.why,'cli-prompt');assert.ok(unlock.held_ms<2000);
  assert.ok(events.some(e=>e.kind==='cli-prompt'&&e.prompt==='hook-review'));
  assert.equal(events.some(e=>e.kind==='auto-exit-request'&&e.generation===2),false);
});

// 10-25 221302: Codex stopped at "Trust this folder?"; the next CLI's lock held to its 20 s expiry, dropped the 13 keys
// typed at it, and the next one picked Quit. 221451: the same screen, answered by hand once the lock had expired.
// Now the screen lets the lock go at once and the overlay asks for the choice; Claude's trust screen goes the same way.
test("the next CLI's trust screen lets its lock go at once and asks for the choice; an untrusted Codex folder is warned of first",
  { skip: !existsSync(capture('20261025-221302-92f6c774', 'child-2')) || !existsSync(capture('20261025-221302-92f6c774', 'child-1')) }, async () => {
  const untrusted = () => ({ trusted: false, level: null, path: null });
  const codexScreen = { text: upToDialog(capture('20261025-221302-92f6c774', 'child-2'), 'trust'), size: CAPTURE_SIZE };
  const claudeScreen = { text: upToDialog(capture('20261025-221302-92f6c774', 'child-1'), 'trust'), size: CAPTURE_SIZE };
  // The warning is read from the overlay state while sup waits to switch: the state after /exit already belongs to the next
  // child, whose own next CLI (Claude) has no trust check (12-18 Windows: a slow read saw that one).
  const warnings = new Set();
  const [codex, claude, trusted] = await Promise.all([
    scenario(BASE, { watchMs: 6000, nextAdapter: 'codex-signals', settleMs: 3000, nextScreen: codexScreen, trust: untrusted,
      sample: s => { if (s.trust_warning) warnings.add(s.trust_warning); } }),
    scenario(BASE, { watchMs: 6000, settleMs: 3000, nextScreen: claudeScreen }),
    scenario(BASE, { watchMs: 6000, nextAdapter: 'codex-signals', settleMs: 500 }),
  ]);
  const unlock = r => eventsOf(r).find(e => e.kind === 'input-unlock' && e.purpose === 'next');
  const verdict = {
    'Codex: the lock let go for the trust screen within 2 s': unlock(codex)?.why === 'trust-prompt' && unlock(codex).held_ms < 2000,
    'Codex: logged, while locked': eventsOf(codex).some(e => e.kind === 'trust-prompt' && e.cli === 'codex' && e.locked === true),
    'Codex: the overlay asks for the choice': [...codex.after.attention].some(t => t.startsWith('Codex 폴더 신뢰를 골라야 함')),
    'Codex: warned of before the switch': [...warnings].join() === 'Codex 가 이 폴더를 아직 신뢰하지 않음 — 전환하면 신뢰 창에서 멈춤',
    'Codex: checked at the start and again just before the switch': eventsOf(codex).filter(e => e.kind === 'trust-check' && e.trusted === false).length >= 2,
    'Claude: its trust screen the same way': unlock(claude)?.why === 'trust-prompt' && [...claude.after.attention].some(t => t.startsWith('Claude 폴더 신뢰를 골라야 함')),
    'Claude next: no Codex trust check': !eventsOf(claude).some(e => e.kind === 'trust-check'),
    'control: a trusted Codex folder, no warning and no prompt': !trusted.snapshot?.trust_warning && !eventsOf(trusted).some(e => e.kind === 'trust-prompt'),
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ codex: [unlock(codex), [...codex.after.attention], [...warnings]],
    claude: [unlock(claude), [...claude.after.attention]], trusted: trusted.snapshot?.trust_warning }));
});

// 10-25 221703: quit pressed twice in the background wait sent /exit, and Claude asked "Background work is running —
// 1. Exit and stop tasks / 2. Move to background and exit / 3. Stay". The quit lock let go at exit-slow (10.5 s) and the
// person pressed Enter. A forced end now answers it — "1." marked on screen, one Enter, the lock held until the CLI ends.
// Not forced, it is only logged and left to the person (the background check should have kept /exit from going at all).
test('R09 a refused confirm is judged again; a replacement approval never receives the automatic Enter',async()=>{
 const text=upToDialog(capture('20261025-221703-d65429e3','child-1'),'background-exit'),real={'claude-code':{short:90,long:95},codex:null};
 const changed='\x1b[2J\x1b[HDo you want to proceed?\r\n❯ 1. Yes\r\n2. No';
 const [redraw,approval]=await Promise.all([text,changed].map(race=>scenario([...BG,[500,'quit'],[2000,'quit']],{watchMs:7000,thresholds:real,linger:true,exitScreen:{text,size:CAPTURE_SIZE,race}})));
 assert.ok(eventsOf(redraw).some(e=>e.kind==='background-confirm-refused'));assert.equal(eventsOf(redraw).filter(e=>e.kind==='background-exit-prompt').length,2);
 assert.ok(eventsOf(redraw).some(e=>e.kind==='input-unlock'&&e.why==='cli-ended'));
 assert.ok(eventsOf(approval).some(e=>e.kind==='background-confirm-refused'));assert.equal(eventsOf(approval).filter(e=>e.kind==='background-exit-prompt').length,1);
 assert.equal(read(join(approval.folder,'child-1','pty','confirm-receipt.json')).accepted,false);
});

test('after a forced /exit the background-work confirm is answered with "Exit and stop tasks"; an unforced one is left to the person',
  { skip: !existsSync(capture('20261025-221703-d65429e3', 'child-1')) }, async () => {
  const real = { 'claude-code': { short: 90, long: 95 }, codex: null };
  const exitScreen = { text: upToDialog(capture('20261025-221703-d65429e3', 'child-1'), 'background-exit'), size: CAPTURE_SIZE };
  const [forced, unforced] = await Promise.all([
    scenario([...BG, [500, 'quit'], [2000, 'quit']], { watchMs: 8000, thresholds: real, linger: true, exitScreen }),
    scenario([...BASE, [500, 'quit']], { watchMs: 8000, thresholds: real, linger: true, exitScreen }),
  ]);
  const of = (r, kind) => eventsOf(r).filter(e => e.kind === kind);
  const ms = (r, a, b) => Date.parse(of(r, b)[0]?.at) - Date.parse(of(r, a)[0]?.at);
  const verdict = {
    'forced: the confirm logged with the option on screen and the choice': of(forced, 'background-exit-prompt').length === 1
      && of(forced, 'background-exit-prompt')[0].forced === 'quit-forced' && of(forced, 'background-exit-prompt')[0].selected === '1. Exit and stop tasks'
      && of(forced, 'background-exit-prompt')[0].chose === '1. Exit and stop tasks',
    'forced: the CLI ended within 3 s of /exit, the lock held to its end': ms(forced, 'quit-exit-request', 'exit') < 3000 && of(forced, 'input-unlock').at(-1)?.why === 'cli-ended',
    'unforced: logged, nothing chosen, the lock let go for the person': of(unforced, 'background-exit-prompt')[0]?.chose === null && of(unforced, 'background-exit-prompt')[0]?.why === 'not-forced'
      && of(unforced, 'input-unlock').some(e => e.why === 'background-exit-prompt') && !existsSync(join(unforced.folder, 'child-1', 'pty', 'confirm-request.json')),
    'unforced: the overlay says to pick on the CLI screen': /직접 골라 줘/.test(unforced.lingered?.last_problem ?? ''),
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ forced: [of(forced, 'background-exit-prompt'), of(forced, 'input-unlock'), ms(forced, 'quit-exit-request', 'exit')],
    unforced: [of(unforced, 'background-exit-prompt'), of(unforced, 'input-unlock'), unforced.lingered?.last_problem] }));
});

// 10-27 011331: the Enter that answered Codex's folder-trust screen counted as typing, the input line could not be read, and
// three quits were refused. Keys while a trust screen is open and the one that closes it are counted out when it closes.
// Claude's real trust screen (221302) stands in here: the runtime's rule is the same for both CLIs.
test('keys that answered a folder-trust screen do not hold a quit; a key after it does',
  { skip: !existsSync(capture('20261025-221302-92f6c774', 'child-1')) }, async () => {
  const firstScreen = { text: upToDialog(capture('20261025-221302-92f6c774', 'child-1'), 'trust'), size: CAPTURE_SIZE };
  const TRUST = [[0, 'output'], [50, 'drawTrust'], [500, 'key'], [700, 'enter'], [900, 'drawBusy'], [1400, 'stop'], [1500, 'output']];
  const [answered, after] = await Promise.all([
    scenario([...TRUST, [1700, 'quit']], { watchMs: 8000, firstScreen }),
    scenario([...TRUST, [1300, 'key'], [1700, 'quit']], { watchMs: 7000, firstScreen }),
  ]);
  const of = (r, kind) => eventsOf(r).filter(e => e.kind === kind);
  const verdict = {
    'the screen was seen, and closed with the two keys set aside': of(answered, 'trust-prompt').length === 1 && of(answered, 'trust-prompt-closed')[0]?.input_base === 2,
    'the quit went at the quiet point': answered.exitAt !== null && of(answered, 'quit-exit-request').length === 1 && answered.end?.phase === 'stopped',
    'never held for input': !of(answered, 'quit-decision').some(e => e.reason === 'user-input'),
    'control: a key after the screen closed still holds': after.exitAt === null && of(after, 'quit-decision').some(e => e.reason === 'user-input'),
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ answered: [answered.exitAt, of(answered, 'trust-prompt-closed'), of(answered, 'quit-decision')],
    after: [after.exitAt, of(after, 'quit-decision')] }));
});

// 11-11 010527: Codex 0.167.0 asked "Approaching rate limits — switch model?" at a turn end; the quit was refused as typing,
// then (second press) as a permission window, and the overlay never said what to do. Now the window holds it under its own
// name, the overlay asks the person to pick, and once it closes the same quit goes. The fixture is the real screen (30×120).
test('a quit while Codex asks to switch models waits under that name, the overlay says to pick, and it goes once the window closes', async () => {
  const size = { rows: 30, cols: 120 }, text = readFileSync(join(CAPTURES, '20261111-011450-ac42c94e', 'child-1', 'model-switch.ansi'), 'utf8');
  const screen = new Screen(size); let open = 0;
  for (const part of text.split(/(?<=\x1b\[\?2026l)/)) { screen.feed(part); open += part.length; if (readDialog(screen)?.kind === 'model-switch-prompt') break; }
  const seen = new Set();
  const r = await scenario([...BASE, [400, 'drawTrust'], [900, 'quit'], [1400, 'quit'], [3500, 'drawEmpty']], { watchMs: 9000, firstScreen: { text: text.slice(0, open), size },
    sample: s => { if (s.attention?.text) seen.add(s.attention.text); if (s.instruction) seen.add('instruction:' + s.instruction); } });
  const of = kind => eventsOf(r).filter(e => e.kind === kind);
  const reasons = of('quit-decision').map(e => e.reason);
  const verdict = {
    'logged by its name, once, and closed': of('cli-prompt').length === 1 && of('cli-prompt')[0].prompt === 'model-switch-prompt' && of('cli-prompt-closed').length === 1,
    'both presses held under that name, never as typing or a permission window': reasons[0] === 'model-switch-prompt' && !reasons.includes('user-input') && !reasons.includes('awaiting-permission'),
    'the overlay asked the person to pick': seen.has('Codex 가 모델을 바꿀지 묻는 중 — CLI 화면에서 직접 골라 줘'),
    'the quit went once it closed': r.exitAt !== null && r.exitAt > 3500 && of('quit-exit-request').length === 1,
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ reasons, prompts: [of('cli-prompt'), of('cli-prompt-closed')], seen: [...seen], exitAt: r.exitAt }));
});

// B39: the no-response case replaces the retired unconditional background-unread hold.
test('process gate switches only at zero; 231244 shaped two children hold even when ps says empty', async () => {
  const fake = count => async pid => ({ok:true,at:Date.now(),elapsed_ms:1,root:{pid,ppid:1,started_at:1},
    processes:[{pid:pid+10,ppid:pid,started_at:Date.now(),name:'codex-code-mode-host.exe'},
      {pid:pid+11,ppid:pid+10,started_at:Date.now(),name:'conhost.exe'},
      ...Array.from({length:count},(_,i)=>({pid:pid+100+i,ppid:pid+10,started_at:Date.now(),name:'node.exe'}))]});
  const [zero,two]=await Promise.all([
    scenario([[100,'over'],...BASE],{watchMs:6500,codexFirst:true,processRead:fake(0)}),
    scenario([[100,'over'],...BASE],{watchMs:6500,codexFirst:true,processRead:fake(2)})]);
  assert.notEqual(zero.exitAt,null,zero.events);
  assert.equal(two.exitAt,null,two.events);
  assert.equal(two.snapshot.auto_decision.reason,'background-running');
  assert.ok(eventsOf(zero).some(e=>e.kind==='proc-snapshot'&&e.when==='locked'&&e.new_live===0));
  assert.equal(eventsOf(zero).some(e=>e.kind==='codex-ps-check'),false);
});
test('231244: two unfinished node sessions plus a real empty ps must never exit', async () => {
  const input = '\x1b[?2026h\x1b[27;1H\x1b[1m\u203a\x1b[22m \x1b[2mAsk Codex to do anything\x1b[22m\x1b[K\x1b[29;1Hstatus\x1b[?2026l';
  const source = fileURLToPath(new URL('./fixtures/rollout-231244/commands.jsonl', import.meta.url));
  const r = await scenario([[100, 'over'], ...BASE], { watchMs: 7000, codexFirst: true, boundTranscript: source,
    psFrame: { size: { rows: 30, cols: 103 }, initial: '\x1b[2J' + input,
      result: readFileSync(new URL('./fixtures/captures/codex-ps-231244/output.ansi', import.meta.url), 'utf8') + input } });
  assert.equal(r.exitAt, null, 'empty /ps hides the two live commands; never send /exit');
  assert.equal(r.snapshot?.auto_decision?.reason, 'background-unread');
});

test('Codex ps alone cannot prove zero: empty, synthetic listed and timeout all hold; Claude and manual stay', async () => {
  const real = { codex: { short: 95, long: 98 }, 'claude-code': { short: 90, long: 95 } };
  const size = { rows: 30, cols: 103 };
  const input = '\x1b[?2026h\x1b[27;1H\x1b[1m\u203a\x1b[22m \x1b[2mAsk Codex to do anything\x1b[22m\x1b[K\x1b[29;1Hstatus\x1b[?2026l';
  const raw = readFileSync(new URL('./fixtures/captures/codex-ps-231244/output.ansi', import.meta.url), 'utf8');
  const frame = result => ({ size, initial: '\x1b[2J' + input, result: result + input });
  const [empty, listed, unknown, claude, manual] = await Promise.all([
    scenario([[100, 'over'], ...BASE], { watchMs: 10000, thresholds: real, codexFirst: true, psFrame: frame(raw) }),
    // SYNTHETIC list: no real list sample exists yet.
    scenario([[100, 'over'], ...BASE, [5000, 'psblink']], { watchMs: 10000, thresholds: real, codexFirst: true, psFrame: frame(raw.replace('No background terminals running.', '1 node still running')) }),
    scenario([[100, 'over'], ...BASE], { watchMs: 11000, thresholds: real, codexFirst: true, psFrame: { ...frame(''), result: null } }),
    scenario([[100, 'over'], ...BASE], { watchMs: 7000, thresholds: real }),
    scenario([[100, 'over'], ...BASE, [1000, 'manual']], { watchMs: 3000, thresholds: real, codexFirst: true }),
  ]);
  const of = (r, kind) => eventsOf(r).filter(e => e.kind === kind);
  for (const r of [empty, listed, unknown]) {
    assert.equal(r.exitAt, null, r.events);
    assert.equal(of(r, 'codex-ps-check').length, 0, 'probe code is retained but cannot authorize a switch');
    assert.equal(r.snapshot?.auto_decision?.reason, 'background-unread', r.events);
    assert.equal(r.snapshot?.input_lock, null);
  }
  assert.ok(of(claude, 'auto-exit-request').length === 1);
  assert.equal(of(claude, 'codex-ps-check').length, 0);
  assert.ok(of(manual, 'command').some(e => e.type === 'switch' && e.accepted));
});

// 10-27: Codex's input line is read with Codex's box shape (cli-adapters.mjs) — the runtime picks it by the child's adapter.
// The real 011331 Codex screen just after Trust (the placeholder in the box): empty for Codex; Claude's shape sees no box.
test("the input line is read with the running CLI's own box shape: a real Codex screen reads empty for Codex",
  { skip: !existsSync(capture('20261027-011331-f1308d85', 'child-2')) }, async () => {
  const text = readFileSync(capture('20261027-011331-f1308d85', 'child-2'), 'utf8'), screen = new Screen(CAPTURE_SIZE);
  let at = 0, trusted = false;
  for (const part of text.split(/(?<=\x1b\[\?2026l)/)) {
    screen.feed(part); at += part.length;
    if (readDialog(screen)?.kind === 'trust') trusted = true; else if (trusted && readInputLine(screen, inputShapes('codex')).state === 'empty') break;
  }
  const nextScreen = { text: text.slice(0, at), size: CAPTURE_SIZE };
  const [codex, claude] = await Promise.all([
    scenario(BASE, { watchMs: 6000, nextAdapter: 'codex-signals', settleMs: 2000, nextScreen }),
    scenario(BASE, { watchMs: 6000, settleMs: 2000, nextScreen }),
  ]);
  const lines = r => eventsOf(r).filter(e => e.kind === 'input-line' && e.generation === 2).map(e => e.state + (e.why ? ':' + e.why : ''));
  const verdict = {
    'Codex: the box read empty': lines(codex).includes('empty'),
    'control: the same screen as Claude has no box': lines(claude).length > 0 && lines(claude).every(l => l.startsWith('unknown')),
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ codex: lines(codex), claude: lines(claude) }));
});

// 10-27 decision (011331: three quits, three refusals): a second quit ends the CLI whatever held the first. The first says
// how ("한 번 더 누르면 쓰던 글을 지우고 끝내"). Words seen in the box are cleared like an away draft but moved nowhere, only
// their length logged; a permission or selection window still holds — the person closes it.
test('the second quit ends it whatever held the first: an answered window, words on screen cleared; a selection window still holds', async () => {
  const notices = { answered: new Set(), words: new Set() };
  const TWICE = [[800, 'quit'], [2300, 'quit']];
  const [answered, words, menu, once] = await Promise.all([
    // A window answered with Enter (no prompt followed it), the box unreadable — 011331's shape.
    scenario([[0, 'output'], [100, 'enter'], [400, 'stop'], [500, 'output'], ...TWICE], { watchMs: 9000, sample: s => s.instruction && notices.answered.add(s.instruction) }),
    scenario([[0, 'output'], [50, 'drawTyped'], [100, 'key'], [400, 'stop'], [500, 'output'], ...TWICE],
      { watchMs: 10000, box: { repaint: boxFrame('Try "x"', true) }, sample: s => s.instruction && notices.words.add(s.instruction) }),
    scenario([[0, 'output'], [50, 'drawMenu'], [100, 'enter'], [400, 'stop'], [500, 'output'], ...TWICE], { watchMs: 7000, box: {} }),
    scenario([[0, 'output'], [50, 'drawTyped'], [100, 'key'], [400, 'stop'], [500, 'output'], [800, 'quit']], { watchMs: 6000, box: {} }),
  ]);
  const of = (r, kind) => eventsOf(r).filter(e => e.kind === kind);
  const TYPED = '입력창에 쓰던 글이 있을 수 있어 /exit를 대신 보내지 않아 · 한 번 더 누르면 쓰던 글을 지우고 끝내';
  const verdict = {
    'answered: the first press held and said how to go on': of(answered, 'quit-decision')[0]?.reason === 'user-input' && notices.answered.has(TYPED),
    'answered: the second press forced it (by second-press, held user-input) and /exit went': of(answered, 'quit-force').some(e => e.by === 'second-press' && e.held === 'user-input')
      && answered.exitAt !== null && answered.end?.phase === 'stopped',
    'words: cleared (length only), then /exit with the box seen empty': of(words, 'quit-clear').some(e => e.length === 5 && e.chars === 5 && e.lines === 1)
      && of(words, 'quit-exit-request').some(e => e.cleared === 5) && words.end?.phase === 'stopped' && notices.words.has(TYPED),
    'words: the text went nowhere': !/hello/.test(words.events) && !existsSync(join(words.folder, 'draft-1.txt')),
    'menu: a selection window holds even the second press': menu.exitAt === null && of(menu, 'quit-decision').some(e => e.reason === 'awaiting-permission'),
    'control: one press with words on screen holds': once.exitAt === null && of(once, 'quit-decision').some(e => e.reason === 'user-input'),
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ answered: [answered.exitAt, of(answered, 'quit-decision'), of(answered, 'quit-force'), [...notices.answered]],
    words: [words.exitAt, of(words, 'quit-clear'), of(words, 'quit-exit-request'), of(words, 'input-unlock'), words.snapshot?.last_problem], menu: [menu.exitAt, of(menu, 'quit-decision')],
    once: [once.exitAt, of(once, 'quit-decision')] }));
});

// 10-27 (B30.9 deferred line): the switch forced at a usage window's 100% (why: limit) answers the background-work confirm too —
// "1. Exit and stop tasks" seen marked, one Enter, the lock held until the CLI ends. Before, it was left to the person.
test('a switch forced at 100% usage answers the background-work confirm with "Exit and stop tasks" too',
  { skip: !existsSync(capture('20261025-221703-d65429e3', 'child-1')) }, async () => {
  const real = { 'claude-code': { short: 90, long: 95 }, codex: null };
  const exitScreen = { text: upToDialog(capture('20261025-221703-d65429e3', 'child-1'), 'background-exit'), size: CAPTURE_SIZE };
  // The automatic switch needs a recognised empty input before /exit (C1). The old fixture supplied only the size
  // of the later confirm dialog, leaving a blank, unknown screen until /exit was sent.
  const limit = await scenario([...BG, [1000, 'output'], [1000, 'full'], [1100, 'drawEmpty']], { watchMs: 8000, thresholds: real, linger: true, exitScreen });
  const of = kind => eventsOf(limit).filter(e => e.kind === kind);
  const prompt = of('background-exit-prompt')[0];
  const verdict = {
    'the switch was forced by the limit': of('auto-exit-request').some(e => e.forced_background?.why === 'limit'),
    'the confirm: logged, the option on screen, chosen': prompt?.purpose === 'switch' && prompt.forced === 'limit' && prompt.chose === '1. Exit and stop tasks',
    'the CLI ended within 3 s of /exit, the lock held to its end, the next CLI started':
      Date.parse(of('exit')[0]?.at) - Date.parse(of('auto-exit-request')[0]?.at) < 3000 && of('input-unlock').find(e => e.purpose === 'switch')?.why === 'cli-ended'
      && of('spawn').some(e => e.generation === 2),
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ prompt: of('background-exit-prompt'), unlock: of('input-unlock'), exit: of('exit').map(e => e.at) }));
});

// 10-27 (B30.10 deferred line): Codex gets its procedure only in the handoff's last lines; the ".sup/ is already excluded" line
// is there when the runtime's excludeSup put it in (a git project), and not otherwise.
test('the handoff last lines say .sup/ is already excluded when the runtime put it there', async () => {
  const [repo, plain] = await Promise.all([scenario(BASE, { watchMs: 6000, gitProject: true }), scenario(BASE, { watchMs: 6000 })]);
  const rule = /^- \.sup\/ 는 supervisor 가 이미 \.git\/info\/exclude 에 넣었다\. 확인하거나 고치지 마라\.$/m;
  const tail = r => (readFileSync(join(r.folder, 'handoff-1.md'), 'utf8').split('\n---\n')[1] ?? '');
  const verdict = {
    'git project: excluded at the start, and said once in the last lines': eventsOf(repo).some(e => e.kind === 'checkpoint-exclude' && e.result === 'added')
      && tail(repo).split('\n').filter(l => rule.test(l)).length === 1,
    'control: not a repository, not said': eventsOf(plain).some(e => e.kind === 'checkpoint-exclude' && e.result === 'not-git') && !rule.test(tail(plain)),
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ repo: tail(repo).slice(-400), plain: tail(plain).slice(-200) }));
});

// 10-27: Codex updated itself to 0.164.0 and a pinned version stopped every run before it started. A version off the
// adapter's verified list now runs; only automatic switching that involves that CLI is off — the CLI running now (by its
// --version before the run, or what it reports itself) or the one it would switch to. -AllowUnverified lets it switch for one
// run. The overlay and the events say which and why.
test('a CLI version off the verified list turns off the switches it is in, says so, and -AllowUnverified lets them go', async () => {
  const known = { 'claude-code': versionInfo('claude', '2.1.281'), codex: versionInfo('codex', '0.163.0') };
  const newClaude = { ...known, 'claude-code': versionInfo('claude', '2.1.300') }, newCodex = { ...known, codex: versionInfo('codex', '0.165.0') };
  const texts = () => { const seen = new Set(); return { seen, sample: s => { if (s.auto_status?.text) seen.add(s.auto_status.text); } }; };
  const [a, b, c, d, e, f] = [texts(), texts(), texts(), texts(), texts(), texts()];
  const [ok, claudeOff, codexOff, claudeAllowed, codexAllowed, reported] = await Promise.all([
    scenario(BASE, { watchMs: 6000, versions: known, sample: a.sample }),
    scenario(BASE, { watchMs: 6000, versions: newClaude, sample: b.sample }),
    scenario(BASE, { watchMs: 6000, versions: newCodex, sample: c.sample }),
    scenario(BASE, { watchMs: 6000, versions: newClaude, allowUnverified: true, sample: d.sample }),
    scenario(BASE, { watchMs: 6000, versions: newCodex, allowUnverified: true, sample: e.sample }),
    // --version said 2.1.281, the running CLI says another: it updated in between.
    scenario(BASE, { watchMs: 6000, versions: known, claudeVersion: '2.1.300', sample: f.sample }),
  ]);
  const of = (r, kind) => eventsOf(r).filter(x => x.kind === kind);
  const switched = r => r.exitAt !== null && of(r, 'auto-exit-request').length === 1;
  const held = (r, cli, version) => r.exitAt === null && !of(r, 'auto-exit-request').length
    && r.snapshot?.auto_status?.on === false && r.snapshot.auto_status.text === `${cli} ${version} · 아직 확인 안 한 판 · 자동 전환 꺼짐`
    && r.snapshot.instruction === r.snapshot.auto_status.text
    && of(r, 'auto-decision').some(x => x.reason === 'unverified-version' && x.unverified?.some(u => u.version === version));
  const verdict = {
    'control: both verified, it switches': switched(ok) && !of(ok, 'version-check').length && of(ok, 'versions')[0]?.allow_unverified === false,
    'Claude off the list: held, overlay and events say Claude 2.1.300': held(claudeOff, 'Claude', '2.1.300')
      && of(claudeOff, 'version-check')[0]?.switching === 'off' && of(claudeOff, 'versions')[0]?.backends.find(x => x.backend === 'claude-code')?.verified === false,
    'the next CLI (Codex 0.165.0) off the list: Claude does not switch to it': held(codexOff, 'Codex', '0.165.0'),
    '-AllowUnverified, Claude: it switches and the overlay says it was let through': switched(claudeAllowed)
      && [...d.seen].some(t => t.includes('확인 안 한 판 허용(-AllowUnverified): Claude 2.1.300'))
      && of(claudeAllowed, 'version-check')[0]?.switching === 'allowed' && of(claudeAllowed, 'versions')[0]?.allow_unverified === true,
    '-AllowUnverified, Codex: the same': switched(codexAllowed) && [...e.seen].some(t => t.includes('Codex 0.165.0')) && of(codexAllowed, 'version-check')[0]?.switching === 'allowed',
    'a version the running CLI reports itself counts too': held(reported, 'Claude', '2.1.300')
      && of(reported, 'version-reported').some(x => x.version === '2.1.300' && x.verified === false),
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ ok: [ok.exitAt, ok.snapshot?.auto_status],
    claudeOff: [claudeOff.exitAt, claudeOff.snapshot?.auto_status, claudeOff.snapshot?.instruction, of(claudeOff, 'auto-decision')],
    codexOff: [codexOff.exitAt, codexOff.snapshot?.auto_status], claudeAllowed: [claudeAllowed.exitAt, [...d.seen]], codexAllowed: [codexAllowed.exitAt, [...e.seen]],
    reported: [reported.exitAt, reported.snapshot?.auto_status, of(reported, 'version-reported')] }));
});

test('a fingerprint pass switches, records its baseline and says automatic inspection passed', async () => {
  const seen = new Set(), versions = { 'claude-code': { ...versionInfo('claude', '2.1.300'),
    compatibility: { ok: true, base_version: '2.1.281', changes: [], cached: true } }, codex: versionInfo('codex', '0.164.0') };
  const r = await scenario(BASE, { watchMs: 6000, versions, sample: s => seen.add(s.auto_status?.text) });
  assert.ok(r.exitAt !== null);
  assert.ok(eventsOf(r).some(e => e.kind === 'fingerprint-check' && e.ok && e.base_version === '2.1.281'));
  assert.ok([...seen].some(s => s?.includes('자동 검사 통과: Claude 2.1.300')));
  assert.ok(!eventsOf(r).some(e => e.kind === 'auto-decision' && e.reason === 'unverified-version'));
});

// 11-04 (KB B32): a turn that got the usage warning switches at its own end below the threshold. A warning from an earlier
// turn does not carry over. The usage at the warning and at the switch both go into events.jsonl.
test('a warned turn switches at its end below the threshold; an earlier turn\'s warning does not; both usages are logged', async () => {
  const real = { 'claude-code': { short: 95, long: 98 }, codex: null };
  const WARNED = [[0, 'output'], [100, 'warn'], [200, 'stop'], [300, 'output']];
  const [warned, control, earlier] = await Promise.all([
    scenario(WARNED, { watchMs: 6500, thresholds: real }),
    scenario([[0, 'output'], [100, 'pretool'], [200, 'stop'], [300, 'output']], { watchMs: 6500, thresholds: real }),
    // Warned, ended, then a wake-up turn of its own: that turn was not warned.
    scenario([...WARNED, [1000, 'wake'], [1100, 'pretool'], [1500, 'stop'], [1600, 'output']], { watchMs: 7500, thresholds: real }),
  ]);
  const lines = r => r.events.trim().split('\n').map(l => JSON.parse(l));
  const exit = lines(warned).find(e => e.kind === 'auto-exit-request'), warning = lines(warned).find(e => e.kind === 'usage-warning');
  const verdict = {
    'warned: switches after the quiet interval': warned.exitAt !== null && warned.exitAt >= warned.marks.output + 3000 - 50,
    'warned: the reason is the warning': exit?.switch_reason === 'warned',
    'warned: usage at the warning and at the switch are logged': warning?.usage?.short === 93 && exit?.warning?.usage?.short === 93 && exit?.usage?.short === 93,
    'control: not warned, below the threshold, no switch': control.exitAt === null && !/auto-exit-request/.test(control.events),
    'control: below-threshold is the reason': lines(control).some(e => e.kind === 'auto-decision' && e.reason === 'below-threshold'),
    'earlier turn warned: no switch': earlier.exitAt === null && !/auto-exit-request/.test(earlier.events),
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ exit, warned: warned.exitAt, earlier: earlier.exitAt }));
});

test('rollout unfinished command holds a zero-process runtime',async()=>{
 const r=await scenario([[100,'over'],...BASE],{watchMs:6500,codexFirst:true,commandCount:2,
 processRead:async pid=>({ok:true,at:Date.now(),root:{pid,ppid:1,started_at:1},processes:[]})});
 assert.equal(r.exitAt,null);assert.equal(r.snapshot.auto_decision.reason,'background-running');
});
test('real a-d idle shell pair switches through the locked CPU recheck',async()=>{
 const started=Date.now()+1000;
 const r=await scenario([[100,'over'],...BASE],{watchMs:12000,codexFirst:true,
 processRead:async pid=>({ok:true,at:Date.now(),root:{pid,ppid:1,started_at:1,name:'codex.exe'},processes:[
 {pid:pid+100,ppid:pid,started_at:started,name:'powershell.exe',cpu_ms:1},
 {pid:pid+101,ppid:pid+100,started_at:started,name:'conhost.exe',cpu_ms:0}]})});
 assert.notEqual(r.exitAt,null,r.events);assert.ok(eventsOf(r).some(e=>e.kind==='proc-snapshot'&&e.when==='locked'&&e.new_live===0&&e.new_processes.length===2));
});

test('sup-codex threshold zero records left windows and Claude stop waits instead of returning',async()=>{
 const r=await scenario(BASE,{watchMs:7000,codexFirst:true,settleMs:4500,
 processRead:async pid=>({ok:true,at:Date.now(),root:{pid,ppid:1,started_at:1},processes:[]}),
 next:p=>{const at=new Date().toISOString();p.rows.push(
 {schema:1,source:'claude',kind:'SessionStart',session_key:'next',received_at:at},
 {schema:1,source:'claude',kind:'UserPromptSubmit',session_key:'next',received_at:at},
 {schema:1,source:'claude',kind:'Stop',session_key:'next',received_at:at,stop_hook_active:false,background_tasks:0});}});
 assert.notEqual(r.exitAt,null,r.events);
 const verdicts=eventsOf(r).filter(e=>e.kind==='return-decision');
 assert.ok(verdicts.some(e=>e.detail==='left-window'&&!e.ready),r.events);
 assert.equal(eventsOf(r).filter(e=>e.kind==='spawn').length,2,r.events);
 assert.ok(r.end.return_left_windows?.until>Date.now());
});

// 12-01 225526·231859: the second quit waited forever when no turn had ended — none sent at all, or one that never came back.
// Forced only, it now goes on the screen: an input line and ten quiet seconds, then the process tree read afresh against the
// turn's baseline (none needed when no turn ever started). New work, or a screen still drawing every second, holds.
test('the second quit with no completed turn: ten quiet seconds and a fresh process read; new work or a busy screen holds', { timeout: 60000 }, async () => {
  const TWICE = [[800, 'quit'], [2300, 'quit']];
  const tree = (extra = []) => async pid => ({ ok: true, at: Date.now(), elapsed_ms: 1, root: { pid, ppid: 0, started_at: 1 },
    processes: [{ pid: pid + 1, ppid: pid, started_at: 1, name: 'mcp.exe' }, ...extra.map((started, i) => ({ pid: pid + 2 + i, ppid: pid, started_at: started, name: 'node.exe' }))] });
  const late = Date.now() + 60_000;
  const busy = Array.from({ length: 14 }, (_, i) => [1000 + i * 1000, 'output']);
  const [dead, none, work, running] = await Promise.all([
    scenario([[0, 'output'], [50, 'drawTyped'], [100, 'key'], ...TWICE], { watchMs: 16000, box: { repaint: boxFrame('Try "x"', true) }, processRead: tree() }),
    scenario([[0, 'output'], [50, 'drawEmpty'], ...TWICE], { watchMs: 16000, box: {}, noPrompt: true }),
    scenario([[0, 'output'], [50, 'drawTyped'], [100, 'key'], ...TWICE], { watchMs: 16000, box: { repaint: boxFrame('Try "x"', true) }, processRead: tree([late]) }),
    scenario([[0, 'output'], [50, 'drawTyped'], [100, 'key'], ...TWICE, ...busy], { watchMs: 15000, box: {}, processRead: tree() }),
  ]);
  const of = (r, kind) => eventsOf(r).filter(e => e.kind === kind);
  const verdict = {
    'dead turn: held first, then cleared and /exit with forced_no_turn after ten quiet seconds': of(dead, 'quit-decision').some(e => e.reason === 'waiting-for-completed-turn')
      && of(dead, 'quit-decision').some(e => e.reason === 'quit-forced-no-turn') && of(dead, 'quit-clear').some(e => e.length === 5)
      && of(dead, 'quit-exit-request').some(e => e.forced_no_turn === true && e.cleared === 5) && dead.exitAt >= 10000 && dead.end?.phase === 'stopped',
    'dead turn: the tree was read afresh and the old MCP server was baseline': of(dead, 'proc-snapshot').some(e => e.when === 'quit-force' && e.baseline === 'turn' && e.new_live === 0)
      && of(dead, 'quit-process-check').some(e => e.reason === 'background-empty'),
    'no turn ever: /exit with nothing to read': of(none, 'quit-exit-request').some(e => e.forced_no_turn === true) && none.end?.phase === 'stopped'
      && of(none, 'quit-process-check').some(e => e.reason === 'no-turn'),
    'new work since the turn: held and said so': work.exitAt === null && of(work, 'quit-process-check').some(e => e.reason === 'background-running' && e.count === 1)
      && /새로 뜬 프로세스/.test(work.snapshot?.last_problem ?? ''),
    'a screen drawing every second: held': running.exitAt === null && !of(running, 'quit-decision').some(e => e.reason === 'quit-forced-no-turn'),
  };
  assert.deepEqual(Object.keys(verdict).filter(k => !verdict[k]), [], JSON.stringify({ dead: [dead.exitAt, of(dead, 'quit-decision'), of(dead, 'quit-process-check'), of(dead, 'proc-snapshot')],
    none: [none.exitAt, of(none, 'quit-decision'), of(none, 'quit-process-check')], work: [work.exitAt, of(work, 'quit-process-check'), work.snapshot?.last_problem],
    running: [running.exitAt, of(running, 'quit-decision')] }));
});
