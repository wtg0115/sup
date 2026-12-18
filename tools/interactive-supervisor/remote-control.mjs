import { platform as defaultPlatform } from './platform.mjs';
import {createHash} from 'node:crypto';import {connect} from 'node:net';
export const contentDigest=text=>createHash('sha256').update(text).digest('hex');
export const remoteValid=(s,now=Date.now())=>s?.valid===true&&typeof s.hash==='string'&&/^[a-f0-9]{64}$/.test(s.hash)&&Number.isFinite(s.expires)&&s.expires>now;
export const remoteOnline=(s,now=Date.now())=>remoteValid(s,now)&&s.online===true&&Number.isFinite(s.online_until)&&s.online_until>now;
export function remoteInputPlan({away,session,transport:t,normalInput,outputBytes,body,now=Date.now()}){
 if(!away||!remoteOnline(session,now)||!normalInput||!t?.alive||t.pc_input_blocked!==true||t.locked||t.protocol_pending||!Number.isSafeInteger(t.pid)||t.pid<=0||!Number.isSafeInteger(t.input_epoch)||t.input_epoch<0||!Number.isFinite(t.last_output_at)||!Number.isSafeInteger(outputBytes)||outputBytes<=0)return null;
 if(!body||Object.keys(body).some(k=>!['text','submit','connection'].includes(k))||typeof body.text!=='string'||typeof body.submit!=='boolean'||!body.text.isWellFormed()||/[\x00-\x08\x0b-\x1f\x7f]/.test(body.text))return null;
 const length=Buffer.byteLength(body.text);if(length>16384||(!length&&!body.submit))return null;
 return {payload:{type:'remote-input',text:body.text,submit:body.submit,session_hash:session.hash,pid:t.pid,expect_input_epoch:t.input_epoch,expect_output_at:t.last_output_at,expect_output_bytes:outputBytes,expires_at:now+1000},audit:{kind:'remote-input',length,sha256:contentDigest(body.text),classification:'text'}};
}
// Memory-only transport: never serializes the request into a filesystem queue or an error message.
function strictReceipt(bytes,value){
 if(bytes.length>65536||bytes.indexOf(10)!==bytes.length-1||bytes.subarray(0,3).equals(Buffer.from([239,187,191])))throw Error();
 const text=new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,-1)),result=JSON.parse(text),keys=[];
 // All allowed fields are primitives. Scan string tokens to reject even escaped duplicate keys.
 for(let i=0;i<text.length;i++)if(text[i]==='"'){
   const begin=i++;for(;i<text.length;i++){if(text[i]==='\\'){i++;continue;}if(text[i]==='"')break;}
   let next=i+1;while(/\s/.test(text[next]??'')&&next<text.length)next++;
   if(text[next]===':')keys.push(JSON.parse(text.slice(begin,i+1)));
 }
 const allowed=['id','nonce','accepted','reason','input_epoch','paste_id'];
 if(!result||Array.isArray(result)||keys.length!==6||new Set(keys).size!==6||keys.some(k=>!allowed.includes(k))
   ||result.id!==value.id||result.nonce!==value.nonce||typeof result.accepted!=='boolean'
   ||!Number.isSafeInteger(result.input_epoch)||result.input_epoch<0
   ||!['remote-written','refused','write-uncertain'].includes(result.reason)
   ||result.accepted!==(result.reason==='remote-written')
   ||result.paste_id!==null&&(typeof result.paste_id!=='string'||!result.paste_id.isWellFormed()||result.paste_id.length>128)
   ||result.accepted&&(result.input_epoch!==value.expect_input_epoch+1||result.paste_id!==(value.type==='remote-input'?value.id:null)))throw Error();
 return result;
}
export function memoryRequest(pipe,value,{timeout=1500,platform=defaultPlatform,relay=null}={}){return new Promise((resolve,reject)=>{
 let socket,timer,deadline=null,bytes=0,ended=false,strict=relay?.endpoint?.kind==='unix',attempted=false;const chunks=[];
 const finish=(error,result)=>{if(ended)return;ended=true;if(error&&strict&&attempted&&relay?.identity)relay.identity.fault=true;clearTimeout(timer);socket?.destroy();error?reject(new Error('remote relay unavailable')):resolve(result);};
 try{
   const endpoint=platform.relayEndpoint(relay,pipe);strict=endpoint.kind==='unix';const wire=strict?Buffer.from(JSON.stringify(value)+'\n'):null;
   if(typeof endpoint.path!=='string'||strict&&(wire.length>65536||!['remote-input','remote-submit'].includes(value.type)
     ||typeof value.id!=='string'||!value.id.length||value.id.length>128||!value.id.isWellFormed()
     ||typeof value.nonce!=='string'||!value.nonce.length||value.nonce.length>128||!value.nonce.isWellFormed()
     ||typeof value.text==='string'&&!value.text.isWellFormed()))return finish(true);
   attempted=true;socket=connect({path:endpoint.path});
   if(strict){deadline=performance.now()+Math.min(timeout,1500);timer=setTimeout(()=>finish(true),Math.min(timeout,1500));}else socket.setTimeout(timeout,()=>finish(true));
   socket.on('error',()=>finish(true));socket.on('connect',()=>socket.write(strict?wire:JSON.stringify(value)+'\n'));
   socket.on('data',chunk=>{
     bytes+=chunk.length;if(bytes>(strict?65536:4*1024*1024)||strict&&performance.now()>=deadline)return finish(true);chunks.push(chunk);
     if(!strict){const text=Buffer.concat(chunks).toString('utf8'),end=text.indexOf('\n');if(end>=0){try{finish(false,JSON.parse(text.slice(0,end)))}catch{finish(true)}}}
   });
   socket.on('end',()=>{if(ended)return;if(!strict)return finish(true);try{platform.relayEndpoint(relay,pipe);const result=strictReceipt(Buffer.concat(chunks),value);if(performance.now()>=deadline)throw Error();finish(false,result);}catch{finish(true)}});
 }catch{finish(true);}
 });}
