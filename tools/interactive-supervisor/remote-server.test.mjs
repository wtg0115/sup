import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, createHash, sign } from 'node:crypto';
import { request } from 'node:http';
const ORIGIN = 'https://sup.example.ts.net';
const api = () => import('./remote-server.mjs');

test('R03 an aborted unauthenticated body rejects only that request and keeps both listeners usable',async t=>{
 const s=await setup(t),port=s.remote.status().door_port;
 const req=request({hostname:'127.0.0.1',port,path:'/api/login/options',method:'POST',headers:{Origin:ORIGIN,'Content-Type':'application/json','Content-Length':100}},res=>res.resume());
 req.on('error',()=>{});req.write('{');await new Promise(r=>setTimeout(r,60));req.destroy();
 for(let i=0;i<100&&!s.events.some(e=>e.kind==='remote-denied'||e.kind==='remote-error');i++)await new Promise(r=>setTimeout(r,10));
 assert.equal(s.remote.status().enabled,true);assert.equal(s.remote.status().door_port,port);
 assert.ok(s.events.some(e=>e.kind==='remote-denied'&&e.status===400));assert.ok(!s.events.some(e=>e.kind==='remote-error'));
 assert.equal((await s.call('/api/login/options',{})).code,200);
});
test('R03 malformed and oversized unauthenticated bodies return 4xx without remote quarantine',async t=>{
 const s=await setup(t),port=s.remote.status().door_port;
 for(const [payload,expected] of [['{',400],['[]',400],['{"x":"'+'x'.repeat(65536)+'"}',413]]){
  const code=await new Promise((resolve,reject)=>{const req=request({hostname:'127.0.0.1',port,path:'/api/login/options',method:'POST',headers:{Origin:ORIGIN,'Content-Type':'application/json'}},res=>{res.resume();res.on('end',()=>resolve(res.statusCode));});req.on('error',reject);req.end(payload);});
  assert.equal(code,expected);assert.equal(s.remote.status().enabled,true);assert.equal(s.remote.status().door_port,port);
 }
 assert.equal((await s.call('/api/login/options',{})).code,200);assert.ok(!s.events.some(e=>e.kind==='remote-error'));
});
test('remote timer exceptions disable only remote and audit type and fixed location without contents',async t=>{
 let broken=false;const s=await setup(t,{clock:()=>{if(broken)throw new TypeError('PRIVATE_TIMER_CONTENT');return Date.now();}});broken=true;
 await assert.doesNotReject(()=>s.remote.tick());assert.equal(s.remote.status().enabled,false);assert.equal(s.remote.ticketState().valid,false);
 const error=s.events.find(e=>e.kind==='remote-error');assert.equal(error.name,'TypeError');assert.equal(error.location,'timer');assert.ok(!JSON.stringify(s.events).includes('PRIVATE_TIMER_CONTENT'));
});
test('unexpected request callback exceptions revoke the ticket and close both listeners',async t=>{
 const s=await setup(t,{getView:()=>{throw new TypeError('PRIVATE_REQUEST_CONTENT')}}),d=await s.enroll(),cookie=await s.login(d);
 const r=await s.call('/api/view',undefined,{cookie});assert.equal(r.code,503);assert.equal(s.remote.status().enabled,false);assert.equal(s.remote.ticketState().valid,false);assert.equal(s.remote.status().door_port,null);
 assert.ok(s.events.some(e=>e.kind==='remote-error'&&e.name==='TypeError'&&e.location==='request'));assert.ok(!JSON.stringify(s.events).includes('PRIVATE_REQUEST_CONTENT'));
});
test('stream timer callback faults close remote without leaking error contents',async t=>{
 let broken=false;const s=await setup(t,{getApproval:()=>{if(broken)throw new TypeError('PRIVATE_STREAM_DETAIL');return null;}}),d=await s.enroll(),cookie=await s.login(d),stream=await fetch('http://127.0.0.1:'+s.remote.status().port+'/api/stream?client=tab',{headers:{Cookie:cookie}}),reader=stream.body.getReader();t.after(()=>reader.cancel());await reader.read();broken=true;assert.equal((await reader.read()).done,true);assert.equal(s.remote.status().enabled,false);assert.ok(s.events.some(e=>e.kind==='remote-error'&&e.location==='stream'));assert.ok(!JSON.stringify(s.events).includes('PRIVATE_STREAM_DETAIL'));
});
test('asynchronous session notification failures are isolated from the manager',async t=>{
 let broken=false;const s=await setup(t,{onSession:()=>broken?{then:(_resolve,reject)=>reject(new TypeError('PRIVATE_SESSION_DETAIL'))}:undefined}),d=await s.enroll();broken=true;await s.login(d);await new Promise(r=>setTimeout(r,40));assert.equal(s.remote.status().enabled,false);assert.ok(s.events.some(e=>e.kind==='remote-error'&&e.location==='session'));assert.ok(!JSON.stringify(s.events).includes('PRIVATE_SESSION_DETAIL'));
});
test('Origin mistakes explain HTTPS and removal of path and trailing slash',async()=>{
 const {remoteSetting}=await api();for(const origin of [ORIGIN+'/',ORIGIN+'/door/','http://sup.example.ts.net'])assert.throws(()=>remoteSetting({interactive:{remote:{enabled:true,origin}}}),/https:\/\/주소까지만.*경로는 빼/);
});
function device(name='phone-key') {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }), id = Buffer.from(name).toString('base64url');
  return (challenge, register = false, count = 0) => {
    const data = Buffer.alloc(37); createHash('sha256').update(new URL(ORIGIN).hostname).digest().copy(data); data[32] = register ? 69 : 5; data.writeUInt32BE(count, 33);
    const n = Buffer.alloc(2); n.writeUInt16BE(Buffer.from(id, 'base64url').length);
    const ad = register ? Buffer.concat([data, Buffer.alloc(16), n, Buffer.from(id, 'base64url'), Buffer.from([0xa0])]) : data;
    const cd = Buffer.from(JSON.stringify({ origin: ORIGIN, type: register ? 'webauthn.create' : 'webauthn.get', challenge }));
    return { id, algorithm: -7, publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'), clientDataJSON: cd.toString('base64url'), authenticatorData: ad.toString('base64url'),
      signature: sign('sha256', Buffer.concat([ad, createHash('sha256').update(cd).digest()]), privateKey).toString('base64url') };
  };
}
async function setup(t, overrides={}) {
  const { createRemote, digest } = await api(), root = mkdtempSync(join(tmpdir(), 'remote-')), folder = join(root, 'run'); mkdirSync(folder); mkdirSync(join(folder, 'commands'));
  const state = { run_id: 'test-run', generation: 1, running: true, manager_pid: process.pid, heartbeat_at: new Date().toISOString(), backend: 'test', usage_labels: { claude: { text: '5시간 20%' }, codex: { text: '주간 30%' } } };
  writeFileSync(join(folder, 'state.json'), JSON.stringify(state)); mkdirSync(join(folder, 'child-1')); mkdirSync(join(folder, 'child-1', 'pty'));
  writeFileSync(join(folder, 'child-1', 'pty', 'output.ansi'), '\x1b[31m화면 비밀\x1b[0m\r\n끝');
  writeFileSync(join(folder, 'events.jsonl'), JSON.stringify({ kind: 'command', type: 'quit', secret: '화면 비밀' }) + '\n');
  let now = Date.now(); const events = [];
  const remote = createRemote({ folder, credentialFile: join(root, 'keys.json'), clock: () => now, log: e => events.push(e),...overrides });
  t.after(() => remote.close());
  await remote.command({ action: 'on', settings: { enabled: true, host: '127.0.0.1', port: 0, origin: ORIGIN } });
  const call = (path, body, { cookie, door=false, origin = ORIGIN, method = body === undefined ? 'GET' : 'POST' } = {}) => new Promise((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port: (door||/^\/api\/(login|register)/.test(path)?remote.status().door_port:remote.status().port), path, method, headers: { Origin: origin, ...(cookie ? { Cookie: cookie } : {}), ...(method === 'POST' ? { 'Content-Type': 'application/json' } : {}) } }, res => {
      let data = ''; res.setEncoding('utf8'); res.on('data', s => data += s); res.on('end', () => { let json; try { json = JSON.parse(data); } catch { } resolve({ code: res.statusCode, json, text: data, cookie: res.headers['set-cookie']?.[0], cache:res.headers['cache-control'] }); });
    }); req.on('error', reject); req.end(body === undefined ? undefined : JSON.stringify(body));
  });
  const pair = () => remote.command({ action: 'pair', codeHash: digest('pc-only-code') });
  const enroll = async () => {
    await pair(); const respond = device(); const a = await call('/api/register/options', { code: 'pc-only-code' }); assert.equal(a.code, 200);
    const b = await call('/api/register', { challenge: a.json.challenge, code: 'pc-only-code', response: respond(a.json.challenge, true) }); assert.equal(b.code, 200);
    assert.equal(existsSync(join(root, 'keys.json')), false, 'create alone must not persist the SPKI');
    const c = await call('/api/register/finish', { challenge: b.json.challenge, code: 'pc-only-code', response: respond(b.json.challenge) }); assert.equal(c.code, 200);
    return respond;
  };
  const login = async respond => {
    const a = await call('/api/login/options', {}); const b = await call('/api/login', { challenge: a.json.challenge, response: respond(a.json.challenge) }); assert.equal(b.code, 200); return b.cookie;
  };
  return { root, folder, events, remote, call, pair, enroll, login, advance: ms => now += ms };
}
test('remote rejects wildcard and external bind addresses before listen', async () => {
  const { remoteSetting } = await api();
  for (const host of ['0.0.0.0', '192.168.1.2', '::', 'localhost', '::1']) assert.throws(() => remoteSetting({ interactive: { remote: { enabled: true, host, origin: ORIGIN } } }));
  assert.equal(remoteSetting({}).enabled, false);
  assert.equal(remoteSetting(JSON.parse(readFileSync(new URL('../../config/backends.json', import.meta.url), 'utf8'))).enabled, false);
});
test('pairing is PC-only, short-lived, code-bound and single use with assertion proof', async t => {
  const s = await setup(t);
  assert.equal((await s.call('/api/register/options', { code: 'pc-only-code' })).code, 403);
  await s.pair(); assert.equal((await s.call('/api/register/options', { code: 'wrong' })).code, 403);
  s.advance(180000); assert.equal((await s.call('/api/register/options', { code: 'pc-only-code' })).code, 403);
  await s.enroll(); assert.equal((await s.call('/api/register/options', { code: 'pc-only-code' })).code, 403);
  const disk = readFileSync(join(s.root, 'keys.json'), 'utf8'); assert.ok(!disk.includes('PRIVATE') && !disk.includes('pc-only-code'));
  assert.equal((await s.remote.command({ action: 'devices' })).devices.length, 1);
});
test('login uses secure hash-only sessions; view excludes arbitrary state and event contents', async t => {
  const s = await setup(t), d = await s.enroll(), cookie = await s.login(d);
  assert.match(cookie, /HttpOnly/); assert.match(cookie, /Secure/); assert.match(cookie, /SameSite=Strict/); assert.match(cookie, /Max-Age=43200/);
  assert.equal((await s.call('/api/view')).code, 401);
  assert.equal((await s.call('/api/view', undefined, { cookie: '__Host-sup=forged' })).code, 401);
  assert.equal((await s.call('/api/view', undefined, { cookie: '__Host-sup=' + 'X'.repeat(43) })).code, 401);
  const view = await s.call('/api/view', undefined, { cookie }); assert.equal(view.code, 200);
  assert.match(view.json.screen, /화면 비밀/); assert.ok(!view.json.screen.includes('\x1b'));
  assert.deepEqual(view.json.usage_labels.codex, { text: '주간 30%' }); assert.ok(!JSON.stringify(view.json.events).includes('비밀'));
  const token = cookie.split(';')[0].split('=')[1]; assert.ok(!JSON.stringify(s.remote.inspect()).includes(token));
  s.advance(43200000); assert.equal((await s.call('/api/view', undefined, { cookie })).code, 401);
});
test('every POST checks Origin and failures are rate limited', async t => {
  const s = await setup(t);
  for (const path of ['/api/register/options', '/api/login/options', '/api/quit', '/api/input', '/api/approve', '/unknown'])
    assert.equal((await s.call(path, {}, { origin: 'https://evil.example' })).code, 403);
  // fresh server: wrong origins consume failures too; reset the fixed window.
  s.advance(60000);
  for (let i = 0; i < 5; i++) assert.equal((await s.call('/api/login', { challenge: 'no' })).code, 403);
  assert.equal((await s.call('/api/login/options', {})).code, 429);
  s.advance(60000); assert.equal((await s.call('/api/login/options', {})).code, 200);
});
test('challenge is one use even after a bad signature, and only quit reaches the existing queue', async t => {
  const s = await setup(t), d = await s.enroll();
  const a = await s.call('/api/login/options', {}), response = d(a.json.challenge); response.signature = 'AA';
  assert.equal((await s.call('/api/login', { challenge: a.json.challenge, response })).code, 403);
  assert.equal((await s.call('/api/login', { challenge: a.json.challenge, response: d(a.json.challenge) })).code, 403);
  const cookie=await s.login(d);assert.equal(s.remote.status().door_port,null);
  assert.equal((await s.call('/api/input', { text: '보내지 않는 비밀' }, { cookie })).code, 403);
  assert.equal((await s.call('/api/approve', { answer: 'yes' }, { cookie })).code, 403);
  const c = await s.call('/api/reauth/options', { answer: 'yes' }, { cookie });
  const ok = await s.call('/api/approve', { answer: 'yes', challenge: c.json.challenge, response: d(c.json.challenge) }, { cookie });
  assert.equal(ok.code, 501); assert.equal(readdirSync(join(s.folder, 'commands')).length, 0);
  assert.equal((await s.call('/api/approve', { answer: 'yes', challenge: c.json.challenge, response: d(c.json.challenge) }, { cookie })).code, 403);
  s.advance(60000);assert.equal((await s.call('/api/quit', {}, { cookie })).code, 202);
  assert.equal((await s.call('/api/quit', {}, { cookie })).code, 409);
  const files = readdirSync(join(s.folder, 'commands')); assert.equal(files.length, 1);
  assert.equal(JSON.parse(readFileSync(join(s.folder, 'commands', files[0]))).type, 'quit');
  assert.ok(!JSON.stringify(s.events).includes('비밀')); assert.ok(s.events.some(e => e.kind === 'remote-login-success'));
});
test('deleting a registered device revokes sessions and off closes listener and pending pairing', async t => {
  const s = await setup(t), d = await s.enroll(), cookie = await s.login(d);
  const id = (await s.remote.command({ action: 'devices' })).devices[0].id;
  await s.remote.command({ action: 'remove', deviceId: id }); assert.equal((await s.call('/api/view', undefined, { cookie })).code, 401);
  await s.remote.command({ action: 'off' }); assert.equal(s.remote.status().enabled, false); assert.equal(s.remote.inspect().sessions.length, 0);
});
test('phone HTML is inline, uses one event stream and contains no external resources', async t => {
  const s = await setup(t), r = await s.call('/',undefined,{door:true}); assert.equal(r.code, 200);
  assert.match(r.text, /getPublicKey/); assert.match(r.text, /getPublicKeyAlgorithm/); assert.match(r.text, /EventSource/);
  assert.ok(!/<(?:script|link)[^>]+(?:src|href)=/i.test(r.text));
});
test('approval reauthentication is bound to the session and answer and expires after sixty seconds', async t => {
  const s = await setup(t), d = await s.enroll(), cookie = await s.login(d), other = '__Host-sup='+ 'X'.repeat(43);
  const first = await s.call('/api/reauth/options', { answer: 'yes' }, { cookie });
  assert.equal((await s.call('/api/approve', { answer: 'yes', challenge: first.json.challenge, response: d(first.json.challenge) }, { cookie: other })).code, 401);
  const second = await s.call('/api/reauth/options', { answer: 'yes' }, { cookie });
  assert.equal((await s.call('/api/approve', { answer: 'no', challenge: second.json.challenge, response: d(second.json.challenge) }, { cookie })).code, 403);
  const third = await s.call('/api/reauth/options', { answer: 'yes' }, { cookie }); s.advance(60000);
  assert.equal((await s.call('/api/approve', { answer: 'yes', challenge: third.json.challenge, response: d(third.json.challenge) }, { cookie })).code, 403);
  assert.equal(readdirSync(join(s.folder, 'commands')).length, 0);
});
test('PC can list and revoke stored credentials while the network listener stays off', async t => {
  const s = await setup(t); await s.enroll(); await s.remote.command({ action: 'off' });
  const list = await s.remote.command({ action: 'devices' }); assert.equal(list.devices.length, 1); assert.equal(s.remote.status().enabled, false);
  await s.remote.command({ action: 'remove', deviceId: list.devices[0].id });
  assert.deepEqual((await s.remote.command({ action: 'devices' })).devices, []); assert.equal(s.remote.status().enabled, false);
});

