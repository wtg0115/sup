import {randomUUID} from 'node:crypto';import {win32} from 'node:path';import {contentDigest,remoteOnline,remoteValid} from './remote-control.mjs';
export const APPROVAL_MS=300000;
// 12-14 (12-01 225529): in Codex code mode an approval's Esc closes the window but the turn goes on and asks again ~2.6 s later.
// A CLI whose profile sets deny_interrupt gets one more Esc right after a denial, once the window is gone from a screen drawn
// since, to interrupt the turn — what the person did by hand at the PC. Same window as the relay's (PtyConsole DenyInterruptMs).
export const DENY_INTERRUPT_MS=3000;
// after: {at, epoch, offset, pid, generation} — the denial the relay confirmed. current: the relay status with the screen offset.
// null: wait. {send:true}: ask the relay. {skip:reason}: give up (the person typed, another CLI, the time ran out).
export function interruptAfterDeny({after,current,approval,now}){
 if(!after)return null;
 if(now-after.at>DENY_INTERRUPT_MS)return {skip:'expired'};
 if(!current||current.generation!==after.generation||current.pid!==after.pid)return {skip:'changed'};
 // The status may not show the relay's own denial key yet: wait for it. Any key past it is the person's.
 if(!Number.isSafeInteger(current.input_epoch)||current.input_epoch<after.epoch)return null;
 if(current.input_epoch>after.epoch)return {skip:'key'};
 if(approval||!current.alive||current.locked||current.protocol_pending)return null;
 if(!Number.isSafeInteger(current.outputBytes)||current.outputBytes<=after.offset)return null;
 return {send:true};
}
// After one real passkey check, later step-ups on the same ticket need only a tap for ten minutes (user decision 11-14:
// approvals that nag are not worth using). Irreversible classes always ask for a fresh passkey.
export const STEP_UP_GRACE_MS=600000;const ALWAYS_FRESH=new Set(['git-push','delete','install','outside-write']);
const READ_PREFIX='Yes, allow reading from';
// One complete read-only command per line; a wrapped or chained line fails the whole match and keeps the step-up.
const READ_LINE=/^(?:git\s+(?:log|status|diff|show)(?:\s+(?:-\d+|-n\s+\d+|--oneline|--short|--stat|--name-only|--name-status|--graph|--decorate))*(?:\s+--(?:\s+(?:[-\w./:\\]+|'[^']+'|"[^"]+"))+)?|rg\s+--files(?:\s+-g\s+(?:[-\w./*!]+|'[-\w./*!]+'))*|pwd|Get-Location|Get-ChildItem(?:\s+[-\w./:=]+)*|Get-Content(?:\s+[-\w./:=]+)*)$/i;
export function classifyApproval(text,project=''){
 const raw=String(text);let s=raw.trim();const wrapper=s.match(/^(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+-Command\s+(['"])([\s\S]*)\1$/i);if(wrapper)s=wrapper[2];let category='unknown';
 // Deliberately scan the whole command, including quoted text and option values. False positives
 // cost a passkey; missing a signal would turn an irreversible operation into a grace approval.
 if(/\bgit\b[\s\S]*\bpush\b|\bgh\b/i.test(s))category='git-push';
 else if(/\b(?:Remove-Item|rm|del|erase|rd|rmdir|ri|unlink|Clear-Content|shred|srm|trash)\b|\bgit\b[\s\S]*\b(?:clean|rm|reset\b[\s\S]*--hard)\b|\bfind\b[\s\S]*\s-(?:delete|exec|execdir|ok)\b|\bxargs\b|\bdd\b[\s\S]*\bof=/i.test(s))category='delete';
 // 12-24 맥 평가: brew·apt 설치, 받은 스크립트를 바로 실행(curl … | sh, iex (irm …)), sudo 가 10분 유예로 통과했다.
 else if(/\b(?:npm\s+(?:i|install|ci|update)|(?:pnpm|yarn|bun)\s+(?:add|install)|pip3?\s+install|python3?\s+-m\s+pip\s+install|uv\s+(?:add|pip\s+install|tool\s+install)|pipx\s+install|gem\s+install|(?:cargo|go|winget|choco|scoop|port)\s+install|brew\s+(?:install|reinstall|upgrade|tap|bundle)|(?:apt|apt-get|dnf|yum|zypper|apk)\s+(?:install|add|upgrade)|pacman\s+-S|Install-Module|Install-Package|npx|bunx|sudo|doas|Invoke-Expression|iex)\b|\b(?:curl|wget|irm|iwr|Invoke-RestMethod|Invoke-WebRequest)\b[\s\S]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|fish|python3?|node|iex|Invoke-Expression)\b|\b(?:sh|bash|zsh)\s+-c\s+["']?\$\(\s*(?:curl|wget)/i.test(s))category='install';
 else if(/\b(?:Set-Content|Add-Content|Out-File|New-Item|Copy-Item|Move-Item|mv|cp|writeFile)\b|>/i.test(s)){
  const paths=s.match(/[A-Za-z]:[\\/][^\s"']+|\\\\[^\s"']+|(?:^|[\s"'=])(\/[^\s"']+)/g)??[];const root=win32.resolve(project).toLowerCase();if(/\.\.|~|\$HOME\b|\$env:/i.test(s)||paths.some(p=>{const rel=win32.relative(root,win32.resolve(p.trim().replace(/^["'=]/,'' )).toLowerCase());return rel==='..'||rel.startsWith('..\\')||win32.isAbsolute(rel)}))category='outside-write';
 }else if(raw.replace(/^[ \t]+|[ \t]+$/g,'')===raw.trim()&&s.split(/\r?\n|;[ \t]*/).every(line=>!/[\r;&|><`$]/.test(line)&&READ_LINE.test(line)))category='read';
 return {category,step_up:category!=='read'};
}
export function readRemoteApproval(screen,spec){
 if(!screen||screen.pending||!spec)return null;const rows=Array.from({length:screen.rows},(_,i)=>screen.text(i).trim());
 const title=rows.indexOf(spec.title),hint=rows.indexOf(spec.hint);if(title<0||hint<=title||rows.slice(hint+1).some(Boolean))return null;
 const menu=rows.slice(title+1,hint).filter(Boolean),options=menu.filter(r=>/^(?:[❯›]\s*)?\d+\. /.test(r));let selected=null;
 for(const row of options)if(/^[❯›]/.test(row)){if(selected!==null)return null;selected=Number(row.replace(/^[❯›]\s*/, '').match(/^\d+/)?.[0]);}
 if(selected===null)return null;const firstOption=menu.indexOf(options[0]);if(firstOption<0||spec.kind==='numbered-confirm'&&firstOption!==0||menu.slice(firstOption).some(row=>!options.includes(row)))return null;const labels=options.map(r=>r.replace(/^[❯›]\s*/,''));let deny,session=false;
 if(spec.kind==='command-confirm'){
  if(labels.length!==2||labels[0]!==spec.options?.[0]||labels[1]!==spec.options?.[1])return null;deny=2;
 }else if(spec.kind==='numbered-confirm'){
  if(labels[0]!=='1. Yes')return null;
  if(labels.length===2&&labels[1]==='2. No')deny=2;
  else if(labels.length===3&&(labels[1]==='2. '+READ_PREFIX||labels[1].startsWith('2. '+READ_PREFIX+' '))&&labels[2]==='3. No'){deny=3;session=menu.join(' ').includes('during this session');}
  else if(labels.length===4&&/^2\. Yes, and don[’']t ask again for: .+/.test(labels[1])&&labels[2]==='3. Yes, and switch to auto mode · auto mode handles these prompts for you'&&labels[3]==='4. No')deny=4;
  else return null;
 }else return null;
 if(selected<1||selected>deny)return null;
 const fullSummary=rows.slice(spec.kind==='command-confirm'?title+1:Math.max(0,title-12),spec.kind==='command-confirm'?rows.findIndex((r,i)=>i>title&&/^[›❯]?\s*1\./.test(r)):title).join('\n').trim(),summary=fullSummary.slice(-4096);
 return {profile:spec.kind,screen_hash:contentDigest(rows.join('\n')),summary,summary_complete:fullSummary.length<=4096,selected,count:deny,choices:[{id:'once',label:'이번만 허용',allow:true,index:1},...(session?[{id:'session',label:'이 세션 동안 읽기 허용',allow:true,index:2}]:[]),{id:'deny',label:'거절',allow:false,index:deny}]};
}
function capturedClassification(approval,project){
 const summary=approval.summary,markers=[...summary.matchAll(/^\$ /gm)];
 const command=approval.profile==='command-confirm'&&approval.summary_complete!==false&&summary.length<=4096&&markers.length===1?summary.slice(markers[0].index+2):summary.replace(/^\$\s*/,'');
 return classifyApproval(command,project);
}
const identityOf=a=>contentDigest(JSON.stringify([a.profile,a.summary,a.choices.map(c=>[c.id,c.index])]));
const WINDOW_KEYS=['generation','pid','input_epoch'];
// A redraw under an open approval moves the output boundary but is still the window the person saw (20261115-164507).
const sameWindow=(p,approval,c)=>!!p&&!!approval&&identityOf(approval)===p.identity&&WINDOW_KEYS.every(k=>Number.isSafeInteger(c?.[k])&&c[k]===p[k])&&Number.isSafeInteger(c.last_output_at)&&Number.isSafeInteger(c.outputBytes)&&c.outputBytes>0;
const follow=(p,approval,c)=>Object.assign(p,{screen_hash:approval.screen_hash,selected:approval.selected,count:approval.count,last_output_at:c.last_output_at,outputBytes:c.outputBytes});
const matches=(p,c)=>!!p&&c?.alive===true&&!c.locked&&!c.protocol_pending&&c.screen_hash===p.screen_hash&&['generation','pid','input_epoch','last_output_at','outputBytes'].every(k=>Number.isSafeInteger(c[k])&&c[k]===p[k]);
export class ApprovalBroker{
 constructor({clock=Date.now,id=randomUUID,project=''}={}){Object.assign(this,{clock,id,project,pending:null,absentAt:null});}
 observe({approval,away,session,transport:t,generation,pid,input_epoch,last_output_at,outputBytes,verified,normalInput=false}){
  if(!away||!verified){this.pending=null;return;}
  if(!approval){if(normalInput){this.absentAt??=this.clock();if(this.clock()-this.absentAt>=600)this.pending=null;}return;}this.absentAt=null;
  const current={generation,pid:pid??t?.pid,input_epoch:input_epoch??t?.input_epoch,last_output_at:last_output_at??t?.last_output_at,outputBytes};
  // A completed window is deduplicated only while its identity and input epoch still match.
  if(this.pending?.done&&sameWindow(this.pending,approval,current))return;
  if(this.pending&&this.pending.identity===identityOf(approval)&&this.pending.screen_hash===approval.screen_hash&&['generation','pid','input_epoch','last_output_at','outputBytes'].every(k=>current[k]===this.pending[k]))return;
  if(!remoteValid(session,this.clock())||!t?.alive||t.locked||t.protocol_pending||!Number.isSafeInteger(outputBytes)||outputBytes<=0)return;
  if(sameWindow(this.pending,approval,current)){follow(this.pending,approval,current);return;}
  const identity=identityOf(approval);
  const expires=this.clock()+APPROVAL_MS;
    this.pending={...approval,...current,identity,...capturedClassification(approval,this.project),id:this.id(),view_hash:approval.screen_hash,session_hash:session.hash,expires_at:expires,done:false};
 }
 graceFor(p){return !!p&&p.step_up&&!ALWAYS_FRESH.has(p.category)&&this.stepUp?.hash===p.session_hash&&this.clock()-this.stepUp.at<STEP_UP_GRACE_MS;}
 view(){const p=this.pending;if(!p||p.done)return null;return {id:p.id,screen_hash:p.view_hash,summary:p.summary,choices:p.choices.map(({id,label,allow})=>({id,label,allow})),step_up:p.step_up&&!this.graceFor(p),classification:p.category,expires_at:p.expires_at};}
 // The relay sent no key: the same window and decision may be tried again at a fresh boundary.
 refused(window){if(this.pending?.id===window&&this.pending.done)this.pending.done=false;}
 descriptor(){const p=this.pending;if(!p)return null;const {summary,choices,...rest}=p;return {...rest,choices:choices.map(({id,index,allow})=>({id,index,allow}))};}
 beginStepUp({answer,session}){const p=this.pending;if(!p||p.done||!remoteOnline(session,this.clock())||p.session_hash!==session.hash||p.id!==answer?.id||p.view_hash!==answer.screen_hash||!p.choices.some(c=>c.id===answer.choice)||this.clock()>=p.expires_at)return false;return true;}
 finish(choice,{phone,stepUp,reason}){const p=this.pending;p.done=true;return {window_id:p.id,screen_hash:p.screen_hash,profile:p.profile,selected:p.selected,count:p.count,choice,session_hash:p.session_hash,decision_id:this.id(),phone_decision:phone,step_up:p.step_up,step_up_done:stepUp===true,step_up_grace:p.step_up_grace===true,reason,
  generation:p.generation,pid:p.pid,expect_input_epoch:p.input_epoch,expect_output_at:p.last_output_at,expect_output_bytes:p.outputBytes,window_expires_at:p.expires_at,classification:p.category,length:Buffer.byteLength(p.summary),sha256:contentDigest(p.summary)};}
 decide({answer,session,away,current,approval=null,stepUp=false}){const p=this.pending;
  if(p&&!p.done&&sameWindow(p,approval,current)&&current.screen_hash===approval.screen_hash)follow(p,approval,current);
  if(!p||p.done||!away||!remoteOnline(session,this.clock())||session.hash!==p.session_hash||this.clock()>=p.expires_at||!matches(p,current)||!answer||Object.keys(answer).some(k=>!['id','screen_hash','choice','connection'].includes(k))||answer.id!==p.id||answer.screen_hash!==p.view_hash)return null;
  const choice=p.choices.find(c=>c.id===answer.choice);if(!choice)return null;
  // Grace clears step_up on the saved policy so the relay's own step-up check agrees; the audit keeps step_up_grace.
  if(choice.allow&&!stepUp&&this.graceFor(p)){p.step_up=false;p.step_up_grace=true;}
  if(choice.allow&&p.step_up&&!stepUp)return null;
  if(choice.allow&&stepUp)this.stepUp={hash:p.session_hash,at:this.clock()};
  return this.finish(choice.id,{phone:true,stepUp,reason:'phone'});
 }
 refusal({away,session,current}){const p=this.pending;if(!p||p.done||!away||!matches(p,current))return null;const expired=this.clock()>=p.expires_at,revoked=!remoteValid(session,this.clock())||session.hash!==p.session_hash;return expired||revoked?this.finish('deny',{phone:false,stepUp:false,reason:expired?'timeout':'revoked'}):null;}
}
export function confirmationKeysDefault(text){
 if(text===null)return true;try{const v=JSON.parse(text);if(!v||typeof v!=='object'||v.bindings!==undefined&&!Array.isArray(v.bindings))return false;const keys={enter:'confirm:yes','ctrl+m':'confirm:yes',escape:'confirm:no',esc:'confirm:no',up:'confirm:previous',down:'confirm:next'};
  return (v.bindings??[]).every(b=>!['Confirmation','Global'].includes(b.context)||!!b.bindings&&Object.entries(b.bindings).every(([key,action])=>!Object.hasOwn(keys,key.toLowerCase())||action===keys[key.toLowerCase()]));
 }catch{return false;}
}
export const verifiedApprovalVersion=version=>version?.verified===true&&version.compatibility?.ok===true;
