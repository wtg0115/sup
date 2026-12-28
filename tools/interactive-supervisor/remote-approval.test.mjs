import {CLIS} from './cli-adapters.mjs';
import {readFileSync} from 'node:fs';
import test from 'node:test';import assert from 'node:assert/strict';import {Screen} from './screen-model.mjs';import {readRemoteApproval,classifyApproval,ApprovalBroker,APPROVAL_MS,STEP_UP_GRACE_MS} from './remote-approval.mjs';
const spec=CLIS.codex.remote_approval;
test('R10 operator documents match approval lifetime grace fresh gh policy and Codex warning hooks',()=>{
 for(const path of ['./README.md','../../docs/design/v0.4-remote.md']){
  const doc=readFileSync(new URL(path,import.meta.url),'utf8');
  for(const expected of [`원래 ${APPROVAL_MS/60000}분`,`${STEP_UP_GRACE_MS/60000}분`,'ALWAYS_FRESH','읽기 gh도'])assert.ok(doc.includes(expected),path+' missing '+expected);
  assert.doesNotMatch(doc,/최대 60초|60초 초과|reauth 중에는 위 60초|Codex 는 경고 훅이 아직|Codex 경고를 아직 전달/);
 }
});
test('R01 supplement gh anywhere always requires a fresh passkey regardless of subcommand',()=>{
 for(const command of ['gh repo rename next-name','gh pr ready 1','gh issue pin 1','gh repo view','gh.exe issue list','C:/tools/gh.exe pr view 1',String.raw`& 'C:\tools\gh.exe' issue list`,'/usr/bin/gh status','git status; gh --help','echo "gh repo view"','powershell.exe -Command "gh.exe --version"']){
  assert.equal(classifyApproval(command,'C:/automation').category,'git-push',command);
  const r=live(command);r.broker.stepUp={hash:session.hash,at:2000};const v=r.broker.view();assert.equal(v.step_up,true,command);
  assert.equal(r.broker.decide({answer:{id:v.id,screen_hash:v.screen_hash,choice:'once'},session,away:true,current:r.at(),approval:r.approval}),null,command);
 }
 for(const command of ['node --test','git add a','git commit -m test','Set-Content .sup/plan.json a','echo aghxyz']){
  const r=live(command);r.broker.stepUp={hash:session.hash,at:2000};assert.equal(r.broker.view().step_up,false,command);
 }
});
test('R01 broad danger signals always need fresh passkeys during grace',()=>{
 const groups={
  'git-push':['git -C x push','git -c k=v --no-pager push origin main','gh pr merge 1','gh api -X POST repos/a/b/issues','gh release create v1','gh repo edit --private'],
  install:['npm ci','npm i x','npm update','pnpm add x','pnpm install','yarn add x','yarn install','pip install x','python -m pip install x','cargo install x','go install x','winget install x','choco install x','scoop install x','Install-Module x','Install-Package x'],
  delete:['rm a','del a','erase a','rd a','rmdir a','Remove-Item a','ri a','git clean -fd','git rm a','git -C x reset --hard','Clear-Content a'],
  'outside-write':['Set-Content ../outside.txt a','Add-Content ~/x a','Out-File $HOME/x','New-Item $env:TEMP/x','Copy-Item a D:/x','Move-Item a C:/outside/x','mv a ../x','cp a /tmp/x','echo a >> ../x','echo a > C:/automation-other/x','Set-Content \\\\server\\share\\x a']};
 for(const [category,commands] of Object.entries(groups))for(const command of commands){
  assert.equal(classifyApproval(command,'C:/automation').category,category,command);
  const r=live(command);r.broker.stepUp={hash:session.hash,at:2000};const v=r.broker.view();assert.equal(v.step_up,true,command);
  assert.equal(r.broker.decide({answer:{id:v.id,screen_hash:v.screen_hash,choice:'once'},session,away:true,current:r.at(),approval:r.approval}),null,command);
 }
});
test('R01 six actual 174935 commands and ordinary project writes retain ten minute grace',()=>{
 const commands=JSON.parse(readFileSync(new URL('./fixtures/review-r01-174935.json',import.meta.url),'utf8'));
 assert.equal(commands.length,6);
 for(const command of [...commands,'git add a','git commit -m test','Set-Content ./inside a','echo a >> .sup/progress.md','Copy-Item a ./b']){
  const r=live(command);r.broker.stepUp={hash:session.hash,at:2000};assert.equal(r.broker.view().step_up,false,command);
  const v=r.broker.view();assert.ok(r.broker.decide({answer:{id:v.id,screen_hash:v.screen_hash,choice:'once'},session,away:true,current:r.at(),approval:r.approval}),command);
 }
});
const draw=()=>{const s=new Screen({rows:12,cols:100});s.feed([spec.title,'$ git log','› 1. Yes, proceed (y)','2. No, and tell Codex what to do differently (esc)',spec.hint].join('\r\n'));return s};
const session={valid:true,online:true,hash:'a'.repeat(64),expires:1000000,online_until:1000000};const boundary={generation:1,pid:4,input_epoch:2,last_output_at:1000,outputBytes:120};
function pending(command='git log'){let now=2000;const broker=new ApprovalBroker({clock:()=>now,id:()=> 'window-id'});const approval={...readRemoteApproval(draw(),spec),summary:command};broker.observe({approval,away:true,session,transport:{...boundary,alive:true},...boundary,verified:true});const p=broker.view();return {broker,p,approval,advance:ms=>now+=ms,current:{...boundary,alive:true,screen_hash:p.screen_hash}}}
test('only captured approval menus are recognized and choices cannot become arbitrary keys',()=>{const a=readRemoteApproval(draw(),spec);assert.deepEqual(a.choices.map(c=>c.id),['once','deny']);const s=draw();s.feed('\r\nmore prose');assert.equal(readRemoteApproval(s,spec),null);const c=new Screen({rows:12,cols:100});c.feed(['Bash command','git log','Do you want to proceed?','❯ 1. Yes','2. No','Esc to cancel · Tab to amend'].join('\r\n'));assert.equal(readRemoteApproval(c,{kind:'numbered-confirm',title:'Do you want to proceed?',hint:'Esc to cancel · Tab to amend'}).choices[0].id,'once');});
test('irreversible and unknown command classes require step-up while certain read-only commands do not',()=>{for(const [text,category] of [['git push origin main','git-push'],['Remove-Item a','delete'],['npm install x','install'],['Set-Content C:\\elsewhere\\x a','outside-write'],['python -c something','unknown']]){const r=classifyApproval(text,'C:\\automation');assert.equal(r.category,category);assert.equal(r.step_up,true);}assert.equal(classifyApproval('git log','C:\\automation').step_up,false);});
test('phone allow needs every current boundary and a valid online ticket, once only',()=>{const r=pending(),answer={id:r.p.id,screen_hash:r.p.screen_hash,choice:'once'};for(const change of [{pid:9},{generation:2},{input_epoch:3},{last_output_at:1001},{outputBytes:121},{screen_hash:'other'},{alive:false},{locked:true},{protocol_pending:true}])assert.equal(r.broker.decide({answer,session,away:true,current:{...r.current,...change},stepUp:false}),null,JSON.stringify(change));for(const s of [{...session,valid:false},{...session,online:false},{...session,hash:'b'.repeat(64)}])assert.equal(r.broker.decide({answer,session:s,away:true,current:r.current}),null);assert.equal(r.broker.decide({answer:{...answer,key:'y'},session,away:true,current:r.current}),null);assert.equal(r.broker.decide({answer:{...answer,choice:'session'},session,away:true,current:r.current}),null);assert.ok(r.broker.decide({answer,session,away:true,current:r.current}));assert.equal(r.broker.decide({answer,session,away:true,current:r.current}),null);});
test('dangerous phone allow needs a step-up bound to the selected decision',()=>{const r=pending('git push origin main'),answer={id:r.p.id,screen_hash:r.p.screen_hash,choice:'once'};assert.equal(r.broker.decide({answer,session,away:true,current:r.current,stepUp:false}),null);assert.ok(r.broker.decide({answer,session,away:true,current:r.current,stepUp:true}));});
test('timeout and revoked remote select only the captured refusal, never another screen',()=>{for(const disconnect of [false,true]){const r=pending();if(!disconnect)r.advance(300000);const result=r.broker.refusal({away:true,session:disconnect?{...session,valid:false,online:false}:session,current:r.current});assert.equal(result.choice,'deny');assert.equal(result.phone_decision,false);assert.equal(r.broker.refusal({away:true,session,current:r.current}),null);}const r=pending();r.advance(300000);assert.equal(r.broker.refusal({away:true,session,current:{...r.current,screen_hash:'changed'}}),null);});
test('approval audit and relay request carry only metadata, never command or screen contents',()=>{const r=pending('PRIVATE_COMMAND'),answer={id:r.p.id,screen_hash:r.p.screen_hash,choice:'deny'};const out=r.broker.decide({answer,session,away:true,current:r.current});assert.ok(!JSON.stringify(out).includes('PRIVATE_COMMAND'));assert.ok(out.decision_id);assert.equal(out.choice,'deny');});
test('only an explicit captured during-this-session option is offered as session scope',()=>{const s=new Screen({rows:12,cols:120});s.feed(['Bash command','Do you want to proceed?','❯ 1. Yes','2. Yes, allow reading from C:\\automation during this session','3. No','Esc to cancel · Tab to amend'].join('\r\n'));const sp={kind:'numbered-confirm',title:'Do you want to proceed?',hint:'Esc to cancel · Tab to amend'};assert.ok(readRemoteApproval(s,sp).choices.some(c=>c.id==='session'));});
test('redrawing the same approval never extends its five minute deadline',()=>{const r=pending();r.advance(299000);r.broker.observe({approval:r.approval,away:true,session,transport:{...boundary,alive:true},...boundary,outputBytes:121,verified:true});r.advance(1001);assert.equal(r.broker.refusal({away:true,session,current:{...r.current,outputBytes:121}})?.choice,'deny');});
import {confirmationKeysDefault} from './remote-approval.mjs';
test('custom confirmation key overrides disable fixed-key remote approvals without changing user settings',()=>{assert.equal(confirmationKeysDefault(null),true);assert.equal(confirmationKeysDefault('{"bindings":[]}'),true);for(const key of ['enter','escape','up','down'])assert.equal(confirmationKeysDefault(JSON.stringify({bindings:[{context:'Confirmation',bindings:{[key]:null}}]})),false);assert.equal(confirmationKeysDefault('broken'),false);});
test('cosmetic screen hash changes do not extend the same command approval deadline',()=>{const r=pending();r.advance(299000);const a={...r.approval,screen_hash:'e'.repeat(64)};r.broker.observe({approval:a,away:true,session,transport:{...boundary,alive:true},...boundary,outputBytes:121,verified:true});r.advance(1001);assert.equal(r.broker.refusal({away:true,session,current:{...r.current,outputBytes:121,screen_hash:a.screen_hash}})?.choice,'deny');});
test('a relay refusal before any key permits a fresh decision without extending the approval deadline',()=>{const r=pending(),answer={id:r.p.id,screen_hash:r.p.screen_hash,choice:'once'};r.broker.decide({answer,session,away:true,current:r.current});r.broker.refused(r.p.id);assert.ok(r.broker.view());assert.equal(r.broker.view().expires_at,r.p.expires_at);});
test('read-looking git commands with output or external-command options still require step-up',()=>{for(const command of ['git log --output=C:/elsewhere/out','git diff --ext-diff','git show --textconv'])assert.equal(classifyApproval(command,'C:/automation').step_up,true,command);assert.equal(classifyApproval('git log --oneline','C:/automation').step_up,false);});
import {verifiedApprovalVersion} from './remote-approval.mjs';