test('simultaneous second HTTP control stream closes both and revokes the issued ticket',async t=>{
 const s=await setup(t),d=await s.enroll(),cookie=await s.login(d);const url='http://127.0.0.1:'+s.remote.status().port+'/api/stream';
 const first=await fetch(url,{headers:{Cookie:cookie}}),reader=first.body.getReader();const wire=new TextDecoder().decode((await reader.read()).value),frame=JSON.parse(wire.split('\n').find(x=>x.startsWith('data: ')).slice(6));assert.equal((await s.call('/api/heartbeat',{connection:frame.connection},{cookie})).code,200);
 await assert.rejects(()=>fetch(url,{headers:{Cookie:cookie}}));assert.equal((await reader.read()).done,true);
 assert.equal((await s.call('/api/view',undefined,{cookie})).code,401);assert.equal(s.remote.status().door_port,null);
 const event=s.events.find(e=>e.kind==='remote-session-conflict');assert.deepEqual(Object.keys(event).sort(),['at','clients','connections','kind']);assert.equal(event.connections,2);
});
test('phone page and authenticated or rejected API responses all forbid cache storage',async t=>{
 const s=await setup(t);const page=await s.call('/door/',undefined,{door:true});assert.equal(page.code,200);assert.equal(page.cache,'no-store');assert.ok(!/localStorage|indexedDB|caches\s*\.|serviceWorker/.test(page.text));
 assert.equal((await s.call('/api/view')).cache,'no-store');const d=await s.enroll(),cookie=await s.login(d);assert.equal((await s.call('/api/view',undefined,{cookie})).cache,'no-store');
});
test('HTTP phone decisions cannot forge step-up and the verified proof is bound to answer and credential',async t=>{
 const seen=[];const s=await setup(t,{onDecision:async(answer,session,{stepUp})=>{if(answer.choice==='once'&&!stepUp)throw Object.assign(Error('UV required'),{status:403});seen.push({answer,stepUp});}}),d=await s.enroll(),cookie=await s.login(d);
 const stream=await fetch('http://127.0.0.1:'+s.remote.status().port+'/api/stream',{headers:{Cookie:cookie}}),reader=stream.body.getReader();t.after(()=>reader.cancel());const wire=new TextDecoder().decode((await reader.read()).value);assert.match(wire,/retry: 16000/);const frame=JSON.parse(wire.split('\n').find(line=>line.startsWith('data: ')).slice(6));const answer={id:'PRIVATE_DECISION_CONTENT',screen_hash:'b'.repeat(64),choice:'once',connection:frame.connection};
 assert.equal((await s.call('/api/approve',{answer,stepUp:true},{cookie})).code,403);assert.equal((await s.call('/api/approve',{answer},{cookie})).code,403);
 const options=await s.call('/api/reauth/options',{answer},{cookie});assert.equal(options.code,200);const response=d(options.json.challenge);assert.equal((await s.call('/api/approve',{answer,challenge:options.json.challenge,response},{cookie})).code,202);assert.equal(seen.length,1);assert.equal(seen[0].stepUp,true);
 assert.equal((await s.call('/api/approve',{answer,challenge:options.json.challenge,response},{cookie})).code,202);assert.equal(seen.length,1);assert.ok(!JSON.stringify(s.events).includes('PRIVATE_DECISION_CONTENT'));assert.equal((await s.call('/api/approve',{answer:{...answer,choice:'deny'}},{cookie})).code,202);assert.equal(seen.length,1);
 const reconnectAnswer={...answer,id:'next-window'},proof=await s.call('/api/reauth/options',{answer:reconnectAnswer},{cookie});s.advance(16000);await s.remote.tick();assert.equal((await reader.read()).done,true);
 const offline=await s.call('/api/reauth/options',{answer:reconnectAnswer},{cookie});assert.equal(offline.code,403);assert.equal(offline.json.reason,'session-offline');assert.equal(s.events.at(-1).reason,'session-offline');
 const resumed=await fetch('http://127.0.0.1:'+s.remote.status().port+'/api/stream?client=tab-a',{headers:{Cookie:cookie}}),resumedReader=resumed.body.getReader();t.after(()=>resumedReader.cancel());const resumedWire=new TextDecoder().decode((await resumedReader.read()).value),resumedFrame=JSON.parse(resumedWire.split('\n').find(x=>x.startsWith('data: ')).slice(6));assert.notEqual(resumedFrame.connection,answer.connection);
 assert.equal((await s.call('/api/approve',{answer:{...reconnectAnswer,connection:resumedFrame.connection},challenge:proof.json.challenge,response:d(proof.json.challenge)},{cookie})).code,202);assert.equal(seen.length,2);assert.equal(seen[1].stepUp,true);
});

