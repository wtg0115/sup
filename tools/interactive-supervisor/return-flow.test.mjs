import test from 'node:test';import assert from 'node:assert/strict';
import { chooseRoute, firstReturnGuard } from './return-flow.mjs';
import { codexExcerpt } from './handoff-doc.mjs';
import { mkdtempSync,writeFileSync } from 'node:fs';import { tmpdir } from 'node:os';import {join} from 'node:path';
const reading=(now,short=99,long=50)=>({observed_at:new Date(now).toISOString(),short:{used_percent:short,window_minutes:300,resets_at:(now+10000)/1000},long:{used_percent:long,window_minutes:10080,resets_at:(now+100000)/1000}});
test('return route waits for reset and weekly room, and both blocked waits without an exit target',()=>{
  const now=1000000,mem={a:reading(now),b:reading(now,0,99)},state={chain:['a','b'],index:1};
  const args={state,preferred:'a',eligible:true,memory:mem,now};
  assert.equal(chooseRoute(args).reason,'both-blocked');
  const r=chooseRoute({...args,returnAt:now});assert.equal(r.kind,'return');assert.equal(r.target,0);
  assert.equal(chooseRoute({...args,returnAt:now,memory:{...mem,a:reading(now,99,98)}}).target,null);
  assert.equal(chooseRoute({...args,returnAt:now,eligible:false}).target,null);
  assert.equal(chooseRoute({...args,returnAt:now,stopAt:now-1}).target,null);
  assert.equal(chooseRoute({...args,returnAt:now,stopAt:now-1,waitingBoth:true}).target,0);
  const reversed={chain:['b','a'],index:1};assert.equal(chooseRoute({state:reversed,preferred:'a',eligible:false,memory:{a:reading(now,96),b:reading(now,0,40)},now}).target,null);
});
test('first returned usage permits one bounce but blocks repeat returns within that window',()=>{
  const now=1000000,r=reading(now,96),guard=firstReturnGuard(r,{short:95,long:98},123);
  assert.equal(guard.until,r.short.resets_at*1000);
  const state={chain:['a','b'],index:1,return_guard:guard};
  assert.equal(chooseRoute({state,preferred:'a',eligible:true,memory:{a:r},now,returnAt:now}).reason,'return-bounced');
  assert.equal(firstReturnGuard(reading(now,10),{short:95,long:98},123),null);
});
test('Codex handoff excerpt filters injected user text and includes only user and assistant conversation',async()=>{
  const dir=mkdtempSync(join(tmpdir(),'return-excerpt-')),file=join(dir,'rollout.jsonl');
  const message=(role,text)=>JSON.stringify({type:'response_item',payload:{type:'message',role,content:[{type:role==='assistant'?'output_text':'input_text',text}]}});
  writeFileSync(file,[message('developer','secret developer'),message('user','<environment_context>private</environment_context>'),message('user','# AGENTS.md instructions for PROJECT'),message('user','real request'),message('assistant','real answer')].join('\n'));
  const r=await codexExcerpt(file);assert.match(r.text,/real request/);assert.match(r.text,/real answer/);assert.doesNotMatch(r.text,/environment_context|AGENTS.md|secret developer/);
});

test('sup-codex never returns from its first AI and returns from Claude to Codex',()=>{
 const now=1000000,memory={codex:{...reading(now,0,50),short:null},'claude-code':reading(now,0,50)};
 const first=chooseRoute({state:{chain:['codex','claude-code'],index:0},preferred:'claude-code',eligible:true,memory,now,returnAt:now});
 assert.equal(first.can_return,false);assert.notEqual(first.kind,'return');
 const back=chooseRoute({state:{chain:['codex','claude-code'],index:1},preferred:'claude-code',eligible:true,memory,now,returnMode:'available'});
 assert.equal(back.target,0);assert.equal(back.kind,'return');
});

test('warning departure at weekly 97 waits for left window even below available threshold',()=>{
 const now=1000000,mem={a:reading(now,0,97)};
 const state={chain:['a','b'],index:1,return_left_windows:{at:now-100,until:now+10000}};
 const args={state,eligible:true,memory:mem,now,returnMode:'available'};
 assert.notEqual(chooseRoute(args).kind,'return');
 assert.equal(chooseRoute({...args,now:now+10000,stopAt:now+10000}).kind,'return');
 assert.equal(chooseRoute({...args,now:now+10000,stopAt:now+9999}).reason,'return-wait');
});

test('departure captures latest crossed reset with threshold zero and warning, unknown stays closed',async()=>{
 const {departureWindows}=await import('./return-flow.mjs');const now=1000000,r=reading(now,10,97);
 assert.deepEqual(departureWindows({reading:r,limits:{short:0,long:0},now}),{at:now,windows:['short','long'],until:now+100000});
 assert.deepEqual(departureWindows({reading:r,limits:{short:95,long:98},warning:{short:92,long:96},warned:true,now}).windows,['long']);
 assert.equal(departureWindows({reading:{...r,long:{...r.long,resets_at:null}},limits:{long:0},now}).until,null);
});

test('routing applies departure test clock to its first left record only',()=>{
 const now=1000000,left={at:now-1000,until:now+100000},clock={left_at:now-1000,at:now+1000};
 const state={chain:['a','b'],index:1,return_left_windows:left};
 const args={state,eligible:true,memory:{a:reading(now)},returnClock:clock,now};
 assert.notEqual(chooseRoute(args).kind,'return');
 assert.equal(chooseRoute({...args,now:clock.at,stopAt:clock.at}).kind,'return');
 assert.notEqual(chooseRoute({...args,now:clock.at+1,state:{...state,return_left_windows:{...left,at:clock.at}}}).kind,'return');
 assert.equal(chooseRoute({...args,now:clock.at+1,state:{...state,return_left_windows:null,return_guard:{until:now+100000}}}).reason,'return-bounced');
});
