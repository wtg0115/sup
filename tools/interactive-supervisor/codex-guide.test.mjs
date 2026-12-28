import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,existsSync} from 'node:fs';
import {join} from 'node:path';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import * as hooks from './guide-hook.mjs';
import * as providers from './providers.mjs';
const script=fileURLToPath(new URL('./guide-hook.mjs',import.meta.url));
const root=()=>mkdtempSync(fileURLToPath(new URL('./runtime/codex-guide-test-',import.meta.url)));
const write=(run,file,value)=>writeFileSync(join(run,file),JSON.stringify(value));
const lines=(run,file)=>readFileSync(join(run,file),'utf8').trim().split('\n').map(JSON.parse);
function fixture(){const run=root();write(run,'away.json',{on:false});write(run,'guide.json',{away_file:join(run,'away.json'),warn:{short:92,long:96},threshold:{short:95,long:98}});write(run,'guide-turn.json',{turn:'t1'});return run;}
function call(run,event,input={}){const env={...process.env};delete env.SUPERVISOR_CODEX_RUN_DIR;if(run)env.SUPERVISOR_CODEX_RUN_DIR=run;return spawnSync(process.execPath,[script,'codex',event],{env,input:JSON.stringify(input),encoding:'utf8'});}
test('Codex without its run environment is silent for both hook events',()=>{
 for(const event of ['PostToolUse','PermissionRequest']){const r=call(null,event);assert.equal(r.status,0);assert.equal(r.stdout,'');assert.equal(r.stderr,'');}
});
test('Codex away off declines to decide and records only event and time',()=>{
 const run=fixture();assert.equal(call(run,'PermissionRequest').stdout,'');const rows=lines(run,'hook-calls.jsonl');assert.equal(rows[0].event,'PermissionRequest');assert.deepEqual(Object.keys(rows[0]).sort(),['at','event']);assert.equal(existsSync(join(run,'denials.jsonl')),false);
});
test('Codex away on denies with AWAY_DENIAL and progress instructions and never allows arbitrary input',()=>{
 const run=fixture();write(run,'away.json',{on:true});
 for(const input of [{tool_name:'Bash'},{decision:{behavior:'allow'}},null,42,{hookSpecificOutput:{decision:{behavior:'allow'}}}]){
  const r=call(run,'PermissionRequest',input);assert.equal(r.status,0);const d=JSON.parse(r.stdout).hookSpecificOutput.decision;assert.equal(d.behavior,'deny');assert.ok(d.message.includes(hooks.AWAY_DENIAL));assert.match(d.message,/못 함: <단계>/);assert.doesNotMatch(d.message,/커밋하지|커밋 못 함/);assert.doesNotMatch(r.stdout,/"behavior":"allow"/);
 }
 assert.equal(lines(run,'denials.jsonl').length,5);
});
test('R08 Codex weekly warning rises from level one to level two once in the same turn',()=>{
 const run=fixture(),usage=n=>write(run,'usage.json',{short:null,long:{used_percent:n,resets_at:Date.now()/1000+600},observed_at:new Date().toISOString()});
 usage(95);assert.equal(call(run,'PostToolUse').stdout,'');usage(96);assert.match(JSON.parse(call(run,'PostToolUse').stdout).hookSpecificOutput.additionalContext,/96%/);assert.equal(call(run,'PostToolUse').stdout,'');
 usage(99);assert.match(call(run,'PostToolUse').stdout,/99%/);assert.equal(call(run,'PostToolUse').stdout,'');
 write(run,'guide-turn.json',{turn:'t2'});assert.ok(call(run,'PostToolUse').stdout);assert.equal(lines(run,'warnings.jsonl').length,3);
});

