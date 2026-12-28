import test from 'node:test';
import assert from 'node:assert/strict';
import { RolloutCommands, commandProcessDecision } from './rollout-commands.mjs';
const call={type:'response_item',payload:{type:'custom_tool_call',name:'exec',call_id:'c'}};
const output=value=>({type:'response_item',payload:{type:'custom_tool_call_output',call_id:'c',output:[{type:'input_text',text:JSON.stringify(value)}]}});
const end=id=>({type:'event_msg',payload:{type:'item_completed',item:{type:'CommandExecution',process_id:id,status:'completed',exit_code:0}}});
test('B40 unfinished command holds even at process zero and completion releases it',()=>{
 const c=new RolloutCommands();c.accept(call);c.accept(output({result:{value:{session_id:123,exit_code:null}}}));
 assert.equal(c.count(),1);assert.equal(commandProcessDecision({ready:true,count:0,reason:'background-empty'},c.count()).ready,false);
 c.accept(end('123'));assert.equal(c.count(),0);assert.equal(commandProcessDecision({ready:true,count:0},c.count()).ready,true);
});
test('B40 hidden output is unknown and skipped; immediate exits and completion before output pair',()=>{
 const c=new RolloutCommands();c.accept(call);c.accept(output({output:'hidden'}));assert.equal(c.count(),null);
 assert.equal(commandProcessDecision({ready:true,count:0},c.count()).ready,true);
 const d=new RolloutCommands();d.accept(call);d.accept(end('123'));d.accept(output({session_id:123}));assert.equal(d.count(),0);
 const e=new RolloutCommands();e.accept(call);e.accept(output({exit_code:0}));assert.equal(e.count(),0);
});
