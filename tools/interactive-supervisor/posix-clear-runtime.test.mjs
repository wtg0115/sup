import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {startSession,sendCommand} from './runtime.mjs';
import {posixPlatform} from './platform-posix.mjs';
import {DialogScreenTail} from './dialog-input.mjs';
import {build} from './pty-posix/native-harness.mjs';
import {read,until,observedFixturePlatform} from './posix-runtime-harness.mjs';
const sleep=ms=>new Promise(r=>setTimeout(r,ms)),originalRead=fs.readFileSync;
const digest=b=>createHash('sha256').update(b).digest('hex');
let observer;
function timingBridge(){if(!observer){const previous=process.env.SUP_PTY_SANITIZE;if(process.env.SUP_PTY_RUNTIME_TEST_BRIDGE)process.env.SUP_PTY_SANITIZE='1';try{observer=build('runtime-observer.c');}finally{if(previous===undefined)delete process.env.SUP_PTY_SANITIZE;else process.env.SUP_PTY_SANITIZE=previous;}}return observer;}
// Faults affect only this Node observer's reads of its own fixture. C files and control stay real.
const observers=new Map();
const tails=new Map(),originalPoll=DialogScreenTail.prototype.poll;
DialogScreenTail.prototype.poll=function(...args){const screen=originalPoll.apply(this,args);tails.get(this.file)?.(this,screen);return screen;};
fs.readFileSync=function(path,...args){const bytes=originalRead.call(this,path,...args),observe=observers.get(String(path));return observe?observe(bytes,...args):bytes;};
syncBuiltinESMExports();
process.once('exit',()=>{fs.readFileSync=originalRead;syncBuiltinESMExports();DialogScreenTail.prototype.poll=originalPoll;});
async function fixture(t,{purpose='quit',variant='safe',forced='quit-forced',typed=true,confirm=false,processTree=false}={}){
 const project=fs.mkdtempSync(join(tmpdir(),'runtime-u4-')),folder=join(project,'run'),pty=join(folder,'child-1','pty'),dir=join(folder,'child-1');
 const settings={typed,codex:processTree,repaint:variant==='offset'?'none':['none','typed','unknown'].includes(variant)?variant:'empty',confirm,selected:variant==='selected'?2:1,pending:variant==='pending'};
 let child,provider,active=false,stopped=false,frozen=null,clearAt=null,clearOffset=null,stderr='',confirmRequests=0,lockedReads=0;
 const initial=Date.now(),stopAt=forced==='timeout'?initial-31*60000:initial-4000;
 const row=(kind,fields={},at=Date.now())=>provider.rows.push({schema:1,source:'claude',kind,session_key:'fixture',received_at:new Date(at).toISOString(),...fields});
 const activate=()=>{
  if(active)return;active=true;
  if(variant==='stop'){row('UserPromptSubmit');row('Stop',{stop_hook_active:false,background_tasks:0});}
  if(variant==='turn'){row('UserPromptSubmit',{},stopAt-1);row('Stop',{stop_hook_active:false,background_tasks:0},stopAt);}
  if(variant==='permission')row('PermissionRequest');if(variant==='busy')row('PreToolUse');
  if(variant.startsWith('echo-')){process.kill(child.pid,'SIGSTOP');stopped=true;frozen=Object.fromEntries(['status.json','output.ansi'].map(n=>{const b=originalRead(join(pty,n));return[n,{hash:digest(b),size:b.length}];}));}
 };
 const faultRead=bytes=>{
  const value=JSON.parse(bytes);
  let clear;try{clear=JSON.parse(originalRead(join(pty,'clear-receipt.json'),'utf8'));}catch{}
  const drawn=fs.existsSync(join(dir,'fixture-cleared.json'))&&(settings.repaint==='none'||fs.statSync(join(pty,'output.ansi')).size>clearOffset);
  if(!active&&(confirm?value.exit_requested&&fs.existsSync(join(dir,'fixture-writes.ndjson'))&&originalRead(join(pty,'output.ansi')).includes(Buffer.from('Background work')):clear?.accepted&&drawn))activate();
  if(active){
   if(variant==='pid')value.pid++;if(variant==='epoch')value.input_epoch++;if(variant==='lock')value.locked=false;
   if(variant==='spontaneous')value.last_big_output_at=Date.now();
   if(variant==='echo-late'){value.last_output_at=clear.echo_until+1;value.last_big_output_at=value.last_output_at;}
   if(confirm&&variant==='age')value.heartbeat_at=new Date(Date.now()-1000).toISOString();if(confirm&&variant==='dead')value.alive=false;
  }
  return typeof bytes==='string'?JSON.stringify(value):Buffer.from(JSON.stringify(value));
 };
 tails.set(join(pty,'output.ansi'),(tail,screen)=>{
  if(active&&variant==='offset')screen?.feed('\x1b[2J\x1b[8;1H'+'─'.repeat(24)+'\x1b[9;1H❯ \x1b[10;1H'+'─'.repeat(24));
  if(active&&variant==='order')tail.orderError=true;
 });
 observers.set(join(pty,'status.json'),faultRead);
 observers.set(join(pty,'clear-receipt.json'),bytes=>{const value=JSON.parse(bytes);clearAt??=fs.statSync(join(pty,'clear-request.json')).mtimeMs;if(variant==='echo-null')value.echo_until=null;if(variant==='echo-long')value.echo_until=clearAt+4001;return typeof bytes==='string'?JSON.stringify(value):Buffer.from(JSON.stringify(value));});
 observers.set(join(pty,'confirm-receipt.json'),bytes=>{
  if(variant==='receipt-timeout')throw Object.assign(new Error('fixture missing receipt'),{code:'ENOENT'});
  const value=JSON.parse(bytes);if(['write-failed','write-uncertain'].includes(variant))value.reason=variant;
  return typeof bytes==='string'?JSON.stringify(value):Buffer.from(JSON.stringify(value));
 });
 const platform={...observedFixturePlatform(posixPlatform),publishJson(path,value){
  if(path===join(pty,'clear-request.json'))clearOffset=fs.statSync(join(pty,'output.ansi')).size;
  if(path===join(pty,'confirm-state.json')&&['refused','invalid','write-failed','write-uncertain','receipt-timeout'].includes(variant)&&confirmRequests===0)value=variant==='invalid'?{...value,unknown:true}:{...value,pid:value.pid+1};
  if(path===join(pty,'confirm-request.json'))confirmRequests++;
  posixPlatform.publishJson(path,value);
 }};
 const done=startSession({folder,project,start:processTree?'codex':'claude',allowPipes:true,platform,ptyBridge:variant==='safe'?timingBridge():process.env.SUP_PTY_RUNTIME_TEST_BRIDGE||null,autoThreshold:purpose==='switch'?0:null,
  definitions:{'claude-code':{adapter:'claude-signals'},codex:{adapter:'mock-signals'}},
  trustImpl:()=>({trusted:true,level:'trusted'}),processReadImpl:async pid=>{if(JSON.parse(originalRead(join(pty,'status.json'),'utf8')).locked)lockedReads++;return {ok:true,root:{pid,ppid:process.pid,name:'node',started_at:initial-32*60000},processes:[],at:Date.now(),elapsed_ms:0};},
  prepareImpl:(def,{childDir})=>{if(childDir!==dir)return {command:process.execPath,args:['-e','process.exit(0)'],adapter:'mock-signals',run:childDir,rows:[],startedAt:Date.now(),poll(){},close:async()=>{},transcript:()=>null};provider={command:process.execPath,args:[fileURLToPath(new URL('./fixtures/posix-clear-cli.mjs',import.meta.url)),childDir,JSON.stringify(settings)],adapter:processTree?'codex-signals':'claude-signals',run:childDir,
   startedAt:initial-32*60000,rows:[],poll(){},commandCount:()=>0,close:async()=>{},transcript:()=>null};
   row('SessionStart',{},initial-32*60000);row('UserPromptSubmit',{},stopAt-10);if(processTree)row('TurnStart',{turn_key:'fixture-turn'},stopAt-9);row('Stop',{stop_hook_active:false,background_tasks:confirm&&forced!=='none'?1:0,turn_key:'fixture-turn'},stopAt);
   if(processTree)provider.rows.push({schema:1,source:'codex-account-rpc',kind:'status',received_at:new Date().toISOString(),ordinary_usage_allowed:true,pools:[{pool:'codex',short:null,long:{used_percent:95,resets_at:Date.now()/1000+86400,window_minutes:10080,expired:false},limit_reached:null}]});
   else row('status',{short:{used_percent:forced==='limit'?100:95,resets_at:Date.now()/1000+3600,window_minutes:300}});return provider;},
  spawnImpl:(cmd,args,opts)=>{child=spawn(cmd,args,{...opts,stdio:['pipe','pipe','pipe']});child.stdout.resume();child.stderr.on('data',b=>stderr+=b);return child;},
 });void done.catch(()=>{});
 const raw=()=>{try{return originalRead(join(dir,'fixture-input.bin'));}catch{return Buffer.alloc(0);}};
 const finish=async()=>{if(stopped){process.kill(child.pid,'SIGCONT');stopped=false;}for(const n of['status.json','clear-receipt.json','confirm-receipt.json'])observers.delete(join(pty,n));tails.delete(join(pty,'output.ansi'));
  fs.writeFileSync(join(dir,'finish.json'),'{"code":0}',{mode:0o600});await done;assert.equal(/AddressSanitizer|LeakSanitizer|runtime error:/.test(stderr),false,'sanitizer diagnostic');};t.after(finish);
 await until(()=>read(join(pty,'status.json'))?.alive);await until(()=>fs.readFileSync(join(folder,'events.jsonl'),'utf8').includes('relay-ready'));
 if(purpose==='quit')sendCommand(folder,'quit',{force:forced!=='none'});
 return {folder,pty,dir,done,raw,finish,active:()=>active,stopped:()=>stopped,frozen:()=>frozen,confirmRequests:()=>confirmRequests,lockedReads:()=>lockedReads,events:()=>originalRead(join(folder,'events.jsonl'),'utf8')};
}
const options={skip:process.platform==='win32'&&'실제 POSIX runtime+C 제어는 WSL에서 검증',timeout:480000};
test('POSIX clear fresh decision T036 T037 T038 T039',options,async t=>{
 for(const purpose of['switch','quit'])for(const variant of['none','offset','typed','unknown','stop','turn','pid','epoch','permission','busy','spontaneous','lock','echo-null','echo-long','echo-late','safe']){
  const r=await fixture(t,{purpose,variant});try{await until(()=>read(join(r.pty,'clear-receipt.json'))?.accepted);if(!['none','typed','unknown'].includes(variant))await until(()=>r.active());
  if(variant==='safe'){
   await until(()=>r.raw().includes(Buffer.from('/exit\r')));assert.equal([...r.raw()].filter(b=>b===13).length,1);
   const writes=originalRead(join(r.pty,'runtime-writes.ndjson'),'utf8').trim().split('\n').map(JSON.parse),text=writes.find(x=>x.kind==='exit_text'),enter=writes.find(x=>x.kind==='enter');assert.equal(text.written,5);assert.equal(enter.written,1);assert.ok(enter.at-text.at>=300);
  }else{
   await until(()=>!read(join(r.folder,'state.json'))?.input_lock||fs.existsSync(join(r.pty,'exit-request.json')),5500);assert.equal(fs.existsSync(join(r.pty,'exit-request.json')),false,purpose+':'+variant);assert.equal(r.raw().includes(Buffer.from('/exit')),false,purpose+':'+variant);
   if(variant.startsWith('echo-'))for(const[n,want]of Object.entries(r.frozen())){const b=originalRead(join(r.pty,n));assert.equal(digest(b),want.hash);assert.equal(b.length,want.size);}
   if(!r.stopped())await until(()=>JSON.parse(originalRead(join(r.pty,'status.json'),'utf8')).locked===false);
  }
  }catch(error){error.message=purpose+':'+variant+': '+error.message;throw error;}await r.finish();
 }
 const r=await fixture(t,{purpose:'switch',processTree:true});await until(()=>r.raw().includes(Buffer.from('/exit\r')));assert.ok(r.lockedReads()>0,'process-tree must query under the actual C lock');assert.ok(r.events().includes('"when":"locked"'));await r.finish();
});
test('POSIX forced confirm boundary T066',options,async t=>{
 for(const variant of['selected','none','pending','order','age','dead','write-failed','write-uncertain','receipt-timeout','refused','invalid','safe']){
  const r=await fixture(t,{variant,typed:false,confirm:true,forced:variant==='none'?'none':'quit-forced'});try{
  await until(()=>r.raw().includes(Buffer.from('/exit\r')));await until(()=>variant==='order'?r.active():r.events().includes('background-exit-prompt'));
  if(['safe','refused','invalid'].includes(variant)){await until(()=>read(join(r.pty,'confirm-receipt.json'))?.accepted);await until(()=>[...r.raw()].filter(b=>b===13).length===2);assert.ok(fs.existsSync(join(r.pty,'confirm-state.json')));assert.equal(r.confirmRequests(),variant==='safe'?1:2);}
  else if(['write-failed','write-uncertain','receipt-timeout'].includes(variant)){await until(()=>r.confirmRequests()===1);await until(()=>fs.existsSync(join(r.pty,'confirm-receipt.json'))&&JSON.parse(originalRead(join(r.pty,'confirm-receipt.json'),'utf8')).accepted===false);await sleep(1700);assert.equal(r.confirmRequests(),1,variant);assert.equal([...r.raw()].filter(b=>b===13).length,1,variant);}
  else{await sleep(400);assert.equal(fs.existsSync(join(r.pty,'confirm-request.json')),false,variant);assert.equal(fs.existsSync(join(r.pty,'confirm-state.json')),false,variant);assert.equal([...r.raw()].filter(b=>b===13).length,1,variant);}
  }catch(error){error.message=variant+': '+error.message;throw error;}await r.finish();
 }
 for(const forced of['timeout','limit']){const r=await fixture(t,{purpose:'switch',forced,typed:false,confirm:true});await until(()=>read(join(r.pty,'confirm-receipt.json'))?.accepted);assert.ok(r.events().includes('"forced":"'+forced+'"'));await until(()=>[...r.raw()].filter(b=>b===13).length===2);await r.finish();}
});
