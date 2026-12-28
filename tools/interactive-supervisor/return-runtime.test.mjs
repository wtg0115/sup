import test from 'node:test';import assert from 'node:assert/strict';
import fs from 'node:fs';import {syncBuiltinESMExports} from 'node:module';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';import {spawn} from 'node:child_process';
import {startSession,sendCommand} from './runtime.mjs';
import {fileURLToPath} from 'node:url';
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const read=f=>{try{return JSON.parse(readFileSync(f,'utf8'));}catch{return null;}};
async function until(fn,ms=25000){const end=Date.now()+ms;while(Date.now()<end){const r=fn();if(r)return r;await sleep(25);}throw Error('return runtime timeout');}
async function roundTrip(t,{processes=0,bounce=false,both=false,typed=false,codexFirst=false,noThreshold=false,firstTurnMs=0,testMinutes=0.2,zero=false}={}){
  const root=mkdtempSync(join(tmpdir(),'return-runtime-')),folder=join(root,'run'),children=[];
  mkdirSync(join(root,'.sup'));writeFileSync(join(root,'.sup','plan.json'),JSON.stringify({steps:[{id:'s1',task:'mock task',verify:'mock',done:false}]}));
  let generation=0;const beforeDeparture=[];
  const done=startSession({folder,project:root,start:codexFirst?'codex':'claude',autoThreshold:zero||codexFirst&&!noThreshold?0:null,allowPipes:true,thresholds:{'claude-code':{short:95,long:98},codex:{short:95,long:98}},
    returnAtMinutes:testMinutes,ptyBridge:'mock',definitions:{'claude-code':{adapter:'claude-signals'},codex:{adapter:'codex-signals'}},
    trustImpl:()=>({trusted:true}),processReadImpl:async pid=>({ok:true,elapsed_ms:1,at:Date.now(),root:{pid,ppid:1,started_at:1},
      processes:Array.from({length:processes},(_,i)=>({pid:pid+100+i,ppid:pid,started_at:Date.now(),name:'node.exe'}))}),
    prepareImpl:async(def,{childDir})=>{
      generation++;mkdirSync(childDir,{recursive:true});const at=Date.now(),rows=[],isSecondary=def.adapter==='codex-signals';
      const row=(kind,extra={})=>rows.push({schema:1,source:isSecondary?'codex-observer':'claude',kind,session_key:'session',turn_key:'turn',received_at:new Date(at).toISOString(),...extra});
      row('SessionStart');const window=(minutes,used)=>({window_minutes:minutes,used_percent:used,resets_at:at/1000+3600});
      const short=window(300,generation===1||bounce?96:10),long=window(10080,50);
      if(isSecondary)rows.push({schema:1,source:'codex-account-rpc',kind:'status',received_at:new Date(at).toISOString(),pools:[{pool:'codex',short:null,long:window(10080,both?99:50)}]});
      else row('status',{short,long});
      if(isSecondary)row('TurnStart');row('UserPromptSubmit',{prompt_shape:typed&&isSecondary?'text':null});
      const first=generation===1;
      if(!first||!firstTurnMs)row('Stop',{background_tasks:0});
      const transcript=join(childDir,'dialogue.jsonl');
      const message=(role,text)=>JSON.stringify({type:'response_item',payload:{type:'message',role,content:[{type:role==='assistant'?'output_text':'input_text',text}]}});
      writeFileSync(transcript,[message('user','<environment_context>INJECTED</environment_context>'),message('developer','DEVELOPER_SECRET'),message('user','REAL_REQUEST'),message('assistant','REAL_ANSWER'),JSON.stringify({type:'response_item',payload:{type:'custom_tool_call',name:'exec',input:'TOOL_SECRET'}})].join('\n'));
      let resetStop=false,firstStopped=!firstTurnMs;const second=generation===2;
      return {command:'mock',args:[],adapter:def.adapter,run:childDir,startedAt:at,rows,poll(){
        const saved=read(join(folder,'state.json'));
        if(first&&saved?.generation===1&&saved?.alive)beforeDeparture.push(saved.return_test_at);
        if(first&&!firstStopped&&Date.now()>at+firstTurnMs){firstStopped=true;row('Stop',{background_tasks:0});}
        // Finish another turn after the departure-based test reset.
        const testReset=Date.parse(saved?.return_test_at);
        if(second&&!resetStop&&Number.isFinite(testReset)&&Date.now()>testReset+100){resetStop=true;
          for(const kind of isSecondary?['TurnStart','UserPromptSubmit','Stop']:['UserPromptSubmit','Stop'])rows.push({schema:1,
            source:isSecondary?'codex-observer':'claude',kind,session_key:'session',turn_key:'after-reset',
            received_at:new Date().toISOString(),background_tasks:0});}
      },close:async()=>{},transcript:()=>isSecondary?transcript:null};
    },spawnImpl:(cmd,args,opts)=>{const child=spawn(process.execPath,[fileURLToPath(new URL('./mock-pty.mjs',import.meta.url)),...args],{...opts,stdio:'ignore'});children.push(child);return child;}});
  t.after(async()=>{for(const c of children)if(c.exitCode===null)c.kill();await Promise.race([done,sleep(3000)]);});
  const state=()=>read(join(folder,'state.json')),events=()=>{try{return readFileSync(join(folder,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);}catch{return [];}};
  await until(()=>state()?.generation===(noThreshold?1:2)&&state()?.alive);
  if(typed){
    const pty=join(folder,'child-2','pty');await until(()=>read(join(pty,'status.json'))?.alive);
    const at=state().observation.normal_stop_at;
    writeFileSync(join(pty,'input.json'),JSON.stringify({input_epoch:1,last_key_at:at,last_enter_at:at,input_kinds:{keyboard:1}}));
  }
  return {root,folder,state,events,done,children,beforeDeparture};
}
async function stop(r){sendCommand(r.folder,'quit');await r.done;}
test('a failed lock file replacement never leaves a phantom in-memory lock or loses the turn',async t=>{
 const rename=fs.renameSync;let failures=31;
 fs.renameSync=function(from,to){if(String(to).endsWith('lock.json')&&failures>0){failures--;throw Object.assign(Error('fixture lock replacement failed'),{code:'EPERM'});}return rename(from,to);};syncBuiltinESMExports();
 t.after(()=>{fs.renameSync=rename;syncBuiltinESMExports();});
 const r=await roundTrip(t,{codexFirst:true});assert.equal(failures,0);assert.equal(r.state().generation,2);assert.equal(r.events().some(e=>e.kind==='input-unlock'&&e.why==='not-confirmed'),false);await stop(r);
});
test('runtime returns Claude Codex Claude with a dialogue-only handoff and unchanged progress attachment',async t=>{
  const r=await roundTrip(t);await until(()=>r.state()?.generation===3&&r.state()?.alive);
  assert.equal(r.state().backend,'claude-code');const text=readFileSync(join(r.folder,'handoff-2.md'),'utf8');
  assert.match(text,/REAL_REQUEST/);assert.match(text,/REAL_ANSWER/);assert.match(text,/plan.json/);assert.doesNotMatch(text,/environment_context|INJECTED|DEVELOPER_SECRET|TOOL_SECRET/);
  assert.ok(r.events().some(e=>e.kind==='auto-exit-request'&&e.switch_reason==='return'));await stop(r);
});
test('runtime never returns while two new child processes remain alive',async t=>{
  const r=await roundTrip(t,{processes:2});await sleep(4000);assert.equal(r.state().generation,2);assert.equal(r.state().auto_decision.reason,'background-running');await stop(r);
});
test('return of a submitted turn shares the countdown and a new key cancels that turn',async t=>{
  const r=await roundTrip(t,{typed:true});await until(()=>r.state()?.auto_decision?.countdown_ms>0);
  assert.equal(r.state().generation,2);
  const at=Date.now();writeFileSync(join(r.folder,'child-2','pty','input.json'),JSON.stringify({input_epoch:2,last_key_at:at,last_enter_at:r.state().observation.normal_stop_at,input_kinds:{keyboard:2}}));
  await until(()=>r.state()?.auto_decision?.reason==='user-input');await sleep(500);assert.equal(r.state().generation,2);assert.match(r.state().instruction,/취소/);
});
test('runtime bounces once after high first returned usage and holds the same window',async t=>{
  const r=await roundTrip(t,{bounce:true});await until(()=>r.state()?.generation===4&&r.state()?.alive);await until(()=>r.state()?.auto_decision?.reason==='return-bounced');await sleep(500);
  assert.equal(r.events().filter(e=>e.kind==='return-bounced').length,1);assert.equal(r.state().auto_decision.reason,'return-bounced');assert.equal(r.children.length,4);await stop(r);
});
test('runtime waits when both are blocked and returns after the preferred window opens while idle',async t=>{
  const r=await roundTrip(t,{both:true});await until(()=>r.state()?.auto_decision?.reason==='both-blocked');assert.equal(r.state().generation,2);
  await until(()=>r.state()?.generation===3&&r.state()?.alive);assert.ok(r.events().some(e=>e.kind==='return-decision'&&e.reason==='ready'));await stop(r);
});

test('sup-codex returns from Claude to the first Codex using RPC weekly room',async t=>{
 const r=await roundTrip(t,{codexFirst:true});await until(()=>r.state()?.generation===3&&r.state()?.alive);
 assert.equal(r.state().backend,'codex');assert.ok(r.events().some(e=>e.kind==='return-decision'&&e.backend==='claude-code'&&e.ready));
 assert.equal(r.events().some(e=>e.kind==='return-decision'&&e.generation===1),false);await stop(r);
});
test('sup-codex without a test threshold stays on its first Codex after a short task',async t=>{
 const r=await roundTrip(t,{codexFirst:true,noThreshold:true});await sleep(4500);
 assert.equal(r.state().generation,1);assert.equal(r.events().some(e=>e.kind==='return-decision'),false);await stop(r);
});

test('long first turn starts ReturnAt only after usage departure and a single bounce never rearms it',async t=>{
 const r=await roundTrip(t,{firstTurnMs:1800,testMinutes:0.01,bounce:true,zero:true});
 assert.ok(r.beforeDeparture.length>0);assert.ok(r.beforeDeparture.every(at=>at===null));
 const clock=r.state().return_test_at,exited=r.events().find(e=>e.kind==='exit'&&e.generation===1);
 const delay=Date.parse(clock)-Date.parse(exited.at);
 assert.ok(delay>=600&&delay<1600,JSON.stringify({clock,exited}));
 await until(()=>r.state()?.generation===4&&r.state()?.alive);
 await until(()=>r.state()?.auto_decision?.reason==='return-bounced');
 assert.equal(r.state().return_test_at,clock);assert.equal(r.children.length,4);
 assert.equal(r.events().filter(e=>e.kind==='return-bounced').length,1);
 assert.ok(r.events().filter(e=>e.kind==='return-decision'&&e.generation===4).every(e=>e.test_at===null));
 await stop(r);
});
