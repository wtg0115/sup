// Opt-in loopback server. No listeners, timers or disk access at import time.
import { createServer } from 'node:http';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, openSync, closeSync, fstatSync, readSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { verifyRegistration, verifyAssertion, publicKey } from './remote-auth.mjs';
import { atomicJson, sendCommand } from './runtime.mjs';
import { Screen } from './screen-model.mjs';
import { PHONE_HTML } from './remote-page.mjs';
import {TicketDoor,TICKET_MS,LEASE_MS} from './remote-ticket.mjs';
import { REMOTE_DEFAULT, remoteSetting } from './remote-config.mjs';
export { remoteSetting } from './remote-config.mjs';

export const digest = s => createHash('sha256').update(s).digest('hex');
const random = () => randomBytes(32).toString('base64url');
const answerDigest=answer=>digest(JSON.stringify(answer&&typeof answer==='object'?Object.fromEntries(Object.entries(answer).filter(([k])=>k!=='connection')):answer??null));
export const PAIR_MS = 180000, SESSION_MS = TICKET_MS, CHALLENGE_MS = 60000;
function tail(file, limit = 32768) {
  let fd;
  try { fd = openSync(file, 'r'); const n = fstatSync(fd).size, b = Buffer.alloc(Math.min(n, limit)); const got = readSync(fd, b, 0, b.length, Math.max(0, n - b.length)); return b.subarray(0, got).toString('utf8'); }
  catch { return ''; } finally { if (fd !== undefined) closeSync(fd); }
}
function view(folder) {
  const s = JSON.parse(readFileSync(join(folder, 'state.json'), 'utf8'));
  const screen = new Screen({ rows: 40, cols: 160 });
  if (Number.isSafeInteger(s.generation) && s.generation > 0) screen.feed(tail(join(folder, 'child-' + s.generation, 'pty', 'output.ansi')));
  const text = Array.from({ length: 40 }, (_, i) => screen.text(i)).join('\n').trimEnd();
  const events = tail(join(folder, 'events.jsonl'), 16384).split('\n').flatMap(line => {
    try { const e = JSON.parse(line); return [{ kind: e.kind, at: e.at ?? null, ...(Number.isInteger(e.generation) ? { generation: e.generation } : {}) }]; } catch { return []; }
  }).slice(-15);
  return { screen: text, backend: s.backend, running: s.running, phase: s.phase, usage_labels: s.usage_labels ?? {}, events };
}
function httpError(code,reason) { const error = new Error('remote request denied'); error.status = code; error.reason=reason;return error; }
async function body(req) {
  if (!/^application\/json(?:;|$)/i.test(req.headers['content-type'] ?? '')) throw httpError(415);
  const chunks = []; let size = 0;
  try {
    for await (const chunk of req) { size += chunk.length; if (size > 65536) throw httpError(413); chunks.push(chunk); }
  } catch(error) {
    // A cancelled/truncated HTTP body belongs to this request. Unknown faults still reach fail().
    if(['ECONNRESET','ERR_STREAM_PREMATURE_CLOSE','ABORT_ERR'].includes(error?.code))throw httpError(400,'body-aborted');
    if(['ETIMEDOUT','ERR_HTTP_REQUEST_TIMEOUT'].includes(error?.code))throw httpError(408,'body-timeout');
    throw error;
  }
  try { const data = JSON.parse(Buffer.concat(chunks).toString('utf8')); if (!data || typeof data !== 'object' || Array.isArray(data)) throw 0; return data; } catch { throw httpError(400); }
}
export function createRemote({ folder, credentialFile = join(dirname(dirname(folder)), 'remote', 'credentials.json'), clock = Date.now, log = () => {}, onSession=()=>{}, onError=()=>{}, getView=null, onInput=null, onDecision=null, onReauth=()=>true, getApproval=()=>null }) {
  let server = null, doorServer=null, timer=null, settings = { ...REMOTE_DEFAULT }, pair = null, keys = [], closing = false;
  const tickets=new TicketDoor({clock,log:e=>{const result=log(e);if(result?.then)void safe('audit',()=>result);}}); const challenges = new Map(),decisions=new Map(); let failureStart = 0, failures = 0;
  const event = (kind, extra = {}) => {const result=log({kind:'remote-'+kind,...extra});if(result?.then)void safe('audit',()=>result);};
  const save = () => { mkdirSync(dirname(credentialFile), { recursive: true }); atomicJson(credentialFile, keys); };
  const load = () => {
    keys = existsSync(credentialFile) ? JSON.parse(readFileSync(credentialFile, 'utf8')) : [];
    if (!Array.isArray(keys) || keys.length > 32) throw new Error('등록 공개키 파일을 확인해 줘.');
    for (const key of keys) { publicKey(key); if (typeof key.id !== 'string' || !Number.isInteger(key.signCount) || key.signCount < 0) throw new Error('등록 공개키 형식 오류'); }
  };
  const clean = () => {
    for (const [id, c] of challenges) if (clock() >= c.expires) challenges.delete(id);
    tickets.expire();
  };
  const issue = (purpose, extra = {}) => {
    clean(); if (challenges.size >= 32) throw httpError(429);
    const challenge = { value: random(), expires: clock() + CHALLENGE_MS, used: false, purpose, ...extra };
    challenges.set(challenge.value, challenge); return { challenge: challenge.value, rpId: new URL(settings.origin).hostname, timeout: CHALLENGE_MS, userVerification: 'required', allowCredentials: keys.map(k => ({ type: 'public-key', id: k.id })) };
  };
  const take = (value, purpose) => {
    const challenge = challenges.get(value); challenges.delete(value);
    if (!challenge || challenge.purpose !== purpose || clock() >= challenge.expires) throw httpError(403,'challenge-invalid');
    return challenge;
  };
  const pairing = code => {
    if (!pair || clock() >= pair.expires || typeof code !== 'string' || digest(code) !== pair.codeHash) throw httpError(403);
    return pair;
  };
  const cookieToken=req=>(req.headers.cookie??'').split(';').map(x=>x.trim()).find(x=>x.startsWith('__Host-sup='))?.slice(11);
  const session=req=>tickets.check(cookieToken(req),keys.map(k=>k.id));
  let published=null;const publish=()=>{const value={...tickets.summary(),hash:tickets.ticket?.hash??null,online_until:tickets.connection?.until??null},text=JSON.stringify(value);if(text!==published){const result=onSession(value);if(result?.then)void safe('session',()=>result);published=text;}};
  const screenView=()=>({...view(folder),...getView?.(),approval:getApproval()});
  async function closeDoor(){const old=doorServer;doorServer=null;if(old){old.close();old.closeIdleConnections();}}
  async function fail(error,location){
    if(closing)return;const name=['Error','TypeError','RangeError','SyntaxError','ReferenceError','URIError'].includes(error?.name)?error.name:'Error';
    try{event('error',{name,location});}catch{}try{const result=onError({name,location});if(result?.then)void Promise.resolve(result).catch(()=>{});}catch{}await close();
  }
  async function safe(location,fn){try{return await fn();}catch(error){try{await fail(error,location);}catch{}}}
  const callback=(location,fn)=>(...args)=>{void safe(location,()=>fn(...args));};
  async function tick(){return safe('timer',async()=>{tickets.expire();if(!tickets.doorOpen)await closeDoor();publish();});}
  const checkAssertion = (b, purpose, extraCheck = () => true) => {
    const challenge = take(b.challenge, purpose), credential = keys.find(k => k.id === b.response?.id);
    if (!credential || !extraCheck(challenge, credential)) throw httpError(403,'assertion-binding');
    let result;try{result = verifyAssertion({ challenge, response: b.response, credential, purpose, origin: settings.origin, rpId: new URL(settings.origin).hostname, now: clock() });}catch{throw httpError(403,'assertion-invalid');}
    keys = keys.map(k => k.id === credential.id ? result.credential : k); save(); return result.credential;
  };
  const status = () => ({ enabled: !!server?.listening, host: '127.0.0.1', port: server?.address()?.port ?? null, door_port:doorServer?.listening?doorServer.address().port:null, door_open:!closing&&tickets.doorOpen, session:tickets.summary(), origin: settings.origin, pairing: !closing&&!!pair && clock() < pair.expires });
  async function close() {
    closing = true; pair = null;clearInterval(timer);timer=null;const old=server,oldDoor=doorServer;server=null;doorServer=null;
    try{tickets.close();}catch{}try{publish();}catch{}challenges.clear();decisions.clear();
    for(const listener of [oldDoor,old])if(listener)await new Promise(resolve=>{try{listener.close(resolve);listener.closeAllConnections();}catch{resolve();}});
    if(old)try{event('off');}catch{}
  }
  async function route(req, res, door=false) {
    let parsed;try{parsed=new URL(req.url,'http://loopback');}catch{parsed=new URL('/unknown','http://loopback');}const rawPath=parsed.pathname;
    // Never log attacker-controlled path segments or queries as a covert content channel.
    const auditPath=/^\/(?:door\/)?api\/(?:view|stream|heartbeat|input|approve|quit|(?:reauth|login|register)(?:\/options|\/finish)?)$/.test(rawPath)||['/','/door/'].includes(rawPath)?rawPath:'/unknown';
    const client=parsed.searchParams.get('client');req.url=rawPath;
    if(door&&req.url.startsWith('/door/'))req.url=req.url.slice(5);
    let stage='request-invalid';
    const reply = (code, value, headers = {}) => { res.writeHead(code, { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Type': 'application/json; charset=utf-8', ...headers }); res.end(typeof value === 'string' ? value : JSON.stringify(value)); };
    try {
      if (closing || !server) throw httpError(503,'server-offline');
      if(req.method==='POST'&&req.headers.origin!==settings.origin)throw httpError(403,'origin-mismatch');
      const authPath=/^\/api\/(?:login|register)(?:\/|$)/.test(req.url);
      if(door&&!tickets.doorOpen)throw httpError(403,'door-closed');
      if(!door&&authPath)throw httpError(403,'door-required');
      if(door&&!authPath&&req.url!=='/')throw httpError(404,'route-not-found');
      if(!door&&!authPath)session(req);
      if(!door&&req.url==='/door/')throw httpError(410,'door-closed');
      if (req.method === 'GET' && req.url === '/') {
        reply(200, PHONE_HTML, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'", 'Permissions-Policy': 'publickey-credentials-get=(self), publickey-credentials-create=(self)' }); return;
      }
      if (req.method === 'GET' && req.url === '/api/view') { session(req); reply(200, screenView()); return; }
      if(req.method==='GET'&&req.url==='/api/stream'){
        const token=cookieToken(req);let connection;
        const closeStream=()=>{if(res.headersSent)res.end();else res.destroy();};
        if(client!==null&&!/^[\w-]{1,80}$/.test(client))throw httpError(400,'client-invalid');
        try {connection=tickets.connect(token,keys.map(k=>k.id),closeStream,client);}
        finally {publish();}
        req.setTimeout(0);res.setTimeout(0);res.writeHead(200,{'Content-Type':'text/event-stream','Cache-Control':'no-store','X-Content-Type-Options':'nosniff'});
        let firstFrame=true,lastKeepalive=clock();const send=()=>{try{tickets.check(token,keys.map(k=>k.id));res.write((firstFrame?'retry: '+(LEASE_MS+1000)+'\n':'')+'data: '+JSON.stringify({connection:connection.id,...screenView()})+'\n\n');firstFrame=false;if(clock()-lastKeepalive>=5000){res.write('event: keepalive\ndata: '+JSON.stringify({at:clock()})+'\n\n');lastKeepalive=clock();}}catch(error){if(error.status)res.end();else void safe('stream',()=>{throw error;});}};
        send();const streamTimer=setInterval(callback('stream',send),1000);streamTimer.unref();
        res.on('close',callback('stream-close',()=>{clearInterval(streamTimer);if(client)tickets.detach(connection.id,closeStream);else tickets.disconnect(connection.id);publish();}));res.on('error',callback('stream-error',()=>res.destroy()));return;
      }
      if (req.method !== 'POST') throw httpError(404);
      if (req.headers.origin !== settings.origin) throw httpError(403);
      if (clock() - failureStart >= 60000) { failures = 0; failureStart = clock(); }
      if (failures >= 5&&req.url!=='/api/heartbeat') throw httpError(429,'rate-limited');
      stage='body-invalid';
      const b = await body(req);
      if (closing || !server) throw httpError(503);
      if(door&&!tickets.doorOpen)throw httpError(403);
      if (req.url === '/api/register/options') {
        const p = pairing(b.code); if (keys.length >= 32) throw httpError(409);
        reply(200, { ...issue('register', { pairId: p.id }), user: { id: random(), name: 'sup-owner', displayName: '내 Supervisor' }, rp: { id: new URL(settings.origin).hostname, name: 'Supervisor' }, pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }], attestation: 'none', authenticatorSelection: { userVerification: 'required' } }); return;
      }
      if (req.url === '/api/register') {
        const p = pairing(b.code), challenge = take(b.challenge, 'register');
        if (challenge.pairId !== p.id || keys.some(k => k.id === b.response?.id)) throw httpError(403);
        const result = verifyRegistration({ response: b.response, challenge, purpose: 'register', origin: settings.origin, rpId: new URL(settings.origin).hostname, now: clock() });
        reply(200, { ...issue('register-proof', { pairId: p.id, credential: result.credential }), allowCredentials: [{ id: result.credential.id, type: 'public-key' }] }); return;
      }
      if (req.url === '/api/register/finish') {
        const p = pairing(b.code), challenge = take(b.challenge, 'register-proof');
        if (challenge.pairId !== p.id || keys.some(k => k.id === challenge.credential?.id)) throw httpError(403);
        const result = verifyAssertion({ response: b.response, credential: challenge.credential, challenge, purpose: 'register-proof', origin: settings.origin, rpId: new URL(settings.origin).hostname, now: clock() });
        keys.push(result.credential); save(); pair = null; event('paired'); reply(200, { ok: true }); return;
      }
      if (req.url === '/api/login/options') { reply(200, issue('login')); return; }
      if (req.url === '/api/login') {
        if(!tickets.doorOpen)throw httpError(403);
        const credential = checkAssertion(b, 'login');const token=tickets.login(credential.id);publish();event('login-success');
        reply(200,{ok:true},{'Set-Cookie':'__Host-sup='+token+'; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age='+SESSION_MS/1000});void safe('door-close',closeDoor);return;
      }
      const s = session(req);
      if(req.url==='/api/heartbeat'){tickets.heartbeat(b.connection);publish();reply(200,{ok:true});return;}
      if (req.url === '/api/reauth/options') { if(onDecision&&!tickets.online)throw httpError(403,'session-offline');if(onDecision&&b.answer?.connection!==tickets.connection?.id)throw httpError(403,'connection-mismatch');if(onDecision&&!onReauth(b.answer,s))throw httpError(409,'approval-changed');reply(200, { ...issue('approve', { sessionHash: s.hash, answerHash: answerDigest(b.answer) }), allowCredentials: [{ id: s.id, type: 'public-key' }] }); return; }
      if (req.url === '/api/approve') {
        if(onDecision){
          if(Object.keys(b).some(k=>!['answer','challenge','response'].includes(k))||typeof b.answer?.id!=='string')throw httpError(403,'answer-invalid');
          stage='approval-changed';const decisionKey=digest(s.hash+':'+b.answer.id),prior=decisions.get(decisionKey);
          if(prior){reply(202,{ok:true,...await prior});return;}
          if(!tickets.online)throw httpError(403,'session-offline');if(b.answer?.connection!==tickets.connection?.id)throw httpError(403,'connection-mismatch');
          let stepUp=false;if(b.challenge!==undefined||b.response!==undefined){checkAssertion(b,'approve',(c,k)=>c.sessionHash===s.hash&&k.id===s.id&&c.answerHash===answerDigest(b.answer));stepUp=true;}
          stage='approval-changed';
          const result=Promise.resolve().then(()=>onDecision(b.answer,s,{stepUp}));decisions.set(decisionKey,result);
          try{const outcome=await result;if(outcome?.accepted===false)decisions.delete(decisionKey);reply(202,{ok:true,...outcome});}catch(error){decisions.delete(decisionKey);throw error;}
          // Bound receipt memory; old window IDs cannot be reused by the broker.
          if(decisions.size>64)decisions.delete(decisions.keys().next().value);return;
        }
        checkAssertion(b, 'approve', (c, k) => c.sessionHash === s.hash && k.id === s.id && c.answerHash === answerDigest(b.answer));
        event('command', { type: 'approve', length: typeof b.answer === 'string' ? b.answer.length : 0 }); reply(501, { message: '승인 답하기는 아직 연결하지 않았어.' }); return;
      }
      if (req.url === '/api/input') { if(!onInput||!tickets.online||b.connection!==tickets.connection?.id)throw httpError(403,'connection-mismatch');stage='input-boundary';await onInput(b,s);reply(202,{ok:true}); return; }
      if (req.url === '/api/quit') {
        // Only one normal quit per server lifetime. A repeat must not become the existing second-press force quit.
        if (remoteQuit) throw httpError(409);
        const id = sendCommand(folder, 'quit'); remoteQuit = true; event('command', { type: 'quit', length: 0 }); reply(202, { ok: true, id }); return;
      }
      throw httpError(404,'route-not-found');
    } catch (error) {
      if(!Number.isInteger(error.status)){try{if(!res.destroyed&&!res.writableEnded)reply(503,{message:'원격 오류로 꺼졌어. PC에서 다시 켜 줘.',reason:'remote-error'});}finally{await fail(error,'request');}return;}
      const code = error.status ?? 403,reason=error.reason??stage;
      event('denied',{method:['GET','POST','HEAD','OPTIONS'].includes(req.method)?req.method:'OTHER',path:auditPath,status:code,reason});
      if (code !== 429 && code >= 400 && req.method === 'POST') { if (clock() - failureStart >= 60000) { failureStart = clock(); failures = 0; } failures++;if(req.url==='/api/login')event('login-failure'); }
      if(res.destroyed||res.writableEnded)return;
      const message=error.publicMessage??({ 'ticket-invalid':'통행증이 없어. PC에서 sup remote on으로 문을 열어 줘.','session-conflict':'두 번째 탭 연결로 양쪽 통행증을 폐기했어. PC에서 문을 다시 열어 줘.','session-offline':'폰 연결이 끊겼어. 자동 재접속 뒤 다시 시도해 줘.','connection-mismatch':'연결이 달라졌어. 재접속 뒤 다시 시도해 줘.','challenge-invalid':'패스키 확인 시간이 지났어. 다시 시도해 줘.','assertion-binding':'승인 내용이 바뀌었어. 새 창에서 다시 확인해 줘.','assertion-invalid':'패스키를 확인하지 못했어. 다시 시도해 줘.','approval-changed':'승인 창이나 입력 상태가 바뀌었어. 새 창을 확인해 줘.','door-closed':'로그인 문이 닫혔어. 기존 탭을 쓰거나 PC에서 문을 다시 열어 줘.','rate-limited':'실패가 많아. 1분 뒤 다시 해 줘.'}[reason]??'요청을 확인하지 못했어. 연결과 현재 화면을 확인해 줘.');
      if(req.method==='GET'&&['/','/door/'].includes(rawPath)){reply(code,'<!doctype html><meta charset="utf-8"><p id="error"></p><script>document.getElementById("error").textContent='+JSON.stringify(message)+'</script>',{'Content-Type':'text/html; charset=utf-8'});return;}
      reply(code,{message,reason});
    }
  }
  let remoteQuit = false;
  return { status, close, tick, ticketState:()=>tickets.summary(), inspect: () => ({ sessions: tickets.ticket?[[tickets.ticket.hash,{id:tickets.ticket.id,expires:tickets.ticket.expires}]]:[], challenges: challenges.size }),
    async command(value) {
      if (value.action === 'status') return { ok: true, ...status(), message: server?.listening ? '원격 켜짐' : '원격 꺼짐' };
      if (value.action === 'off') { await close(); return { ok: true, message: '원격을 껐어.' }; }
      if (value.action === 'on') {
        const next = remoteSetting({ interactive: { remote: { ...value.settings, enabled: true } } });
        if(server)await close();
        settings=next;load();closing=false;remoteQuit=false;tickets.open();publish();
        const listen=async(port,isDoor)=>{const listener=createServer(callback('request', (req,res)=>route(req,res,isDoor)));listener.requestTimeout=10000;listener.headersTimeout=10000;listener.maxConnections=32;
          await new Promise((resolve,reject)=>{listener.once('error',reject);listener.listen(port,'127.0.0.1',resolve);});listener.on('error',callback('listener',error=>fail(error,'listener')));return listener;};
        try{server=await listen(settings.port===0?0:(settings.mainPort??43128),false);doorServer=await listen(settings.port,true);}
        catch(error){await close();throw error;}
        timer=setInterval(()=>{void tick();},250);timer.unref();event('on');return {ok:true,...status(),message:'문을 10분 열었어. 등록은 PC에서 sup remote pair.'};
      }
      if (['devices', 'remove'].includes(value.action)) {
        if (!server) load();
        if (value.action === 'devices') return { ok: true, devices: keys.map(k => ({ id: k.id, algorithm: k.algorithm })), message: '등록된 기기 ' + keys.length + '개' };
        if (!keys.some(k => k.id === value.deviceId)) throw new Error('등록된 기기 ID가 아니야.');
        keys = keys.filter(k => k.id !== value.deviceId); save(); tickets.revoke(); publish(); challenges.clear(); pair = null; event('device-removed');
        return { ok: true, message: '기기 등록과 모든 원격 세션을 해제했어.' };
      }
      if (!server?.listening) throw new Error('먼저 sup remote on -Origin HTTPS주소 로 켜 줘.');
      if (value.action === 'pair') {
        if(!tickets.doorOpen)throw new Error('PC에서 sup remote on으로 문을 다시 열어 줘.');
        if (!/^[a-f0-9]{64}$/.test(value.codeHash)) throw new Error('등록 코드가 없어.');
        challenges.clear(); pair = { codeHash: value.codeHash, id: random(), expires: clock() + PAIR_MS }; event('pair-window');
        return { ok: true, message: '3분 동안 한 기기만 등록할 수 있어.' };
      }
      throw new Error('remote on|off|status|pair|devices|remove -Device ID');
    }
  };
}
