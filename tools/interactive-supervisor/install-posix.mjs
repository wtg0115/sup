import {lstatSync,realpathSync,readlinkSync,symlinkSync,unlinkSync,accessSync,constants} from 'node:fs';
import {join,resolve} from 'node:path';
import {homedir} from 'node:os';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {posixPlatform} from './platform-posix.mjs';
const names=['sup','sup-claude','sup-codex'],sources=fileURLToPath(new URL('./command-posix',import.meta.url));
export function installPosix(args,{print=console.log,env=process.env,home=homedir()}={}){
 let bin=null,apply=false,remove=false,confirm=false;
 for(let i=0;i<args.length;i++){const key=args[i].replace(/^--?/,'').toLowerCase();if(key==='bin'){if(bin!==null||!args[i+1])throw Error('-Bin DIR를 한 번 줘.');bin=args[++i];}else if(key==='install')apply=true;else if(key==='uninstall')remove=true;else if(key==='confirm')confirm=true;else throw Error('알 수 없는 설치 옵션: '+args[i]);}
 if(apply&&remove)throw Error('설치와 제거 중 하나만 선택해 줘.');if((apply||remove)&&bin===null)throw Error('변경할 사용자 bin을 -Bin으로 명시해 줘.');
 const target=resolve(bin??join(home,'.local','bin')),rows=names.map(name=>({source:join(sources,name),target:join(target,name)}));
 for(const row of rows)accessSync(row.source,constants.R_OK);
 for(const row of rows)print(row.source+' -> '+row.target);
 const inPath=(env.PATH??'').split(':').filter(Boolean).some(p=>resolve(p)===target);print('PATH: '+(inPath?'포함':'미포함'));
 if(!inPath)print('이번 shell 예시: export PATH='+posixPlatform.quoteHookArg(target)+':"$PATH"');
 if(!apply&&!remove){print('dry-run: 변경 없음. -Install 또는 -Uninstall -Confirm을 명시해 줘.');return 0;}
 const parent=lstatSync(target,{bigint:true});if(!parent.isDirectory()||parent.isSymbolicLink()||parent.uid!==BigInt(process.getuid())||(parent.mode&0o022n)!==0n||['/usr/local/bin','/usr/bin','/bin','/sbin','/usr/sbin'].includes(realpathSync(target)))throw Error('안전한 사용자 bin 디렉터리를 명시해 줘.');
 const info=file=>{try{return lstatSync(file);}catch(error){if(error.code==='ENOENT')return null;throw error;}};
 const owned=row=>{const value=info(row.target);return value?.isSymbolicLink()&&resolve(target,readlinkSync(row.target))===row.source;};
 if(remove){if(!confirm)throw Error('제거는 -Uninstall -Confirm으로 명시 확인해 줘.');if(rows.some(row=>!owned(row)))throw Error('자기 target인 세 symlink만 제거할 수 있어.');for(const row of rows){if(!owned(row))throw Error('설치 링크가 바뀌었어.');unlinkSync(row.target);}print('자기 symlink 세 개 제거 완료.');return 0;}
 if(rows.some(row=>info(row.target)))throw Error('기존 파일/link가 있어 설치하지 않았어.');for(const row of rows)accessSync(row.source,constants.X_OK);
 const created=[];try{for(const row of rows){symlinkSync(row.source,row.target);created.push(row);}}catch(error){for(const row of created)if(owned(row))unlinkSync(row.target);throw error;}print('새 symlink 세 개 설치 완료.');return 0;
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url){try{process.exitCode=installPosix(process.argv.slice(2));}catch(error){console.error(error.message);process.exitCode=1;}}