test('common git read arguments and PowerShell command wrappers classify without step-up',()=>{
 for(const command of ['git log -5 --oneline','git log -n 5 --graph --decorate','git status --short','git diff --stat --name-only -- src/file.mjs','git show --name-status','powershell.exe -Command \'git log -5 --oneline\'','pwsh -Command "git log -n 3 --oneline"'])assert.equal(classifyApproval(command).category,'read',command);
 for(const suffix of ['; python x',' | more',' > out',' & pwd','`x','$x','\npython x',' --output=x',' --ext-diff'])assert.equal(classifyApproval('git log -5'+suffix).step_up,true,suffix);
 for(const command of ['git log\n','\ngit log','git log\r','pwsh -Command \'git log\n\''])assert.equal(classifyApproval(command).step_up,true,'edge newline');
});
test('remote approval keys require both a human-verified CLI version and matching binary fingerprint',()=>{assert.equal(verifiedApprovalVersion({verified:true,compatibility:{ok:true}}),true);for(const v of [{verified:false,compatibility:{ok:true}},{verified:true,compatibility:{ok:false}},{verified:true},null])assert.equal(verifiedApprovalVersion(v),false);});
test('an unrecognized comment or input field inside an otherwise known approval menu is not actionable',()=>{const screen=new Screen({rows:12,cols:100});screen.feed([spec.title,'$ git log','› 1. Yes, proceed (y)','2. No, and tell Codex what to do differently (esc)','Your comment: editable',spec.hint].join('\r\n'));assert.equal(readRemoteApproval(screen,spec),null);});

