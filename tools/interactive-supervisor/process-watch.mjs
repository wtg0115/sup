import { platform } from './platform.mjs';
import { processDelta, processDetails, processImageName, CPU_SAMPLE_MS } from './process-model.mjs';
export const PROCESS_RETRY_MS = 30_000;
export class ProcessWatch {
  constructor(read, log, {shells=[],profile=null,rules=null,delay=ms=>new Promise(r=>setTimeout(r,ms))}={}) { this.read=read; this.log=log; this.shells=shells; this.profile=profile; this.rules=rules; this.delay=delay; this.epoch=0; this.reset(); }
  modelOptions(previous=this.previous) { const profile=this.profile?.();return {previous,rules:this.currentRules(),shells:this.shells,helperPrefix:profile?.process_helper_prefix??'',toolParts:profile?.process_tool_parts??[]}; }
  currentRules() { return this.rules?.()??platform.processRules({process_shells:this.shells}); }
  reset() { this.epoch++; this.pid=null; this.turn=null; this.originTurn=null; this.stop=null; this.base=null; this.end=null; this.previous=null; this.busy=false; this.lastAt=0; this.ticket=0; }
  request(when, pid, turn, stop) {
    if (this.busy || !Number.isSafeInteger(pid) || pid<=0 || !Number.isFinite(turn)) return;
    const epoch=this.epoch, ticket=++this.ticket; this.busy=true;
    Promise.resolve().then(()=>this.read(pid)).catch(()=>({ok:false,reason:'query-failed'})).then(async snapshot=>{
      let previous=null;
      if(when!=='start'&&snapshot?.ok&&snapshot.processes?.some(p=>this.currentRules().isShell(p))){
        previous=snapshot; await this.delay(CPU_SAMPLE_MS);
        try{snapshot=await this.read(pid);}catch{snapshot={ok:false};}
      }
      if (this.epoch!==epoch || this.ticket!==ticket) return;
      this.busy=false; this.lastAt=Date.now();
      if (this.pid!==pid || this.turn!==turn || this.stop!==stop) return;
      // A late first read must never absorb commands already started in this turn as baseline helpers.
      // Keep the first baseline across turns: an unfinished earlier command cannot become a helper next turn.
      if (snapshot?.ok && !Array.isArray(snapshot.processes)) snapshot={ok:false};
      if (snapshot?.ok && snapshot.root?.started_at>this.originTurn) snapshot={ok:false};
      if (!this.base && snapshot?.ok) this.base={...snapshot,processes:snapshot.processes.filter(p=>this.currentRules().isBaseline?this.currentRules().isBaseline(p,this.originTurn):p.started_at<this.originTurn)};
      if (when!=='start') {this.end=snapshot;this.previous=previous;}
      const d=processDelta(this.base,snapshot,this.modelOptions(previous));
      this.log({kind:'proc-snapshot',when,descendants:snapshot?.ok?snapshot.processes.length:null,new_live:d.count,
        new_processes:d.count!==null?processDetails(this.base,snapshot,this.modelOptions(previous)):null,
        elapsed_ms:snapshot?.elapsed_ms??null,ok:snapshot?.ok===true});
    });
  }
  observe({pid,turn,stop,quiet,now=Date.now()}) {
    if (!Number.isSafeInteger(pid) || !Number.isFinite(turn)) return;
    if (this.pid!==null && this.pid!==pid) this.reset();
    this.originTurn??=turn;
    if (this.pid!==pid || this.turn!==turn) {
      this.pid=pid; this.turn=turn; this.stop=stop; this.end=null; this.lastAt=0;
      // An in-flight read belongs to the old turn and can never vouch for this one.
      this.ticket++; this.busy=false; this.request('start',pid,turn,stop); return;
    }
    if (stop!==this.stop) { this.stop=stop; this.end=null; this.lastAt=0; }
    if (Number.isFinite(stop) && !this.busy && (!this.end || quiet && now-this.lastAt>=PROCESS_RETRY_MS)) this.request('end',pid,turn,stop);
  }
  decision() {
    const unread={ready:false,reason:'background-unread',count:null};
    if(!this.end)return unread;
    const last=processDelta(this.base,this.end,this.modelOptions());
    // observe clears end on every turn/stop change. Only a blocking result may survive an in-flight retry.
    return this.busy&&last.reason!=='background-running'?unread:last;
  }
  countedNames() {
    if(!this.end?.ok||this.decision().count===null)return [];
    return [...new Set(processDetails(this.base,this.end,this.modelOptions()).filter(p=>p.counted&&!this.currentRules().isDisplayConsole(p.name))
      .sort((a,b)=>Number(a.has_live_child)-Number(b.has_live_child))
      .map(p=>processImageName(p.name)).filter(Boolean))].slice(0,2);
  }
  locked() { this.end=null; this.request('locked',this.pid,this.turn,this.stop); }
  // A forced quit with no completed turn (12-01): one read now, not tied to a turn, counted against this run's baseline
  // (a turn that started and never ended). No turn ever started: the CLI ran nothing for anyone, so there is nothing to cut
  // and what runs now is its own (an empty baseline would count Codex's idle MCP servers forever). A turn but no baseline,
  // a failed read or another CLI: background-unread, which holds.
  async fresh(pid) {
    const unread={ready:false,reason:'background-unread',count:null};
    if (!Number.isSafeInteger(pid) || pid<=0) return unread;
    if (this.originTurn===null) { this.log({kind:'proc-snapshot',when:'quit-force',baseline:'no-turn',new_live:0}); return {ready:true,reason:'no-turn',count:0}; }
    const read=async()=>{try{return await this.read(pid);}catch{return {ok:false,reason:'query-failed'};}};
    let previous=null, snapshot=await read();
    if (snapshot?.ok&&Array.isArray(snapshot.processes)&&snapshot.processes.some(p=>this.currentRules().isShell(p))) { previous=snapshot; await this.delay(CPU_SAMPLE_MS); snapshot=await read(); }
    if (!snapshot?.ok || !Array.isArray(snapshot.processes)) snapshot={ok:false};
    const own=this.base?.ok&&this.base.root?.pid===snapshot.root?.pid&&this.base.root?.started_at===snapshot.root?.started_at;
    const start=own?this.base:null;
    const d=snapshot.ok&&own?processDelta(start,snapshot,this.modelOptions(previous)):unread;
    this.log({kind:'proc-snapshot',when:'quit-force',descendants:snapshot.ok?snapshot.processes.length:null,new_live:d.count,baseline:own?'turn':'missing',
      new_processes:d.count!==null?processDetails(start,snapshot,this.modelOptions(previous)):null,elapsed_ms:snapshot.elapsed_ms??null,ok:snapshot.ok===true});
    return d;
  }
}
