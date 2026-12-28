import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,writeFileSync,readFileSync,statSync} from 'node:fs';import {join} from 'node:path';import {fileURLToPath} from 'node:url';import {spawn} from 'node:child_process';import {randomUUID} from 'node:crypto';
import {DEFAULT_CONTROL} from './cli-adapters.mjs';
const sleep=ms=>new Promise(r=>setTimeout(r,ms)),read=f=>{try{return JSON.parse(readFileSync(f,'utf8'));}catch{return null;}};
async function until(fn){for(let i=0;i<70;i++){const x=fn();if(x)return x;await sleep(50);}throw Error('denial relay timeout');}
test('native denial relay sends Esc only once with fresh screen, away on and PermissionRequest unconfirmed', {skip:process.platform!=='win32',timeout:20000},async t=>{
 const dir=mkdtempSync(fileURLToPath(new URL('./runtime/deny-relay-',import.meta.url))),nonce=randomUUID(),away=join(dir,'away.json'),calls=join(dir,'hook-calls.jsonl');
 writeFileSync(away,JSON.stringify({on:false}));writeFileSync(calls,'');
 writeFileSync(join(dir,'fixture.mjs'),`import {writeFileSync} from 'node:fs';writeFileSync(process.argv[2]+'.env',JSON.stringify(process.env.SUPERVISOR_CODEX_RUN_DIR));process.stdin.setRawMode(true);let all=[];process.stdin.on('data',b=>{all.push(...b);writeFileSync(process.argv[2],JSON.stringify(all));if(Buffer.from(all).includes(Buffer.from('/exit\\r')))process.exit(0)});console.log('READY');`);
 writeFileSync(join(dir,'launch.json'),JSON.stringify({executable:process.execPath,args:[join(dir,'fixture.mjs'),join(dir,'keys.json')],cwd:dir,nonce,control:DEFAULT_CONTROL,away_deny:{away_file:away,hook_calls_file:calls}}));
 const exe=process.env.SUPERVISOR_PTY_EXE||fileURLToPath(new URL('./runtime/bin/SupervisorPty.exe',import.meta.url));const child=spawn(exe,[join(dir,'launch.json')],{stdio:['pipe','pipe','pipe'],windowsHide:true,env:{...process.env,SUPERVISOR_CODEX_RUN_DIR:dir}});child.stdout.resume();child.stderr.resume();const closed=new Promise(r=>child.once('close',r));
 t.after(async()=>{if(child.exitCode===null)child.stdin.write('/exit\r');await Promise.race([closed,sleep(1500)]);if(child.exitCode===null)child.kill();});
 await until(()=>read(join(dir,'status.json'))?.alive);await sleep(300);
 assert.equal(read(join(dir,'keys.json.env')),dir,'the real ConPTY child inherits its run environment');
 const request=async(patch={})=>{const s=await until(()=>read(join(dir,'status.json'))),id=randomUUID();writeFileSync(join(dir,'deny-request.json'),JSON.stringify({id,nonce,pid:s.pid,type:'deny-approval',expect_input_epoch:s.input_epoch,expect_output_at:s.last_output_at,expect_output_bytes:statSync(join(dir,'output.ansi')).size,expires_at:Date.now()+1000,...patch}));return until(()=>{const r=read(join(dir,'deny-receipt.json'));return r?.id===id&&r;});};
 assert.equal((await request()).accepted,false,'away off');writeFileSync(away,JSON.stringify({on:true}));
 for(const patch of [{nonce:'bad'},{pid:0},{expect_input_epoch:-1},{expect_output_bytes:0},{expect_output_at:0},{expires_at:1}])assert.equal((await request(patch)).accepted,false);
 writeFileSync(calls,JSON.stringify({event:'PermissionRequest',at:new Date().toISOString()})+'\n');assert.equal((await request()).accepted,false,'hook already works');writeFileSync(calls,'');
 const accepted=await request({key:'y',text:'1\r'});assert.equal(accepted.accepted,true);await until(()=>read(join(dir,'keys.json'))?.length===1);assert.deepEqual(read(join(dir,'keys.json')),[27]);
 assert.equal((await request()).accepted,false,'same screen boundary is already denied');assert.deepEqual(read(join(dir,'keys.json')),[27]);
});
// 12-14 (12-01 225529): after a denial the relay wrote, one more fixed Esc may interrupt the turn — at a fresh screen past the
// denial, with no key since, within 3 s, once. Nothing else is accepted on this request.
test('native relay sends one interrupt Esc only right after its own denial', {skip:process.platform!=='win32',timeout:30000},async t=>{
 const dir=mkdtempSync(fileURLToPath(new URL('./runtime/interrupt-relay-',import.meta.url))),nonce=randomUUID(),away=join(dir,'away.json'),calls=join(dir,'hook-calls.jsonl');
 writeFileSync(away,JSON.stringify({on:true}));writeFileSync(calls,'');
 // Draws a frame for every key, as a CLI redraws after its approval window closes.
 writeFileSync(join(dir,'fixture.mjs'),`import {writeFileSync} from 'node:fs';process.stdin.setRawMode(true);let all=[];process.stdin.on('data',b=>{all.push(...b);writeFileSync(process.argv[2],JSON.stringify(all));process.stdout.write('frame '+all.length+'\\n');if(Buffer.from(all).includes(Buffer.from('/exit\\r')))process.exit(0)});console.log('READY');`);
 writeFileSync(join(dir,'launch.json'),JSON.stringify({executable:process.execPath,args:[join(dir,'fixture.mjs'),join(dir,'keys.json')],cwd:dir,nonce,control:DEFAULT_CONTROL,away_deny:{away_file:away,hook_calls_file:calls}}));
 const exe=process.env.SUPERVISOR_PTY_EXE||fileURLToPath(new URL('./runtime/bin/SupervisorPty.exe',import.meta.url));const child=spawn(exe,[join(dir,'launch.json')],{stdio:['pipe','pipe','pipe'],windowsHide:true});child.stdout.resume();child.stderr.resume();const closed=new Promise(r=>child.once('close',r));
 t.after(async()=>{if(child.exitCode===null)child.stdin.write('/exit\r');await Promise.race([closed,sleep(1500)]);if(child.exitCode===null)child.kill();});
 await until(()=>read(join(dir,'status.json'))?.alive);await sleep(300);
 const size=()=>statSync(join(dir,'output.ansi')).size,keys=()=>read(join(dir,'keys.json'))??[];
 const interrupt=async(patch={})=>{const s=await until(()=>read(join(dir,'status.json'))),id=randomUUID();writeFileSync(join(dir,'interrupt-request.json'),JSON.stringify({id,nonce,pid:s.pid,type:'interrupt-after-deny',expect_input_epoch:s.input_epoch,expect_output_bytes:size(),expires_at:Date.now()+1000,...patch}));return until(()=>{const r=read(join(dir,'interrupt-receipt.json'));return r?.id===id&&r;});};
 const deny=async()=>{const s=await until(()=>read(join(dir,'status.json'))),id=randomUUID(),n=keys().length;writeFileSync(join(dir,'deny-request.json'),JSON.stringify({id,nonce,pid:s.pid,type:'deny-approval',expect_input_epoch:s.input_epoch,expect_output_at:s.last_output_at,expect_output_bytes:size(),expires_at:Date.now()+1000}));
  const r=await until(()=>{const x=read(join(dir,'deny-receipt.json'));return x?.id===id&&x;});assert.equal(r.accepted,true,'denial');await until(()=>keys().length===n+1);await sleep(300);};
 assert.equal((await interrupt()).accepted,false,'no denial before');
 await deny();const before=size();
 for(const patch of [{nonce:'bad'},{pid:0},{type:'deny-approval'},{expect_input_epoch:-1},{expect_output_bytes:0},{expires_at:1},{key:'y'}])assert.equal((await interrupt(patch)).accepted,false,JSON.stringify(patch));
 const ok=await interrupt();assert.equal(ok.accepted,true,'interrupt');await until(()=>keys().length===2);assert.deepEqual(keys(),[27,27]);assert.ok(size()>before);
 await sleep(300);assert.equal((await interrupt()).accepted,false,'once per denial');assert.deepEqual(keys(),[27,27]);
 await deny();child.stdin.write('');await sleep(3100);assert.equal((await interrupt()).accepted,false,'past 3 s');assert.deepEqual(keys(),[27,27,27]);
});
