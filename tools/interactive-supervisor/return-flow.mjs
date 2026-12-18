import { returnDecision, leftWindowReset, returnTestAt } from './return-model.mjs';
import { memoryStale } from './usage-memory.mjs';
export const CAPACITY_LIMITS=Object.freeze({short:95,long:98});
// Preserve the windows that actually caused departure, including warning and test lines.
export function departureWindows({reading,limits,warning=null,warned=false,now}) {
  const windows=['short','long'].filter(k=>Number.isFinite(reading?.[k]?.used_percent)
    && (Number.isFinite(limits?.[k])&&reading[k].used_percent>=limits[k]
      || warned&&Number.isFinite(warning?.[k])&&reading[k].used_percent>=warning[k]));
  const resets=windows.map(k=>reading[k].resets_at);
  return {at:now,windows,until:windows.length&&resets.every(Number.isFinite)?Math.max(...resets)*1000:null};
}
export function knownBlocked(reading,limits,now) {
  return !!reading&&!memoryStale(reading,now)&&['short','long'].some(k=>Number.isFinite(limits?.[k])
    && Number.isFinite(reading[k]?.used_percent)&&reading[k].used_percent>=limits[k]&&reading[k].resets_at*1000>now);
}
export function firstReturnGuard(reading,limits,trigger) {
  if (!['short','long'].some(k=>Number.isFinite(limits?.[k])&&Number.isFinite(reading?.[k]?.used_percent)&&reading[k].used_percent>=limits[k])) return null;
  return {trigger,until:Number.isFinite(reading?.short?.resets_at??reading?.long?.resets_at)?(reading.short?.resets_at??reading.long?.resets_at)*1000:null};
}
export function chooseRoute({state,eligible,memory,now,returnAt=null,returnClock=undefined,capacity={},stopAt=null,waitingBoth=false,returnMode='reset-short'}) {
  if(returnClock!==undefined)returnAt=returnTestAt(returnClock,state.return_left_windows);
  const preferred=state.chain[0];
  const preferredTarget=state.chain.indexOf(preferred),can_return=!!eligible&&preferredTarget>=0&&preferredTarget!==state.index;
  const common={preferredTarget:can_return?preferredTarget:null,can_return};
  if (state.pending && Number.isInteger(state.target_index)) return {...common,target:state.target_index,kind:state.pending};
  const reading=memory[preferred],decision=can_return?returnDecision({reading,now,returnAt,mode:returnMode,leftWindows:state.return_left_windows}):null;
  const guard=state.return_guard,blocked=guard&&(guard.until===null||now<guard.until);
  // A consumed test clock must not hide the existing bounce hold behind a reset wait.
  if(can_return&&blocked)return {...common,target:null,reason:'return-bounced'};
  if(can_return&&decision.ready){
    const reset=Math.max(leftWindowReset(state.return_left_windows,returnAt)??-Infinity,
      Number.isFinite(returnAt)?returnAt:returnMode==='available'?Date.parse(reading.observed_at):reading.short.resets_at*1000);
    if(Number.isFinite(stopAt)&&stopAt<reset&&!waitingBoth)return {...common,target:null,reason:'return-wait'};
    return {...common,target:preferredTarget,kind:'return',trigger:reset};
  }
  let next=state.index+1;
  if(next>=state.chain.length&&state.index===preferredTarget)next=state.chain.findIndex((id,i)=>i!==state.index);
  const bounce=state.last_move==='return'&&state.index===preferredTarget&&!!guard;
  const target=state.chain[next];
  if(!bounce&&(target&&knownBlocked(memory[target],capacity[target]??CAPACITY_LIMITS,now)
      || can_return&&knownBlocked(reading,capacity[preferred]??CAPACITY_LIMITS,now)))return {...common,target:null,fallbackTarget:target?next:null,
        reason:knownBlocked(memory[state.chain[state.index]],capacity[state.chain[state.index]]??CAPACITY_LIMITS,now)?'both-blocked':can_return?'return-wait':'target-blocked'};
  return {...common,target:next>=0&&next<state.chain.length?next:null,kind:bounce?'bounce':'switch',reason:can_return?'return-wait':'last-backend'};
}