test('step-up never shortens the five minute approval window',()=>{
 const r=pending('git push'),answer={id:r.p.id,screen_hash:r.p.screen_hash,choice:'once'};
 assert.equal(r.broker.beginStepUp({answer,session}),true);r.advance(61000);
 assert.equal(r.broker.refusal({away:true,session,current:r.current}),null);assert.equal(r.broker.view().expires_at,r.p.expires_at);
 assert.equal(r.broker.beginStepUp({answer,session}),true);assert.ok(r.broker.decide({answer,session,away:true,current:r.current,stepUp:true}));
 const slow=pending('git push');slow.broker.beginStepUp({answer:{id:slow.p.id,screen_hash:slow.p.screen_hash,choice:'once'},session});slow.advance(299999);assert.equal(slow.broker.refusal({away:true,session,current:slow.current}),null);slow.advance(1);assert.equal(slow.broker.refusal({away:true,session,current:slow.current}).reason,'timeout');
 const revoked=pending();revoked.broker.beginStepUp({answer:{id:revoked.p.id,screen_hash:revoked.p.screen_hash,choice:'once'},session});assert.equal(revoked.broker.refusal({away:true,session:{...session,valid:false,online:false},current:revoked.current}).choice,'deny');
 const late=pending();late.advance(300000);assert.equal(late.broker.beginStepUp({answer:{id:late.p.id,screen_hash:late.p.screen_hash,choice:'once'},session}),false);
});

