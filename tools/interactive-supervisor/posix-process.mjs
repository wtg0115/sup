import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {posix} from 'node:path';
const executeFile=promisify(execFile),months=['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'],week=['Sun','Mon','Tue','Wed','Thu','Fri','Sat'];
function cpu(text){
 if(text.length>64)return {cpu_ms:null,cpu_precision_ms:null};
 const m=/^(?:(\d+)-)?(\d+):(\d{2})(?::(\d{2}))?(?:\.(\d{1,9}))?$/.exec(text);
 if(!m||Number(m[3])>59||m[4]&&Number(m[4])>59||m[1]&&(!m[4]||Number(m[2])>23))return {cpu_ms:null,cpu_precision_ms:null};
 const seconds=m[4]?BigInt(m[2])*3600n+BigInt(m[3])*60n+BigInt(m[4]):BigInt(m[2])*60n+BigInt(m[3]);
 const ms=((m[1]?BigInt(m[1])*86400n:0n)+seconds)*1000n+BigInt((m[5]??'').padEnd(3,'0').slice(0,3));
 return ms>BigInt(Number.MAX_SAFE_INTEGER)?{cpu_ms:null,cpu_precision_ms:null}:{cpu_ms:Number(ms),cpu_precision_ms:m[5]?10**Math.max(0,3-m[5].length):1000};
}
function parse(stdout){
 const list=[],ids=new Set();
 for(const line of stdout.split(/\r?\n/).filter(s=>s.trim())){
  const m=/^\s*(\d+)\s+(\d+)\s+([A-Za-z]{3})\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s+(\S+)\s+(\S+)[ \t](.+)$/.exec(line);
  if(!m)throw Error();const pid=Number(m[1]),ppid=Number(m[2]),month=months.indexOf(m[4]),day=Number(m[5]),hour=Number(m[6]),minute=Number(m[7]),second=Number(m[8]),year=Number(m[9]);
  const started=Date.UTC(year,month,day,hour,minute,second),date=new Date(started);
  if(!Number.isSafeInteger(pid)||pid<=0||!Number.isSafeInteger(ppid)||ppid<0||ids.has(pid)||month<0||year<1970||hour>23||minute>59||second>59
   ||date.getUTCFullYear()!==year||date.getUTCMonth()!==month||date.getUTCDate()!==day||week[date.getUTCDay()]!==m[3]
   ||!/^[RSDTtZWIXPKU][A-Za-z<+]*$/.test(m[10])||/[\x00-\x1f\x7f]/.test(m[12]))throw Error();
  ids.add(pid);list.push({pid,ppid,name:m[12],state:m[10],started_at:started,started_at_precision_ms:1000,...cpu(m[11]),command_length:null,command_sha256:null});
 }
 return list;
}
export async function readPosixProcesses(rootPid,{excluded=[],execute=executeFile,env=process.env}={}){
 const start=performance.now(),fail=reason=>({ok:false,reason,at:Date.now(),elapsed_ms:Math.max(0,performance.now()-start),root:null,processes:null});
 if(!Number.isSafeInteger(rootPid)||rootPid<=0)return fail('root-unread');
 try{
  const {stdout,stderr}=await execute('/bin/ps',['-axo','pid=,ppid=,lstart=,state=,time=,comm='],{encoding:'utf8',timeout:5000,maxBuffer:8*1024*1024,shell:false,env:{...env,LC_ALL:'C',TZ:'UTC0'}});
  if(typeof stdout!=='string'||stderr?.trim())return fail('query-failed-or-timeout');
  const list=parse(stdout),root=list.find(p=>p.pid===rootPid);if(!root||excluded.includes(rootPid)||root.state.startsWith('Z'))return fail('root-unread');
  const children=new Map();for(const p of list){const group=children.get(p.ppid)??[];group.push(p);children.set(p.ppid,group);}
  const queue=[root],seen=new Set([rootPid]),processes=[];
  for(let i=0;i<queue.length;i++)for(const p of children.get(queue[i].pid)??[]){
   if(excluded.includes(p.pid))continue;
   if(seen.has(p.pid)||p.started_at<queue[i].started_at||p.state.startsWith('Z'))return fail('process-unread');
   seen.add(p.pid);processes.push(p);queue.push(p);
  }
  return {ok:true,at:Date.now(),elapsed_ms:Math.max(0,performance.now()-start),root,processes};
 }catch{return fail('query-failed-or-timeout');}
}
const imageKey=name=>typeof name==='string'?posix.basename(name):'';
const shells=new Set(['sh','bash','zsh','dash','ksh','fish']);
export function posixProcessRules(){return Object.freeze({
 imageKey,helperKey:value=>value,isConsole:()=>false,isHelperConsole:()=>false,isDisplayConsole:()=>false,
 isShell:p=>shells.has(imageKey(p.name)),allowIdleShell:()=>false,allowHelpers:false,allowToolParts:false,
 isBaseline:(p,turn)=>p.started_at+(p.started_at_precision_ms??1000)<=turn,
 snapshotsCompatible(start,end){
  const old=new Map([start.root,...start.processes].map(p=>[p.pid,p]));
  return [end.root,...end.processes].every(p=>{const before=old.get(p.pid);return !p.state?.startsWith('Z')&&(!before||before.started_at!==p.started_at||before.ppid===p.ppid&&before.name===p.name);});
 },
});}
