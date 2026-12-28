import {openSync,writeSync,readFileSync,writeFileSync,appendFileSync} from 'node:fs';
import {join} from 'node:path';
const dir=process.argv[2],settings=JSON.parse(process.argv[3]),record=openSync(join(dir,'fixture-input.bin'),'wx',0o600);
if(!process.stdin.isTTY||!process.stdout.isTTY)throw Error('native PTY required');
process.stdin.setRawMode(true);
const box=text=>settings.codex?'\x1b[2J\x1b[H\r\n\r\n› '+text+'\r\n\r\nfooter':'\x1b[?2026h\x1b[2J\x1b[8;1H'+'─'.repeat(24)+'\x1b[9;1H❯ '+text+'\x1b[K\x1b[10;1H'+'─'.repeat(24)+'\x1b[?2026l';
const confirm=selected=>'\x1b[2J\x1b[HBackground work is running\r\n'+[1,2,3].map((n,i)=>(n===selected?'❯ ':'  ')+['1. Exit and stop tasks','2. Move to background and exit','3. Stay'][i]).join('\r\n');
process.stdout.write(box(settings.typed?'draft':''));let cleared=false,exited=false,all=Buffer.alloc(0);
process.stdin.on('data',bytes=>{
 writeSync(record,bytes);appendFileSync(join(dir,'fixture-writes.ndjson'),JSON.stringify({at:performance.now(),bytes:[...bytes]})+'\n',{mode:0o600});all=Buffer.concat([all,bytes]);
 if(!cleared&&bytes.includes(127)){cleared=true;setTimeout(()=>{
   if(settings.repaint!=='none')process.stdout.write(settings.repaint==='unknown'?'\x1b[2J\x1b[Hunknown':box(settings.repaint==='typed'?'still typed':''));
   writeFileSync(join(dir,'fixture-cleared.json'),JSON.stringify({cleared:true}),{mode:0o600});
 },30);}
 if(!exited&&all.includes(Buffer.from('/exit\r'))){exited=true;if(settings.confirm)process.stdout.write(confirm(settings.selected??1)+(settings.pending?'\x1b[':''));}
});
setInterval(()=>{try{const end=JSON.parse(readFileSync(join(dir,'finish.json'),'utf8'));process.exit(end.code);}catch{}},10);
