import test from 'node:test';
import assert from 'node:assert/strict';
import {runInNewContext} from 'node:vm';
import {PHONE_HTML} from './remote-page.mjs';
import {TicketDoor} from './remote-ticket.mjs';
function phone(fetchImpl=async()=>({ok:true,json:async()=>({})}),storage=new Map(),uuid='tab-a',credentialGet=async()=>{throw Error('패스키 취소')}){
 const nodes=new Map(),intervals=[],streams=[],timeouts=[],events=new Map();let now=1000;
 const node=()=>({textContent:'',hidden:false,disabled:false,children:[],append(b){this.children.push(b)},replaceChildren(){this.children=[]}});
 const el=id=>{if(!nodes.has(id))nodes.set(id,node());return nodes.get(id)};
 class EventSource{static CLOSED=2;constructor(url){this.url=url;this.readyState=0;this.events=new Map();streams.push(this)}close(){this.readyState=2}addEventListener(name,fn){this.events.set(name,fn)}}
 const document={getElementById:el,createElement:node,visibilityState:'visible',addEventListener:(name,fn)=>events.set(name,fn)};class Clock extends Date{static now(){return now}}
 runInNewContext(PHONE_HTML.match(/<script>([\s\S]*)<\/script>/)[1],{document,window:{addEventListener:(name,fn)=>events.set(name,fn)},Date:Clock,location:{pathname:'/'},sessionStorage:{getItem:k=>storage.get(k)??null,setItem:(k,v)=>storage.set(k,v)},crypto:{randomUUID:()=>uuid},EventSource,fetch:fetchImpl,setInterval:fn=>intervals.push(fn),setTimeout:(fn,ms)=>timeouts.push({fn,ms}),clearTimeout:()=>{},AbortController,navigator:{credentials:{get:credentialGet}},Uint8Array,atob,btoa});
 const frame=(a,connection='control-a')=>streams.at(-1).onmessage({data:JSON.stringify({connection,input_enabled:true,approval:a})});
 return {el,streams,intervals,timeouts,frame,document,events,storage,advance:ms=>now+=ms};
}
const approval={id:'window',screen_hash:'hash',summary:'private',step_up:false,choices:[{id:'once',label:'허용',allow:true},{id:'deny',label:'거절',allow:false}]};
test('phone disables every decision immediately and displays a CLI receipt or explicit retryable failure',async()=>{
 let finish;const p=phone(async()=>await new Promise(r=>finish=r));p.frame(approval);const buttons=p.el('choices').children;const sending=buttons[0].onclick();assert.ok(buttons.every(b=>b.disabled));assert.match(p.el('approvalStatus').textContent,/확인 중|보내는 중/);
 finish({ok:true,json:async()=>({accepted:true,status:'applied',choice:'once'})});await sending;assert.match(p.el('approvalStatus').textContent,/CLI에 반영됨.*허용/);
 const failed=phone(async()=>({ok:false,json:async()=>({message:'연결을 확인해 줘.'})}));failed.frame(approval);await failed.el('choices').children[0].onclick();assert.match(failed.el('approvalStatus').textContent,/실패:.*연결/);assert.equal(failed.el('retryDecision').hidden,false);
});
test('phone reconnects automatically and heartbeat keeps the ticket connection during a stream error',async()=>{
 const calls=[],p=phone(async(path,value)=>{calls.push([path,JSON.parse(value.body)]);return {ok:true,json:async()=>({})}});p.frame(approval);p.streams[0].onerror();assert.match(p.el('connectionStatus').textContent,/재접속 중/);await p.intervals[0]();assert.equal(calls[0][0],'/api/heartbeat');assert.equal(calls[0][1].connection,'control-a');assert.equal(p.streams[0].readyState,0);
 p.streams[0].close();p.streams[0].onerror();p.timeouts.find(x=>x.ms===16000).fn();assert.equal(p.streams.length,2);assert.equal(p.streams[0].url,p.streams[1].url);
 const ended=phone(async()=>({ok:false,status:401,json:async()=>({message:'통행증이 없어.',reason:'ticket-invalid'})}));ended.frame(approval);await ended.intervals[0]();assert.match(ended.el('connectionStatus').textContent,/^끊김:/);assert.match(ended.el('message').textContent,/통행증/);
});
test('passkey cancellation has an explicit failure and retry while all choices stay disabled',async()=>{
 const p=phone(async()=>({ok:true,json:async()=>({challenge:'YQ',allowCredentials:[]})}));p.frame({...approval,step_up:true});await p.el('choices').children[0].onclick();assert.match(p.el('approvalStatus').textContent,/실패:/);assert.equal(p.el('retryDecision').hidden,false);assert.ok(p.el('choices').children.every(b=>b.disabled));
});
test('visible pageshow online and the button coalesce a pending start',()=>{
 const p=phone();for(const event of ['visibilitychange','pageshow','online'])p.events.get(event)();p.el('reconnect').onclick();assert.equal(p.streams.length,1);
 p.frame(approval);p.events.get('pageshow')();assert.equal(p.streams.length,2);assert.equal(p.streams[0].readyState,2);
 for(const event of ['visibilitychange','pageshow','online'])p.events.get(event)();assert.equal(p.streams.length,2);
});
test('fifteen seconds without a stream message forces reconnect and last reception is visible',()=>{
 const p=phone();p.frame(approval);assert.ok(p.el('lastReceived').textContent);p.advance(14999);p.intervals[1]();assert.equal(p.streams.length,1);p.advance(1);p.intervals[1]();assert.equal(p.streams.length,2);p.streams.at(-1).events.get('keepalive')();assert.equal(p.el('connectionStatus').textContent,'연결됨');
});
test('a reconnected approval displays its remaining lifetime without extending it',()=>{const p=phone(),a={...approval,expires_at:121000};p.frame(a);assert.match(p.el('approvalRemaining').textContent,/120초/);p.advance(60000);p.el('reconnect').onclick();p.frame(a);assert.match(p.el('approvalRemaining').textContent,/60초/);});

