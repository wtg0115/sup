import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync} from 'node:fs';import {tmpdir} from 'node:os';import {join} from 'node:path';
import {prepareProvider} from './providers.mjs';import {procedure} from './checkpoint.mjs';
async function prepare(project,guide){return prepareProvider({adapter:'codex-signals',executable:process.execPath},{project,childDir:join(project,'run'),prompt:'mock prompt',guide,
  openRpc:()=>({initialize:async()=>{throw Error('no RPC in test');},close:async()=>{}})});}
test('first Codex gets the same start procedure through one TOML string argument without model selection',async()=>{
  const project=mkdtempSync(join(tmpdir(),'startup-guide-')),p=await prepare(project,{warn:{short:92,long:96},sup_excluded:true});
  const i=p.args.indexOf('-c');assert.ok(i>=0,p.args.join(' '));const arg=p.args[i+1];
  assert.ok(arg.startsWith('developer_instructions='));const text=JSON.parse(arg.slice(arg.indexOf('=')+1));
  assert.equal(text,procedure({resume:false,warning:false,excluded:true}));assert.equal(p.args.at(-1),'mock prompt');
  assert.equal(p.startup.method,'developer-config');assert.ok(!p.args.some(a=>/^(--model|-m)$|reasoning_effort/.test(a)));await p.close();
});
test('Codex resume procedure uses the same unchanged text and does not promise unavailable warnings',async()=>{
  const project=mkdtempSync(join(tmpdir(),'startup-resume-'));mkdirSync(join(project,'.sup'));writeFileSync(join(project,'.sup','plan.json'),JSON.stringify({steps:[{id:'s1',task:'task',done:false}]}));
  const p=await prepare(project,{warn:{long:96},sup_excluded:false});const arg=p.args[p.args.indexOf('-c')+1];
  assert.equal(JSON.parse(arg.slice(arg.indexOf('=')+1)),procedure({resume:true,warning:false,excluded:false}));await p.close();
});