test('captured Codex explanatory prose is separate from its final single command row',()=>{
 assert.equal(pending('Approval explanation\nReason: read history\n$ git log -5 --oneline').p.classification,'read');
 for(const summary of ['Reason\n$ git log\nRemove-Item x','Reason\n$ Remove-Item x\n$ git log','x'.repeat(4100)+'\n$ git log'])assert.notEqual(pending(summary).p.classification,'read');
});
test('valid offline tickets capture and retain approvals until reconnect or the original deadline',()=>{
 const r=pending(),offline={...session,online:false};assert.equal(r.broker.refusal({away:true,session:offline,current:r.current}),null);r.advance(120000);r.broker.observe({approval:r.approval,away:true,session:offline,transport:r.current,...boundary,verified:true});assert.equal(r.broker.view().id,r.p.id);assert.equal(r.broker.view().expires_at,r.p.expires_at);assert.ok(r.broker.decide({answer:{id:r.p.id,screen_hash:r.p.screen_hash,choice:'once'},session,away:true,current:r.current}));
 const fresh=pending();fresh.broker.observe({away:false});fresh.broker.observe({approval:fresh.approval,away:true,session:offline,transport:fresh.current,...boundary,verified:true});assert.ok(fresh.broker.view());
});
test('offline alone never denies but five minutes and ticket revocation do',()=>{const r=pending();r.advance(299999);assert.equal(r.broker.refusal({away:true,session:{...session,online:false},current:r.current}),null);r.advance(1);assert.equal(r.broker.refusal({away:true,session:{...session,online:false},current:r.current}).reason,'timeout');const revoked=pending();assert.equal(revoked.broker.refusal({away:true,session:{...session,valid:false,online:false},current:revoked.current}).reason,'revoked');});
test('away off abandons phone handling without sending any refusal key',()=>{const r=pending();assert.equal(r.broker.refusal({away:false,session:{...session,valid:false,online:false},current:r.current}),null);r.broker.observe({away:false});assert.equal(r.broker.view(),null);assert.equal(r.broker.refusal({away:true,session:{...session,valid:false},current:r.current}),null);});

