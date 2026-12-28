import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,writeFileSync,readdirSync,statSync,existsSync,chmodSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {fileURLToPath} from 'node:url';
import {spawn} from 'node:child_process';
import {createServer} from 'node:net';
import {startSession,sendCommand} from './runtime.mjs';
import {posixPlatform} from './platform-posix.mjs';
import {memoryRequest} from './remote-control.mjs';
import {read,until,observedFixturePlatform} from './posix-runtime-harness.mjs';
const sleep=ms=>new Promise(r=>setTimeout(r,ms)),privateText='REMOTE_PRIVATE_한글';
async function fixture(t,{echo=false,lost=false,approval=false}={}){
  const project=mkdtempSync(join(tmpdir(),'runtime-u3-')),folder=join(project,'run'),relays=[],children=[];
  let callbacks,stderr='',calls=0;const session={valid:true,online:true,hash:'a'.repeat(64),expires:Date.now()+120000,online_until:Date.now()+120000};
  const platform={...observedFixturePlatform(posixPlatform),async prepareRelay(args){const r=await posixPlatform.prepareRelay(args);relays.push(r);return r;}};
  const definition={adapter:'mock-signals'};
  const done=startSession({folder,project,allowPipes:true,platform,ptyBridge:process.env.SUP_PTY_RUNTIME_TEST_BRIDGE||null,definitions:{'claude-code':definition,codex:definition},
    prepareImpl:(def,{childDir})=>({command:process.execPath,args:[fileURLToPath(new URL('./fixtures/posix-remote-cli.mjs',import.meta.url)),childDir,echo?'echo':'quiet'],
      adapter:approval?'codex-signals':'mock-signals',approvalVerified:approval,run:childDir,rows:[],startedAt:Date.now(),poll(){},close:async()=>{},transcript:()=>null}),
    remoteFactory:options=>{callbacks=options;return {command:async value=>{options.onSession(value.action==='off'?{...session,valid:false,online:false}:session);return {ok:true};},close:async()=>{}};},
    ...(lost?{sendMemoryImpl:async(id,value)=>{calls++;const receipt=await memoryRequest(id,value,{platform,relay:relays.at(-1)});assert.equal(receipt.accepted,true);throw Error('receipt unavailable');}}:{}),
    spawnImpl:(cmd,args,opts)=>{assert.equal(opts.stdio,'inherit');const child=spawn(cmd,args,{...opts,stdio:['pipe','pipe','pipe']});children.push(child);child.stdout.resume();child.stderr.on('data',b=>stderr+=b);return child;},
  });
  void done.catch(()=>{});
  const childDir=()=>join(folder,'child-'+(read(join(folder,'state.json'))?.generation??1));
  const finish=async()=>{for(const n of[1,2])if(existsSync(join(folder,'child-'+n)))writeFileSync(join(folder,'child-'+n,'finish.json'),'{"code":0}',{mode:0o600});
    if(!await Promise.race([done.then(()=>true,()=>true),sleep(1500).then(()=>false)])){for(const c of children)if(c.exitCode===null)c.kill('SIGTERM');await done;}
    assert.equal(/AddressSanitizer|LeakSanitizer|runtime error:/.test(stderr),false,'sanitizer diagnostic');};
  t.after(finish);
  await until(()=>read(join(folder,'child-1','pty','status.json'))?.alive);
  await until(()=>readFileSync(join(folder,'events.jsonl'),'utf8').includes('relay-ready'));
  const command=async(type,fields)=>{const id=sendCommand(folder,type,fields);await until(()=>read(join(folder,'receipts',id+'.json')));};
  await command('remote',{action:'on'});await command('away',{on:true});
  await until(()=>callbacks.getView().input_enabled===true);
  return {folder,project,callbacks,session,platform,relays,children,childDir,command,finish,
    status:()=>read(join(childDir(),'pty','status.json')),raw:(n=1)=>{try{return readFileSync(join(folder,'child-'+n,'fixture-input.bin'));}catch{return Buffer.alloc(0);}},
    stderr:()=>stderr,calls:()=>calls};
}
function privacy(r){
  const visit=dir=>{for(const name of readdirSync(dir)){const path=join(dir,name);if(statSync(path).isDirectory())visit(path);
    else if(/request|receipt|events|launch|remote-state/.test(name)||dir.endsWith('commands'))assert.equal(readFileSync(path).includes(Buffer.from(privateText)),false,name);}};
  visit(r.folder);assert.equal(r.stderr().includes(privateText),false);
}
async function malformedPeers(){
  const request={type:'remote-input',id:'probe-id',nonce:'probe-nonce',expect_input_epoch:0,text:'test',submit:false};
  const valid={id:request.id,nonce:request.nonce,accepted:true,reason:'remote-written',input_epoch:1,paste_id:request.id};
  const cases=[JSON.stringify({...valid,id:'wrong'})+'\n',JSON.stringify({...valid,nonce:'wrong'})+'\n',
    JSON.stringify({...valid,paste_id:'wrong'})+'\n',JSON.stringify({...valid,input_epoch:0})+'\n',
    JSON.stringify(valid)+'\n{}\n','{"id":"other",'+JSON.stringify(valid).slice(1)+'\n',Buffer.from([255,10]),' '.repeat(65536)+JSON.stringify(valid)+'\n','{broken}\n',null,'trickle'];
  for(const wire of cases){
    const relay=await posixPlatform.prepareRelay({pipeId:'probe',launchPath:'/unused-private-fixture.json'});let connections=0;
    const server=createServer(socket=>{connections++;socket.on('error',()=>{});socket.once('data',()=>{
      if(wire==='trickle'){let n=0;const timer=setInterval(()=>{if(++n<14)socket.write(' ');else{clearInterval(timer);socket.end(JSON.stringify(valid)+'\n');}},10);socket.on('close',()=>clearInterval(timer));}
      else if(wire!==null)socket.end(wire);
    });});
    await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(relay.endpoint.path,resolve);});chmodSync(relay.endpoint.path,0o600);
    try{await assert.rejects(memoryRequest('probe',request,{platform:posixPlatform,relay,timeout:50}),error=>error.message==='remote relay unavailable');assert.equal(connections,1);}
    finally{await new Promise(resolve=>server.close(resolve));await posixPlatform.releaseRelay(relay);}
  }
  const relay=await posixPlatform.prepareRelay({pipeId:'oversize',launchPath:'/unused-private-fixture.json'});
  let connections=0;const server=createServer(socket=>{connections++;socket.on('error',()=>{});socket.end(JSON.stringify(valid)+'\n');});
  await new Promise(resolve=>server.listen(relay.endpoint.path,resolve));chmodSync(relay.endpoint.path,0o600);
  try{for(const text of['x'.repeat(65536),'\ud800'])await assert.rejects(memoryRequest('oversize',{...request,text},{platform:posixPlatform,relay}));assert.equal(connections,0);}
  finally{await new Promise(resolve=>server.close(resolve));await posixPlatform.releaseRelay(relay);}
}

