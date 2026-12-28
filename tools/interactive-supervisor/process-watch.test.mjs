import test from 'node:test';
import assert from 'node:assert/strict';
import { ProcessWatch, PROCESS_RETRY_MS } from './process-watch.mjs';
import { readProcesses } from './platform-process.mjs';
const wait=()=>new Promise(r=>setImmediate(r));
const snap=(processes=[])=>({ok:true,root:{pid:1,ppid:0,started_at:1},processes,elapsed_ms:1});

test('same turn and stop retain running while retrying but never retain ready or cross a stop',async()=>{
  let pending=null,hold=false;
  const live=snap([{pid:10,ppid:1,started_at:101,name:'node.exe'}]);
  const w=new ProcessWatch(()=>hold?new Promise(r=>pending=r):Promise.resolve(live),()=>{});
  w.observe({pid:1,turn:100,stop:200,quiet:true});assert.equal(w.decision().reason,'background-unread');await wait();
  w.observe({pid:1,turn:100,stop:200,quiet:true});await wait();assert.equal(w.decision().count,1);
  hold=true;w.observe({pid:1,turn:100,stop:200,quiet:true,now:w.lastAt+PROCESS_RETRY_MS});await wait();
  assert.equal(w.decision().reason,'background-running');assert.equal(w.decision().ready,false);
  pending(snap());await wait();assert.equal(w.decision().ready,true);
  w.observe({pid:1,turn:100,stop:200,quiet:true,now:w.lastAt+PROCESS_RETRY_MS});await wait();assert.equal(w.decision().reason,'background-unread');
  w.observe({pid:1,turn:100,stop:201,quiet:true});assert.equal(w.decision().ready,false);pending(snap());await wait();assert.equal(w.decision().reason,'background-unread');
  hold=false;w.observe({pid:1,turn:100,stop:201,quiet:true});await wait();assert.equal(w.decision().count,1);
  hold=true;w.observe({pid:1,turn:100,stop:202,quiet:true});await wait();assert.equal(w.decision().reason,'background-unread');
  pending(live);await wait();assert.equal(w.decision().reason,'background-running');
  hold=true;w.observe({pid:1,turn:300,stop:400,quiet:true});await wait();assert.equal(w.decision().reason,'background-unread');
  pending(snap());await wait();assert.equal(w.decision().ready,false,'a start read is never end evidence');
});

test('watch uses active helper profile and exposes only two counted image names without paths',async()=>{
  let profile={process_helper_prefix:'codex-'};const events=[];
  const processes=[{pid:10,ppid:1,started_at:101,name:'codex-code-mode-host.exe'},
    {pid:11,ppid:10,started_at:102,name:'conhost.exe'},
    ...['C:/private/node.exe',String.raw`C:\private\powershell.exe`,'third.exe'].map((name,i)=>({pid:20+i,ppid:10,started_at:103+i,name}))];
  const w=new ProcessWatch(async()=>snap(processes),e=>events.push(e),{profile:()=>profile});
  const observe=async()=>{w.observe({pid:1,turn:100,stop:200,quiet:true});await wait();w.observe({pid:1,turn:100,stop:200,quiet:true});await wait();};
  await observe();assert.equal(w.decision().count,3);assert.deepEqual(w.countedNames(),['node.exe','powershell.exe']);
  assert.equal(events.at(-1).new_processes[0].helper,true);
  profile={};w.reset();await observe();assert.equal(w.decision().count,5,'another CLI does not exclude matching helper names');
});
test('late baseline never absorbs live commands, thirty second rechecks and an old command survives the next turn',async()=>{
  let count=2, calls=0;const events=[];
  const w=new ProcessWatch(async()=>{calls++;return snap(Array.from({length:count},(_,i)=>({pid:10+i,ppid:1,started_at:101,name:'node.exe'})));},e=>events.push(e));
  w.observe({pid:1,turn:100,stop:200,quiet:true});await wait();
  w.observe({pid:1,turn:100,stop:200,quiet:true});await wait();assert.equal(w.decision().count,2);
  const before=calls;w.observe({pid:1,turn:100,stop:200,quiet:true,now:w.lastAt+PROCESS_RETRY_MS-1});assert.equal(calls,before);
  count=1;w.observe({pid:1,turn:100,stop:200,quiet:true,now:w.lastAt+PROCESS_RETRY_MS});await wait();assert.equal(w.decision().count,1);
  w.observe({pid:1,turn:300,stop:400,quiet:true});await wait();w.observe({pid:1,turn:300,stop:400,quiet:true});await wait();assert.equal(w.decision().count,1);
  count=0;w.locked();await wait();assert.equal(w.decision().ready,true);assert.ok(events.some(e=>e.when==='locked'));
  let fail=true; const q=new ProcessWatch(async()=>{if(fail){fail=false;return {ok:false};}return snap([{pid:10,ppid:1,started_at:101}]);},()=>{});
  q.observe({pid:1,turn:100,stop:200,quiet:true});await wait();q.observe({pid:1,turn:300,stop:400,quiet:true});await wait();q.observe({pid:1,turn:300,stop:400,quiet:true});await wait();assert.equal(q.decision().count,1);
});
test('process reads fail closed for timeout malformed root and unsupported platform',async()=>{
  const options={execute:async()=>{throw new Error('timeout');}};
  assert.equal((await readProcesses(1,options)).ok,false);
  assert.equal((await readProcesses(1,{platform:'darwin'})).ok,false);
  assert.equal((await readProcesses(1,{execute:async()=>({stdout:'{}'})})).ok,false);
  const s=await readProcesses(1,{execute:async()=>({stdout:JSON.stringify([{pid:1,ppid:0,started_at:1,command_line:'private prompt'}])})});
  assert.equal(s.ok,true);assert.equal(JSON.stringify(s).includes('private prompt'),false);
});
test('a late result from an earlier generation cannot authorize its successor',async()=>{
  let resolve;const w=new ProcessWatch(()=>new Promise(r=>resolve=r),()=>{});
  w.observe({pid:1,turn:100,stop:200,quiet:true});await wait();w.reset();resolve(snap());await wait();assert.equal(w.decision().ready,false);
});

