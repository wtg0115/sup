import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync} from 'node:fs';import {join} from 'node:path';import {fileURLToPath} from 'node:url';import {spawn} from 'node:child_process';
import {startSession,sendCommand,atomicJson} from './runtime.mjs';
import {versionInfo} from './cli-adapters.mjs';
import {createRemote} from './remote-server.mjs';
const read=f=>{try{return JSON.parse(readFileSync(f,'utf8'));}catch{return null;}};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
test('remote timer failure leaves the manager child and local commands alive with an overlay notice',async t=>{
 let broken=false,remote;const r=await fixture(t,{remoteFactory:o=>{remote=createRemote({...o,credentialFile:join(o.folder,'test-keys.json'),clock:()=>{if(broken)throw new TypeError('PRIVATE_TIMER_DETAIL');return Date.now();}});return {command:v=>remote.command({...v,settings:{...v.settings,port:0}}),close:()=>remote.close()};}});
 const on=sendCommand(r.folder,'remote',{action:'on',settings:{origin:'https://sup.example.ts.net'}});await until(()=>existsSync(join(r.folder,'receipts',on+'.json')));broken=true;
 await until(()=>r.state()?.auto_status?.text.includes('원격 오류로 꺼짐'));assert.equal(r.state().alive,true);assert.equal(r.state().running,true);assert.equal(r.state().generation,1);assert.equal(read(join(r.folder,'remote-state.json')).valid,false);
 const away=sendCommand(r.folder,'away',{on:true});await until(()=>read(join(r.folder,'receipts',away+'.json'))?.ok);assert.equal(r.state().alive,true);assert.equal(remote.status().enabled,false);assert.ok(!readFileSync(join(r.folder,'events.jsonl'),'utf8').includes('PRIVATE_TIMER_DETAIL'));
});
async function until(fn){for(let i=0;i<100;i++){const x=fn();if(x)return x;await sleep(50);}throw Error('guidance runtime timeout');}
async function fixture(t,{autoReview=false,remoteFactory=null,sendMemoryImpl=null,desktopGuardImpl=()=>({close(){}}),versions=null,allowUnverified=false}={}){
 const project=mkdtempSync(fileURLToPath(new URL('./runtime/guidance-runtime-',import.meta.url))),folder=join(project,'run');let optsSeen;
 const at=Date.now(),received_at=new Date(at).toISOString(),rows=[{schema:1,source:'codex-observer',kind:'SessionStart',session_key:'s',version:'0.167.0',received_at},{schema:1,source:'codex-account-rpc',kind:'status',received_at,pools:[{pool:'codex',short:null,long:{used_percent:97,window_minutes:10080,resets_at:at/1000+3600}}]}];
 let providerReview;const children=[];const done=startSession({folder,project,start:'codex',autoReview,versions,allowUnverified,remoteFactory,sendMemoryImpl,desktopGuardImpl,allowPipes:true,ptyBridge:'mock',definitions:{codex:{adapter:'codex-signals'},'claude-code':{adapter:'claude-signals'}},trustImpl:()=>({trusted:true}),
  prepareImpl:async(def,{childDir,guide,autoReview})=>{providerReview=autoReview;mkdirSync(childDir,{recursive:true});writeFileSync(join(childDir,'guide.json'),JSON.stringify(guide));return {command:'mock',args:[],adapter:def.adapter,run:childDir,rows,startedAt:at,env:{SUPERVISOR_CODEX_RUN_DIR:childDir},approvalVerified:true,poll(){},close:async()=>{},transcript:()=>null};},
  spawnImpl:(cmd,args,opts)=>{optsSeen=opts;const child=spawn(process.execPath,[fileURLToPath(new URL('./mock-pty.mjs',import.meta.url)),...args],{...opts,stdio:'ignore'});children.push(child);return child;}});
 const state=()=>read(join(folder,'state.json')),run=join(folder,'child-1'),pty=join(run,'pty');
 t.after(async()=>{try{const id=sendCommand(folder,'quit');await until(()=>existsSync(join(folder,'receipts',id+'.json')));atomicJson(join(pty,'finish.json'),{code:0});}catch{}await Promise.race([done,sleep(1000)]);for(const c of children)if(c.exitCode===null)c.kill();});
 await until(()=>state()?.alive&&read(join(pty,'status.json'))?.alive);return {folder,run,pty,state,opts:()=>optsSeen,providerReview:()=>providerReview};
}
test('runtime delivers child run environment, unified usage and per-event generation hook status',async t=>{
 const r=await fixture(t);assert.equal(r.opts().env?.SUPERVISOR_CODEX_RUN_DIR,r.run);
 const usage=await until(()=>read(join(r.run,'usage.json')));assert.deepEqual(Object.keys(usage).sort(),['long','observed_at','short']);assert.equal(usage.long.used_percent,97);assert.equal(r.state().codex_hooks.PermissionRequest,false);
 writeFileSync(join(r.run,'hook-calls.jsonl'),JSON.stringify({event:'PostToolUse',at:new Date().toISOString()})+'\n');await until(()=>r.state()?.codex_hooks?.PostToolUse);assert.equal(r.state().codex_hooks.PermissionRequest,false);assert.match(r.state().auto_status.text,/훅 동작 확인됨/);
});

