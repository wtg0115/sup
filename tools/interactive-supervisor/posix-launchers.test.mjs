import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,mkdirSync,writeFileSync,readFileSync,existsSync,readdirSync,lstatSync,readlinkSync,symlinkSync,statSync,realpathSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {spawn,spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {startSession} from './runtime.mjs';
import {posixPlatform} from './platform-posix.mjs';
import {prepareFixture,read,until} from './posix-runtime-harness.mjs';
const options={skip:process.platform==='win32'&&'sh/installer/production POSIX relay는 WSL에서 검증',timeout:60000};
const source=fileURLToPath(new URL('.',import.meta.url));
const root=()=>mkdtempSync(join(tmpdir(),'runtime-u7-'));
const put=(file,text,mode=0o600)=>writeFileSync(file,text,{mode});
test('sh launchers preserve argv start order and always use relay in manual mode',options,async t=>{
 const {startPosix,parsePosix}=await import('./start-posix.mjs');
 const dir=root(),bin=join(dir,'proxy'),log=join(dir,'argv.json'),record=join(dir,'record.mjs');mkdirSync(bin,{mode:0o700});
 put(record,"import{writeFileSync}from'node:fs';writeFileSync(process.env.ARGV_LOG,JSON.stringify({pid:process.pid,cwd:process.cwd(),args:process.argv.slice(2)}));process.exitCode=37;");
 put(join(bin,'node'),'#!/bin/sh\nif [ "$1" = "-e" ]; then exec "$REAL_NODE" "$@"; fi\nexec "$REAL_NODE" "$ARGV_RECORD" "$@"\n',0o700);
 const argv=['한글 공백',"single'quote",'double"quote','$HOME `literal`','','line\nbreak'];
 for(const entry of ['sup','sup-claude','sup-codex'])for(const alias of [false,true]){
  let wrapper=join(source,'command-posix',entry);if(alias){const link=join(dir,entry);symlinkSync(wrapper,link);wrapper=link;}
  const r=spawnSync('sh',[wrapper,...argv],{cwd:dir,env:{...process.env,PATH:bin+':'+process.env.PATH,REAL_NODE:process.execPath,ARGV_RECORD:record,ARGV_LOG:log},encoding:'utf8',timeout:10000});
  assert.equal(r.status,37,r.stderr);const got=read(log);assert.equal(got.pid,r.pid,'wrapper must exec the manager');assert.equal(got.cwd,dir);assert.deepEqual(got.args,[join(source,'start-posix.mjs'),'--entry',entry,...argv]);
 }
 for(const start of ['claude','codex']){
  const calls=[],runtimeRoot=join(dir,'runtime-'+start),task=join(dir,'task.txt'),prompt=join(dir,'prompt.txt');put(task,'context');put(prompt,'file prompt');
  const deps={cwd:dir,home:join(dir,'not-home'),runtimeRoot,findNative:(cli,extra)=>{calls.push(['native',cli,extra]);return process.execPath;},check:cfg=>{calls.push(['check',cfg]);assert.equal(existsSync(join(runtimeRoot,'sessions')),false);},run:args=>{calls.push(['run',args]);return 23;}};
  const code=await startPosix('sup-'+start,['한글 $` \' "','-PrOjEcT',dir,'-TaskFile',task,'-Manual','-NoOverlay','-AllowUnverified','-Warn','1','-Threshold','2','-ReturnAt','3','-ClaudeExecutable',process.execPath,'-CodexExecutable',process.execPath],deps);
  assert.equal(code,23);const run=calls.find(v=>v[0]==='run')[1],check=calls.find(v=>v[0]==='check')[1];assert.equal(check.start,start);assert.equal(run[0],'run');assert.equal(run[run.indexOf('--start')+1],start);assert.ok(!run.includes('--thresholds')&&!run.includes('--auto-threshold'));assert.ok(run.includes('--allow-unverified'));assert.equal(run[run.indexOf('--warn-threshold')+1],'1');assert.equal(run[run.indexOf('--return-at')+1],'3');
  assert.equal(readFileSync(run[run.indexOf('--initial-prompt')+1],'utf8'),'한글 $` \' "');assert.equal(statSync(run[run.indexOf('--initial-prompt')+1]).mode&0o777,0o600);assert.equal(existsSync(run[run.indexOf('--run')+1]),false);
  calls.length=0;await startPosix('sup-'+start,['-Project',dir,'-PromptFile',prompt,'-AutoThreshold','4'],deps);assert.equal(calls.find(v=>v[0]==='run')[1].includes('--auto-threshold'),true);
  calls.length=0;await startPosix('sup-'+start,['-Project',dir,'-Demo'],deps);assert.equal(calls.filter(v=>v[0]==='native').length,0);assert.ok(!calls.find(v=>v[0]==='run')[1].includes('--thresholds'));
  calls.length=0;await startPosix('sup-'+start,['-Project',dir,'-Warn','1','-NoOverlay'],deps);assert.equal(calls.find(v=>v[0]==='check')[1].thresholds,'config');assert.ok(!calls.find(v=>v[0]==='run')[1].includes('--no-overlay'));
 }
 const seen=[];for(const [args,want]of [[['status','-Run',dir],['status','--run',dir]],[['quit','-Force'],['quit','--force']],[['away','off'],['away','--state','off']],[['markers','codex','-Base','x','--exe','y'],['markers','--cli','codex','--base','x','--exe','y']],[['remote','remove','-Run',dir,'-Device','id'],['remote','--action','remove','--run',dir,'--device','id']]]){
  await startPosix('sup',args,{run:args=>{seen.push(args);return 0;}});assert.deepEqual(seen.at(-1),want);
 }
 for(const mode of ['on','off','status','pair','devices']){await startPosix('sup',['remote',mode,'-Origin','https://example.invalid'],{run:args=>{seen.push(args);return 0;}});assert.deepEqual(seen.at(-1),['remote','--action',mode,'--origin','https://example.invalid']);}
 for(const mode of ['off','captures']){await startPosix('sup',[mode],{run:args=>{seen.push(args);return 0;}});assert.deepEqual(seen.at(-1),[mode]);}
 for(const args of [['-NoSuch'],['-Project'],['-Project','a','-PROJECT','b'],['-Threshold','1','-AutoThreshold','2'],['a','b'],['task','-Prompt','x'],['-Prompt','x','-PromptFile','x'],['quit.']])assert.throws(()=>parsePosix('sup-claude',args));
 assert.deepEqual(parsePosix('sup',['switch']).argv,['switch']);assert.deepEqual(parsePosix('sup',['switch','-Run','/tmp/r']).argv,['switch','--run','/tmp/r']);assert.throws(()=>parsePosix('sup',['switch','-Force']));assert.throws(()=>parsePosix('sup-claude',['switch']));
 for(const args of [['quit.'],['status','-Force'],['away','maybe'],['remote','oops'],['markers','oops'],['markers','-Base','x'],['status','-Run']])assert.throws(()=>parsePosix('sup',args));
 let checks=0,runs=0;const failed={cwd:dir,home:dir,runtimeRoot:join(dir,'failed'),findNative:()=>{checks++;return null;},check:()=>{checks++;},run:()=>{runs++;}};
 for(const args of [['-Project',dir],['-Project','/'],['-Project',join(dir,'missing')],['-Project',join(dir,'proxy'),'-TaskFile',join(dir,'missing')],['-Project',join(dir,'proxy'),'-AutoReview']])await assert.rejects(startPosix('sup-claude',args,failed));assert.equal(checks,0);assert.equal(runs,0);assert.equal(existsSync(failed.runtimeRoot),false);
 await startPosix('sup-claude',['-Help'],{...failed,print:()=>{}});assert.equal(checks,0);
 await startPosix('sup',[],{...failed,print:()=>{}});assert.equal(runs,0);
 await assert.rejects(startPosix('sup-claude',['-Project',bin],{...failed,home:join(dir,'not-home')}),/native/);assert.ok(checks>0);assert.equal(runs,0);assert.equal(existsSync(failed.runtimeRoot),false);
 let versionChecks=0;await assert.rejects(startPosix('sup-codex',['-Project',dir,'-Prompt','must not write'],{cwd:dir,home:join(dir,'not-home'),runtimeRoot:failed.runtimeRoot,findNative:()=>process.execPath,check:()=>{versionChecks++;throw Error('fixture version failed');},run:()=>{runs++;}}),/fixture version failed/);assert.equal(versionChecks,1);assert.equal(runs,0);assert.equal(existsSync(failed.runtimeRoot),false);
 for(const [key,value]of [['Threshold','101'],['Warn','NaN'],['ReturnAt','0']])await assert.rejects(startPosix('sup-claude',['-Project',dir,'-'+key,value],{...failed,home:join(dir,'not-home')}),/숫자/);
 const def={adapter:'mock-signals'};let providers=0,spawns=0;await assert.rejects(startSession({folder:join(dir,'build-failed'),project:dir,allowPipes:true,definitions:{'claude-code':def,codex:def},platform:{...posixPlatform,prepareRelay:async()=>{throw Error('fixture build failed');}},prepareImpl:()=>{providers++;throw Error('provider must not prepare');},spawnImpl:()=>{spawns++;}}),/fixture build failed/);assert.equal(providers,0);assert.equal(spawns,0);
 const sequence=[],children=[],relays=[],folder=join(dir,'nested','sessions','manual');
 const platform={...posixPlatform,async prepareRelay(value){sequence.push('relay');const relay=await posixPlatform.prepareRelay(value);relay.env.TEST_PROVIDER='base';relays.push(relay);return relay;}};
 const done=startSession({folder,project:dir,allowPipes:true,platform,definitions:{'claude-code':def,codex:def},prepareImpl:(def,opts)=>{sequence.push('provider');return {...prepareFixture(def,opts),env:{TEST_PROVIDER:'preserved',SUP_PTY_SOCKET:'cannot-override'}};},spawnImpl:(file,args,opts)=>{sequence.push('spawn');assert.equal(opts.env.TEST_PROVIDER,'preserved');assert.equal(opts.env.SUP_PTY_SOCKET,relays[0].endpoint.path);const child=spawn(file,args,{...opts,stdio:'ignore'});children.push(child);return child;}});
 t.after(async()=>{put(join(folder,'child-1','finish.json'),'{"code":0}');for(const child of children)if(child.exitCode===null)child.kill('SIGTERM');await done.catch(()=>{});});
 await until(()=>read(join(folder,'child-1','identity.json')));assert.deepEqual(sequence,['relay','provider','spawn']);assert.equal(read(join(folder,'state.json')).auto_status.on,false);put(join(folder,'child-1','finish.json'),'{"code":0}');await done;assert.equal(existsSync(relays[0].ownedDirectory),false);
});
test('POSIX installer defaults to dry run and never overwrites targets',options,async()=>{
 const dir=root(),bin=join(dir,'bin'),script=join(source,'Install-Command.sh');mkdirSync(bin,{mode:0o700});assert.ok(existsSync(script),'POSIX installer entry must exist');
 const invoke=args=>spawnSync('sh',[script,'-Bin',bin,...args],{cwd:dir,env:process.env,encoding:'utf8',timeout:10000});
 const dry=invoke([]);assert.equal(dry.status,0,dry.stderr);assert.deepEqual(readdirSync(bin),[]);for(const name of ['sup','sup-claude','sup-codex']){assert.ok(dry.stdout.includes(join(source,'command-posix',name)));assert.ok(dry.stdout.includes(join(bin,name)));}assert.match(dry.stdout,/PATH/);
 put(join(bin,'sup-codex'),'original');assert.notEqual(invoke(['-Install']).status,0);assert.deepEqual(readdirSync(bin),['sup-codex']);assert.equal(readFileSync(join(bin,'sup-codex'),'utf8'),'original');
 const {installPosix}=await import('./install-posix.mjs');const original=fs.symlinkSync;let writes=0;
 try{fs.symlinkSync=(...args)=>{writes++;return original(...args);};syncBuiltinESMExports();assert.throws(()=>installPosix(['-Bin',bin,'-Install'],{print:()=>{}}));assert.equal(writes,0,'all three targets must pass preflight before any link write');}finally{fs.symlinkSync=original;syncBuiltinESMExports();}
 const clean=join(dir,'clean');mkdirSync(clean,{mode:0o700});const apply=spawnSync('sh',[script,'-Bin',clean,'-Install'],{encoding:'utf8',timeout:10000});assert.equal(apply.status,0,apply.stderr);
 for(const name of ['sup','sup-claude','sup-codex']){assert.equal(lstatSync(join(clean,name)).isSymbolicLink(),true);assert.equal(realpathSync(join(clean,name)),realpathSync(join(source,'command-posix',name)));}
 const uninstall=flags=>spawnSync('sh',[script,'-Bin',clean,'-Uninstall',...flags],{encoding:'utf8',timeout:10000});assert.notEqual(uninstall([]).status,0);assert.equal(readdirSync(clean).length,3);assert.equal(uninstall(['-Confirm']).status,0);assert.deepEqual(readdirSync(clean),[]);
 const alien=join(dir,'alien');mkdirSync(alien,{mode:0o700});symlinkSync('/bin/sh',join(alien,'sup'));const rejected=spawnSync('sh',[script,'-Bin',alien,'-Uninstall','-Confirm'],{encoding:'utf8',timeout:10000});assert.notEqual(rejected.status,0);assert.equal(readlinkSync(join(alien,'sup')),'/bin/sh');
});
