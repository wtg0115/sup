import {writeSync} from 'node:fs';
export const TERMINAL_RESTORE='\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1005l\x1b[?1006l\x1b[?1015l\x1b[?2004l\x1b[?25h\x1b[0m';
const installed=new WeakMap();
export function installTerminalRecovery({owner=process,write=text=>writeSync(1,text),fatalExit=code=>process.exit(code)}={}){
 if(installed.has(owner))return installed.get(owner);let restored=false;
 const restore=()=>{if(restored)return;restored=true;try{write(TERMINAL_RESTORE);}catch{}};
 const fatal=()=>{restore();fatalExit(1);};
 owner.on('uncaughtException',fatal);owner.on('unhandledRejection',fatal);owner.on('exit',restore);installed.set(owner,restore);return restore;
}