test('runtime records only reviewer summary at start and announces explicit AutoReview',async t=>{
 for(const autoReview of [false,true]){const r=await fixture(t,{autoReview});assert.equal(r.providerReview(),autoReview);
  const events=readFileSync(join(r.folder,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse),entry=events.find(e=>e.kind==='codex-approval-config');assert.ok(entry);assert.equal(entry.reviewer,autoReview?'auto_review':'user');assert.equal(entry.source,autoReview?'-AutoReview':'supervisor-default');assert.equal('config' in entry,false);assert.equal('args' in entry,false);
  if(autoReview){assert.match(entry.notice,/Codex 자동 검토 켜짐/);assert.match(r.state().auto_status.text,/Codex 자동 검토 켜짐/);}
 }
});
test('runtime remembers the untrusted hook prompt until this generation actually calls a hook',async t=>{
 const r=await fixture(t);const drawing=['Hooks need review','2 hooks are new or changed.','Hooks can run outside the sandbox after you trust them.','','› 1. Review hooks','2. Trust all and continue',"3. Continue without trusting (hooks won't run)"].join('\r\n');
 writeFileSync(join(r.pty,'output.ansi'),drawing);atomicJson(join(r.pty,'screen-size.json'),{rows:30,cols:103});await until(()=>r.state()?.codex_hooks?.needs_review);assert.match(r.state().auto_status.text,/Codex 훅 미신뢰 · \/hooks에서 신뢰 필요/);
 writeFileSync(join(r.run,'hook-calls.jsonl'),JSON.stringify({event:'PermissionRequest',at:new Date().toISOString()})+'\n');await until(()=>r.state()?.codex_hooks?.PermissionRequest);assert.equal(r.state().codex_hooks.needs_review,false);assert.doesNotMatch(r.state().auto_status.text,/미신뢰/);
});
test('runtime away fallback requests denial once and records only an accepted Esc receipt',async t=>{
 const r=await fixture(t);const drawing=['Would you like to run the following command?','$ git commit','› 1. Yes, proceed (y)','  2. No, and tell Codex what to do differently (esc)','Press enter to confirm or esc to cancel'].join('\r\n');
 writeFileSync(join(r.pty,'output.ansi'),drawing);atomicJson(join(r.pty,'screen-size.json'),{rows:30,cols:120});const id=sendCommand(r.folder,'away',{on:true});await until(()=>existsSync(join(r.folder,'receipts',id+'.json')));
 const request=await until(()=>read(join(r.pty,'deny-request.json')));assert.equal(request.type,'deny-approval');assert.equal(existsSync(join(r.run,'denials.jsonl')),false);await sleep(700);assert.equal(read(join(r.pty,'deny-request.json')).id,request.id);
 atomicJson(join(r.pty,'deny-receipt.json'),{id:request.id,accepted:true,at:new Date().toISOString()});await until(()=>r.state()?.away_denials?.last_source==='esc');const rows=readFileSync(join(r.run,'denials.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert.equal(rows.length,1);assert.equal(rows[0].source,'esc');
});

test('runtime remote input checks ownership and sends content only through memory IPC with metadata events',async t=>{
 let callbacks;const sent=[];const session={valid:true,online:true,hash:'a'.repeat(64),expires:Date.now()+60000,online_until:Date.now()+60000};
 const r=await fixture(t,{remoteFactory:o=>{callbacks=o;return {command:async()=>{o.onSession(session);return {ok:true}},close:async()=>{}}},sendMemoryImpl:async(pipe,value)=>{sent.push(value);atomicJson(join(r.pty,'input.json'),{input_epoch:sent.length,input_kinds:{remote:sent.length}});return {accepted:true,input_epoch:sent.length,paste_id:value.id}}});
 const on=sendCommand(r.folder,'remote',{action:'on',settings:{origin:'https://sup.example.ts.net'}});await until(()=>existsSync(join(r.folder,'receipts',on+'.json')));assert.ok(callbacks);
 const drawing='\x1b[2J\x1b[H\r\n\r\n› \r\nfooter';writeFileSync(join(r.pty,'output.ansi'),drawing);atomicJson(join(r.pty,'screen-size.json'),{rows:30,cols:103});await sleep(400);
 await assert.rejects(()=>callbacks.onInput({text:'PRIVATE_REMOTE_TEXT',submit:true},{hash:session.hash}));
 const away=sendCommand(r.folder,'away',{on:true});await until(()=>existsSync(join(r.folder,'receipts',away+'.json')));await until(()=>read(join(r.pty,'status.json'))?.pc_input_blocked===true);await callbacks.onInput({text:'PRIVATE_REMOTE_TEXT',submit:true},{hash:session.hash});assert.equal(sent.length,2);assert.equal(sent[0].text,'PRIVATE_REMOTE_TEXT');assert.equal(sent[0].submit,false);assert.equal(sent[1].type,'remote-submit');assert.equal('text' in sent[1],false);assert.ok(sent[0].nonce);assert.equal(callbacks.getView().input_enabled,true);
 const events=readFileSync(join(r.folder,'events.jsonl'),'utf8');assert.ok(!events.includes('PRIVATE_REMOTE_TEXT'));assert.match(events,/remote-input/);assert.match(events,/sha256/);assert.equal(read(join(r.folder,'remote-state.json')).hash,session.hash);
 callbacks.onSession({...session,online:false});await assert.rejects(()=>callbacks.onInput({text:'x',submit:true},{hash:session.hash}));
});
test('runtime turns phone decisions and ticket revocation into bounded metadata-only permission requests',async t=>{
 for(const disconnect of [false,true]){let callbacks;const session={valid:true,online:true,hash:'a'.repeat(64),expires:Date.now()+60000,online_until:Date.now()+60000};const r=await fixture(t,{remoteFactory:o=>{callbacks=o;return {command:async()=>{o.onSession(session);return {ok:true}},close:async()=>{}}}});
  const on=sendCommand(r.folder,'remote',{action:'on',settings:{origin:'https://sup.example.ts.net'}});await until(()=>existsSync(join(r.folder,'receipts',on+'.json')));assert.equal(typeof callbacks.getApproval,'function');
  const drawing=['Would you like to run the following command?','$ git push PRIVATE_REMOTE_COMMAND','› 1. Yes, proceed (y)','2. No, and tell Codex what to do differently (esc)','Press enter to confirm or esc to cancel'].join('\r\n');writeFileSync(join(r.pty,'output.ansi'),drawing);atomicJson(join(r.pty,'screen-size.json'),{rows:30,cols:120});const away=sendCommand(r.folder,'away',{on:true});await until(()=>existsSync(join(r.folder,'receipts',away+'.json')));const pending=await until(()=>callbacks.getApproval());
  if(disconnect)callbacks.onSession({...session,valid:false,online:false});else{const answer={id:pending.id,screen_hash:pending.screen_hash,choice:'once'};await assert.rejects(()=>callbacks.onDecision(answer,{hash:session.hash},{stepUp:false}));await callbacks.onDecision(answer,{hash:session.hash},{stepUp:true});}
  const request=await until(()=>read(join(r.pty,'approve-request.json')));assert.equal(request.choice,disconnect?'deny':'once');assert.equal(request.reason,disconnect?'revoked':'phone');assert.equal(request.nonce,read(join(r.pty,'launch.json')).nonce);assert.equal(existsSync(join(r.pty,'deny-request.json')),false);
  for(const file of ['approve-request.json','phone-decision.json','approval-state.json'])assert.ok(!readFileSync(join(r.pty,file),'utf8').includes('PRIVATE_REMOTE_COMMAND'),file);assert.ok(!readFileSync(join(r.folder,'events.jsonl'),'utf8').includes('PRIVATE_REMOTE_COMMAND'));
 }
});
test('runtime owns one desktop guard across connectivity and closes it on ticket invalidation',async t=>{
 let callbacks,starts=0,stops=0;const session={valid:true,online:true,hash:'a'.repeat(64),expires:Date.now()+60000,online_until:Date.now()+60000};const r=await fixture(t,{desktopGuardImpl:args=>{starts++;assert.equal(args.managerPid,process.pid);return {close:()=>stops++}},remoteFactory:o=>{callbacks=o;return {command:async()=>{o.onSession(session);return {ok:true}},close:async()=>{}}}});const on=sendCommand(r.folder,'remote',{action:'on',settings:{origin:'https://sup.example.ts.net'}});await until(()=>existsSync(join(r.folder,'receipts',on+'.json')));assert.equal(starts,1);callbacks.onSession({...session,online:false});assert.equal(starts,1);assert.equal(stops,0);callbacks.onSession({...session,valid:false,online:false});assert.equal(stops,1);callbacks.onSession(session);assert.equal(starts,2);callbacks.onError({name:'TypeError',location:'timer'});assert.equal(stops,2);assert.equal(read(join(r.folder,'remote-state.json')).valid,false);
});
test('runtime captures an offline approval and accepts it after the phone reconnects',async t=>{
 let callbacks;const session={valid:true,online:false,hash:'a'.repeat(64),expires:Date.now()+300000,online_until:Date.now()+300000};const r=await fixture(t,{remoteFactory:o=>{callbacks=o;return {command:async()=>{o.onSession(session);return {ok:true}},close:async()=>{}}}});
 const on=sendCommand(r.folder,'remote',{action:'on',settings:{origin:'https://sup.example.ts.net'}});await until(()=>existsSync(join(r.folder,'receipts',on+'.json')));writeFileSync(join(r.pty,'output.ansi'),['Would you like to run the following command?','$ git log','› 1. Yes, proceed (y)','2. No, and tell Codex what to do differently (esc)','Press enter to confirm or esc to cancel'].join('\r\n'));atomicJson(join(r.pty,'screen-size.json'),{rows:30,cols:120});const away=sendCommand(r.folder,'away',{on:true});await until(()=>existsSync(join(r.folder,'receipts',away+'.json')));const a=await until(()=>callbacks.getApproval());await sleep(700);assert.equal(existsSync(join(r.pty,'approve-request.json')),false);assert.equal(callbacks.getView().input_enabled,false);callbacks.onSession({...session,online:true});
 const result=callbacks.onDecision({id:a.id,screen_hash:a.screen_hash,choice:'once'},{hash:session.hash});const request=await until(()=>read(join(r.pty,'approve-request.json')));atomicJson(join(r.pty,'approve-receipt.json'),{id:request.id,accepted:true});assert.equal((await result).accepted,true);
});
test('away off leaves the captured approval for the PC even if its ticket is then revoked',async t=>{
 let callbacks;const session={valid:true,online:true,hash:'a'.repeat(64),expires:Date.now()+60000,online_until:Date.now()+60000};const r=await fixture(t,{remoteFactory:o=>{callbacks=o;return {command:async()=>{o.onSession(session);return {ok:true}},close:async()=>{}}}});const on=sendCommand(r.folder,'remote',{action:'on',settings:{origin:'https://sup.example.ts.net'}});await until(()=>existsSync(join(r.folder,'receipts',on+'.json')));writeFileSync(join(r.pty,'output.ansi'),['Would you like to run the following command?','$ git log','› 1. Yes, proceed (y)','2. No, and tell Codex what to do differently (esc)','Press enter to confirm or esc to cancel'].join('\r\n'));atomicJson(join(r.pty,'screen-size.json'),{rows:30,cols:120});const away=sendCommand(r.folder,'away',{on:true});await until(()=>existsSync(join(r.folder,'receipts',away+'.json')));await until(()=>callbacks.getApproval());const off=sendCommand(r.folder,'away',{on:false});await until(()=>existsSync(join(r.folder,'receipts',off+'.json')));callbacks.onSession({...session,valid:false,online:false});await sleep(650);assert.equal(callbacks.getApproval(),null);assert.equal(existsSync(join(r.pty,'approve-request.json')),false);
});

test('phone decision response waits for the matching relay receipt and reports refusal without success',async t=>{
 let callbacks;const session={valid:true,online:true,hash:'a'.repeat(64),expires:Date.now()+60000,online_until:Date.now()+60000};const r=await fixture(t,{remoteFactory:o=>{callbacks=o;return {command:async()=>{o.onSession(session);return {ok:true}},close:async()=>{}}}});
 const on=sendCommand(r.folder,'remote',{action:'on',settings:{origin:'https://sup.example.ts.net'}});await until(()=>existsSync(join(r.folder,'receipts',on+'.json')));
 writeFileSync(join(r.pty,'output.ansi'),['Would you like to run the following command?','$ git log','› 1. Yes, proceed (y)','2. No, and tell Codex what to do differently (esc)','Press enter to confirm or esc to cancel'].join('\r\n'));atomicJson(join(r.pty,'screen-size.json'),{rows:30,cols:120});const away=sendCommand(r.folder,'away',{on:true});await until(()=>existsSync(join(r.folder,'receipts',away+'.json')));const a=await until(()=>callbacks.getApproval());
 assert.equal(callbacks.onReauth({id:a.id,screen_hash:a.screen_hash,choice:'once'},{hash:session.hash}),true);callbacks.onSession({...session,online:false});await sleep(350);assert.equal(existsSync(join(r.pty,'approve-request.json')),false);callbacks.onSession(session);
 let settled=false;const result=callbacks.onDecision({id:a.id,screen_hash:a.screen_hash,choice:'once'},{hash:session.hash},{stepUp:false}).then(x=>{settled=true;return x});const req=await until(()=>read(join(r.pty,'approve-request.json')));await sleep(100);assert.equal(settled,false);
 atomicJson(join(r.pty,'approve-receipt.json'),{id:'wrong',accepted:true});await sleep(100);assert.equal(settled,false);atomicJson(join(r.pty,'approve-receipt.json'),{id:req.id,accepted:false,reason:'refused'});
 // dbd6bfd: a keyless relay refusal is retried with the same decision at a fresh boundary, at most three times.
 let last=req;for(let attempt=1;attempt<3;attempt++){last=await until(()=>{const value=read(join(r.pty,'approve-request.json'));return value?.id!==last.id&&value});assert.equal(last.window_id,req.window_id);atomicJson(join(r.pty,'approve-receipt.json'),{id:last.id,accepted:false,reason:'refused'});}
 const receipt=await result;assert.equal(receipt.accepted,false);assert.equal(receipt.reason,'cli-refused');
 const next=await until(()=>{const value=callbacks.getApproval();return value?.id===a.id&&value});const req2=last;const success=callbacks.onDecision({id:next.id,screen_hash:next.screen_hash,choice:'deny'},{hash:session.hash});const nextRequest=await until(()=>{const value=read(join(r.pty,'approve-request.json'));return value?.id!==req2.id&&value});atomicJson(join(r.pty,'approve-receipt.json'),{id:nextRequest.id,accepted:true});assert.equal((await success).status,'applied');
});

test('remote approval retry records one result per attempt and retains one window',async t=>{
 let callbacks;const session={valid:true,online:true,hash:'a'.repeat(64),expires:Date.now()+60000,online_until:Date.now()+60000};
 const r=await fixture(t,{remoteFactory:o=>{callbacks=o;return {command:async()=>{o.onSession(session);return {ok:true}},close:async()=>{}}}});
 const on=sendCommand(r.folder,'remote',{action:'on',settings:{origin:'https://sup.example.ts.net'}});await until(()=>existsSync(join(r.folder,'receipts',on+'.json')));
 writeFileSync(join(r.pty,'output.ansi'),['Would you like to run the following command?','$ PRIVATE_RETRY_COMMAND','› 1. Yes, proceed (y)','2. No, and tell Codex what to do differently (esc)','Press enter to confirm or esc to cancel'].join('\r\n'));atomicJson(join(r.pty,'screen-size.json'),{rows:30,cols:120});
 const away=sendCommand(r.folder,'away',{on:true});await until(()=>existsSync(join(r.folder,'receipts',away+'.json')));const a=await until(()=>callbacks.getApproval());
 const previous=r.state().heartbeat_at;await until(()=>r.state().heartbeat_at!==previous);
 const pending=callbacks.onDecision({id:a.id,screen_hash:a.screen_hash,choice:'once'},{hash:session.hash},{stepUp:true}),first=read(join(r.pty,'approve-request.json'));assert.ok(first);
 atomicJson(join(r.pty,'approve-receipt.json'),{id:first.id,accepted:false,reason:'refused'});
 const again=await until(()=>callbacks.getApproval());assert.equal(again.id,a.id,'retry preserves the one phone window');
 const second=await until(()=>{const q=read(join(r.pty,'approve-request.json'));return q?.id!==first.id&&q});assert.equal(second.window_id,first.window_id);
 const rows=()=>readFileSync(join(r.folder,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
 const refused=rows().find(e=>e.kind==='remote-approval-result'&&e.request_id===first.id);assert.ok(refused,'first result must be recorded before replacement');assert.equal(refused.accepted,false);assert.equal(refused.reason,'refused');
 atomicJson(join(r.pty,'approve-receipt.json'),{id:second.id,accepted:true,reason:'remote-approved'});assert.equal((await pending).accepted,true);await sleep(400);
 const requests=rows().filter(e=>e.kind==='remote-approval-request'),results=rows().filter(e=>e.kind==='remote-approval-result');assert.equal(requests.length,2);assert.equal(results.length,2);
 for(const request of requests){assert.equal(request.window_id,a.id);assert.equal(results.filter(e=>e.request_id===request.request_id).length,1);assert.ok(request.decision_id);}
 assert.ok(!readFileSync(join(r.folder,'events.jsonl'),'utf8').includes('PRIVATE_RETRY_COMMAND'));
});

test('remote approval receipt timeout records a failed result for its request',async t=>{
 let callbacks;const session={valid:true,online:true,hash:'a'.repeat(64),expires:Date.now()+60000,online_until:Date.now()+60000};
 const r=await fixture(t,{remoteFactory:o=>{callbacks=o;return {command:async()=>{o.onSession(session);return {ok:true}},close:async()=>{}}}});
 const on=sendCommand(r.folder,'remote',{action:'on',settings:{origin:'https://sup.example.ts.net'}});await until(()=>existsSync(join(r.folder,'receipts',on+'.json')));
 writeFileSync(join(r.pty,'output.ansi'),['Would you like to run the following command?','$ git log','› 1. Yes, proceed (y)','2. No, and tell Codex what to do differently (esc)','Press enter to confirm or esc to cancel'].join('\r\n'));atomicJson(join(r.pty,'screen-size.json'),{rows:30,cols:120});
 const away=sendCommand(r.folder,'away',{on:true});await until(()=>existsSync(join(r.folder,'receipts',away+'.json')));const a=await until(()=>callbacks.getApproval());
 const result=await callbacks.onDecision({id:a.id,screen_hash:a.screen_hash,choice:'once'},{hash:session.hash});assert.equal(result.reason,'receipt-timeout');
 const rows=readFileSync(join(r.folder,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse),request=rows.find(e=>e.kind==='remote-approval-request'),outcomes=rows.filter(e=>e.kind==='remote-approval-result');
 assert.equal(outcomes.length,1);assert.equal(outcomes[0].request_id,request.request_id);assert.equal(outcomes[0].reason,'receipt-timeout');assert.equal(outcomes[0].accepted,false);
});
test('AutoReview startup announces both reviewers and records only the Claude session selection',async t=>{for(const autoReview of [false,true]){const r=await fixture(t,{autoReview}),events=readFileSync(join(r.folder,'events.jsonl'),'utf8').trim().split('\n').map(JSON.parse),entry=events.find(e=>e.kind==='claude-approval-config');assert.ok(entry);assert.equal(entry.reviewer,autoReview?'auto':'manual');assert.equal(entry.source,autoReview?'-AutoReview':'supervisor-default');assert.equal(r.state().claude_approval.reviewer,entry.reviewer);assert.equal('args' in entry,false);assert.equal('config' in entry,false);if(autoReview)assert.match(r.state().auto_status.text,/Claude 자동 검토 켜짐/);}});
test('a permission window appearing after remote paste prevents the ordinary input Enter from approving it',async t=>{
 let callbacks,r;const sent=[],session={valid:true,online:true,hash:'a'.repeat(64),expires:Date.now()+60000,online_until:Date.now()+60000};r=await fixture(t,{remoteFactory:o=>{callbacks=o;return {command:async()=>{o.onSession(session);return {ok:true}},close:async()=>{}}},sendMemoryImpl:async(pipe,value)=>{sent.push(value);writeFileSync(join(r.pty,'output.ansi'),'\x1b[2J\x1b[H'+['Would you like to run the following command?','$ git push','› 1. Yes, proceed (y)','2. No, and tell Codex what to do differently (esc)','Press enter to confirm or esc to cancel'].join('\r\n'));atomicJson(join(r.pty,'input.json'),{input_epoch:1,input_kinds:{remote:1}});return {accepted:true,input_epoch:1,paste_id:value.id};}});
 const on=sendCommand(r.folder,'remote',{action:'on',settings:{origin:'https://sup.example.ts.net'}});await until(()=>existsSync(join(r.folder,'receipts',on+'.json')));writeFileSync(join(r.pty,'output.ansi'),'\x1b[2J\x1b[H\r\n\r\n› \r\nfooter');atomicJson(join(r.pty,'screen-size.json'),{rows:30,cols:120});const away=sendCommand(r.folder,'away',{on:true});await until(()=>existsSync(join(r.folder,'receipts',away+'.json')));await until(()=>read(join(r.pty,'status.json'))?.pc_input_blocked===true);await sleep(200);
 await assert.rejects(()=>callbacks.onInput({text:'my task',submit:true},{hash:session.hash}));assert.equal(sent.length,1);assert.equal(sent[0].submit,false);assert.equal(existsSync(join(r.pty,'approve-request.json')),false);
});
// 12-14 (12-01 225529): a phone denial in Codex code mode left the turn running and the window came back nine times.
test('a phone denial asks for one interrupt Esc once the window is gone from a newer screen, and logs its receipt',async t=>{
 let callbacks;const session={valid:true,online:true,hash:'a'.repeat(64),expires:Date.now()+300000,online_until:Date.now()+300000};const r=await fixture(t,{remoteFactory:o=>{callbacks=o;return {command:async()=>{o.onSession(session);return {ok:true}},close:async()=>{}}}});
 const on=sendCommand(r.folder,'remote',{action:'on',settings:{origin:'https://sup.example.ts.net'}});await until(()=>existsSync(join(r.folder,'receipts',on+'.json')));
 const window=['Would you like to run the following command?','$ git status','› 1. Yes, proceed (y)','2. No, and tell Codex what to do differently (esc)','Press enter to confirm or esc to cancel'].join('\r\n');
 writeFileSync(join(r.pty,'output.ansi'),window);atomicJson(join(r.pty,'screen-size.json'),{rows:30,cols:120});const away=sendCommand(r.folder,'away',{on:true});await until(()=>existsSync(join(r.folder,'receipts',away+'.json')));const a=await until(()=>callbacks.getApproval());
 const result=callbacks.onDecision({id:a.id,screen_hash:a.screen_hash,choice:'deny'},{hash:session.hash});const request=await until(()=>read(join(r.pty,'approve-request.json')));
 assert.equal(existsSync(join(r.pty,'interrupt-request.json')),false,'nothing before the denial is applied');
 // The mock relay: the denial key is counted, and the window stays on screen at first.
 const status=read(join(r.pty,'status.json'));atomicJson(join(r.pty,'approve-receipt.json'),{id:request.id,accepted:true,reason:'remote-denied'});assert.equal((await result).accepted,true);
 atomicJson(join(r.pty,'input.json'),{input_epoch:request.expect_input_epoch+1,input_kinds:{remote:1}});
 await sleep(500);assert.equal(existsSync(join(r.pty,'interrupt-request.json')),false,'the window is still on screen');
 writeFileSync(join(r.pty,'output.ansi'),window+'\x1b[2J\x1b[H• Working (3s • esc to interrupt)\r\n');
 const ask=await until(()=>read(join(r.pty,'interrupt-request.json')));assert.equal(ask.type,'interrupt-after-deny');assert.equal(ask.nonce,read(join(r.pty,'launch.json')).nonce);
 assert.equal(ask.expect_input_epoch,request.expect_input_epoch+1);assert.ok(ask.expect_output_bytes>request.expect_output_bytes);assert.deepEqual(Object.keys(ask).sort(),['expect_input_epoch','expect_output_bytes','expires_at','id','nonce','pid','type']);
 atomicJson(join(r.pty,'interrupt-receipt.json'),{id:ask.id,accepted:true,reason:'interrupt-written'});
 await until(()=>readFileSync(join(r.folder,'events.jsonl'),'utf8').includes('"kind":"deny-interrupt","generation":1,"accepted":true'));
 await sleep(400);assert.equal(read(join(r.pty,'interrupt-request.json')).id,ask.id,'one interrupt per denial');void status;
});
test('safe mode: a Codex whose markers moved still runs but phone input stays off unless -AllowUnverified',async t=>{
 for(const allowUnverified of [false,true]){
  let callbacks;const sent=[];const session={valid:true,online:true,hash:'b'.repeat(64),expires:Date.now()+60000,online_until:Date.now()+60000};
  const versions={codex:{...versionInfo('codex','9.0.0'),compatibility:{ok:false,changes:['창: Trust this folder?']}}};
  const r=await fixture(t,{versions,allowUnverified,remoteFactory:o=>{callbacks=o;return {command:async()=>{o.onSession(session);return {ok:true}},close:async()=>{}}},sendMemoryImpl:async(pipe,value)=>{sent.push(value);atomicJson(join(r.pty,'input.json'),{input_epoch:sent.length,input_kinds:{remote:sent.length}});return {accepted:true,input_epoch:sent.length,paste_id:value.id}}});
  assert.equal(r.state().alive,true,'the run starts');
  const on=sendCommand(r.folder,'remote',{action:'on',settings:{origin:'https://sup.example.ts.net'}});await until(()=>existsSync(join(r.folder,'receipts',on+'.json')));
  writeFileSync(join(r.pty,'output.ansi'),'\x1b[2J\x1b[H\r\n\r\n› \r\nfooter');atomicJson(join(r.pty,'screen-size.json'),{rows:30,cols:103});
  const away=sendCommand(r.folder,'away',{on:true});await until(()=>existsSync(join(r.folder,'receipts',away+'.json')));await until(()=>read(join(r.pty,'status.json'))?.pc_input_blocked===true);await sleep(400);
  if(allowUnverified){await callbacks.onInput({text:'x',submit:false},{hash:session.hash});assert.equal(sent.length,1);assert.equal(callbacks.getView().input_enabled,true);}
  else{assert.equal(callbacks.getView().input_enabled,false);await assert.rejects(()=>callbacks.onInput({text:'x',submit:true},{hash:session.hash}),/폰 입력권/);assert.equal(sent.length,0);}
 }
});
