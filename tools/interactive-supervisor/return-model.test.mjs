import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { returnDecision } from './return-model.mjs';
import { MEMORY_STALE_MS } from './usage-memory.mjs';
const now = Date.parse('2026-11-12T03:00:00Z');
const reading = { observed_at: new Date(now - 120000).toISOString(),
  short: { window_minutes: 300, used_percent: 95, resets_at: now / 1000 - 1 },
  long: { window_minutes: 10080, used_percent: 97, resets_at: now / 1000 + 3600 } };
test('return decision requires a reset short window and weekly usage strictly below 98', () => {
  assert.deepEqual(returnDecision({ reading, now }), { ready: true, reason: 'ready' });
  assert.equal(returnDecision({ reading: { ...reading, short: { ...reading.short, resets_at: now / 1000 + 1 } }, now }).reason, 'wait-short');
  assert.equal(returnDecision({ reading: { ...reading, long: { ...reading.long, used_percent: 98 } }, now }).reason, 'wait-long');
  assert.equal(returnDecision({ reading: { ...reading, long: { ...reading.long, used_percent: 0 } }, now }).ready, true);
});
test('missing stale future malformed or reset weekly readings never claim return ready', () => {
  assert.equal(returnDecision({ reading: null, now }).reason, 'wait-short');
  for (const r of [{ ...reading, long: null }, { ...reading, observed_at: new Date(now - MEMORY_STALE_MS - 1).toISOString() },
    { ...reading, observed_at: new Date(now + 2000).toISOString() }, { ...reading, long: { ...reading.long, resets_at: now / 1000 } },
    { ...reading, long: { ...reading.long, used_percent: NaN } }]) assert.equal(returnDecision({ reading: r, now }).ready, false);
  assert.equal(returnDecision({ reading: { ...reading, short: null }, now }).ready, false);
});
test('ReturnAt overrides only the short reset instant without mutating measured usage', () => {
  const copy = structuredClone(reading), at = now + 120000;
  assert.equal(returnDecision({ reading, now, returnAt: at }).reason, 'wait-short');
  assert.equal(returnDecision({ reading, now: at, returnAt: at }).reason, 'ready');
  assert.equal(returnDecision({ reading: { ...reading, long: { ...reading.long, used_percent: 98 } }, now: at, returnAt: at }).reason, 'wait-long');
  assert.deepEqual(reading, copy);
});
test('both launch commands forward ReturnAt and runtime records return decisions', () => {
  for (const file of ['sup-claude.ps1', 'sup-codex.ps1', 'Start-Command.ps1', 'Start-Interactive.ps1'])
    assert.match(readFileSync(new URL(file, import.meta.url), 'utf8'), /ReturnAt/);
  const runtime = readFileSync(new URL('./runtime.mjs', import.meta.url), 'utf8');
  assert.match(runtime, /kind: 'return-decision'/);
  assert.match(runtime, /returnAtMinutes/);
});

test('Codex return uses weekly room and a short window only when RPC supplies it',()=>{
 const decide=r=>returnDecision({reading:r,now,mode:'available'});
 assert.equal(decide({...reading,short:null}).ready,true);
 assert.equal(decide({...reading,short:null,long:{...reading.long,used_percent:98}}).ready,false);
 assert.equal(decide({...reading,short:{...reading.short,resets_at:now/1000+10}}).ready,false);
 assert.equal(decide({...reading,short:null,long:{...reading.long,used_percent:100,resets_at:now/1000-1}}).ready,true);
});

test('usage departure holds available mode until latest left window reset, including unknown and test override',()=>{
 const leftWindows={at:now-1000,until:now+3600000};
 const args={reading:{...reading,short:null},now,mode:'available',leftWindows};
 assert.equal(returnDecision(args).detail,'left-window');
 assert.equal(returnDecision({...args,now:leftWindows.until,reading:{...args.reading,observed_at:new Date(leftWindows.until).toISOString()}}).ready,true);
 assert.equal(returnDecision({...args,leftWindows:{...leftWindows,until:null}}).detail,'left-window');
 assert.equal(returnDecision({...args,returnAt:now}).ready,true);
 assert.equal(returnDecision({...args,returnAt:now-2000}).detail,'left-window');
 assert.equal(returnDecision({...args,returnAt:now+1000}).ready,false);
});

test('ReturnAt clock starts at first actual usage departure even after a long initial turn and never rearms',async()=>{
 const {departureReturnTest,returnTestAt}=await import('./return-model.mjs');
 assert.equal(typeof departureReturnTest,'function');const left={at:now+600000,until:now+86400000};
 assert.equal(departureReturnTest(null,null,3,now),null);
 const clock=departureReturnTest(null,left,3,now+660000);
 assert.equal(clock.at,now+840000);assert.equal(returnTestAt(clock,left),clock.at);
 const args={reading:{...reading,observed_at:new Date(clock.at).toISOString()},mode:'reset-short',leftWindows:left,returnAt:returnTestAt(clock,left)};
 assert.equal(returnDecision({...args,now:clock.at-1}).ready,false);
 assert.equal(returnDecision({...args,now:clock.at}).ready,true);
 const later={at:clock.at+1000,until:clock.at+86400000};
 assert.deepEqual(departureReturnTest(clock,later,3,clock.at+1000),clock);
 assert.equal(returnTestAt(clock,later),null);assert.equal(returnTestAt(clock,null),null);
 assert.equal(returnDecision({...args,now:clock.at+1000,leftWindows:later,returnAt:returnTestAt(clock,later)}).detail,'left-window');
});
