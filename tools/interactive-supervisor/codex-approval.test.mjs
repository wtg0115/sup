import test from 'node:test';import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync} from 'node:fs';import {join} from 'node:path';import {fileURLToPath} from 'node:url';
import {prepareProvider,codexHookArgs} from './providers.mjs';import {Screen,readDialog} from './screen-model.mjs';
import {markers} from './cli-markers.mjs';
const root=()=>mkdtempSync(fileURLToPath(new URL('./runtime/reviewer-test-',import.meta.url)));
async function provider(autoReview){const project=root();return prepareProvider({adapter:'codex-signals',executable:process.execPath},{project,childDir:join(project,'child'),autoReview,guide:{warn:{long:96}},inspectApproval:()=>false,openRpc:()=>({initialize:async()=>{throw Error('mock');},close:async()=>{}})});}
test('Codex default launch overrides inherited top and app default automatic reviewers to user',async()=>{
 const p=await provider(false);try{assert.ok(p.args.includes('approvals_reviewer="user"'));assert.ok(p.args.includes('apps._default.approvals_reviewer="user"'));assert.equal(p.approval.reviewer,'user');assert.equal(p.approval.source,'supervisor-default');}finally{await p.close();}
});
test('AutoReview opts in explicitly and never passes either reviewer user override',async()=>{
 const p=await provider(true);try{assert.ok(p.args.includes('approvals_reviewer="auto_review"'));assert.ok(p.args.includes('apps._default.approvals_reviewer="auto_review"'));assert.ok(!p.args.some(a=>/approvals_reviewer="user"/.test(a)));assert.equal(p.approval.source,'-AutoReview');}finally{await p.close();}
});
test('reviewer options leave the fixed hook definitions byte identical',async()=>{
 const a=await provider(false),b=await provider(true);try{const hooks=p=>p.args.filter(a=>/^hooks\./.test(a));assert.deepEqual(hooks(a),hooks(b));assert.deepEqual(hooks(a),codexHookArgs().filter(a=>/^hooks\./.test(a)));}finally{await a.close();await b.close();}
});
const modal=()=>{const s=new Screen({rows:30,cols:103});s.feed(['Hooks need review','2 hooks are new or changed.','Hooks can run outside the sandbox after you trust them.','','› 1. Review hooks','2. Trust all and continue',"3. Continue without trusting (hooks won't run)"].join('\r\n'));return s;};
test('the captured hook review modal is a holding dialog and ordinary mentions are not',()=>{
 const d=readDialog(modal());assert.equal(d?.kind,'hook-review');assert.equal(d.hold,true);const s=new Screen();s.feed('Hooks need review is a title in the manual');assert.equal(readDialog(s),null);assert.ok(markers('codex').some(m=>m.text==='approvals_reviewer'));assert.equal(markers('codex').find(m=>m.text==='1. Review hooks').needle,null);
});
test('hook review warning needs a seen review prompt and zero calls in this generation',async()=>{
 const {hookStatusText}=await import('./codex-approval.mjs');const unknown={PostToolUse:false,PermissionRequest:false};
 assert.equal(hookStatusText(unknown,true),'Codex 훅 미신뢰 · /hooks에서 신뢰 필요');assert.doesNotMatch(hookStatusText(unknown,false),/미신뢰/);
 for(const key of ['PostToolUse','PermissionRequest'])assert.doesNotMatch(hookStatusText({...unknown,[key]:true},true),/미신뢰/);
});

test('Claude AutoReview selects the session auto mode and default manual without persisting permissions',async()=>{
 for(const autoReview of [false,true]){const project=root(),p=await prepareProvider({adapter:'claude-signals',executable:process.execPath},{project,childDir:join(project,'child'),autoReview});try{const index=p.args.indexOf('--permission-mode');assert.ok(index>=0);assert.equal(p.args[index+1],autoReview?'auto':'manual');assert.equal(p.approval.reviewer,autoReview?'auto':'manual');const settings=JSON.parse(readFileSync(join(p.run,'settings.json'),'utf8'));assert.equal(settings.permissions,undefined);}finally{await p.close();}}
});