test('remote reauth rejects obsolete reconnect ids and still requires the login device signature',async t=>{
 const seen=[],s=await setup(t,{onDecision:async(answer,session,{stepUp})=>{seen.push({stepUp});return {accepted:true}}}),d=await s.enroll(),other=device('other-phone');
 await s.pair();const opts=await s.call('/api/register/options',{code:'pc-only-code'}),registered=await s.call('/api/register',{code:'pc-only-code',challenge:opts.json.challenge,response:other(opts.json.challenge,true)});
 assert.equal(registered.code,200);assert.equal((await s.call('/api/register/finish',{code:'pc-only-code',challenge:registered.json.challenge,response:other(registered.json.challenge)})).code,200);
 const cookie=await s.login(d),url='http://127.0.0.1:'+s.remote.status().port+'/api/stream?client=phone';
 const connect=async()=>{const response=await fetch(url,{headers:{Cookie:cookie}}),reader=response.body.getReader();t.after(()=>reader.cancel());return {reader,frame:JSON.parse(new TextDecoder().decode((await reader.read()).value).split('\n').find(x=>x.startsWith('data: ')).slice(6))}};
 const old=await connect(),fresh=await connect(),answer={id:'reconnect-window',screen_hash:'a'.repeat(64),choice:'once',connection:fresh.frame.connection};
 assert.notEqual(old.frame.connection,fresh.frame.connection);
 for(const connection of [null,old.frame.connection]){const denied=await s.call('/api/reauth/options',{answer:{...answer,connection}},{cookie});assert.equal(denied.code,403);assert.equal(denied.json.reason,'connection-mismatch');assert.match(denied.json.message,/다시 시도/);}
 const wrong=await s.call('/api/reauth/options',{answer},{cookie});assert.equal(wrong.code,200);assert.deepEqual(wrong.json.allowCredentials.map(k=>k.id),[d(wrong.json.challenge).id]);
 const refused=await s.call('/api/approve',{answer,challenge:wrong.json.challenge,response:other(wrong.json.challenge)},{cookie});assert.equal(refused.code,403);assert.equal(refused.json.reason,'assertion-binding');assert.equal(seen.length,0);
 const right=await s.call('/api/reauth/options',{answer},{cookie});assert.equal((await s.call('/api/approve',{answer,challenge:right.json.challenge,response:d(right.json.challenge)},{cookie})).code,202);assert.deepEqual(seen,[{stepUp:true}]);
 assert.equal((await s.call('/api/reauth/options',{answer},{cookie:'__Host-sup=other-session'})).code,401);
});
test('a login-options body already in flight cannot reopen authentication after the first successful login',async t=>{const s=await setup(t),d=await s.enroll(),port=s.remote.status().door_port;let requestBody;const pending=new Promise((resolve,reject)=>{requestBody=request({hostname:'127.0.0.1',port,path:'/api/login/options',method:'POST',headers:{Origin:ORIGIN,'Content-Type':'application/json'}},response=>{response.resume();response.on('end',()=>resolve(response.statusCode));});requestBody.on('error',reject);requestBody.write('{');});await new Promise(r=>setTimeout(r,30));await s.login(d);requestBody.end('}');assert.equal(await pending,403);await assert.rejects(()=>fetch('http://127.0.0.1:'+port));});

