export function initialSession(runId, preset) {
  if (!runId || !preset?.chain?.length) throw new Error('실행할 프리셋이 없어.');
  return { run_id: runId, chain: [...preset.chain], preset_name: preset.name, index: 0, generation: 1,
    phase: 'starting', alive: false, pending: null, target_index:null, last_exit: null, last_move:null, return_guard:null };
}
export function transition(current, event) {
  const state = structuredClone(current);
  if (event.run_id !== state.run_id || event.generation !== state.generation)
    return { state, actions: [], accepted: false, reason: '지난 실행의 요청이야.' };
  if (event.type === 'spawned' && state.phase === 'starting') {
    state.phase = 'active'; state.alive = true;
  } else if (event.type === 'spawn-failed' && state.phase === 'starting') {
    state.phase = 'failed'; state.last_exit = { code: null, signal: null };
  } else if (event.type === 'exited' && state.alive) {
    state.alive = false; state.last_exit = { code: event.code, signal: event.signal ?? null };
    if (event.code === 0 && !event.signal && ['switch','return'].includes(state.pending)) {
      if(state.index===0&&state.pending==='switch')state.return_left_windows=state.pending_left_windows??null;
      state.pending_left_windows=null;
      state.index=state.target_index??state.index+1; state.last_move=state.pending; state.target_index=null;
      state.generation++; state.phase = 'starting'; state.pending = null;
      return { state, actions: ['prepare-handoff', 'start-next'], accepted: true };
    }
    state.phase = (event.code === 0 && !event.signal) || state.pending === 'quit' ? 'stopped' : 'failed'; state.pending = null;state.target_index=null;
  } else if (event.type === 'quit' && state.phase === 'starting') {
    state.phase = 'stopped'; state.pending = null;
  } else if(event.type==='return-inspected'&&state.alive){
    state.return_guard=event.guard??null;
  } else if (['switch', 'return', 'quit', 'cancel'].includes(event.type) && state.alive) {
    if (event.type === 'switch'||event.type==='return') {
      const target=event.type==='return'?event.target:event.target??state.index+1;
      if (!Number.isInteger(target)||target<0||target>=state.chain.length||target===state.index) return { state, actions: [], accepted: false, reason: '다음 AI가 없어.' };
      if (state.pending) return { state, actions: [], accepted: false, reason: '이미 전환이나 종료를 기다리고 있어.' };
      state.pending = event.type; state.target_index=target; state.return_trigger=event.trigger??null; state.phase = 'awaiting-exit';
      state.pending_left_windows=event.left_windows??null;
      if(event.type==='return')state.return_guard=null;
    } else if (event.type === 'quit') { state.pending = 'quit'; state.target_index=null;state.pending_left_windows=null;state.phase = 'awaiting-exit'; }
    else { state.pending = null;state.target_index=null;state.pending_left_windows=null; state.phase = 'active'; }
  } else return { state, actions: [], accepted: false, reason: '현재 상태에서 실행할 수 없어.' };
  return { state, actions: [], accepted: true };
}
