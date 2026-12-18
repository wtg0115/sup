// Denial only. Captured command-approval shape, never a generic menu or arbitrary key sender.
export function readApproval(screen,spec) {
  if(!screen||screen.pending||!spec)return false;
  const rows=Array.from({length:screen.rows},(_,i)=>screen.text(i).trim());
  const title=rows.indexOf(spec.title),hint=rows.indexOf(spec.hint);
  if(title<0||hint<=title||rows.slice(hint+1).some(Boolean))return false;
  const options=spec.options.map(option=>rows.findIndex((row,i)=>i>title&&i<hint&&row.replace(/^›\s*/,'')===option));
  return options.every(i=>i>title)&&options[1]===options[0]+1&&hint-options[1]<=2
    &&spec.options.some(option=>rows.includes('› '+option));
}
export class AwayApproval {
  seen=false;
  absentAt=null;
  reset(){this.seen=false;this.absentAt=null;}
  next({away,permissionHook,verified,screen,spec,transport:t,outputBytes,readyInput=false,now=Date.now()}) {
    const shape=readApproval(screen,spec);
    if(!shape){
      if(readyInput){this.absentAt??=now;if(now-this.absentAt>=600)this.seen=false;}
      else this.absentAt=null;
      return null;
    }
    this.absentAt=null;
    if(this.seen||!away||permissionHook||!verified||!t?.alive||t.locked||t.protocol_pending
      ||!Number.isSafeInteger(t.pid)||t.pid<=0||!Number.isSafeInteger(t.input_epoch)||t.input_epoch<0
      ||!Number.isFinite(t.last_output_at)||now-t.last_output_at<300||!Number.isSafeInteger(outputBytes)||outputBytes<=0)return null;
    this.seen=true;
    return {type:'deny-approval',pid:t.pid,expect_input_epoch:t.input_epoch,expect_output_at:t.last_output_at,expect_output_bytes:outputBytes};
  }
}
