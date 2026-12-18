// B40: only returned session identities prove a command is still running.
export class RolloutCommands {
  constructor(){this.calls=new Map();this.live=new Set();this.ended=new Set();}
  accept(raw){
    const p=raw?.payload;
    if(raw?.type==='event_msg'&&p?.type==='item_completed'&&p.item?.type==='CommandExecution'
      && ['completed','failed'].includes(p.item.status)&&p.item.process_id!=null){
      const id=String(p.item.process_id);this.ended.add(id);this.live.delete(id);return;
    }
    if(raw?.type!=='response_item'||!p)return;
    if(['custom_tool_call','function_call'].includes(p.type)&&/(^|[._])exec$|exec_command|write_stdin/.test(p.name??''))this.calls.set(p.call_id,false);
    if(!['custom_tool_call_output','function_call_output'].includes(p.type)||!this.calls.has(p.call_id))return;
    let known=false;
    const visit=v=>{
      if(!v||typeof v!=='object')return;
      if(v.session_id!=null&&/^[0-9]+$/.test(String(v.session_id))){
        known=true;const id=String(v.session_id);if(!this.ended.has(id)&&!Number.isInteger(v.exit_code))this.live.add(id);
      }
      if(Number.isInteger(v.exit_code))known=true;
      for(const [key,value] of Object.entries(v))if(key!=='output'&&typeof value==='object')visit(value);
    };
    const parts=Array.isArray(p.output)?p.output.map(x=>x.text):[p.output];
    for(const text of parts){try{visit(JSON.parse(text));}catch{}}
    this.calls.set(p.call_id,known);
  }
  count(){return this.live.size>0?this.live.size:[...this.calls.values()].every(Boolean)?0:null;}
}
export function commandProcessDecision(processDecision,commands){
  return commands>0?{ready:false,reason:'background-running',count:Math.max(processDecision.count??0,commands),rollout_commands:commands}:processDecision;
}
