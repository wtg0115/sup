import { platform as defaultPlatform } from './platform.mjs';
// folder-trust.mjs — does Codex already trust the work folder? (10-25 221302: an untrusted folder stopped the next CLI at
// Codex's "Trust this folder?" screen and the switch failed.) Read only: the person picks in Codex; nothing here writes
// config.toml or passes trust to Codex.
//
// The format, from this machine (10-25): ~/.codex/config.toml keeps each choice as
//   [projects.'c:\supervisor-trial\work5-q\project']
//   trust_level = "trusted"
// — keys lower-case with backslashes (Desktop is written "desktop"). Codex 0.163.0's binary has the TrustLevel values
// trusted|untrusted, writes the key path projects."<path>".trust_level, and says "You're in a subdirectory of a Git project.
// Trusting will apply to the repository root" — so the repository root's entry counts for a folder inside it.
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { homedir } from 'node:os';

const key = (path,platform=defaultPlatform) => platform.preserveTrustPaths?path:platform.pathIdentity(path)?.path;
// A TOML basic string's escapes (\\ \" \uXXXX …); a literal string has none.
const unescape = s => s.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|.)/g, (_, e) =>
  e[0] === 'u' || e[0] === 'U' ? String.fromCodePoint(parseInt(e.slice(1), 16)) : ({ n: '\n', t: '\t', r: '\r', b: '\b', f: '\f' })[e] ?? e);

/** The [projects.'…'] tables of a config.toml: lower-cased path → trust_level ('trusted', 'untrusted' or another word). */
export function tomlProjects(text, {platform=defaultPlatform}={}) {
  const out = new Map(); let current = null;
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      const m = /^\[\s*projects\.(?:'([^']*)'|"((?:[^"\\]|\\.)*)")\s*\]$/.exec(line);
      try {
        if(platform.preserveTrustPaths&&m?.[2])for(let i=0;i<m[2].length;i++)if(m[2][i]==='\\'){const escape=/^\\(?:[btnfr"\\]|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8})/.exec(m[2].slice(i));if(!escape)throw Error();i+=escape[0].length-1;}
        current = m ? key(m[1] ?? unescape(m[2]),platform) : null;
      }catch(error){if(!platform.preserveTrustPaths)throw error;current=null;out.invalid=true;}
      if(platform.preserveTrustPaths&&!m&&/^\[\s*projects\./.test(line))out.invalid=true;
      continue;
    }
    const v = current && (platform.preserveTrustPaths?/^trust_level\s*=\s*(?:"([^"]*)"|'([^']*)')\s*(?:#.*)?$/:/^trust_level\s*=\s*(?:"([^"]*)"|'([^']*)')/).exec(line);
    if (v) {const level=v[1]??v[2];out.set(current,platform.preserveTrustPaths&&out.has(current)&&out.get(current)!==level?(out.get(current)==='untrusted'||level==='untrusted'?'untrusted':'unknown'):level);}
    else if(platform.preserveTrustPaths&&/^trust_level\b/.test(line))out.invalid=true;
  }
  return out;
}

/** The folder holding .git, at or above dir; null outside a repository. */
export function gitRoot(dir, exists = existsSync) {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (exists(join(d, '.git'))) return d;
    if (dirname(d) === d) return null;
  }
}

/**
 * { trusted: true|false|null, level, path } — null when config.toml could not be read (not the same as missing: a missing
 * file means nothing was ever trusted). level: what the entry says, or null without one. path: the entry that matched.
 */
export function codexTrust(project, { home, read = f => readFileSync(f, 'utf8'), exists = existsSync, platform=defaultPlatform } = {}) {
  if(home===undefined)home=platform.settingsPaths().codex;
  let text;
  try { text = read(join(home, 'config.toml')); }
  catch (error) { return error?.code === 'ENOENT' ? { trusted: false, level: null, path: null } : { trusted: null, level: null, path: null }; }
  const projects = tomlProjects(text,{platform}), root = gitRoot(project, exists);
  if(platform.preserveTrustPaths)return identityTrust(project,[project,root].filter(Boolean),projects,platform,projects.invalid);
  for (const path of [project, root].filter(Boolean)) {
    const level = projects.get(key(path,platform));
    if (level !== undefined) return { trusted: level === 'trusted', level, path: key(path,platform) };
  }
  return { trusted: false, level: null, path: null };
}

export function projectJsonTrust(project,{read=f=>readFileSync(f,'utf8'),home=homedir(),platform=defaultPlatform}={}) {
  try {
    const text=read(join(home,'.claude.json')),projects=JSON.parse(text).projects;
    if(platform.preserveTrustPaths){if(!projects||typeof projects!=='object'||Array.isArray(projects))return {trusted:null,level:null,path:null};return identityTrust(project,[project,gitRoot(project)].filter(Boolean),Object.entries(projects).map(([path,value])=>[path,typeof value?.hasTrustDialogAccepted==='boolean'?(value.hasTrustDialogAccepted?'trusted':'untrusted'):'unknown']),platform,duplicateJsonKeys(String(text)));}
    const entry=Object.entries(projects??{}).find(([path])=>key(path,platform)===key(project,platform))?.[1];
    const value=entry?.hasTrustDialogAccepted;
    return {trusted:typeof value==='boolean'?value:null,level:typeof value==='boolean'?String(value):null,path:entry?key(project,platform):null};
  } catch {return {trusted:null,level:null,path:null};}
}
function identityTrust(project,targets,entries,platform,invalid=false){
  let uncertain=!!invalid,accepted=null;if(!platform.pathIdentity(project))return {trusted:null,level:null,path:null};
  for(const[path,level]of entries){const matches=targets.map(target=>platform.sameProject(path,target));if(matches.some(value=>value===null))uncertain=true;if(!matches.includes(true))continue;
    if(level==='untrusted')return {trusted:false,level,path};if(level==='trusted')accepted={trusted:true,level,path};else uncertain=true;
  }
  return uncertain?{trusted:null,level:null,path:null}:accepted??{trusted:false,level:null,path:null};
}
function duplicateJsonKeys(text){
  const stack=[];for(let i=0;i<text.length;i++){
    if(text[i]==='{')stack.push(new Set());else if(text[i]==='[')stack.push(null);else if(text[i]==='}'||text[i]===']')stack.pop();
    else if(text[i]==='"'){const start=i;for(i++;i<text.length;i++){if(text[i]==='\\')i++;else if(text[i]==='"')break;}let next=i+1;while(/\s/.test(text[next]??'')&&next<text.length)next++;if(text[next]===':'){const name=JSON.parse(text.slice(start,i+1)),keys=stack.at(-1);if(!keys||keys.has(name))return true;keys.add(name);}}
  }return false;
}
export const TRUST_READERS=Object.freeze({'toml-projects':codexTrust,'json-projects':projectJsonTrust});
export const readTrust=(spec,project,options)=>TRUST_READERS[spec?.reader]?.(project,options)??{trusted:null,level:null,path:null};