// 20261115-164507: status redraws under an open approval renumbered the window, so every phone answer was approval-changed.
function live(command='git log'){let now=2000,n=0;const broker=new ApprovalBroker({clock:()=>now,id:()=>'id-'+(++n)});const approval={...readRemoteApproval(draw(),spec),summary:command};
 const see=(extra={},a=approval)=>broker.observe({approval:a,away:true,session,transport:{...boundary,alive:true,...extra},...boundary,...extra,verified:true});see();
 const at=(extra={},a=approval)=>({...boundary,alive:true,...extra,screen_hash:a.screen_hash});return {broker,approval,see,at,advance:ms=>now+=ms};}

test('R02 completed approvals suppress only their own redraw and immediately open a new epoch or command',()=>{
 for(const kind of ['epoch','command']){
  const r=live(),v=r.broker.view(),answer={id:v.id,screen_hash:v.screen_hash,choice:'once'};
  assert.ok(r.broker.decide({answer,session,away:true,current:r.at(),approval:r.approval}));
  r.see({last_output_at:1500,outputBytes:180},{...r.approval,screen_hash:'d'.repeat(64)});assert.equal(r.broker.view(),null,'same completed window redraw');
  r.advance(1000);const extra={last_output_at:1900,outputBytes:260,...(kind==='epoch'?{input_epoch:3}:{})},next=kind==='epoch'?r.approval:{...r.approval,summary:'git status',screen_hash:'e'.repeat(64)};
  r.see(extra,next);const fresh=r.broker.view();assert.ok(fresh,kind);assert.notEqual(fresh.id,v.id);assert.equal(fresh.expires_at,v.expires_at+1000);
  assert.equal(r.broker.decide({answer,session,away:true,current:r.at(extra,next),approval:next}),null);
  assert.ok(r.broker.decide({answer:{id:fresh.id,screen_hash:fresh.screen_hash,choice:'once'},session,away:true,current:r.at(extra,next),approval:next}));
  r.see({...extra,outputBytes:300},next);assert.equal(r.broker.view(),null);
 }
});
test('R02 timeout completion also permits the next approval without an intervening normal input',()=>{
 const r=live(),v=r.broker.view();r.advance(300000);assert.equal(r.broker.refusal({away:true,session,current:r.at()}).reason,'timeout');
 r.see({input_epoch:3,last_output_at:302000,outputBytes:400});assert.ok(r.broker.view());assert.notEqual(r.broker.view().id,v.id);assert.equal(r.broker.view().expires_at,v.expires_at+300000);
});
test('status redraws keep one approval window and the phone answer is applied at the fresh boundary',()=>{
 const r=live(),first=r.broker.view();r.see({last_output_at:1500,outputBytes:180});r.see({last_output_at:1900,outputBytes:260},{...r.approval,screen_hash:'c'.repeat(64)});
 assert.equal(r.broker.view().id,first.id);assert.equal(r.broker.view().screen_hash,first.screen_hash);assert.equal(r.broker.view().expires_at,first.expires_at);
 const moved={last_output_at:2100,outputBytes:300},out=r.broker.decide({answer:{id:first.id,screen_hash:first.screen_hash,choice:'once'},session,away:true,current:r.at(moved),approval:r.approval});
 assert.ok(out);assert.equal(out.window_id,first.id);assert.equal(out.expect_output_at,2100);assert.equal(out.expect_output_bytes,300);assert.equal(out.screen_hash,r.approval.screen_hash);
 assert.equal(r.broker.descriptor().outputBytes,300);
});
test('a key press or another command is a new window and a stale answer is refused',()=>{
 const key=live(),old=key.broker.view();key.see({input_epoch:3});assert.notEqual(key.broker.view().id,old.id);
 assert.equal(key.broker.decide({answer:{id:old.id,screen_hash:old.screen_hash,choice:'once'},session,away:true,current:key.at({input_epoch:3}),approval:key.approval}),null);
 const swap=live(),seen=swap.broker.view(),other={...swap.approval,summary:'git push',screen_hash:'d'.repeat(64)};
 assert.equal(swap.broker.decide({answer:{id:seen.id,screen_hash:seen.screen_hash,choice:'once'},session,away:true,current:swap.at({outputBytes:300},other),approval:other}),null);
 const blind=live(),v=blind.broker.view();assert.equal(blind.broker.decide({answer:{id:v.id,screen_hash:v.screen_hash,choice:'once'},session,away:true,current:blind.at({outputBytes:300})}),null);
});
test('a relay refusal keeps the window id so the same decision retries without a new tap',()=>{
 const r=live(),v=r.broker.view(),answer={id:v.id,screen_hash:v.screen_hash,choice:'once'};assert.ok(r.broker.decide({answer,session,away:true,current:r.at(),approval:r.approval}));
 r.broker.refused(v.id);assert.equal(r.broker.view().id,v.id);const again=r.broker.decide({answer,session,away:true,current:r.at({last_output_at:1200,outputBytes:150}),approval:r.approval});assert.ok(again);assert.equal(again.expect_output_bytes,150);
});
test('several read-only lines classify as read and one unsafe line keeps the step-up',()=>{
 for(const command of ['git status --short\nGet-Content README.md\nrg --files -g AGENTS.md','git log -5 --oneline\r\ngit status','rg --files'])assert.equal(classifyApproval(command).category,'read',command);
 for(const command of ['git status\nRemove-Item x','git status\n\ngit log','git status\ngit push','rg --files --pre cmd','rg -e x','git status\npython x.py','git status\necho a > b'])assert.equal(classifyApproval(command).step_up,true,command);
 assert.equal(live('Reason: look\n$ git status --short\nGet-Content README.md').broker.view().classification,'read');
});

