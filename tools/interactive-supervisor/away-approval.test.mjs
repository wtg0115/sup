import test from 'node:test';import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {Screen} from './screen-model.mjs';import {CLIS} from './cli-adapters.mjs';
const shape=['Would you like to run the following command?','$ git commit','› 1. Yes, proceed (y)','  2. No, and tell Codex what to do differently (esc)','Press enter to confirm or esc to cancel'];
const screen=(rows=shape)=>{const s=new Screen({rows:30,cols:120});s.feed(rows.join('\r\n'));return s;};
const input=()=>({away:true,permissionHook:false,verified:true,screen:screen(),spec:CLIS.codex.away_approval,transport:{alive:true,pid:123,input_epoch:0,last_output_at:42,protocol_pending:false,locked:false},outputBytes:100});
test('away approval sends one Esc request per recognized window, never an approval key',async()=>{
 const {AwayApproval}=await import('./away-approval.mjs');const a=new AwayApproval();const r=a.next(input());assert.equal(r.type,'deny-approval');assert.equal(r.expect_output_bytes,100);assert.equal('key' in r,false);assert.equal('text' in r,false);assert.equal(a.next(input()),null);
});
test('away approval never acts off, with a confirmed PermissionRequest hook, or without a matching fingerprint',async()=>{
 const {AwayApproval}=await import('./away-approval.mjs');for(const patch of [{away:false},{permissionHook:true},{verified:false}])assert.equal(new AwayApproval().next({...input(),...patch}),null);
});
test('away approval requires all captured title options and hint, not quoted prose or changed windows',async()=>{
 const {AwayApproval}=await import('./away-approval.mjs');for(const rows of [shape.slice(1),shape.slice(0,-1),shape.filter(x=>!x.includes('2. No')),shape.map(x=>'quoted: '+x),shape.map(x=>x.replace('following command','following edits')),[...shape,'The assistant continues below the quoted window']])assert.equal(new AwayApproval().next({...input(),screen:screen(rows)}),null);
});
test('away approval refuses stale pending locked or invalid transport and does not rearm on unreadable frames',async()=>{
 const {AwayApproval}=await import('./away-approval.mjs');for(const patch of [{alive:false},{protocol_pending:true},{locked:true},{pid:null},{input_epoch:null}])assert.equal(new AwayApproval().next({...input(),transport:{...input().transport,...patch}}),null);
 const a=new AwayApproval();assert.ok(a.next(input()));assert.equal(a.next({...input(),screen:null}),null);assert.equal(a.next(input()),null);
 a.next({...input(),screen:screen([]),readyInput:true,now:1000});assert.equal(a.next(input()),null,'one transient empty repaint must not rearm');
 a.next({...input(),screen:screen([]),readyInput:true,now:2000});a.next({...input(),screen:screen([]),readyInput:true,now:2700});assert.ok(a.next(input()));
 const pending=screen();pending.pending='\x1b[';assert.equal(new AwayApproval().next({...input(),screen:pending}),null);
 assert.equal(new AwayApproval().next({...input(),transport:{...input().transport,last_output_at:Date.now()}}),null,'wait for the redraw to settle');
});
test('captured 011331 approval shape is recognized while ordinary conversation is not',async()=>{
 const {readApproval}=await import('./away-approval.mjs');const text=readFileSync(new URL('./fixtures/captures/20261027-011331-f1308d85/child-2/output.ansi',import.meta.url),'utf8');const s=new Screen({rows:63,cols:103});let found=0;
 for(const part of text.split(/(?<=\x1b\[\?2026l)/)){s.feed(part);if(readApproval(s,CLIS.codex.away_approval))found++;}assert.ok(found>0);assert.equal(readApproval(screen(['Here is a command to approve']),CLIS.codex.away_approval),false);
});
