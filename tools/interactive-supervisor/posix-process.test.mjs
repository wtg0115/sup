import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {createPosixPlatform,posixPlatform} from './platform-posix.mjs';
import {processDelta,CPU_SAMPLE_MS} from './process-model.mjs';
import {ProcessWatch} from './process-watch.mjs';
import {until} from './posix-runtime-harness.mjs';
const options={skip:process.platform==='win32'&&'POSIX ps/rules는 WSL에서 검증',timeout:30000};
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const row=(pid,ppid,name='worker',time='00:02',state='S',date='Thu Nov 19 11:12:13 2026')=>`${pid} ${ppid} ${date} ${state} ${time} ${name}\n`;
test('POSIX process reader returns descendants and unknown on malformed ps',options,async t=>{
 let calls=0;const output=row(100,1,'root')+row(101,100,'/private/worker with spaces')+row(102,101,'child')+row(103,1,'unrelated');
 const platform=createPosixPlatform({execute:async(file,args,opts)=>{calls++;assert.equal(file,'/bin/ps');assert.deepEqual(args,['-axo','pid=,ppid=,lstart=,state=,time=,comm=']);assert.equal(opts.shell,false);assert.equal(opts.timeout,5000);assert.equal(opts.maxBuffer,8*1024*1024);assert.equal(opts.env.LC_ALL,'C');assert.equal(opts.env.TZ,'UTC0');assert.equal(opts.env.PATH,process.env.PATH);return{stdout:output};}});
 const snapshot=await platform.readProcesses(100);assert.equal(snapshot.ok,true);assert.equal(calls,1);assert.deepEqual(snapshot.processes.map(p=>p.pid),[101,102]);assert.equal(snapshot.processes[0].name,'/private/worker with spaces');assert.equal(snapshot.root.started_at,Date.UTC(2026,10,19,11,12,13));assert.equal(snapshot.root.started_at_precision_ms,1000);assert.equal(snapshot.root.cpu_ms,2000);assert.equal(snapshot.root.command_length,null);assert.equal(snapshot.root.command_sha256,null);
 assert.deepEqual((await platform.readProcesses(100,{excluded:[101]})).processes,[]);
 assert.equal((await platform.readProcesses(100,{excluded:[100]})).ok,false);
 const spaced=await createPosixPlatform({execute:async()=>({stdout:row(100,1,'  worker trailing  ')})}).readProcesses(100);assert.equal(spaced.root.name,'  worker trailing  ');
 for(const bad of['',row(1,0),output+row(100,1),row(100,1,'root','00:00','Z'),row(100,1)+row(101,100,'child','00:00','Z'),row(100,1,'root','00:02','S','Thu Feb 30 11:12:13 2026'),row('9007199254740992',1),output+'malformed private stdout\n']){
  const failed=await createPosixPlatform({execute:async()=>({stdout:bad})}).readProcesses(100);assert.equal(failed.ok,false);assert.equal(failed.processes,null);assert.equal(JSON.stringify(failed).includes('private stdout'),false);
 }
 for(const code of['ETIMEDOUT','EACCES','ENOENT']){const failed=await createPosixPlatform({execute:async()=>{throw Object.assign(Error('PRIVATE_PS_ERROR'),{code});}}).readProcesses(100);assert.equal(failed.ok,false);assert.equal(JSON.stringify(failed).includes('PRIVATE_PS_ERROR'),false);}
 assert.equal((await createPosixPlatform({execute:async()=>({stdout:output,stderr:'permission warning'})}).readProcesses(100)).ok,false);
 assert.equal((await createPosixPlatform({execute:async()=>({stdout:row(100,1)+row(101,100,'child','00:00','S','Wed Nov 18 11:12:13 2026')})}).readProcesses(100)).ok,false);
 for(const[time,expected]of[['123:45.12',7425120],['1:02:03.004',3723004],['2-01:02:03',176523000],['-00:01',null],['NaN',null],['00:60',null],['9'.repeat(80)+':00',null]]){const s=await createPosixPlatform({execute:async()=>({stdout:row(100,1,'root',time)})}).readProcesses(100);assert.equal(s.ok,true);assert.equal(s.root.cpu_ms,expected,time);}
 const child=spawn(process.execPath,[fileURLToPath(new URL('./fixtures/posix-process-tree.mjs',import.meta.url))],{stdio:['pipe','pipe','pipe']});let text='',error='';child.stdout.on('data',b=>text+=b);child.stderr.on('data',b=>error+=b);const closed=new Promise(resolve=>child.once('close',resolve));t.after(async()=>{if(child.exitCode===null)child.stdin.write('finish\n');await closed;assert.equal(error,'');});
 await until(()=>text.includes('\n'));const ids=JSON.parse(text.split('\n')[0]);await sleep(1100);
 const real=await posixPlatform.readProcesses(ids.root);assert.equal(real.ok,true);assert.ok(real.processes.some(p=>p.pid===ids.leaf));assert.equal(JSON.stringify(real).includes('private-argv-'),false);assert.equal(real.root.pid,ids.root);
 child.stdin.write('drop\n');await until(()=>text.includes('"gone"'));const empty=await posixPlatform.readProcesses(ids.root);assert.equal(empty.ok,true);assert.equal(empty.processes.length,0);
 child.stdin.write('finish\n');await closed;assert.equal((await posixPlatform.readProcesses(ids.root)).ok,false);
});
test('POSIX process rules never fold exe or ignore conhost',options,async()=>{
 const rules=posixPlatform.processRules({process_shells:['powershell.exe']}),root={pid:1,ppid:0,name:'root',started_at:0},base={ok:true,at:2000,root,processes:[]};
 assert.equal(rules.imageKey('/tmp/Bash.exe'),'Bash.exe');assert.equal(rules.imageKey('/tmp/Foo\\bar.exe'),'Foo\\bar.exe');assert.equal(rules.isShell({name:'/bin/bash'}),true);assert.equal(rules.isShell({name:'BASH'}),false);assert.equal(rules.isShell({name:'bash.exe'}),false);
 for(const name of['conhost','conhost.exe','CONHOST.EXE'])assert.equal(rules.isDisplayConsole(name),false);
 const processes=['codex-arbitrary','conhost','node_repl'].map((name,i)=>({pid:10+i,ppid:1,name,started_at:3000}));
 assert.equal(processDelta(base,{...base,at:4000,processes},{rules,helperPrefix:'codex-',toolParts:['node_repl']}).count,3);
 const host={pid:20,ppid:1,name:'codex-code-mode-host',started_at:1000},node={pid:21,ppid:20,name:'node_repl',started_at:3000};assert.equal(processDelta({...base,processes:[host]},{...base,at:4000,processes:[host,node]},{rules,helperPrefix:'codex-',toolParts:['node_repl']}).count,1,'unverified executable combinations stay counted');
 assert.equal(processDelta(base,{...base,root:{...root,name:'replacement'}},{rules}).count,null);
 const old={...processes[0],started_at:1000},start={...base,processes:[old]};assert.equal(processDelta(start,{...base,processes:[{...old,name:'replacement'}]},{rules}).count,null);
 const events=[],p={pid:11,ppid:1,name:'codex-arbitrary',started_at:1000,started_at_precision_ms:1000};
 const w=new ProcessWatch(async()=>({...base,processes:[p]}),e=>events.push(e),{rules:()=>rules});w.observe({pid:1,turn:1500,stop:2500,quiet:true});await until(()=>!w.busy);w.observe({pid:1,turn:1500,stop:2500,quiet:true});await until(()=>!w.busy);assert.equal(w.decision().count,1,'overlapping creation second is never absorbed into baseline');
 w.locked();await until(()=>!w.busy);assert.equal(w.decision().count,1);assert.ok(events.some(e=>e.when==='locked'));
});
test('coarse POSIX CPU does not prove idle shell',options,async()=>{
 const rules=posixPlatform.processRules(),root={pid:1,ppid:0,name:'root',started_at:0},shell={pid:2,ppid:1,name:'bash',started_at:3000,cpu_ms:0,cpu_precision_ms:1000},base={ok:true,at:2000,root,processes:[]};
 assert.equal(rules.allowIdleShell(shell,shell),false);const first={...base,at:4000,processes:[shell]};await sleep(CPU_SAMPLE_MS);const end={...first,at:4000+CPU_SAMPLE_MS};assert.equal(processDelta(base,end,{rules,previous:first}).count,1);
});