test('denied GET and POST audit only fixed path method status and reason, never query or body',async t=>{
 const s=await setup(t);await s.call('/api/view?PRIVATE_QUERY');await s.call('/api/input?PRIVATE_QUERY',{text:'PRIVATE_BODY'},{origin:'https://evil.example'});
 const denied=s.events.filter(e=>e.kind==='remote-denied');assert.equal(denied.length,2);assert.deepEqual(denied.map(e=>[e.method,e.path,e.status,e.reason]),[['GET','/api/view',401,'ticket-invalid'],['POST','/api/input',403,'origin-mismatch']]);assert.ok(!JSON.stringify(denied).includes('PRIVATE'));
 const page=await s.call('/');assert.equal(page.code,401);assert.match(page.text,/통행증/);assert.match(page.text,/textContent/);
 await s.call('/PRIVATE_PATH?PRIVATE_QUERY');assert.equal(s.events.at(-1).path,'/unknown');assert.ok(!JSON.stringify(s.events).includes('PRIVATE'));
});

test('HTTP duplicate decisions wait for one CLI receipt and repeat its result',async t=>{
 let finish,calls=0;const s=await setup(t,{onDecision:async()=>{calls++;return await new Promise(r=>finish=r)}}),d=await s.enroll(),cookie=await s.login(d);
 const stream=await fetch('http://127.0.0.1:'+s.remote.status().port+'/api/stream',{headers:{Cookie:cookie}}),reader=stream.body.getReader();t.after(()=>reader.cancel());const wire=new TextDecoder().decode((await reader.read()).value),frame=JSON.parse(wire.split('\n').find(x=>x.startsWith('data: ')).slice(6));const answer={id:'one-window',screen_hash:'b'.repeat(64),choice:'deny',connection:frame.connection};
 const first=s.call('/api/approve',{answer},{cookie}),second=s.call('/api/approve',{answer},{cookie});await new Promise(r=>setTimeout(r,30));assert.equal(calls,1);finish({accepted:true,status:'applied',choice:'deny'});assert.equal((await first).json.status,'applied');assert.equal((await second).json.status,'applied');assert.equal((await s.call('/api/approve',{answer},{cookie})).json.accepted,true);assert.equal(calls,1);
});

