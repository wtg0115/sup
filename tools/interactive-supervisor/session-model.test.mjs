import test from 'node:test';
import assert from 'node:assert/strict';
import { initialSession, transition } from './session-model.mjs';
const make = () => initialSession('run', { name: 'test', chain: ['first', 'second'] });
const send = (s, type, other = {}) => transition(s, { run_id: s.run_id, generation: s.generation, type, ...other });
test('return queues an explicit earlier target and only an actual zero exit starts it',()=>{
  let s={...send(make(),'spawned').state,index:1};const r=send(s,'return',{target:0,trigger:123});
  assert.equal(r.accepted,true);assert.equal(r.state.index,1);assert.deepEqual(r.actions,[]);
  const n=send(r.state,'exited',{code:0});assert.equal(n.state.index,0);assert.equal(n.state.generation,2);assert.equal(n.state.last_move,'return');
  assert.equal(send(r.state,'exited',{code:1}).state.phase,'failed');
  assert.equal(send(s,'return',{target:1}).accepted,false);
  assert.equal(send(s,'return',{target:-1}).accepted,false);
  assert.deepEqual(send(send(r.state,'cancel').state,'exited',{code:0}).actions,[]);
});
test('switch waits for an actual zero exit; a turn signal cannot launch anything', () => {
  let s = send(make(), 'spawned').state;
  const request = send(s, 'switch'); s = request.state; assert.deepEqual(request.actions, []);
  for (const type of ['Stop', 'SessionEnd', 'rate-limit', 'turn-done']) assert.deepEqual(send(s, type).actions, []);
  const exit = send(s, 'exited', { code: 0 });
  assert.deepEqual(exit.actions, ['prepare-handoff', 'start-next']); assert.equal(exit.state.generation, 2);
});
test('late child events and old commands cannot affect the replacement', () => {
  let s = send(send(make(), 'spawned').state, 'switch').state;
  s = send(s, 'exited', { code: 0 }).state;
  for (const type of ['exited', 'switch', 'quit']) {
    const result = send(s, type, { generation: 1, code: 0 }); assert.equal(result.accepted, false); assert.deepEqual(result.state, s);
  }
});
test('quit wins over queued switch, and cancel leaves no deferred launch', () => {
  const active = send(make(), 'spawned').state, pending = send(active, 'switch').state;
  for (const type of ['quit', 'cancel']) {
    const next = send(send(pending, type).state, 'exited', { code: 0 });
    assert.deepEqual(next.actions, []); assert.equal(next.state.phase, 'stopped');
  }
});
test('crash, signal and failed spawn never advance to another AI', () => {
  const s = send(send(make(), 'spawned').state, 'switch').state;
  for (const fields of [{ code: 1 }, { code: null, signal: 'SIGINT' }, { code: 0, signal: 'SIGTERM' }]) {
    const result = send(s, 'exited', fields); assert.deepEqual(result.actions, []); assert.equal(result.state.phase, 'failed');
  }
  assert.equal(send(make(), 'spawn-failed').state.phase, 'failed');
});
test('duplicate switch, chain end and early quit are handled without double spawn', () => {
  const active = send(make(), 'spawned').state;
  assert.equal(send(send(active, 'switch').state, 'switch').accepted, false);
  const last = { ...active, index: 1 }; assert.equal(send(last, 'switch').accepted, false);
  const stopped = send(make(), 'quit').state;
  assert.equal(send(stopped, 'spawned').accepted, false); assert.equal(stopped.phase, 'stopped');
});

test('usage departure is committed only after zero exit and manual switch never records it',()=>{
 const s=send(make(),'spawned').state,left={at:1,until:1000,windows:['long']};
 const queued=send(s,'switch',{left_windows:left}).state;
 assert.equal(queued.return_left_windows,undefined);
 assert.deepEqual(send(queued,'exited',{code:0}).state.return_left_windows,left);
 assert.equal(send(send(queued,'cancel').state,'exited',{code:0}).state.return_left_windows,undefined);
 assert.equal(send(send(s,'switch').state,'exited',{code:0}).state.return_left_windows,null);
});
