import {openSync,writeSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
const dir=process.argv[2],echo=process.argv[3]==='echo',record=openSync(join(dir,'fixture-input.bin'),'wx',0o600);
if(!process.stdin.isTTY||!process.stdout.isTTY||!process.stderr.isTTY)throw Error('fixture requires native PTY');
process.stdin.setRawMode(true);
const normal='\x1b[2J\x1b[H\r\n\r\n› \r\nfooter';
const menu='\x1b[2J\x1b[HWould you like to run the following command?\r\n$ fixture command\r\n› 1. Yes, proceed (y)\r\n2. No, and tell Codex what to do differently (esc)\r\nPress enter to confirm or esc to cancel';
process.stdout.write(normal);let last=-1;
process.stdin.on('data',bytes=>{writeSync(record,bytes);if(echo)writeSync(1,bytes);});
setInterval(()=>{
  let cmd;try{cmd=JSON.parse(readFileSync(join(dir,'fixture-command.json'),'utf8'));}catch{}
  if(cmd&&cmd.id!==last){last=cmd.id;if(cmd.draw)process.stdout.write(cmd.draw==='menu'?menu:normal);writeFileSync(join(dir,'fixture-ack.json'),JSON.stringify({id:last}),{mode:0o600});}
  try{const end=JSON.parse(readFileSync(join(dir,'finish.json'),'utf8'));process.exit(end.code);}catch{}
},10);