test('reload and restored document share only a tab client while independent tabs differ',()=>{
 const storage=new Map(),old=phone(undefined,storage,'document-a');old.frame(approval);old.el('text').value='PRIVATE';
 const reload=phone(undefined,storage,'document-b');assert.equal(reload.streams[0].url,old.streams[0].url);
 old.events.get('pageshow')({persisted:true});assert.equal(old.streams.at(-1).url,reload.streams[0].url);
 assert.notEqual(phone(undefined,new Map(),'other-tab').streams[0].url,reload.streams[0].url);
 assert.deepEqual([...storage.values()],['document-a']);assert.equal(storage.size,1);
});

test('hidden timers send no heartbeat and resume waits for the new stream id',async()=>{
 const calls=[],p=phone(async(path,v)=>{calls.push([path,JSON.parse(v.body)]);return {ok:true,json:async()=>({})}});p.frame(approval);
 const obsolete=p.streams[0];p.document.visibilityState='hidden';p.events.get('visibilitychange')();
 for(let i=0;i<4;i++)await p.intervals[0]();p.advance(30000);p.intervals[1]();assert.equal(calls.length,0);assert.equal(p.streams.length,1);
 p.document.visibilityState='visible';for(const e of ['visibilitychange','pageshow','online'])p.events.get(e)();assert.equal(p.streams.length,2);
 obsolete.onmessage({data:JSON.stringify({connection:'obsolete'})});await p.intervals[0]();assert.equal(calls.length,0);
 p.frame(approval,'fresh');await p.intervals[0]();assert.deepEqual(calls,[['/api/heartbeat',{connection:'fresh'}]]);
});

test('an old heartbeat failure cannot clear a resumed connection',async()=>{
 let finish;const calls=[],p=phone(async(path,v)=>{calls.push(JSON.parse(v.body));if(calls.length===1)return await new Promise(r=>finish=r);return {ok:true,json:async()=>({})}});p.frame(approval);const pending=p.intervals[0]();
 p.events.get('pageshow')();p.frame(approval,'fresh');finish({ok:false,status:401,json:async()=>({reason:'connection-mismatch'})});await pending;await p.intervals[0]();assert.equal(calls.at(-1).connection,'fresh');
});

