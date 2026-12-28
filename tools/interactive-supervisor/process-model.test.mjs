import test from 'node:test';
import assert from 'node:assert/strict';
import { descendants, processDelta, processDetails } from './process-model.mjs';
const p = (pid, ppid, started_at = pid, name = 'node.exe') => ({ pid, ppid, started_at, name });
const base = { ok: true, root: p(1, 0), processes: [p(2, 1, 2, 'mcp.exe')] };
test('process delta counts new live descendants zero two one and never counts the baseline', () => {
  assert.equal(processDelta(base, base).count, 0);
  assert.equal(processDelta(base, { ...base, processes: [...base.processes, p(3,1),p(4,1)] }).count, 2);
  assert.equal(processDelta(base, { ...base, processes: [...base.processes,p(4,1)] }).count, 1);
});
test('pid reuse is new and a late MCP process cannot be silently treated as a baseline helper', () => {
  assert.equal(processDelta(base, { ...base, processes: [p(2,1,99)] }).count, 1);
  assert.equal(processDelta(base, { ...base, processes: [...base.processes,p(3,1,3,'mcp.exe')] }).count, 1);
});
test('missing failed or mismatched root snapshots remain unknown', () => {
  for (const end of [null,{ok:false},{...base,root:p(1,0,99)}]) assert.equal(processDelta(base,end).count,null);
});
test('descendants reject reused parents and exclude the observer branch by identity', () => {
  const list=[p(1,0),p(2,1),p(3,2),p(4,1),p(5,4),p(6,2,1)];
  assert.deepEqual(descendants(list,1,[4]).map(x=>x.pid),[2,3]);
  assert.equal(descendants([p(1,0),p(2,1,null)],1),null);
});
test('231244 shaped two live new descendants are never permission to hand off', () => {
  assert.deepEqual(processDelta(base,{...base,processes:[...base.processes,p(97988,1),p(77994,1)]}),
    {ready:false,reason:'background-running',count:2});
});

const shells=['powershell.exe','pwsh.exe','cmd.exe'];
const idleEnd={ok:true,at:4000,root:p(1,0),processes:[{...p(10,1,101,'powershell.exe'),cpu_ms:12},{...p(11,10,102,'conhost.exe'),cpu_ms:0}]};
const earlier={...idleEnd,at:2000};