test('idle shell sampling under end and lock logs identities CPU and excluded console',async()=>{
  let at=0;const events=[];
  const w=new ProcessWatch(async()=>({...snap([{pid:10,ppid:1,started_at:101,name:'powershell.exe',cpu_ms:4},{pid:11,ppid:10,started_at:102,name:'conhost.exe',cpu_ms:0}]),at}),e=>events.push(e),{shells:['powershell.exe'],delay:async ms=>{at+=ms;}});
  w.observe({pid:1,turn:100,stop:200,quiet:true});await wait();w.observe({pid:1,turn:100,stop:200,quiet:true});await wait();
  assert.equal(w.decision().count,0);w.locked();await wait();assert.equal(w.decision().ready,true);
  const p=events.at(-1).new_processes;assert.equal(p[1].parent_name,'powershell.exe');assert.equal(p[1].depth,2);assert.equal(p[0].has_live_child,true);assert.equal(p[0].cpu_ms,4);assert.equal(p[0].counted,false);
});

test('completed nodes are rechecked at thirty seconds leaving time for CPU samples and locked reads within a minute',async()=>{
 let live=true;const w=new ProcessWatch(async()=>snap(live?[{pid:10,ppid:1,started_at:101,name:'node.exe'}]:[]),()=>{});
 w.observe({pid:1,turn:100,stop:200,quiet:true});await wait();w.observe({pid:1,turn:100,stop:200,quiet:true});await wait();assert.equal(w.decision().count,1);
 live=false;w.observe({pid:1,turn:100,stop:200,quiet:true,now:w.lastAt+30000});await wait();assert.equal(w.decision().count,0);
});

test('counted names prefer leaf work and never offer console hosts',async()=>{
 const ps=[{pid:10,ppid:1,started_at:101,name:'powershell.exe'},
 {pid:11,ppid:10,started_at:102,name:'conhost.exe'},
 {pid:12,ppid:10,started_at:103,name:'node.exe'}];
 const w=new ProcessWatch(async()=>snap(ps),()=>{});
 w.observe({pid:1,turn:100,stop:200,quiet:true});await wait();
 w.observe({pid:1,turn:100,stop:200,quiet:true});await wait();
 assert.deepEqual(w.countedNames(),['node.exe','powershell.exe']);
});

test('watch applies Codex MCP part data only with a baseline direct parent and logs tool_part',async()=>{
 const {CLIS}=await import('./cli-adapters.mjs');let profile=CLIS.codex;const events=[];
 const ps=[{pid:2,ppid:1,started_at:2,name:'node.exe'},{pid:10,ppid:2,started_at:101,name:'node_repl.exe'}];
 const w=new ProcessWatch(async()=>snap(ps),e=>events.push(e),{profile:()=>profile});
 const observe=async()=>{w.observe({pid:1,turn:100,stop:200,quiet:true});await wait();w.observe({pid:1,turn:100,stop:200,quiet:true});await wait();};
 await observe();assert.equal(w.decision().count,0);assert.equal(events.at(-1).new_processes[0].tool_part,true);
 profile=CLIS.claude;w.reset();await observe();assert.equal(w.decision().count,1);assert.equal(events.at(-1).new_processes[0].tool_part,false);
});

// 12-01: the no-turn forced quit reads the tree once, now, against the turn baseline. No turn ever: nothing ran for anyone.
test('fresh read for a forced quit: no turn skips, a turn baseline counts new work, a missing baseline or failed read holds',async()=>{
  const events=[];let next=snap([{pid:10,ppid:1,started_at:1,name:'mcp.exe'}]);
  const w=new ProcessWatch(async()=>next,e=>events.push(e),{delay:async()=>{}});
  assert.deepEqual(await w.fresh(1),{ready:true,reason:'no-turn',count:0});assert.equal(events.at(-1).baseline,'no-turn');
  assert.equal((await w.fresh(0)).reason,'background-unread');
  w.observe({pid:1,turn:100_000,stop:null,quiet:false});await wait();
  assert.deepEqual(await w.fresh(1),{ready:true,reason:'background-empty',count:0},'an MCP server from before the turn is baseline');
  next=snap([{pid:10,ppid:1,started_at:1,name:'mcp.exe'},{pid:11,ppid:1,started_at:150_000,name:'node.exe'}]);
  assert.deepEqual(await w.fresh(1),{ready:false,reason:'background-running',count:1});assert.equal(events.at(-1).when,'quit-force');
  next={ok:false};assert.equal((await w.fresh(1)).reason,'background-unread');
  next={...snap(),root:{pid:1,ppid:0,started_at:2}};assert.equal((await w.fresh(1)).reason,'background-unread','another CLI with the same pid');
  const lost=new ProcessWatch(async()=>({ok:false}),()=>{});lost.observe({pid:1,turn:100_000,stop:null,quiet:false});await wait();
  assert.equal((await lost.fresh(1)).reason,'background-unread','a turn whose baseline was never read');
});