test('same-tab HTTP stream resumes while a second tab reached through the root conflicts',async t=>{
 const s=await setup(t),d=await s.enroll(),cookie=await s.login(d),url='http://127.0.0.1:'+s.remote.status().port;
 const first=await fetch(url+'/api/stream?client=tab-a',{headers:{Cookie:cookie}}),reader=first.body.getReader();await reader.read();await reader.cancel();await new Promise(r=>setTimeout(r,20));
 const again=await fetch(url+'/api/stream?client=tab-a',{headers:{Cookie:cookie}}),next=again.body.getReader();const wire=new TextDecoder().decode((await next.read()).value),frame=JSON.parse(wire.split('\n').find(x=>x.startsWith('data: ')).slice(6));assert.equal((await s.call('/api/heartbeat',{connection:frame.connection},{cookie})).code,200);assert.equal((await s.call('/',undefined,{cookie})).code,200);
 await assert.rejects(()=>fetch(url+'/api/stream?client=tab-b',{headers:{Cookie:cookie}}));assert.equal((await next.read()).done,true);assert.equal(s.remote.ticketState().valid,false);assert.ok(s.events.some(e=>e.kind==='remote-session-conflict'));
});
test('a quiet old HTTP client is replaced by a reloaded tab while its bearer stays valid',async t=>{
 const s=await setup(t),d=await s.enroll(),cookie=await s.login(d),url='http://127.0.0.1:'+s.remote.status().port;
 const old=await fetch(url+'/api/stream?client=old',{headers:{Cookie:cookie}}),reader=old.body.getReader();await reader.read();s.advance(6001);
 const next=await fetch(url+'/api/stream?client=new',{headers:{Cookie:cookie}}),nextReader=next.body.getReader();t.after(()=>nextReader.cancel());await nextReader.read();assert.equal((await reader.read()).done,true);assert.equal(s.remote.ticketState().valid,true);assert.ok(!s.events.some(e=>e.kind==='remote-session-conflict'));
});
test('the stream emits a periodic named keepalive without any user content',async t=>{
 const s=await setup(t),d=await s.enroll(),cookie=await s.login(d),stream=await fetch('http://127.0.0.1:'+s.remote.status().port+'/api/stream?client=tab',{headers:{Cookie:cookie}}),reader=stream.body.getReader();t.after(()=>reader.cancel());await reader.read();s.advance(5000);const next=new TextDecoder().decode((await reader.read()).value);assert.match(next,/event: keepalive\ndata: \{"at":\d+\}/);
});

test('a failed CLI receipt is not cached so the same window id can be decided again',async t=>{
 let calls=0;const s=await setup(t,{onDecision:async()=>({ok:calls++>0,accepted:calls>1,status:calls>1?'applied':'failed'})}),d=await s.enroll(),cookie=await s.login(d);
 const stream=await fetch('http://127.0.0.1:'+s.remote.status().port+'/api/stream',{headers:{Cookie:cookie}}),reader=stream.body.getReader();t.after(()=>reader.cancel());
 const frame=JSON.parse(new TextDecoder().decode((await reader.read()).value).split('\n').find(line=>line.startsWith('data: ')).slice(6)),answer={id:'same-window',screen_hash:'b'.repeat(64),choice:'deny',connection:frame.connection};
 const first=await s.call('/api/approve',{answer},{cookie});assert.equal(first.json.accepted,false);
 const second=await s.call('/api/approve',{answer},{cookie});assert.equal(second.json.accepted,true);
 const third=await s.call('/api/approve',{answer},{cookie});assert.equal(third.json.accepted,true);assert.equal(calls,2);
});
