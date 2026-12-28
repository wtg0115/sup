import {spawn} from 'node:child_process';
if(process.argv[2]==='leaf'){process.title='long name spaces';setInterval(()=>{},1000);}
else{
 const child=spawn(process.execPath,[process.argv[1],'leaf','private-argv-'+ 'long '.repeat(10000)],{stdio:'ignore'});
 let alive=true;child.once('exit',()=>{alive=false;process.stdout.write(JSON.stringify({gone:child.pid})+'\n');});
 process.stdout.write(JSON.stringify({root:process.pid,leaf:child.pid})+'\n');
 const end=()=>{if(alive)child.kill('SIGTERM');process.exit(0);};
 process.on('SIGTERM',end);process.stdin.on('data',bytes=>{if(bytes.toString().includes('finish'))end();else if(alive)child.kill('SIGTERM');});
}
