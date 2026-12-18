import { mkdirSync, mkdtempSync, lstatSync, realpathSync, accessSync, openSync, closeSync,
  fstatSync, statSync, writeFileSync, renameSync, unlinkSync, rmdirSync, constants } from 'node:fs';
import { join, dirname, resolve, basename, isAbsolute } from 'node:path';
import { tmpdir,homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { windowsPlatform } from './platform-windows.mjs';
import {readPosixProcesses,posixProcessRules} from './posix-process.mjs';
import {nativeDescriptor,findPosixNative} from './posix-native.mjs';
export const POSIX_VERIFIED_EVIDENCE=Object.freeze([]);

const executeFile = promisify(execFile);
const failure = code => Object.assign(new Error(code), { code });
const uid = () => BigInt(process.getuid());
const same = (a,b) => a.dev === b.dev && a.ino === b.ino;
const identity = (path, info) => ({ path, dev: info.dev, ino: info.ino });
function directory(path, { exact = true, expected = null, reason = 'unsafe-run-directory' } = {}) {
  let info;
  try { info = lstatSync(path, { bigint: true }); } catch { throw failure(reason); }
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid()
      || (exact ? (info.mode & 0o777n) !== 0o700n : (info.mode & 0o022n) !== 0n)
      || expected && !same(info, expected)) throw failure(reason);
  return identity(path, info);
}
function nativeFile(path, { own = false,os=process.platform,arch=process.arch } = {}) {
  try {
    if (!isAbsolute(path)) throw failure('unsafe-relay-executable');
    const info = lstatSync(path, { bigint: true });
    if (!info.isFile() || info.isSymbolicLink() || (info.mode & 0o022n) !== 0n || own && info.uid !== uid()) throw failure('unsafe-relay-executable');
    accessSync(path, constants.X_OK);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      if (!same(info, fstatSync(fd, { bigint: true }))) throw failure('unsafe-relay-executable');
      if(!nativeDescriptor(fd,{os,arch}))throw failure('unsafe-relay-executable');
    } finally { closeSync(fd); }
    return path;
  } catch { throw failure('unsafe-relay-executable'); }
}

