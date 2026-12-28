// Test stand-in for SupervisorPty.exe's control files only. No terminal, no keyboard.
// The test moves `last_output_at` (and `last_big_output_at`: big_at) by writing output-at.json; finish.json ends the child.
import { readFileSync, writeFileSync, renameSync, existsSync, unlinkSync, appendFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
const launch = process.argv[2], dir = dirname(launch), config = JSON.parse(readFileSync(launch, 'utf8')), { nonce } = config;
// Like the real bridge, a replace that loses a race with a reader is skipped, not fatal.
const save = (name, value) => { const tmp = join(dir, name + '.tmp'); try { writeFileSync(tmp, JSON.stringify(value)); renameSync(tmp, join(dir, name)); } catch { } };
const read = name => { try { return JSON.parse(readFileSync(join(dir, name), 'utf8')); } catch { return null; } };
let exitRequested = false, handledId = null, clearedId = null, confirmedId = null, psId = null,clearWait=null;
// input.json stands in for typed or passive terminal input: { input_epoch, input_kinds, disarm_kind, disarm_at, last_key_at, last_enter_at }.
// gap.json { until } removes status.json and stops writing it, like a reader landing in a replace gap.
const inGap = () => { const g = read('gap.json'); if (!g || Date.now() > g.until) return false; try { unlinkSync(join(dir, 'status.json')); } catch { } return true; };
const typed = () => ({ input_epoch: 0, input_kinds: {}, disarm_kind: null, disarm_at: 0, last_key_at: 0, last_enter_at: 0, ...read('input.json') });
// The relay's input lock (10-21): while locked, typing never reaches the CLI or counts — the reported key fields stand
// still at what they were when the lock began, and the keys typed meanwhile are counted as dropped.
// lock-delay.json { ms } makes the lock take that long to hold (a slow relay); a huge value never holds.
let lock = null, lastLockId = null, lockEnd = null, frozen = null, lockDropped = {};
const startLock = (id, until) => { lock = { id, until, at: Date.now() }; lastLockId = id; lockEnd = null; frozen = typed(); lockDropped = {}; };
const endLock = why => { lock = null; lockEnd = why; frozen = null; };
if (config.lock_id && config.lock_until > Date.now()) startLock(config.lock_id, config.lock_until);
const input = () => {
  if (!lock) return typed();
  const now = typed(), keys = (now.input_kinds.keyboard ?? 0) - (frozen.input_kinds.keyboard ?? 0);
  if (keys > 0) lockDropped = { keyboard: keys };
  return frozen;
};
const held = () => lock && Date.now() - lock.at >= (read('lock-delay.json')?.ms ?? 0);
const lockFields = () => ({ locked: !!held(), lock_id: held() ? lock.id : lock ? null : lastLockId, locked_at: lock?.at ?? 0, lock_until: lock?.until ?? 0, lock_end: lockEnd, lock_dropped: lockDropped });
let pcBlocked=false;
const remoteOwnership=()=>{try{const cfg=config.remote_control;if(!cfg)return {};const away=JSON.parse(readFileSync(cfg.away_file,'utf8'));if(away.on===false)pcBlocked=false;else {const r=JSON.parse(readFileSync(cfg.state_file,'utf8'));pcBlocked=away.on===true&&r.valid===true&&r.expires>Date.now();}}catch{}return {pc_input_blocked:pcBlocked,pc_input_dropped:{}};};
const status = alive => alive && inGap() ? undefined : save('status.json', { alive, pid: process.pid, heartbeat_at: new Date().toISOString(), ...input(),
  ...remoteOwnership(),...read('screen-size.json'), protocol_pending: false, last_output_at: read('output-at.json')?.at ?? 0, last_big_output_at: read('output-at.json')?.big_at ?? 0, exit_requested: exitRequested, ...lockFields() });
const end = code => { clearInterval(timer); status(false); process.exit(code); };
const timer = setInterval(() => {
  if (lock && Date.now() > lock.until) endLock('expired');
  const l = read('lock.json');
  if (l?.id && l.nonce === nonce) {
    if (l.release) { if (lock?.id === l.id) endLock('released'); }
    else if (l.id !== lastLockId && l.until > Date.now()) startLock(l.id, l.until);
  }
  // The relay's clear (10-21): only inside the lock it belongs to. clear-repaint.ansi, if the test left one, is what the
  // CLI then draws (an empty box); without it the screen stays as it was — a clear that did not work.
  const c = read('clear-request.json');
  if (c?.id && c.id !== clearedId) {
    if(clearWait?.id!==c.id)clearWait={id:c.id,at:Date.now()};
    if(Date.now()-clearWait.at<(read('clear-delay.json')?.ms??0)){status(true);return;}
    clearedId = c.id;
    const accepted = c.nonce === nonce && !!held() && c.lock_id === lock.id && c.backspaces > 0;
    const echoAt=Date.now();
    if (accepted && existsSync(join(dir, 'clear-repaint.ansi'))) {appendFileSync(join(dir, 'output.ansi'), readFileSync(join(dir, 'clear-repaint.ansi')));save('output-at.json',{...read('output-at.json'),at:echoAt});}
    save('clear-receipt.json', { id: c.id, accepted, backspaces: c.backspaces,echo_until:accepted?echoAt+1000:0 });
  }
  // The real relay's rule: each request id once; the key count must match and the last key must be a plain Enter.
  const ps = read('ps-request.json');
  if (ps?.id && ps.id !== psId) {
    psId = ps.id;
    const i = input(), accepted = ps.nonce === nonce && !!held() && ps.lock_id === lock.id && ps.pid === process.pid
      && ps.expect_input_epoch === i.input_epoch && ps.line_seen_empty === true;
    if (accepted && existsSync(join(dir, 'ps-repaint.ansi'))) {
      appendFileSync(join(dir, 'output.ansi'), readFileSync(join(dir, 'ps-repaint.ansi')));
      save('output-at.json', { at: Date.now(), big_at: Date.now() });
    }
    save('ps-receipt.json', { id: ps.id, accepted });
  }
  const r = read('exit-request.json');
  if (r?.id && r.id !== handledId && !exitRequested) {
    handledId = r.id;
    const i = input(), accepted = r.nonce === nonce && r.pid === process.pid && r.type === 'normal-exit' && r.expect_input_epoch === i.input_epoch
      && (i.input_epoch === 0 || i.last_key_at === i.last_enter_at || (!!held() && r.line_seen_empty === true));
    exitRequested = accepted; save('exit-receipt.json', { id: r.id, accepted, at: new Date().toISOString() });
    // exit-repaint.ansi: what the CLI draws once it takes /exit — with linger, a confirm dialog that keeps it up (10-25 221703).
    if (accepted && existsSync(join(dir, 'exit-repaint.ansi'))) appendFileSync(join(dir, 'output.ansi'), readFileSync(join(dir, 'exit-repaint.ansi')));
    // linger.json: the CLI takes /exit but does not end (a confirm dialog would look like this) until finish.json.
    if (accepted && !read('linger.json')) return end(0);
  }
  // The relay's one Enter for a confirm dialog after /exit (10-25): only inside the lock that sent /exit; the CLI then ends.
  const f = read('confirm-request.json');
  if (f?.id && f.id !== confirmedId) {
    confirmedId = f.id;
    const policy=read('confirm-state.json'),i=input();
    const race=join(dir,'confirm-repaint.ansi');if(existsSync(race)){appendFileSync(join(dir,'output.ansi'),readFileSync(race));unlinkSync(race);save('output-at.json',{at:Date.now(),big_at:Date.now()});}
    const accepted = f.nonce === nonce && !!held() && f.lock_id === lock.id && exitRequested && f.type==='background-exit'
      && ['id','screen_hash','expect_input_epoch','expect_output_at','expect_output_bytes','expires_at','pid'].every(k=>f[k]===policy?.[k])
      && f.pid===process.pid&&f.expect_input_epoch===i.input_epoch&&f.expect_output_at===(read('output-at.json')?.at??0)
      && f.expect_output_bytes===readFileSync(join(dir,'output.ansi')).length&&f.expires_at>=Date.now()&&f.expires_at<=Date.now()+1500;
    save('confirm-receipt.json', { id: f.id, accepted,reason:accepted?'written':'refused' });
    if (accepted) return end(0);
  }
  const finish = read('finish.json'); if (finish) return end(finish.code);
  status(true);
}, 50);
status(true);
