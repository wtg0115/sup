import { platform } from './platform.mjs';
const valid = p => Number.isSafeInteger(p?.pid) && p.pid > 0 && Number.isSafeInteger(p.ppid) && p.ppid >= 0 && Number.isFinite(p.started_at);
const same = (a,b) => a?.pid === b?.pid && a?.started_at === b?.started_at;
export function descendants(list, rootPid, excluded = []) {
  const byPid = new Map(list.filter(p=>Number.isSafeInteger(p?.pid)&&p.pid>0).map(p => [p.pid,p]));
  const root = byPid.get(rootPid); if (!root) return null;
  let bad=false; const found = [], visit = parent => {
    for (const p of byPid.values()) if (p.pid !== rootPid && p.ppid === parent.pid && !excluded.includes(p.pid) && !found.includes(p)) {
      if(!valid(p)) {bad=true;continue;}
      if(p.started_at<parent.started_at) continue;
      found.push(p); visit(p);
    }
  }; visit(root); return bad?null:found;
}
export const CPU_SAMPLE_MS=2000;
// Strip either platform's path syntax; this module also evaluates replayed captures.
export const processImageName = name => typeof name==='string'?name.split(/[\\/]/).at(-1).replace(/[\x00-\x1f\x7f]/g,''):'';
export function processDetails(start,end,{previous=null,shells=[],helperPrefix='',toolParts=[],rules=platform.processRules({process_shells:shells})}={}) {
  const list=end?.processes??[], ignored=new Set(), helpers=new Set(), parts=new Set();
  const {imageKey,isConsole:consoleProcess,isHelperConsole,helperKey} = rules;
  if(helperPrefix&&rules.allowHelpers!==false)for(const p of list)if(p.ppid===end.root.pid&&imageKey(p.name).startsWith(helperKey(helperPrefix))){
    helpers.add(p.pid);
    for(const child of list)if(child.ppid===p.pid&&isHelperConsole(child))helpers.add(child.pid);
  }
  for(const p of list)if(rules.allowToolParts!==false&&toolParts.some(name=>imageKey(name)===imageKey(p.name))){
    const parent=list.find(q=>q.pid===p.ppid);
    if(parent?.ppid===end.root.pid&&start?.processes?.some(q=>same(q,parent)&&q.ppid===start.root.pid)){
      parts.add(p.pid);
      for(const child of list)if(child.ppid===p.pid&&isHelperConsole(child))parts.add(child.pid);
    }
  }
  for(const p of list) {
    const old=previous?.processes?.find(q=>same(p,q));
    if(rules.isShell(p) && rules.allowIdleShell(p,old) && !list.some(q=>q.ppid===p.pid&&!consoleProcess(q))
      && previous?.ok && same(previous.root,end.root) && end.at-previous.at>=CPU_SAMPLE_MS
      && Number.isFinite(p.cpu_ms)&&Number.isFinite(old?.cpu_ms)&&p.cpu_ms===old.cpu_ms) {
      ignored.add(p.pid); for(const q of list)if(q.ppid===p.pid&&consoleProcess(q))ignored.add(q.pid);
    }
  }
  return list.filter(p=>!start?.processes?.some(q=>same(p,q))).map(p=>{
    let depth=0,parent=p;const seen=new Set();
    while(parent&&parent.pid!==end.root.pid&&!seen.has(parent.pid)){seen.add(parent.pid);depth++;parent=list.find(q=>q.pid===parent.ppid)??(parent.ppid===end.root.pid?end.root:null);}
    return {pid:p.pid,ppid:p.ppid,started_at:p.started_at,name:p.name??null,
      parent_name:(list.find(q=>q.pid===p.ppid)??end.root)?.name??null,depth,
      has_live_child:list.some(q=>q.ppid===p.pid),cpu_ms:p.cpu_ms??null,
      command_length:p.command_length??null,command_sha256:p.command_sha256??null,
      previous_cpu_ms:previous?.processes?.find(q=>same(p,q))?.cpu_ms??null,sample_ms:previous?end.at-previous.at:null,
      idle_shell:ignored.has(p.pid),helper:helpers.has(p.pid),tool_part:parts.has(p.pid),counted:!(ignored.has(p.pid)||helpers.has(p.pid)||parts.has(p.pid))};
  });
}
export function processDelta(start, end, options={}) {
  const unknown = { ready:false, reason:'background-unread', count:null };
  if (!start?.ok || !end?.ok || !valid(start.root) || !valid(end.root) || !same(start.root,end.root)
      || !Array.isArray(start.processes) || !Array.isArray(end.processes) || !start.processes.every(valid) || !end.processes.every(valid)
      || options.rules?.snapshotsCompatible&&!options.rules.snapshotsCompatible(start,end)) return unknown;
  const count = processDetails(start,end,options).filter(p=>p.counted).length;
  return {ready:count===0,reason:count===0?'background-empty':'background-running',count};
}