const helperOptions={helperPrefix:'codex-'};
const host=[p(10,1,101,'codex-code-mode-host.exe'),p(11,10,102,'conhost.exe')];
const hostEnd=processes=>({ok:true,at:4000,root:p(1,0),processes});
test('142943 real a: direct code mode host and its console count zero with helper diagnostics',()=>{
  assert.equal(processDelta(base,hostEnd(host),helperOptions).count,0);
  const details=processDetails(base,hostEnd(host),helperOptions);
  assert.ok(details.every(x=>x.helper===true&&x.idle_shell===false&&x.counted===false));
  assert.equal(processDelta(base,hostEnd(host)).count,2,'helper exclusion requires adapter data');
});
test('143232 real b: two live runners then one then only host retain stable CPU nodes',()=>{
  const command=n=>[{...p(n,1,n,'codex-command-runner-0.167.0.exe'),cpu_ms:0},
    {...p(n+1,n,n+1,'powershell.exe'),cpu_ms:0},{...p(n+2,n+1,n+2,'node.exe'),cpu_ms:93.75},p(n+3,n+1,n+3,'conhost.exe')];
  for(const list of [[...host,...command(20),...command(30)],[...host,...command(30)]]){
    const end=hostEnd(list),opts={...helperOptions,shells,previous:{...end,at:2000}};
    assert.ok(processDelta(base,end,opts).count>0);
    assert.ok(processDetails(base,end,opts).filter(x=>x.name==='node.exe').every(x=>x.counted&&!x.helper));
  }
  assert.equal(processDelta(base,hostEnd(host),helperOptions).count,0);
});
test('helper descendants and nonhelper direct nodes stay counted even with unchanged CPU',()=>{
  const node={...p(12,10,103,'node.exe'),cpu_ms:93.75};
  assert.equal(processDelta(base,hostEnd([...host,node]),helperOptions).count,1);
  assert.equal(processDelta(base,hostEnd([{...node,ppid:1}]),helperOptions).count,1);
  const nested=[p(20,1,101,'node.exe'),p(21,20,102,'codex-worker.exe'),p(22,21,103,'conhost.exe')];
  assert.equal(processDelta(base,hostEnd(nested),helperOptions).count,3);
});
test('helper matching strips both path separators exe suffix and case and supports Mac names',()=>{
  for(const name of ['C:/private/path/CODEX-CODE-MODE-HOST.EXE',String.raw`C:\private\path\CODEX-CODE-MODE-HOST.EXE`,'codex-code-mode-host','CoDeX-new-helper'])
    assert.equal(processDelta(base,hostEnd([p(10,1,101,name)]),helperOptions).count,0,name);
});
test('real a-d idle shell pair hands off after stable CPU samples',()=>{
  assert.equal(processDelta(base,idleEnd,{previous:earlier,shells}).count,0);
});
test('live node increasing CPU missing CPU and insufficient sample interval keep shells counted',()=>{
  for(const end of [{...idleEnd,processes:[...idleEnd.processes,p(12,10,103)]},
    {...idleEnd,processes:idleEnd.processes.map(x=>({...x,cpu_ms:20}))},
    {...idleEnd,processes:idleEnd.processes.map(x=>({...x,cpu_ms:null}))}, {...idleEnd,at:2500}])
    assert.ok(processDelta(base,end,{previous:earlier,shells}).count>=1);
});

test('005958 baseline MCP node excludes only listed REPL and direct console, retaining real children',()=>{
 const b={...base,processes:[p(2,1,2,'node.exe')]},opts={toolParts:['node_repl']};
 const repl=p(10,2,101,'node_repl.exe'),console=p(11,10,102,'conhost.exe');
 const end=extra=>hostEnd([...b.processes,repl,console,...extra]);
 assert.equal(processDelta(b,end([]),opts).count,0);
 const d=processDetails(b,end([p(12,10,103,'node.exe')]),opts);
 assert.equal(d.find(x=>x.pid===10).tool_part,true);assert.equal(d.find(x=>x.pid===11).tool_part,true);
 assert.equal(processDelta(b,end([p(12,10,103,'node.exe')]),opts).count,1);
 assert.equal(processDelta(b,hostEnd([...b.processes,p(12,2,103,'server.exe')]),opts).count,1);
 assert.equal(processDelta(b,end([])).count,2,'requires adapter data');
});
test('MCP part matching normalizes names but requires the same baseline direct parent identity',()=>{
 const opts={toolParts:['node_repl']},b={...base,processes:[p(2,1,2,'node.exe')]};
 for(const name of ['C:/private/NODE_REPL.EXE','C:\\private\\NODE_REPL.EXE','node_repl'])
 assert.equal(processDelta(b,hostEnd([...b.processes,p(10,2,101,name)]),opts).count,0);
 for(const [parent,count] of [[p(2,1,99),2],[p(2,3,2),1]])
 assert.equal(processDelta(b,hostEnd([parent,p(10,2,101,'node_repl.exe')]),opts).count,count);
 assert.equal(processDelta(b,hostEnd([...b.processes,p(10,20,101,'node_repl.exe')]),opts).count,1);
 assert.equal(processDelta(b,hostEnd([...b.processes,p(20,1,100,'codex-worker.exe'),p(10,20,101,'node_repl.exe')]),{...opts,...helperOptions}).count,1);
 const nested={...b,processes:[p(3,1,2),p(2,3,3)]};
 assert.equal(processDelta(nested,hostEnd([...nested.processes,p(10,2,101,'node_repl.exe')]),opts).count,1);
});
