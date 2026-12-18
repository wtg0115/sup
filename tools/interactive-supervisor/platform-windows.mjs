import { mkdirSync, readFileSync, writeFileSync, renameSync, unlinkSync, existsSync } from 'node:fs';
import { join, resolve, dirname, delimiter } from 'node:path';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { spawn, execFile } from 'node:child_process';
import { promisify } from 'node:util';
const run = promisify(execFile);
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
// On Windows a replace fails with EPERM/EBUSY while a reader has the target open (10-19: overlay-style reads
// made 2898 of 3000 tight-loop replaces fail). Retry for up to ~1.5 s; the last state of a run must land.
const publishJson = (path, value) => {
  const tmp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  try {
    for (let attempt = 0; ; attempt++) {
      try { renameSync(tmp, path); return; }
      catch (error) { if (!['EPERM', 'EBUSY', 'EACCES'].includes(error.code) || attempt >= 30) throw error; pause(50); }
    }
  } finally { if (existsSync(tmp)) unlinkSync(tmp); }
};

export const PROCESS_TIMEOUT_MS = 5000;
const WINDOWS = `$ErrorActionPreference='Stop'; $sha=[Security.Cryptography.SHA256]::Create(); $rows=@(Get-CimInstance Win32_Process | ForEach-Object {
  $cmd=$_.CommandLine; $len=$null; $hash=$null; if($null -ne $cmd) { $len=$cmd.Length; $hash=([BitConverter]::ToString($sha.ComputeHash([Text.Encoding]::UTF8.GetBytes($cmd)))).Replace('-','').ToLowerInvariant() }
  [pscustomobject]@{pid=[int]$_.ProcessId;ppid=[int]$_.ParentProcessId;name=$_.Name;started_at=if($_.CreationDate){[DateTimeOffset]::new($_.CreationDate.ToUniversalTime()).ToUnixTimeMilliseconds()}else{$null};cpu_ms=if($null -ne $_.KernelModeTime -and $null -ne $_.UserModeTime){([double]$_.KernelModeTime+[double]$_.UserModeTime)/10000}else{$null};command_length=$len;command_sha256=$hash}
}); ConvertTo-Json -InputObject $rows -Compress`;
export const PROCESS_PLATFORMS = Object.freeze({ win32: { file:'powershell.exe', args:['-NoProfile','-NonInteractive','-EncodedCommand',Buffer.from(WINDOWS,'utf16le').toString('base64')] }, darwin:null });
export async function readProcesses(rootPid, { excluded = [], platform = 'win32', execute = run } = {}) {
  const at=Date.now(), fail=reason=>({ok:false,reason,elapsed_ms:Date.now()-at,at:Date.now(),root:null,processes:null});
  const spec=PROCESS_PLATFORMS[platform]; if (!spec) return fail('unsupported-platform');
  try {
    const {stdout}=await execute(spec.file,spec.args,{encoding:'utf8',timeout:PROCESS_TIMEOUT_MS,maxBuffer:8*1024*1024,windowsHide:true,shell:false});
    const list=JSON.parse(stdout.replace(/^\uFEFF/,'')).map(p=>({pid:p.pid,ppid:p.ppid,name:p.name,started_at:p.started_at,cpu_ms:Number.isFinite(p.cpu_ms)?p.cpu_ms:null,
      command_length:Number.isSafeInteger(p.command_length)?p.command_length:null,command_sha256:/^[a-f0-9]{64}$/.test(p.command_sha256)?p.command_sha256:null}));
    const { descendants } = await import('./process-model.mjs');
    const root=list.find(p=>p.pid===rootPid), processes=descendants(list,rootPid,excluded);
    if (!root || !Number.isFinite(root.started_at) || !processes) return fail('root-unread');
    return {ok:true,at:Date.now(),elapsed_ms:Date.now()-at,root,processes};
  } catch { return fail('query-failed-or-timeout'); }
}

