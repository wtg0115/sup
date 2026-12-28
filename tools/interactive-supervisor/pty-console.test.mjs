import { DEFAULT_CONTROL } from './cli-adapters.mjs';
import { startupPlan } from './startup-guide.mjs';
import { SIGNAL_CHANNELS } from './cli-adapters.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
const executable = process.env.SUPERVISOR_PTY_EXE || fileURLToPath(new URL('./runtime/bin/SupervisorPty.exe', import.meta.url));
const sleep = ms => new Promise(r => setTimeout(r, ms));
test('native relay takes the fixed exit command and delay from launch control data', { skip: process.platform !== 'win32', timeout: 20000 }, async t => {
  const dir=mkdtempSync(join(tmpdir(),'pty-control-')),nonce=randomUUID();
  writeFileSync(join(dir,'fixture.mjs'),`process.stdin.setRawMode(true);let s='';process.stdin.on('data',b=>{if(b.includes(13)&&b.length>1)throw Error('pasted enter');s+=b;if(s.includes('/bye\\r')){console.log('CUSTOM_EXIT');process.exit(0)}});console.log('READY');`);
  writeFileSync(join(dir,'launch.json'),JSON.stringify({executable:process.execPath,args:[join(dir,'fixture.mjs')],cwd:dir,nonce,control:{...DEFAULT_CONTROL,exit_text:'/bye',enter_delay_ms:350}}));
  const child=spawn(executable,[join(dir,'launch.json')],{stdio:['pipe','pipe','pipe'],windowsHide:true});t.after(()=>{if(child.exitCode===null)child.kill();});
  let output='';child.stdout.on('data',b=>output+=b);child.stderr.resume();
  const closed=new Promise(r=>child.once('close',r));await until(()=>output.includes('READY'));
  const s=await until(()=>{try{return JSON.parse(readFileSync(join(dir,'status.json')));}catch{return null;}});
  writeFileSync(join(dir,'exit-request.json'),JSON.stringify({id:randomUUID(),nonce,pid:s.pid,type:'normal-exit',expect_input_epoch:s.input_epoch,expires_at:Date.now()+1000}));
  await until(()=>output.includes('CUSTOM_EXIT'));assert.equal(await closed,0);
});
test('native ps probe requires its live lock, nonce, pid, empty line and unchanged key epoch', { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'pty-ps-')), nonce = randomUUID();
  writeFileSync(join(dir, 'fixture.mjs'), `process.stdin.setRawMode(true);let s='';process.stdin.on('data',b=>{s+=b;if(s.includes('/ps\\r')){console.log('PS_RECEIVED');s='';}if(s.includes('/exit\\r'))process.exit(0)});console.log('READY');`);
  writeFileSync(join(dir, 'launch.json'), JSON.stringify({ executable: process.execPath, args: [join(dir, 'fixture.mjs')], cwd: dir, control: DEFAULT_CONTROL, nonce }));
  const child = spawn(executable, [join(dir, 'launch.json')], { stdio: ['pipe','pipe','pipe'], windowsHide: true });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let output = ''; child.stdout.on('data', b => output += b); child.stderr.resume();
  const read = name => { try { return JSON.parse(readFileSync(join(dir, name))); } catch { return null; } };
  await until(() => output.includes('READY') && read('status.json'));
  const lock = randomUUID();
  const request = async fields => {
    const id = randomUUID(), s = await until(() => read('status.json'));
    writeFileSync(join(dir, 'ps-request.json'), JSON.stringify({ id, nonce, pid: s.pid, lock_id: lock, expect_input_epoch: s.input_epoch, expires_at: Date.now()+1000, line_seen_empty: true, ...fields }));
    return until(() => { const r = read('ps-receipt.json'); return r?.id === id && r; });
  };
  assert.equal((await request({})).accepted, false, 'unlocked probe refused');
  writeFileSync(join(dir, 'lock.json'), JSON.stringify({ id: lock, nonce, until: Date.now()+15000 }));
  await until(() => read('status.json')?.locked);
  for (const fields of [{ nonce: 'wrong' }, { pid: 0 }, { lock_id: 'wrong' }, { expect_input_epoch: -1 }, { line_seen_empty: false }])
    assert.equal((await request(fields)).accepted, false);
  assert.equal(output.includes('PS_RECEIVED'), false);
  assert.equal((await request({})).accepted, true);
  await until(() => output.includes('PS_RECEIVED'));
  assert.equal(read('status.json').exit_requested, false);
});
async function until(fn) { for (let i=0;i<100;i++) { const x=fn(); if(x) return x; await sleep(100); } throw new Error('PTY fixture timeout'); }
test('native ConPTY preserves argv/TTY and separates command from Enter before normal exit', { skip: process.platform !== 'win32', timeout: 30000 }, async t => {
  assert.ok(existsSync(executable), 'Run Build-Pty.ps1 first');
  const dir=mkdtempSync(join(tmpdir(),'supervisor-pty-')), nonce=randomUUID(), script=join(dir,'fixture.mjs');
  const expected=['공백 있는 인자','quote"inside','trailing\\','two\\\\"quoted',...startupPlan(SIGNAL_CHANNELS.rollout.adapter,dir,{sup_excluded:true}).args];
  writeFileSync(script, `import {writeFileSync} from 'node:fs';
    writeFileSync(process.argv[2],JSON.stringify({tty:!!process.stdin.isTTY,args:process.argv.slice(3),pid:process.pid}));
    process.stdin.setRawMode(true); let input=''; process.stdin.on('data',b=>{ if(b.includes(13)&&b.length>1){console.log('PASTED_ENTER_REJECTED');return;} input+=b.toString(); if(input.includes('/exit\\r')){console.log('NORMAL_EXIT');process.exit(0);} });
    console.log('READY');`);
  writeFileSync(join(dir,'launch.json'),JSON.stringify({executable:process.execPath,args:[script,join(dir,'proof.json'),...expected],cwd:dir,control:DEFAULT_CONTROL,nonce}));
  const child=spawn(executable,[join(dir,'launch.json')],{stdio:['pipe','pipe','pipe'],windowsHide:true});
  t.after(()=>{if(child.exitCode===null) child.kill();});
  let output='',errors=''; child.stdout.on('data',b=>output+=b);child.stderr.on('data',b=>errors+=b);
  const closed=new Promise(r=>child.once('close',code=>r(code)));
  const read=()=>{try{return JSON.parse(readFileSync(join(dir,'status.json')));}catch{return null;}};
  const status=await until(()=>read()); const proof=await until(()=>{try{return JSON.parse(readFileSync(join(dir,'proof.json')));}catch{return null;}});
  assert.equal(proof.tty,true); assert.deepEqual(proof.args,expected);assert.equal(proof.pid,status.pid);
  writeFileSync(join(dir,'exit-request.json'),JSON.stringify({id:randomUUID(),nonce,pid:status.pid,type:'normal-exit',expect_input_epoch:status.input_epoch,expires_at:Date.now()+1000}));
  await until(()=>existsSync(join(dir,'exit-receipt.json')));
  assert.equal(JSON.parse(readFileSync(join(dir,'exit-receipt.json'))).accepted,true);
  assert.equal(await Promise.race([closed,sleep(10000).then(()=>{throw new Error('exit timeout '+errors);})]),0);
  assert.match(output,/NORMAL_EXIT/); assert.equal(read().alive,false);
  const order = readFileSync(join(dir, 'output-order.ndjson'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.ok(order.length > 0);
  assert.equal(order.at(-1).end, readFileSync(join(dir, 'output.ansi')).length);
  assert.ok(order.every((r, i) => Number.isInteger(r.epoch) && r.rows > 0 && r.cols > 0 && (!i || r.end > order[i-1].end)));
});
test('any user text disarms the one-shot exit request; manual exit still works', { skip: process.platform !== 'win32', timeout: 30000 }, async()=>{
  const dir=mkdtempSync(join(tmpdir(),'supervisor-pty-input-')), nonce=randomUUID();
  writeFileSync(join(dir,'fixture.mjs'),`process.stdin.setRawMode(true);let s='';process.stdin.on('data',b=>{s+=b;console.log('INPUT_RECEIVED');if(s.includes('/exit\\r'))process.exit(0)});console.log('READY');`);
  writeFileSync(join(dir,'launch.json'),JSON.stringify({executable:process.execPath,args:[join(dir,'fixture.mjs')],cwd:dir,control:DEFAULT_CONTROL,nonce}));
  const child=spawn(executable,[join(dir,'launch.json')],{stdio:['pipe','pipe','pipe'],windowsHide:true});
  child.stdout.resume();child.stderr.resume(); const closed=new Promise(r=>child.once('close',r));
  const read=()=>{try{return JSON.parse(readFileSync(join(dir,'status.json')));}catch{return null;}};
  await until(()=>read()); child.stdin.write('user-draft'); const status=await until(()=>{const s=read();return s?.input_epoch>0?s:null;});
  await until(() => {
    try { return readFileSync(join(dir, 'output-order.ndjson'), 'utf8').trim().split('\n').map(JSON.parse).some(r => r.epoch === status.input_epoch); }
    catch { return false; }
  });
  writeFileSync(join(dir,'exit-request.json'),JSON.stringify({id:randomUUID(),nonce,pid:status.pid,type:'normal-exit',expect_input_epoch:status.input_epoch,expires_at:Date.now()+1000}));
  await until(()=>existsSync(join(dir,'exit-receipt.json')));assert.equal(JSON.parse(readFileSync(join(dir,'exit-receipt.json'))).accepted,false);
  const alive = await until(() => read());
  assert.equal(alive.alive,true);child.stdin.write('/exit\r');
  // Bounded: this wait stood forever in 2 of 20 runs (10-19, KB B24); a timeout now fails instead of hanging.
  assert.equal(await Promise.race([closed,sleep(10000).then(()=>'close timeout')]),0);
  child.kill();
});
