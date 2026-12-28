import {statSync,mkdirSync,writeFileSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {homedir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {STARTS,CLIS} from './cli-adapters.mjs';
import {platform} from './platform.mjs';
import {projectProblem,preflight,main} from './cli.mjs';

const RUNTIME=fileURLToPath(new URL('./runtime',import.meta.url));
const values={project:'project',prompt:'prompt',promptfile:'initial-prompt',taskfile:'task',threshold:'auto-threshold',autothreshold:'auto-threshold',warn:'warn-threshold',returnat:'return-at',claudeexecutable:'claude',codexexecutable:'codex',run:'run',base:'base',exe:'exe',origin:'origin',device:'device'};
const switches={manual:'manual',demo:'demo',nooverlay:'no-overlay',allowunverified:'allow-unverified',autoreview:'auto-review',help:'help',force:'force'};
const management=new Set(['status','off','quit','switch','captures','away','markers','remote']);
const help='시작: sup-claude [할 일] 또는 sup-codex [할 일]\n-Project DIR -Prompt TEXT | -PromptFile FILE -TaskFile FILE\n-Threshold/-AutoThreshold N -Warn N -ReturnAt N -ClaudeExecutable EXE -CodexExecutable EXE\n-Manual -Demo -NoOverlay -AllowUnverified -AutoReview -Help\n관리: sup status/switch/off/quit/captures/away/markers/remote';
export function parsePosix(entry,args){
 const cfg={},pos=[];const start=entry.startsWith('sup-')?entry.slice(4):null;
 if(entry!=='sup'&&!Object.hasOwn(STARTS,start))throw Error('시작 명령을 확인해 줘.');
 for(let i=0;i<args.length;i++){
  const token=args[i];if(!token.startsWith('-')){pos.push(token);continue;}
  const name=token.replace(/^--?/,'').toLowerCase(),key=values[name]??switches[name];if(!key)throw Error('알 수 없는 옵션: '+token);
  if(values[name]){if(Object.hasOwn(cfg,key))throw Error('값 옵션을 한 번만 줘: '+token);if(i+1>=args.length)throw Error('옵션에 값이 필요해: '+token);cfg[key]=args[++i];}
  else cfg[key]=true;
 }
 const allow=keys=>{for(const key of Object.keys(cfg))if(key!=='help'&&!keys.includes(key))throw Error('이 명령에 없는 옵션: '+key);};
 if(start){
  allow(['project','prompt','initial-prompt','task','auto-threshold','warn-threshold','return-at','claude','codex','manual','demo','no-overlay','allow-unverified','auto-review']);
  if(pos.length>1)throw Error('위치 인자는 한 개만 quote해서 줘.');
  if(pos.length){const word=pos[0].trim().replace(/^[\p{P}\p{S}]+|[\p{P}\p{S}]+$/gu,'').toLowerCase();if(management.has(word))throw Error('관리 명령이면 sup '+word+' 을 써. 첫 지시는 -Prompt로 줘.');}
  if([pos.length>0,Object.hasOwn(cfg,'prompt'),Object.hasOwn(cfg,'initial-prompt')].filter(Boolean).length>1)throw Error('첫 지시는 한 번만 줘.');
  if(pos.length)cfg.prompt=pos[0];return {start,cfg};
 }
 if(!pos.length){allow([]);return {help:true,cfg};}
 const [mode,value,...extra]=pos;if(!management.has(mode)||extra.length)throw Error('관리 명령을 확인해 줘. '+help);
 const argv=[mode];
 if(mode==='away'||mode==='remote'){
  const allowed=mode==='away'?['on','off']:['on','off','status','pair','devices','remove'];if(!allowed.includes(value))throw Error('관리 동작을 확인해 줘.');argv.push(mode==='away'?'--state':'--action',value);allow(mode==='away'?['run']:['run','origin','device']);
 }else if(mode==='markers'){
  if(value&&!Object.hasOwn(CLIS,value))throw Error('markers CLI를 확인해 줘.');if(value)argv.push('--cli',value);if((cfg.base||cfg.exe)&&!value)throw Error('-Base/--exe는 CLI와 같이 줘.');allow(['base','exe']);
 }else{if(value)throw Error('알 수 없는 인자: '+value);allow(mode==='quit'?['run','force']:['run']);}
 for(const [key,value]of Object.entries(cfg))if(key!=='help')argv.push('--'+key,...(value===true?[]:[value]));
 return {argv,cfg};
}
export async function startPosix(entry,args,{cwd=process.cwd(),home=homedir(),runtimeRoot=RUNTIME,findNative=(cli,opts)=>platform.findNative(cli,opts),check=preflight,run=main,print=console.log}={}){
 const parsed=parsePosix(entry,args),{cfg}=parsed;if(parsed.help||cfg.help){print(help);return 0;}
 if(parsed.argv)return (await run(parsed.argv))??process.exitCode??0;
 const project=resolve(cwd,cfg.project??'.');let exists=false;try{exists=statSync(project).isDirectory();}catch{}if(!exists)throw Error('작업 폴더가 없어: '+project);
 const problem=projectProblem(project,home);if(problem)throw Error(problem);
 for(const key of ['task','initial-prompt'])if(cfg[key]!==undefined){const file=resolve(cwd,cfg[key]);let valid=false;try{valid=statSync(file).isFile();}catch{}if(!valid)throw Error('파일이 없어: '+file);cfg[key]=file;}
 for(const key of ['auto-threshold','warn-threshold','return-at'])if(cfg[key]!==undefined){const n=Number(cfg[key]);if(!cfg[key].trim()||!Number.isFinite(n)||n<0||(key==='return-at'?n<=0:n>100))throw Error('숫자 범위를 확인해 줘: '+key);}
 if(cfg['auto-review']&&platform.cliEvidence().controlsVerified===false)throw Error('실물 확인 전 -AutoReview로 시작하지 않아. -Manual -AllowUnverified로 관측해 줘.');
 if(!cfg.demo)for(const cli of Object.keys(CLIS)){const file=findNative(cli,{cwd,...(cfg[cli]!==undefined?{explicit:resolve(cwd,cfg[cli])}:{})});if(!file)throw Error('native 실행 파일을 지정해 줘: -'+cli+'Executable');cfg[cli]=file;}
 cfg.project=project;cfg.start=parsed.start;
 if(cfg.manual||cfg.demo)delete cfg['auto-threshold'];else if(cfg['auto-threshold']===undefined)cfg.thresholds='config';
 await check(cfg);
 const sessions=join(runtimeRoot,'sessions'),folder=join(sessions,new Date().toISOString().replace(/[:.]/g,'-')+'-'+randomUUID());
 if(cfg.prompt!==undefined){const prompts=join(runtimeRoot,'prompts');mkdirSync(prompts,{recursive:true,mode:0o700});const file=join(prompts,randomUUID()+'.txt');writeFileSync(file,cfg.prompt,{flag:'wx',mode:0o600});cfg['initial-prompt']=file;}
 const argv=['run','--run',folder,'--sessions',sessions,'--project',project,'--start',parsed.start];
 for(const key of ['demo','claude','codex','task','initial-prompt','auto-threshold','warn-threshold','return-at','thresholds','allow-unverified','auto-review'])if(cfg[key]!==undefined)argv.push('--'+key,...(cfg[key]===true?[]:[cfg[key]]));
 return (await run(argv))??process.exitCode??0;
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){
 const [flag,entry,...args]=process.argv.slice(2);
 Promise.resolve().then(()=>{if(flag!=='--entry'||!entry)throw Error('sh 시작 명령으로 실행해 줘.');return startPosix(entry,args);}).then(code=>{process.exitCode=code;}).catch(error=>{console.error(error.message);process.exitCode=1;});
}
