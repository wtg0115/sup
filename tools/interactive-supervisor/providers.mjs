import { RolloutCommands } from './rollout-commands.mjs';
// Provider-specific observation stays outside the shared session state machine.
import { appendFileSync, readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import { resolve, join, isAbsolute, relative } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { prepare, quoteHookPath } from './claude-run.mjs';
import { JsonlTail, sessionMatch, listRollouts, nativeCodex } from './codex-session.mjs';
import { rolloutSignal, usageFromRpc } from './codex-live-model.mjs';
import { openUsageClient } from './codex-readonly-rpc.mjs';
import { ACTIVITY_HOOKS } from './claude-collector.mjs';
import { cliFor, parseVersion, versionInfo } from './cli-adapters.mjs';
import { inspectCompatibility } from './cli-compatibility.mjs';
import { startupPlan } from './startup-guide.mjs';
import { CODEX_RUN_ENV } from './guide-hook.mjs';
import { codexApprovalPlan,claudeApprovalPlan } from './codex-approval.mjs';
import {confirmationKeysDefault,verifiedApprovalVersion} from './remote-approval.mjs';
import {platform} from './platform.mjs';
const fixedConfirmationKeys=()=>{try{return confirmationKeysDefault(readFileSync(join(platform.settingsPaths().claude,'keybindings.json'),'utf8'));}catch(e){return e.code==='ENOENT';}};

const stamp = () => new Date().toISOString();
function firstRow(file) {
  const fd = openSync(file, 'r');
  try {
    const b = Buffer.alloc(Math.min(statSync(file).size, 256 * 1024));
    const n = readSync(fd, b, 0, b.length, 0), end = b.subarray(0, n).indexOf(10);
    return end < 0 ? null : JSON.parse(b.subarray(0, end).toString('utf8'));
  } finally { closeSync(fd); }
}
function native(executable) {
  if(platform.requireNativeExecutable){const path=executable&&isAbsolute(executable)?platform.findNative('claude',{explicit:executable}):null;if(!path)throw new Error('공식 native CLI 실행 파일을 지정해 줘.');return path;}
  if (!executable || !isAbsolute(executable) || !existsSync(executable) || /\.(cmd|bat|ps1)$/i.test(executable))
    throw new Error('공식 native CLI 실행 파일을 지정해 줘.');
  return realpathSync(executable);
}
export function checkClaudeExecutable(executable) {
  native(executable);
  if (['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY'].some(k => process.env[k]))
    throw new Error('구독 CLI 실행에 외부 API 설정을 섞지 않아.');
  return realpathSync(executable);
}
// What `--version` printed, or null when it failed. spawn: injectable for tests (a fake --version).
export function readVersion(executable, spawn = spawnSync) {
  const r = spawn(executable, ['--version'], { encoding: 'utf8', timeout: 10000, windowsHide: true, shell: false });
  return r?.status === 0 && typeof r.stdout === 'string' ? r.stdout.trim() : null;
}
const NATIVE = Object.freeze({ 'claude-signals': checkClaudeExecutable, 'codex-signals': nativeCodex });
// Checks paths and --version without a model call. Known versions skip inspection; others carry the fingerprint verdict.
// preflight/run enforce that verdict before any CLI or overlay starts.
export function checkDefinition(definition, { spawn = spawnSync, inspect = inspectCompatibility } = {}) {
  if (definition?.adapter === 'mock-signals') return versionInfo(null, null);
  const check = NATIVE[definition?.adapter];
  if (!check) throw new Error('지원하지 않는 감지 방식이야.');
  const executable = check(definition.executable), cli = cliFor(definition.adapter);
  const version = versionInfo(cli, parseVersion(cli, readVersion(executable, spawn)));
  return version.verified ? version : { ...version, compatibility: inspect(cli, version.version, executable) };
}
// guide: { warn, threshold, away_file } (10-21): the usage warning line (PostToolUse, only with warn) and the away-mode flag
// file (PermissionRequest). null: neither hook.
async function claudeSignals({ executable, project, childDir, prompt, guide = null, autoReview=false }) {
  checkClaudeExecutable(executable);
  const collector = fileURLToPath(new URL('./claude-collector.mjs', import.meta.url));
  const hook = (dir, kind) => `${quoteHookPath(process.execPath)} ${quoteHookPath(collector)} ${quoteHookPath(dir)} ${kind}`;
  const run = prepare(childDir, hook), rows = [], start = Date.now();
  writeFileSync(join(run, 'owner.json'), JSON.stringify({ project }), { flag: 'wx' });
  const settings = JSON.parse(readFileSync(join(run, 'settings.json'), 'utf8'));
  const command = kind => hook(run, kind);
  // Per-run file only. These observe turn activity for the auto-exit guard and decide nothing.
  for (const kind of ACTIVITY_HOOKS) settings.hooks[kind] = [{ hooks: [{ type: 'command', command: command(kind), timeout: 5 }] }];
  // Per-run guidance (10-21): the progress-record procedure at session start. A separate script — the collector only observes.
  const guideScript = fileURLToPath(new URL('./guide-hook.mjs', import.meta.url));
  const guideCommand = kind => `${quoteHookPath(process.execPath)} ${quoteHookPath(guideScript)} ${quoteHookPath(run)} ${kind}`;
  settings.hooks.SessionStart.push({ hooks: [{ type: 'command', command: guideCommand('SessionStart'), timeout: 5 }] });
  if (guide) writeFileSync(join(run, 'guide.json'), JSON.stringify(guide), { flag: 'wx' });
  if (guide?.warn) settings.hooks.PostToolUse = [{ hooks: [{ type: 'command', command: guideCommand('PostToolUse'), timeout: 5 }] }];
  // After the observer's own PermissionRequest hook: it only notes the dialog; this one may deny it in away mode.
  if (guide?.away_file) settings.hooks.PermissionRequest.push({ hooks: [{ type: 'command', command: guideCommand('PermissionRequest'), timeout: 5 }] });
  writeFileSync(join(run, 'settings.json'), JSON.stringify(settings, null, 2) + '\n');
  const tail = new JsonlTail(join(run, 'signals.jsonl'), r => rows.push(r), () => rows.push({ schema: 1, kind: 'ObserverError', reason: 'signal-file', received_at: stamp() }));
  // Existing user/project approval settings and safety hooks remain in force.
  const approval=claudeApprovalPlan(autoReview);
  return { command: executable, args: ['--settings', join(run, 'settings.json'),...approval.args, ...(prompt ? [prompt] : [])],approval:approval.meta, run,
    ...(Object.keys(platform.providerEnvironment?.()??{}).length?{env:platform.providerEnvironment()}:{}),
    approvalVerified:fixedConfirmationKeys()&&approvalFingerprint(executable,'claude-signals'),adapter: 'claude-signals', startedAt: start, rows, poll: () => tail.poll(), close: async () => tail.finish(),
    transcript: () => { try { return JSON.parse(readFileSync(join(run, 'binding.json'), 'utf8')).transcript; } catch { return null; } } };
}
// openRpc: injectable for tests. A usage meter that cannot start does not stop the CLI (10-27): MeterUnavailable says so,
// the overlay shows no usage and the runtime turns automatic switching off for this child.
export function codexHookArgs() {
  const script=fileURLToPath(new URL('./guide-hook.mjs',import.meta.url));
  return ['PostToolUse','PermissionRequest'].flatMap(event=>['-c',`hooks.${event}=[{hooks=[{type="command",command=${JSON.stringify('node '+quoteHookPath(script)+' codex '+event)},timeout=5}]}]`]);
}
const approvalFingerprint = (executable,adapter) => {
  try {const cli=cliFor(adapter),version=parseVersion(cli,readVersion(executable));return verifiedApprovalVersion({...versionInfo(cli,version),compatibility:inspectCompatibility(cli,version,executable)});}catch{return false;}
};
async function codexSignals({ executable, project, childDir, prompt, guide=null, adapter, autoReview=false, openRpc = openUsageClient, inspectApproval=approvalFingerprint }) {
  executable = nativeCodex(executable);
  mkdirSync(childDir, { recursive: true });
  if(guide)writeFileSync(join(childDir,'guide.json'),JSON.stringify(guide),{flag:'wx'});
  const approvalVerified=!!guide&&inspectApproval(executable,adapter)===true;
  const startup=startupPlan(adapter,project,guide);
  const approval=codexApprovalPlan(autoReview);
  const rows = [], start = Date.now(), sessionsRoot = join(platform.settingsPaths().codex, 'sessions');
  const commands=new RolloutCommands();
  const old = new Set(listRollouts(sessionsRoot, start)), rejected = new Set();
  let session = null, tail = null, source = null, busy = null, lastUsage = 0;
  const record = r => { rows.push(r); appendFileSync(join(childDir, 'signals.jsonl'), JSON.stringify(r) + '\n'); };
  const event = (kind, fields = {}) => record({ schema: 1, source: 'codex-observer', received_at: stamp(), kind, ...fields });
  let rpc = null;
  const meter = () => {
    if (busy || !rpc) return busy;
    lastUsage = Date.now();
    busy = rpc.read().then(r => record(usageFromRpc(r))).catch(() => event('UsageUnavailable')).finally(() => { busy = null; });
    return busy;
  };
  // ObserverReady: the observer runs (the CLI's own version comes with its session). Ready even without a meter.
  try { const overrides=platform.providerEnvironment?.()??{};rpc = openRpc(executable, { cwd: project,...(Object.keys(overrides).length?{env:{...process.env,...overrides}}:{}) }); await rpc.initialize(); }
  catch { try { await rpc?.close(); } catch { } rpc = null; event('MeterUnavailable', { reason: 'initialize' }); }
  event('ObserverReady');
  if (rpc) await meter();
  const poll = () => {
    if (rpc && Date.now() - lastUsage >= 30000) void meter();
    try {
      if (!session) {
        const matches = [];
        for (const file of listRollouts(sessionsRoot, start)) {
          if (old.has(file) || rejected.has(file)) continue;
          const meta = firstRow(file); if (!meta) continue;
          const value = sessionMatch(meta, project, start);
          if (value) matches.push({ file, value }); else rejected.add(file);
        }
        if (matches.length > 1) { event('ObserverError', { reason: 'ambiguous-session' }); matches.forEach(m => rejected.add(m.file)); return; }
        if (matches.length === 1) {
          source = matches[0].file; session = matches[0].value;
          // Like Claude's binding.json: the handoff preview reads the rollout path from the run folder (10-21).
          try { writeFileSync(join(childDir, 'binding.json'), JSON.stringify({ session_key: session.key, transcript: source }), { flag: 'wx' }); } catch { }
          // The version the session wrote; whether it is verified is the runtime's call (cli-adapters.mjs versions).
          event('SessionStart', { session_key: session.key, version: session.version });
          tail = new JsonlTail(source, raw => { commands.accept(raw); const r = rolloutSignal(raw, session); if (r) record(r); }, reason => event('ObserverError', { reason }));
        }
      }
      tail?.poll();
    } catch { event('ObserverError', { reason: 'poll-failed' }); }
  };
  return { command: executable, args: ['--no-daemon', '--no-alt-screen', '--cd', project, ...startup.args, ...approval.args, ...(guide?codexHookArgs():[]), ...(prompt ? [prompt] : [])], startup:startup.meta,approval:approval.meta,
    env:{[CODEX_RUN_ENV]:childDir,...platform.providerEnvironment?.()},approvalVerified,
    adapter: 'codex-signals', run: childDir, startedAt: start, rows, poll, commandCount:()=>commands.count(),
    transcript: () => source,
    close: async () => { poll(); tail?.finish(); if (busy) await busy; await rpc?.close(); } };
}
async function mockSignals({ childDir, name, mockOptions = [] }) {
  mkdirSync(childDir, { recursive: true });
  return { command: process.execPath, args: [fileURLToPath(new URL('./mock-cli.mjs', import.meta.url)), name, childDir, ...mockOptions],
    adapter: 'mock-signals', run: childDir, startedAt: Date.now(), rows: [], poll() {}, close: async () => {}, transcript: () => null };
}
export const PROVIDERS = Object.freeze({ 'claude-signals': claudeSignals, 'codex-signals': codexSignals, 'mock-signals': mockSignals });
export async function prepareProvider(definition, options) {
  if (!PROVIDERS[definition?.adapter]) throw new Error('지원하지 않는 감지 방식이야.');
  return PROVIDERS[definition.adapter]({ ...definition, ...options });
}
