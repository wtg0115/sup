import {realpathSync,lstatSync,fstatSync,accessSync,openSync,readSync,closeSync,readFileSync,constants} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {POSIX_NATIVE_PACKAGES} from './native-layouts.mjs';
const machCpu={x64:0x01000007,arm64:0x0100000c},elfCpu={x64:62,arm64:183};
export function nativeDescriptor(fd,{os=process.platform,arch=process.arch}={}){
 const size=fstatSync(fd).size;if(!Number.isSafeInteger(size)||size<4)return false;const read=(offset,length)=>{if(!Number.isSafeInteger(offset)||offset<0||offset+length>size)return Buffer.alloc(0);const b=Buffer.alloc(length);return b.subarray(0,readSync(fd,b,0,length,offset));};
 const header=read(0,Math.min(64,size)),magic=header.subarray(0,4).toString('hex');
 if(os==='linux')return header.length>=64&&magic==='7f454c46'&&header[4]===2&&header[5]===1&&header[6]===1&&[2,3].includes(header.readUInt16LE(16))&&header.readUInt16LE(18)===elfCpu[arch];
 if(os!=='darwin'||!machCpu[arch])return false;
 const thin=b=>{const m=b.subarray(0,4).toString('hex'),little=m==='cffaedfe';return b.length>=32&&['feedfacf','cffaedfe'].includes(m)&&(little?b.readUInt32LE(4):b.readUInt32BE(4))===machCpu[arch]&&(little?b.readUInt32LE(12):b.readUInt32BE(12))===2;};
 if(['feedfacf','cffaedfe'].includes(magic))return thin(header);
 if(!['cafebabe','bebafeca','cafebabf','bfbafeca'].includes(magic)||header.length<8)return false;
 const little=['bebafeca','bfbafeca'].includes(magic),wide=['cafebabf','bfbafeca'].includes(magic),u32=(b,at)=>little?b.readUInt32LE(at):b.readUInt32BE(at),u64=(b,at)=>little?b.readBigUInt64LE(at):b.readBigUInt64BE(at);
 const count=u32(header,4),stride=wide?32:20;if(count<1||count>64)return false;const table=read(8,count*stride);if(table.length!==count*stride)return false;
 for(let i=0;i<count;i++)if(u32(table,i*stride)===machCpu[arch]){const offset=wide?u64(table,i*stride+8):BigInt(u32(table,i*stride+8)),length=wide?u64(table,i*stride+16):BigInt(u32(table,i*stride+12));if(offset>=BigInt(8+count*stride)&&length>=32n&&offset+length<=BigInt(size)&&offset<=BigInt(Number.MAX_SAFE_INTEGER)&&thin(read(Number(offset),32)))return true;}
 return false;
}
export function nativeExecutable(file,options={}){
 let fd;try{if(typeof file!=='string'||!file.isWellFormed()||file.includes('\0'))return null;const path=realpathSync(file),info=lstatSync(path,{bigint:true});if(!info.isFile()||info.isSymbolicLink())return null;accessSync(path,constants.X_OK);fd=openSync(path,constants.O_RDONLY|constants.O_NOFOLLOW);const opened=fstatSync(fd,{bigint:true});return opened.dev===info.dev&&opened.ino===info.ino&&nativeDescriptor(fd,options)?path:null;}catch{return null;}finally{if(fd!==undefined)closeSync(fd);}
}
const packages={darwin:{x64:['@openai/codex-darwin-x64','x86_64-apple-darwin'],arm64:['@openai/codex-darwin-arm64','aarch64-apple-darwin']},linux:{x64:['@openai/codex-linux-x64','x86_64-unknown-linux-musl'],arm64:['@openai/codex-linux-arm64','aarch64-unknown-linux-musl']}};
export function findPosixNative(cli,{explicit,env=process.env,os=process.platform,arch=process.arch,cwd=process.cwd()}={}){
 const check=file=>nativeExecutable(file,{os,arch});if(explicit!==undefined)return typeof explicit==='string'?check(resolve(cwd,explicit)):null;
 for(const entry of (env.PATH??'').split(':').filter(Boolean)){
  const candidate=resolve(cwd,entry,cli),direct=check(candidate);if(direct)return direct;
  try{
   const canonical=realpathSync(candidate),root=dirname(dirname(canonical)),meta=JSON.parse(readFileSync(join(root,'package.json'),'utf8'));
   const layout=POSIX_NATIVE_PACKAGES[cli];if(!layout||meta.name!==layout.name)continue;
   let candidates=[];
   if(layout.hostVendor){
    const spec=packages[os]?.[arch];if(!spec)continue;const [name,triple]=spec;
    try{const json=realpathSync(createRequire(join(root,'package.json')).resolve(name+'/package.json'));if(JSON.parse(readFileSync(json,'utf8')).name===name)candidates.push(join(dirname(json),'vendor',triple,'bin','codex'));}catch{}
    candidates.push(join(root,'vendor',triple,'bin','codex'));
   }else candidates=[join(root,...layout.relative)];
   for(const file of candidates){const native=check(file);if(native)return native;}
  }catch{}
 }
 return null;
}