test('pagehide silences a cached document and pageshow resumes with one stream',async()=>{
 const calls=[],p=phone(async path=>{calls.push(path);return {ok:true,json:async()=>({})}});p.frame(approval);p.events.get('pagehide')();await p.intervals[0]();assert.equal(calls.length,0);assert.equal(p.streams[0].readyState,2);
 p.events.get('pageshow')({persisted:true});p.events.get('online')();assert.equal(p.streams.length,2);await p.intervals[0]();assert.equal(calls.length,0);
});

test('a pending handshake is coalesced until the fifteen second watchdog retries it',()=>{
 const p=phone();p.advance(14999);p.intervals[1]();assert.equal(p.streams.length,1);p.advance(1);p.intervals[1]();assert.equal(p.streams.length,2);p.events.get('online')();assert.equal(p.streams.length,2);
});

test('two document instances from one tab replace through real ticket connect without conflict',()=>{
 const storage=new Map(),events=[],door=new TicketDoor({log:e=>events.push(e)});door.open();const token=door.login('credential');
 const old=phone(undefined,storage,'old-document'),client=p=>new URL(p.streams.at(-1).url,'https://phone').searchParams.get('client');
 const first=door.connect(token,['credential'],()=>{},client(old));door.heartbeat(first.id);
 const reload=phone(undefined,storage,'new-document');const next=door.connect(token,['credential'],()=>{},client(reload));assert.notEqual(first.id,next.id);assert.equal(door.valid,true);assert.equal(events.length,0);
});

const fakeCredential=()=>({rawId:Uint8Array.of(1),response:{clientDataJSON:Uint8Array.of(2),authenticatorData:Uint8Array.of(3),signature:Uint8Array.of(4)}});
test('remote reconnect waits for a fresh connection before reauth and offers a visible retry',async()=>{
 const calls=[],p=phone(async(path,v)=>{calls.push([path,JSON.parse(v.body)]);return {ok:true,json:async()=>path.endsWith('/options')?{challenge:'YQ',allowCredentials:[]}:{accepted:true}}},new Map(),'phone',async()=>fakeCredential());
 p.frame({...approval,step_up:true});p.events.get('pageshow')();await p.el('choices').children[0].onclick();
 assert.equal(calls.length,0,'a retained card cannot send a null connection during the new handshake');
 assert.match(p.el('approvalStatus').textContent,/연결됨.*다시 시도/);assert.equal(p.el('retryDecision').hidden,false);
 p.frame({...approval,step_up:true},'fresh');await p.el('retryDecision').onclick();
 assert.deepEqual(calls.map(([path,v])=>[path,v.answer.connection]),[['/api/reauth/options','fresh'],['/api/approve','fresh']]);assert.match(p.el('approvalStatus').textContent,/CLI에 반영됨/);
});
test('remote reconnect during a passkey sheet does not submit approval before its fresh frame',async()=>{
 let finish;const calls=[],p=phone(async(path,v)=>{calls.push(path);return {ok:true,json:async()=>path.endsWith('/options')?{challenge:'YQ',allowCredentials:[]}:{accepted:true}}},new Map(),'phone',()=>new Promise(r=>finish=r));
 p.frame({...approval,step_up:true});const pending=p.el('choices').children[0].onclick();await new Promise(r=>setImmediate(r));assert.equal(typeof finish,'function');
 p.events.get('pageshow')();finish(fakeCredential());await pending;
 assert.deepEqual(calls,['/api/reauth/options']);assert.match(p.el('approvalStatus').textContent,/연결됨.*다시 시도/);assert.equal(p.el('retryDecision').hidden,false);
});
test('remote approval retry frames keep one card and one set of choices',async()=>{
 let finish;const p=phone(async()=>new Promise(r=>finish=r));p.frame(approval);const buttons=p.el('choices').children,pending=buttons[0].onclick();
 p.frame(null);p.frame(approval);assert.equal(p.el('choices').children,buttons);assert.equal(buttons.length,2);
 finish({ok:true,json:async()=>({accepted:false,message:'CLI가 거절했어.'})});await pending;p.frame(approval);
 assert.equal(p.el('choices').children,buttons);assert.equal(p.el('choices').children.length,2);assert.equal(p.el('retryDecision').hidden,false);
});