test('POSIX remote input uses owned AF_UNIX endpoint and preserves privacy T110',{
  skip:process.platform==='win32'&&'T110 실제 POSIX callback/socket/C는 WSL에서 검증',timeout:120000,
},async t=>{
  for(const echo of[false,true]){
    const r=await fixture(t,{echo});assert.equal(r.callbacks.getView().desktop,null);assert.equal(r.children.length,1);
    const before=r.raw().length;r.children[0].stdin.write('PC_BLOCKED');await until(()=>r.status()?.pc_input_dropped?.keyboard>0);assert.equal(r.raw().length,before);
    const result=await r.callbacks.onInput({text:privateText,submit:true},{hash:r.session.hash});assert.equal(result.ok,true);
    await until(()=>r.raw().includes(Buffer.from(privateText))&&r.raw().includes(13));
    assert.equal([...r.raw()].filter(b=>b===13).length,1);
    const ansi=readFileSync(join(r.childDir(),'pty','output.ansi'));assert.equal(ansi.includes(Buffer.from(privateText)),echo);
    privacy(r);await r.finish();
  }
  for(const variant of['menu','session','epoch','generation','nonce','remote-off','away-off']){
    const r=await fixture(t);const pending=r.callbacks.onInput({text:privateText,submit:true},{hash:r.session.hash});void pending.catch(()=>{});
    await until(()=>r.raw().includes(Buffer.from(privateText)));
    if(variant==='menu')posixPlatform.publishJson(join(r.childDir(),'fixture-command.json'),{id:1,draw:'menu'});
    if(variant==='session')r.callbacks.onSession({...r.session,hash:'b'.repeat(64)});
    if(variant==='epoch'){await until(()=>r.status()?.input_epoch===1);await r.callbacks.onInput({text:'epoch-change',submit:false},{hash:r.session.hash});}
    if(variant==='generation'){await r.command('switch');writeFileSync(join(r.childDir(),'finish.json'),'{"code":0}',{mode:0o600});await until(()=>read(join(r.folder,'state.json'))?.generation===2);}
    if(variant==='nonce'){const path=join(r.childDir(),'pty','launch.json');posixPlatform.publishJson(path,{...read(path),nonce:'replaced-nonce'});}
    if(variant==='remote-off')await r.command('remote',{action:'off'});
    if(variant==='away-off')await r.command('away',{on:false});
    await assert.rejects(pending);await sleep(150);
    assert.equal([...r.raw()].filter(b=>b===13).length,0,variant);assert.equal([...r.raw(2)].filter(b=>b===13).length,0,variant);
    privacy(r);await r.finish();
  }
  const r=await fixture(t,{lost:true});await assert.rejects(r.callbacks.onInput({text:privateText,submit:true},{hash:r.session.hash}));
  await until(()=>r.raw().includes(Buffer.from(privateText)));assert.equal(r.calls(),1);assert.equal([...r.raw()].filter(b=>b===13).length,0);assert.equal(r.callbacks.getView().input_enabled,false);privacy(r);await r.finish();
  // This is explicit fixture evidence, not a POSIX CLI version added to the verified list.
  const approved=await fixture(t,{approval:true});posixPlatform.publishJson(join(approved.childDir(),'fixture-command.json'),{id:1,draw:'menu'});
  const view=await until(()=>approved.callbacks.getApproval());
  const applied=await approved.callbacks.onDecision({id:view.id,screen_hash:view.screen_hash,choice:'once'},{hash:approved.session.hash},{stepUp:true});
  assert.equal(applied.accepted,true);await until(()=>approved.raw().length===1);assert.deepEqual([...approved.raw()],[121]);privacy(approved);await approved.finish();
  await malformedPeers();
});