const NATIVE = Object.freeze({
  claude: ['node_modules/@anthropic-ai/claude-code/bin/claude.exe'],
  codex: ['node_modules/@openai/codex/node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe'],
});
function findNative(cli, { env = process.env } = {}) {
  for (const dir of (env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean)) {
    for (const name of [cli + '.exe', cli + '.cmd', cli]) {
      const file = join(dir, name); if (!existsSync(file)) continue;
      if (name.endsWith('.exe')) return file;
      const exe = NATIVE[cli].map(rel => join(dirname(file), rel)).find(existsSync); if (exe) return exe;
    }
  }
  return null;
}

const projectKey = path => resolve(path).replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
const imageName = name => typeof name==='string'?name.split(/[\\/]/).at(-1).replace(/[\x00-\x1f\x7f]/g,''):'';
const imageKey = name => imageName(name).replace(/\.exe$/i,'').toLowerCase();
export const WINDOWS_SHELLS = Object.freeze(['powershell.exe','pwsh.exe','cmd.exe','bash.exe','sh.exe','wsl.exe']);
export function processRules(profile = {}) {
  const shells = profile?.process_shells ?? WINDOWS_SHELLS;
  return Object.freeze({ imageKey, helperKey: value => value.toLowerCase(),
    isConsole: p => p.name?.toLowerCase()==='conhost.exe',
    isHelperConsole: p => imageKey(p.name)==='conhost',
    isDisplayConsole: name => /^conhost(?:\.exe)?$/i.test(imageName(name)),
    isShell: p => shells.includes(p.name?.toLowerCase()), allowIdleShell: () => true,
  });
}
function startDesktopGuard({executable,managerPid,remoteFile,awayFile,folder,log=()=>{}}) {
  const stopFile=join(folder,'remote-guard-'+randomUUID()+'.json');
  const guard=spawn(executable,['--remote-guard',remoteFile,awayFile,join(folder,'state.json'),join(folder,'remote-desktop.json'),String(managerPid),stopFile],{stdio:'ignore',windowsHide:true});
  guard.on('error',error=>log({kind:'remote-desktop-error',code:error.code??'unavailable'}));
  return {close(){try{publishJson(stopFile,{stop:true});}catch{}const kill=setTimeout(()=>{if(guard.exitCode===null)guard.kill();},1000);kill.unref();}};
}
export const windowsPlatform = Object.freeze({
  prepareRunDirectory(path,{parent=null}={}) {
    if(parent) { if(path===join(parent,'pty'))mkdirSync(path); return null; }
    mkdirSync(path); mkdirSync(join(path,'commands')); mkdirSync(join(path,'receipts')); return null;
  },
  publishJson,
  prepareRelay({bridge,launchPath,env}) { return {executable:bridge,args:[launchPath],env,ownedDirectory:null,ownerSignalPolicy:'quit-request'}; },
  relayEndpoint(relay,id) { return {kind:'named-pipe',path:'\\\\.\\pipe\\'+id,id}; },
  async releaseRelay() {},
  startDesktopGuard,
  readDesktopStatus({folder}) { try { return JSON.parse(readFileSync(join(folder,'remote-desktop.json'),'utf8')); } catch { return null; } },
  maintainAwake() { return {supported:false,active:false,close(){}}; },
  readProcesses, processRules,
  pathIdentity(path) { return {path:projectKey(path)}; },
  sameProject(a,b) { return typeof a==='string'&&typeof b==='string'&&resolve(a).toLowerCase()===resolve(b).toLowerCase(); },
  findNative,
  quoteHookArg(path) {
    if (/["`$%\r\n\0]/.test(path)) throw new Error('Unsupported shell character in hook path');
    return '"'+path.replaceAll('\\','/')+'"';
  },
  settingsPaths({home=homedir(),env=process.env}={}) { return {codex:env.CODEX_HOME||join(home,'.codex'),claude:env.CLAUDE_CONFIG_DIR||join(home,'.claude'),transcript:join(home,'.claude','projects','C--automation')}; },
  cliEvidence({verified=false,compatibility=null}={}) { return {verified,compatibility}; },
});