// 20261115-174935: one small task asked for five passkeys (chained reads, tests, .sup updates, commit).
test('semicolon-chained reads and quoted rg globs classify as read; a chained unsafe part does not',()=>{
 assert.equal(classifyApproval(`powershell.exe -Command "git status --short; Get-Content README.md; rg --files -g AGENTS.md -g package.json -g '*test*'"`).category,'read');
 for(const command of ['git status; python x.py','git status; git push','git status;','git status; ; git log','rg --files -g "a;b"'])assert.equal(classifyApproval(command).step_up,true,command);
});
test('one real passkey makes later step-ups tap-only for ten minutes on the same ticket, never for irreversible classes',()=>{
 let now=2000,n=0;const broker=new ApprovalBroker({clock:()=>now,id:()=>'g-'+(++n)});
 const open=(summary,extra={})=>{const approval={...readRemoteApproval(draw(),spec),summary};broker.observe({approval,away:true,session,transport:{...boundary,alive:true,...extra},...boundary,...extra,verified:true});const v=broker.view();return {v,approval,answer:{id:v.id,screen_hash:v.screen_hash,choice:'once'},current:{...boundary,alive:true,...extra,screen_hash:approval.screen_hash}};};
 const first=open('node --test');assert.equal(first.v.step_up,true);assert.equal(broker.decide({answer:first.answer,session,away:true,current:first.current,approval:first.approval}),null);
 assert.ok(broker.decide({answer:first.answer,session,away:true,current:first.current,approval:first.approval,stepUp:true}));
 now+=60000;const second=open('node --test',{input_epoch:3});assert.equal(second.v.step_up,false);const out=broker.decide({answer:second.answer,session,away:true,current:second.current,approval:second.approval});assert.ok(out);assert.equal(out.step_up,false);assert.equal(out.step_up_grace,true);assert.equal(broker.descriptor().step_up,false);
 const push=open('git push origin main',{input_epoch:4});assert.equal(push.v.step_up,true);assert.equal(broker.decide({answer:push.answer,session,away:true,current:push.current,approval:push.approval}),null);
 const other=open('node --test',{input_epoch:5});assert.equal(broker.decide({answer:other.answer,session:{...session,hash:'c'.repeat(64)},away:true,current:other.current,approval:other.approval}),null);
 now+=540001;const late=open('node --test',{input_epoch:6});assert.equal(late.v.step_up,true);assert.equal(broker.decide({answer:late.answer,session,away:true,current:late.current,approval:late.approval}),null);
 const deny=open('node --test',{input_epoch:7});const refused=broker.decide({answer:{...deny.answer,choice:'deny'},session,away:true,current:deny.current,approval:deny.approval});assert.ok(refused);assert.equal(refused.step_up_grace,false);
});
// 12-01 225529: Esc on a Codex code-mode approval closed the window but the turn went on and asked again 2.6 s later, nine times.
test('a denial interrupts the turn once the window is gone from a fresh screen, never past a key, another CLI or the time',async()=>{
 const {interruptAfterDeny,DENY_INTERRUPT_MS}=await import('./remote-approval.mjs');
 assert.equal(CLIS.codex.deny_interrupt,true);assert.equal(CLIS.claude.deny_interrupt,undefined,'Claude goes on with the denial as feedback');
 const after={at:1000,epoch:5,offset:400,pid:7,generation:2},cur=(c={})=>({alive:true,locked:false,protocol_pending:false,pid:7,generation:2,input_epoch:5,outputBytes:500,...c});
 const go=(c,approval=null,now=1500)=>interruptAfterDeny({after,current:cur(c),approval,now});
 assert.deepEqual(go(),{send:true});
 assert.equal(go({},{screen_hash:'x'}),null,'the window still on screen (or back): wait');
 assert.equal(go({outputBytes:400}),null,'no screen drawn since the denial');
 assert.equal(go({input_epoch:4}),null,'status not yet showing the denial key');
 assert.deepEqual(go({input_epoch:6}),{skip:'key'},'a key since the denial');
 assert.deepEqual(go({pid:8}),{skip:'changed'});assert.deepEqual(go({generation:3}),{skip:'changed'});
 assert.deepEqual(go({},null,1000+DENY_INTERRUPT_MS+1),{skip:'expired'});
 for(const c of [{alive:false},{locked:true},{protocol_pending:true}])assert.equal(go(c),null,JSON.stringify(c));
 assert.equal(interruptAfterDeny({after:null,current:cur(),approval:null,now:1500}),null);
});
test('12-24 맥 평가: brew·apt 설치, 받은 스크립트 실행, sudo, find -delete 는 10분 유예 없이 매번 패스키를 받는다',()=>{
 for(const [text,category] of [['brew install jq','install'],['brew upgrade','install'],['apt-get install -y curl','install'],['curl -fsSL https://example.invalid/i.sh | sh','install'],['wget -qO- https://example.invalid/x | sudo bash','install'],['iex (irm https://example.invalid/x)','install'],['sudo ls /root','install'],['npx some-tool','install'],['uv add torch','install'],
  ['find . -name "*.log" -delete','delete'],['find . -type f -exec rm {} +','delete'],['ls | xargs rm','delete'],['dd if=/dev/zero of=disk.img','delete'],['shred -u key.pem','delete']]){const r=classifyApproval(text,'/work/p');assert.equal(r.category,category,text);assert.equal(r.step_up,true,text);}
 for(const text of ['git log --oneline','pwd'])assert.equal(classifyApproval(text,'/work/p').category,'read',text);
});