export function createPosixPlatform({ os = process.platform,arch=process.arch,cwd=process.cwd(), execute = executeFile,
  temporaryDirectory = () => tmpdir(), cacheDirectory = () => process.env.SUP_PTY_CACHE_ROOT || '/tmp/pty-posix', spawnAwake = spawn } = {}) {
  const directories = new Map(), resources = new WeakMap();
  const pathIdentity=path=>{try{if(typeof path!=='string'||!path.isWellFormed()||!isAbsolute(path))return null;const canonical=realpathSync(path),info=statSync(canonical,{bigint:true});return info.isDirectory()?identity(canonical,info):null;}catch{return null;}};
  const sameProject=(a,b)=>{const first=pathIdentity(a),second=pathIdentity(b);return first&&second?same(first,second):null;};
  const settingsPaths=({home=homedir(),env=process.env}={})=>({codex:resolve(cwd,env.CODEX_HOME||join(home,'.codex')),claude:resolve(cwd,env.CLAUDE_CONFIG_DIR||join(home,'.claude')),transcript:null});
  const providerEnvironment=(env=process.env)=>{const paths=settingsPaths({env});return {...(env.CODEX_HOME?{CODEX_HOME:paths.codex}:{}),...(env.CLAUDE_CONFIG_DIR?{CLAUDE_CONFIG_DIR:paths.claude}:{})};};
  const cliEvidence=({cli=null,version=null,screenProfile='unverified'}={})=>{const evidence={platform:os,arch,cli,version,screenProfile},verified=POSIX_VERIFIED_EVIDENCE.some(row=>Object.keys(evidence).every(key=>row[key]===evidence[key]));return {verified,controlsVerified:verified,compatibility:null,evidence};};
  const prepareParents = path => {
    try { directory(path,{exact:false,reason:'unsafe-run-parent'});return; }
    catch(error) { try { lstatSync(path); } catch(missing) { if(missing.code==='ENOENT'&&dirname(path)!==path){prepareParents(dirname(path));mkdirSync(path,{mode:0o700});directory(path);return;} } throw error; }
  };
  const prepareRunDirectory = (path, { parent = null, createParents = false } = {}) => {
    path = resolve(path); const owner = parent ? resolve(parent) : dirname(path);
    if (parent && dirname(path) !== owner) throw failure('unsafe-run-parent');
    if(createParents&&!parent)prepareParents(owner);
    const before = directory(owner, { exact: !!parent, expected: directories.get(owner), reason: 'unsafe-run-parent' });
    try { mkdirSync(path, { mode: 0o700 }); } catch { throw failure('run-directory-create-failed'); }
    directory(owner, { exact: !!parent, expected: before, reason: 'unsafe-run-parent' });
    const owned = directory(path); directories.set(path, owned);
    if (!parent) for (const name of ['commands','receipts']) prepareRunDirectory(join(path,name), { parent: path });
    return owned;
  };
  const publishJson = (path, value) => {
    const parent = dirname(resolve(path)), owned = directory(parent), temporary = join(parent, '.'+basename(path)+'.'+randomUUID()+'.tmp');
    let token = null, fd;
    try {
      fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      token = fstatSync(fd, { bigint: true });
      if ((token.mode & 0o777n) !== 0o600n) throw failure('unsafe-json-permission');
      writeFileSync(fd, JSON.stringify(value,null,2)+'\n'); closeSync(fd); fd = undefined;
      directory(parent, { expected: owned }); renameSync(temporary, path);
    } finally {
      if (fd !== undefined) closeSync(fd);
      if (token) try { if (same(lstatSync(temporary,{bigint:true}),token)) unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw failure('json-cleanup-failed'); }
    }
  };
  const prepareRelay = async ({ bridge, launchPath, pipeId, env = {} }) => {
    // Resolve aliases once; a shared sticky system tmp is only a container for a new private directory.
    let base, baseInfo;
    try { base = realpathSync(temporaryDirectory()); baseInfo = lstatSync(base,{bigint:true}); } catch { throw failure('unsafe-socket-parent'); }
    const sticky = (baseInfo.mode & 0o1000n) !== 0n && (baseInfo.uid === 0n || baseInfo.uid === uid());
    if (!baseInfo.isDirectory() || !sticky && (baseInfo.uid !== uid() || (baseInfo.mode & 0o022n) !== 0n)) throw failure('unsafe-socket-parent');
    let ownedDirectory;
    try { ownedDirectory = mkdtempSync(join(base,'sup-pty-')); } catch { throw failure('socket-directory-create-failed'); }
    const owned = directory(ownedDirectory, { reason:'unsafe-socket-parent' });
    const path = join(ownedDirectory,'r.sock'), limit = os === 'darwin' ? 103 : 107;
    const relay = { executable:null,args:[launchPath],env:{...env,SUP_PTY_SOCKET:path},protectedEnv:{SUP_PTY_SOCKET:path},endpoint:{kind:'unix',path,id:pipeId},
      ownedDirectory,identity:{directory:owned,socket:null,active:true},ownerSignalPolicy:'forward-once' };
    const entry = { owned, id:pipeId, socket:null, closed:false }; resources.set(relay,entry);
    try {
      if (Buffer.byteLength(path,'utf8') > limit) throw failure('relay-socket-path-too-long');
      if (!same(baseInfo,lstatSync(base,{bigint:true}))) throw failure('socket-parent-changed');
      if (bridge) relay.executable = nativeFile(resolve(bridge),{os,arch});
      else {
        const requested = resolve(cacheDirectory()), rootParent = realpathSync(dirname(requested)), canonicalTmp = realpathSync('/tmp');
        if (!(rootParent === canonicalTmp || rootParent.startsWith(canonicalTmp+'/'))) throw failure('unsafe-relay-cache');
        const result = await execute('sh',[fileURLToPath(new URL('./pty-posix/build.sh',import.meta.url))],
          {encoding:'utf8',timeout:60000,maxBuffer:64*1024,shell:false,env:{...process.env,SUP_PTY_CACHE_ROOT:requested}});
        const lines = result.stdout.trim().split(/\r?\n/);
        if (lines.length !== 1 || !isAbsolute(lines[0])) throw failure('invalid-relay-build-output');
        const root = realpathSync(requested); directory(root,{reason:'unsafe-relay-cache'});
        const system = {linux:'Linux',darwin:'Darwin'}[os], machine = arch === 'x64' ? 'x86_64' : arch === 'arm64' ? os === 'darwin' ? 'arm64' : 'aarch64' : arch;
        if (dirname(lines[0]) !== root || !new RegExp('^SupervisorPtyPosix-'+system+'-'+machine+'-[0-9]+-[0-9]+\\.bin$').test(basename(lines[0]))) throw failure('invalid-relay-build-output');
        relay.executable = nativeFile(lines[0],{own:true,os,arch});
      }
      return relay;
    } catch (error) {
      await releaseRelay(relay);
      throw failure(error.code?.startsWith?.('unsafe-') || error.code?.startsWith?.('relay-') || error.code === 'invalid-relay-build-output' ? error.code : 'relay-build-failed');
    }
  };
  const relayEndpoint = (relay, id) => {
    const entry = resources.get(relay);
    if (!entry || entry.closed || relay.identity.active !== true || relay.identity.fault || entry.id !== id) throw failure('stale-relay-endpoint');
    directory(relay.ownedDirectory,{expected:entry.owned,reason:'relay-directory-changed'});
    let info; try { info = lstatSync(relay.endpoint.path,{bigint:true}); } catch { throw failure('relay-socket-unavailable'); }
    if (!info.isSocket() || info.uid !== uid() || (info.mode & 0o777n) !== 0o600n || entry.socket && !same(info,entry.socket)) throw failure('relay-socket-identity-changed');
    entry.socket ??= identity(relay.endpoint.path, info); relay.identity.socket = entry.socket;
    return {...relay.endpoint};
  };
  const releaseRelay = async relay => {
    const entry = resources.get(relay); if (!entry || entry.closed) return; relay.identity.active=false;entry.closed = true;
    try { directory(relay.ownedDirectory,{expected:entry.owned,reason:'relay-directory-changed'}); }
    catch { try { lstatSync(relay.ownedDirectory); } catch(error) { if(error.code==='ENOENT') return; } throw failure('relay-directory-changed'); }
    let info; try { info=lstatSync(relay.endpoint.path,{bigint:true}); } catch(error) { if(error.code!=='ENOENT')throw failure('relay-socket-cleanup-failed'); }
    if(info) {
      if(!entry.socket || !info.isSocket() || !same(info,entry.socket))throw failure('relay-socket-identity-changed');
      unlinkSync(relay.endpoint.path);
    }
    try { rmdirSync(relay.ownedDirectory); } catch { throw failure('relay-directory-not-empty'); }
  };
  // §5.2: darwin only, no OS lock/screen claim. The caller decides validity (session) and supplies the previous
  // Resource so a child that already exited on its own is not respawned until the next real session change.
  const maintainAwake = ({ session, managerPid, previous = null, now = Date.now(), log = () => {} } = {}) => {
    if (os !== 'darwin') return { supported: false, active: false, code: null, close(){} };
    if (!session) { if (previous?.active) previous.close(); return { supported: true, active: false, code: null, close(){} }; }
    if (previous?.active) return previous;
    let active = true, code = null, child;
    try { child = spawnAwake('/usr/bin/caffeinate', ['-i','-w',String(managerPid)], { stdio: 'ignore', shell: false, detached: false }); }
    catch { log({ kind: 'awake-status', supported: true, active: false, code: 'spawn-failed', at: now }); return { supported: true, active: false, code: 'spawn-failed', close(){} }; }
    const resource = { supported: true, get active(){ return active; }, get code(){ return code; },
      close(){ if (!active) return; active = false; try { child.kill('SIGTERM'); } catch {} } };
    child.once('error', error => { if (active) { active = false; code = error.code ?? 'exec-failed'; log({ kind: 'awake-status', supported: true, active: false, code, at: Date.now() }); } });
    child.once('exit', () => { if (active) { active = false; code = 'exited'; log({ kind: 'awake-status', supported: true, active: false, code, at: Date.now() }); } });
    return resource;
  };
  return Object.freeze({...windowsPlatform,relayRequired:true,prepareRunDirectory,publishJson,prepareRelay,relayEndpoint,releaseRelay,maintainAwake,
    startDesktopGuard:()=>null,readDesktopStatus:()=>null,
    readProcesses:(pid,options)=>readPosixProcesses(pid,{execute,...options}),processRules:posixProcessRules,
    pathIdentity,sameProject,settingsPaths,providerEnvironment,cliEvidence,preserveTrustPaths:true,projectScopedRuns:true,requireNativeExecutable:true,
    verifiedVersions:({cli,screenProfile='unverified'}={})=>POSIX_VERIFIED_EVIDENCE.filter(row=>row.platform===os&&row.arch===arch&&row.cli===cli&&row.screenProfile===screenProfile).map(row=>row.version),
    findNative:(cli,options)=>findPosixNative(cli,{os,arch,cwd,...options}),
    quoteHookArg(value){if(typeof value!=='string'||!value.isWellFormed()||/[\r\n\0]/.test(value))throw failure('unsafe-hook-argument');return "'"+value.replaceAll("'","'\\''")+"'";},
  });
}
export const posixPlatform = createPosixPlatform();
