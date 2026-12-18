// No IO: one login gate and one credential-bound bearer ticket per PC-opened session.
import {createHash,randomBytes} from 'node:crypto';
export const DOOR_MS=600000,TICKET_MS=12*60*60000,LEASE_MS=15000;
export const HEARTBEAT_MS=3000,ACTIVE_MS=2*HEARTBEAT_MS;
const hash=s=>createHash('sha256').update(s).digest('hex');const denied=(reason='ticket-invalid')=>{throw Object.assign(new Error('remote ticket denied'),{status:401,reason});};
export class TicketDoor{
 constructor({clock=Date.now,random=()=>randomBytes(32).toString('base64url'),log=()=>{}}={}){Object.assign(this,{clock,random,log,until:0,ticket:null,connection:null});}
 open(){this.close();this.until=this.clock()+DOOR_MS;}
 get doorOpen(){return this.clock()<this.until;}
 expire(){if(this.ticket&&this.clock()>=this.ticket.expires)this.revoke();else if(this.connection&&this.clock()>=this.connection.until)this.disconnect();}
 login(id){if(!this.doorOpen||this.ticket)denied();const token=this.random();this.ticket={hash:hash(token),id,expires:this.clock()+TICKET_MS};this.until=0;return token;}
 check(token,ids){this.expire();if(typeof token!=='string'||!this.ticket||hash(token)!==this.ticket.hash||!ids.includes(this.ticket.id))denied();return {...this.ticket};}
 connect(token,ids,close,client=null){const ticket=this.check(token,ids),now=this.clock();if(this.connection){
   if(!(client&&client===this.connection.client)&&this.connection.last_heartbeat!==null&&now-this.connection.last_heartbeat<ACTIVE_MS){const old=this.connection,clients=[{client_hash:hash(old.client??'').slice(0,8),age_ms:now-old.created_at,heartbeat_age_ms:now-old.last_heartbeat},{client_hash:hash(client??'').slice(0,8),age_ms:0,heartbeat_age_ms:null}];this.revoke();close?.();this.log({kind:'remote-session-conflict',at:new Date(now).toISOString(),connections:2,clients});denied('session-conflict');}
   this.disconnect();
  }const id=this.random();this.connection={id,client,close,until:now+LEASE_MS,created_at:now,last_heartbeat:null};return {id,credential:ticket.id};}
 heartbeat(id){this.expire();if(!this.connection||id!==this.connection.id)denied('connection-mismatch');this.connection.until=this.clock()+LEASE_MS;this.connection.last_heartbeat=this.clock();}
 detach(id,close){if(this.connection?.id===id&&(!close||this.connection.close===close))this.connection.close=null;}
 disconnect(id){if(id&&this.connection?.id!==id)return;const c=this.connection;this.connection=null;c?.close?.();}
 revoke(){this.ticket=null;this.disconnect();}
 close(){this.until=0;this.revoke();}
 get online(){this.expire();return !!this.connection;}
 get valid(){this.expire();return !!this.ticket;}
 summary(){return {valid:this.valid,online:this.online,expires:this.ticket?.expires??null};}
}