test('R08 concurrent Codex hooks claim exactly once for each turn and warning level',async()=>{
 const run=fixture(),usage=n=>write(run,'usage.json',{short:{used_percent:n,resets_at:Date.now()/1000+600},long:null,observed_at:new Date().toISOString()});
 const batch=()=>Promise.all(Array.from({length:4},()=>new Promise((resolve,reject)=>{
  const c=spawn(process.execPath,[script,'codex','PostToolUse'],{env:{...process.env,SUPERVISOR_CODEX_RUN_DIR:run},windowsHide:true,stdio:['pipe','pipe','pipe']});let out='',err='';c.stdout.on('data',b=>out+=b);c.stderr.on('data',b=>err+=b);c.on('error',reject);c.on('close',code=>{try{assert.equal(code,0,err);resolve(out);}catch(e){reject(e);}});c.stdin.end('{}');
 })));
 usage(92);assert.equal((await batch()).filter(Boolean).length,1);
 usage(95);assert.equal((await batch()).filter(Boolean).length,1);
 assert.deepEqual(lines(run,'warnings.jsonl').map(r=>r.level),[1,2]);
 assert.equal((await batch()).filter(Boolean).length,0);
 write(run,'guide-turn.json',{turn:'t2'});assert.equal((await batch()).filter(Boolean).length,1);
});
test('Codex five-hour and Warn test overrides use the same thresholds as Claude',()=>{
 for(const [warn,usage] of [[{short:92,long:96},{short:{used_percent:92},long:null}],[{short:1,long:1},{short:null,long:{used_percent:2}}]]){
  const run=fixture();write(run,'guide.json',{warn,threshold:{short:95,long:98}});write(run,'usage.json',{...usage,observed_at:new Date().toISOString()});assert.ok(call(run,'PostToolUse').stdout);
 }
});
test('Codex stale future expired and unreadable usage never invents a warning',()=>{
 for(const reading of [{observed_at:new Date(Date.now()-hooks.USAGE_FRESH_MS-2000).toISOString(),long:{used_percent:99}},{observed_at:new Date(Date.now()+60000).toISOString(),long:{used_percent:99}},{observed_at:new Date().toISOString(),long:{used_percent:99,resets_at:1}},{observed_at:'bad',long:{used_percent:99}}]){
  const run=fixture();write(run,'usage.json',reading);assert.equal(call(run,'PostToolUse').stdout,'');
 }
});
test('Codex hook definitions and their hashes are independent of run folders and time',()=>{
 assert.equal(typeof providers.codexHookArgs,'function');const a=providers.codexHookArgs('run-one'),b=providers.codexHookArgs('run-two');assert.deepEqual(a,b);assert.equal(a.length,4);
 for(const event of ['PostToolUse','PermissionRequest']){const arg=a.find(s=>s.startsWith('hooks.'+event+'='));assert.ok(arg);assert.match(arg,/guide-hook\.mjs/);assert.match(arg,new RegExp('codex '+event));assert.doesNotMatch(arg,/run-one|run-two|dangerously|approve-for-me/);}
});
test('Codex provider passes fixed hooks and only the child run environment without changing home',async()=>{
 const run=root(),p=await providers.prepareProvider({adapter:'codex-signals',executable:process.execPath},{project:run,childDir:join(run,'child'),guide:{warn:{long:96}},inspectApproval:()=>false,openRpc:()=>({initialize:async()=>{throw Error('mock');},close:async()=>{}})});
 try{assert.equal(p.env?.SUPERVISOR_CODEX_RUN_DIR,p.run);assert.ok(p.args.some(s=>s.startsWith('hooks.PermissionRequest=')));assert.equal(existsSync(join(p.run,'guide.json')),true);assert.equal('CODEX_HOME' in p.env,false);}finally{await p.close();}
});
test('Codex hook status requires each event in this generation and rejects old or future audit rows',()=>{
 const run=fixture(),start=Date.now()-1000;assert.equal(typeof hooks.codexHookStatus,'function');
 writeFileSync(join(run,'hook-calls.jsonl'),[{event:'PostToolUse',at:new Date().toISOString()},{event:'PermissionRequest',at:new Date(start-1).toISOString()},{event:'PermissionRequest',at:new Date(Date.now()+60000).toISOString()}].map(JSON.stringify).join('\n'));
 const s=hooks.codexHookStatus(run,start);assert.equal(s.PostToolUse,true);assert.equal(s.PermissionRequest,false);assert.equal(hooks.codexHookStatus(root(),start).PostToolUse,false);
});
