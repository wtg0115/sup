import { platform } from './platform.mjs';
import { startOrder } from './start-order.mjs';
import { compatibilityNotice } from './cli-compatibility.mjs';
import { readFileSync, writeFileSync, statSync } from 'node:fs';
import { resolve, join, parse } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { importProduction, saveStore, readStore, exportProduction, restoreBackup, freezeSelection } from './preset-store.mjs';
import { startSession, sendCommand } from './runtime.mjs';
import { liveView } from './signal-adapter.mjs';
import { checkDefinition } from './providers.mjs';
import { liveRuns, pickRun } from './run-finder.mjs';
import { retentionSetting, retentionAtStart, expiredCaptures, previewText } from './capture-retention.mjs';
import { load as loadBackends } from '../../supervisor/config.mjs';
import { report as markerReport, findNative } from './cli-markers.mjs';
import { remoteSetting } from './remote-config.mjs';
import { randomBytes, createHash } from 'node:crypto';

const BACKENDS = fileURLToPath(new URL('../../config/backends.json', import.meta.url));
const SESSIONS = fileURLToPath(new URL('./runtime/sessions', import.meta.url));
// Real thresholds and warning lines are sup's own (11-04 decision, KB B32·B34): each backend's `interactive` block in the
// backend config, as fractions (→ percent). The headless core's probe.threshold is frozen with it and not read here.
// A backend without the block gets none: its automatic switching stays off. A wrong block throws — a run must not
// switch at a line nobody meant. A window's line is used only when that window is reported (Codex: the 300-minute one).
const WINDOW_KEYS = ['short', 'long'];
function interactiveLines(file, project) {
  const cfg = loadBackends(file, { ...process.env, PROJECT_ROOT: project });
  const pct = n => Math.round(n * 1000) / 10, fraction = n => typeof n === 'number' && Number.isFinite(n) && n > 0 && n <= 1;
  return Object.fromEntries(cfg.backends.map(b => {
    const v = b.interactive, where = b.id + '.interactive';
    if (v === undefined || v === null) return [b.id, { threshold: null, warn: null }];
    if (typeof v !== 'object' || Array.isArray(v) || !v.threshold || typeof v.threshold !== 'object') throw new Error(where + '.threshold 가 없어.');
    for (const k of WINDOW_KEYS) if (!fraction(v.threshold[k])) throw new Error(where + '.threshold.' + k + ' 는 0 초과 1 이하여야 해.');
    if (v.warn !== undefined) for (const k of WINDOW_KEYS)
      if (!fraction(v.warn?.[k]) || v.warn[k] > v.threshold[k]) throw new Error(where + '.warn.' + k + ' 는 0 초과, 기준 이하여야 해.');
    const both = o => o ? Object.fromEntries(WINDOW_KEYS.map(k => [k, pct(o[k])])) : null;
    return [b.id, { threshold: both(v.threshold), warn: both(v.warn) }];
  }));
}
export const configThresholds = (file, project) => Object.fromEntries(Object.entries(interactiveLines(file, project)).map(([id, l]) => [id, l.threshold]));
// The usage warning lines (10-21), from the same block. None when a backend has none.
export const configWarnings = (file, project) => Object.fromEntries(Object.entries(interactiveLines(file, project)).map(([id, l]) => [id, l.warn]));
function definitionsFrom(cfg) {
  return cfg.demo
    ? { 'claude-code': { adapter: 'mock-signals' }, codex: { adapter: 'mock-signals' } }
    : { 'claude-code': { adapter: 'claude-signals', executable: cfg.claude }, codex: { adapter: 'codex-signals', executable: cfg.codex } };
}
// Nothing is spawned here except each CLI's --version. Known versions skip inspection; a new version must match the
// latest verified fingerprint before startup and automatic switching, unless the explicit test override was given.
export function versionsOf(chain, definitions, check = checkDefinition) {
  return Object.fromEntries(chain.map(id => { if (!definitions[id]) throw new Error('실행 파일 설정이 없는 AI: ' + id); return [id, check(definitions[id])]; }));
}
// 11-11 003813·015528: `sup quit.` and a bare `sup` typed in the home folder started runs there — 015528 opened Codex on the
// whole home folder. Home/root are never projects. -Project uses the same platform identity checks.
export function projectProblem(project, home = homedir(), {platform:host=platform}={}) {
  const p = resolve(project);
  if (parse(p).root === p || host.sameProject(p,parse(p).root)===true) return '작업 폴더가 드라이브 루트야: ' + p + ' · 여기선 시작하지 않아. 프로젝트 폴더에서 sup-claude 또는 sup-codex 를 켜거나 -Project 로 줘.';
  if (home && host.sameProject(p, resolve(home))===true) return '작업 폴더가 홈 폴더야: ' + p + ' · 여기선 시작하지 않아. 프로젝트 폴더에서 sup-claude 또는 sup-codex 를 켜거나 -Project 로 줘.';
  return null;
}
function reviewPreflight(cfg){if(cfg['auto-review']===true&&platform.cliEvidence().controlsVerified===false)throw new Error('이 환경은 CLI 화면과 키의 실물 확인 전이라 -AutoReview로 시작하지 않아. -Manual -AllowUnverified로 먼저 관측해 줘.');}
export function preflight(cfg, check = checkDefinition) {
  if (cfg['return-at'] !== undefined && (!Number.isFinite(Number(cfg['return-at'])) || Number(cfg['return-at']) <= 0))
    throw new Error('시험용 ReturnAt은 0보다 큰 분으로 줘.');
  const project = resolve(cfg.project ?? '.');
  let dir = false; try { dir = statSync(project).isDirectory(); } catch { }
  if (!dir) throw new Error('작업 폴더가 없어: ' + project);
  const problem = projectProblem(project);
  if (problem) throw new Error(problem);
  reviewPreflight(cfg);
  const chain = startOrder(cfg.start).chain, definitions = definitionsFrom(cfg);
  const versions = versionsOf(chain, definitions, check);
  for (const key of ['task', 'initial-prompt']) if (cfg[key] && !statSync(resolve(cfg[key])).isFile()) throw new Error('파일이 없어: ' + cfg[key]);
  const thresholds = cfg.thresholds === 'config' ? configThresholds(resolve(cfg.config ?? BACKENDS), project) : null;
  return { project, chain, thresholds, versions };
}
function target(cfg) {
  if (cfg.run) return { folder: resolve(cfg.run) };
  const { run, choices } = pickRun(liveRuns(resolve(cfg.sessions ?? SESSIONS)), process.cwd());
  if (run) return run;
  if (!choices.length) throw new Error('켜진 실행이 없어.');
  // 12-24 맥 평가: 하나뿐인데 다른 폴더에서 치면 "여럿이야"가 나왔다. POSIX 는 실행을 작업 폴더로만 고른다.
  if (choices.length === 1) throw new Error('켜진 실행은 하나인데 이 폴더 것이 아니야. 그 작업 폴더에서 다시 하거나 --run 으로 골라 줘:\n  ' + choices[0].folder + ' · ' + choices[0].state.project);
  throw new Error('켜진 실행이 여럿이야. 그 작업 폴더에서 다시 하거나 --run 으로 골라 줘:\n' + choices.map(r => '  ' + r.folder + ' · ' + r.state.project).join('\n'));
}
async function waitReceipt(folder, id, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 100))) {
    try { return JSON.parse(readFileSync(join(folder, 'receipts', id + '.json'), 'utf8')); } catch { }
  }
  return { ok: false, message: '응답이 없어. 실행이 멈췄을 수 있어.' };
}

function options(args) {
  const value = {};
  for (let i = 0; i < args.length; i++) {
    if (['--demo', '--force', '--allow-unverified','--auto-review'].includes(args[i])) { value[args[i].slice(2)] = true; continue; }
    if (!args[i].startsWith('--') || !args[i + 1]) throw new Error('옵션에 값이 필요해: ' + args[i]);
    value[args[i].slice(2)] = args[++i];
  }
  return value;
}
export async function main([mode, ...args]) {
  const cfg = options(args);
  if (mode === 'remote') {
    if (!['on', 'off', 'status', 'pair', 'devices', 'remove'].includes(cfg.action)) throw new Error('remote --action on|off|status|pair|devices|remove');
    const run = target(cfg), fields = { action: cfg.action };
    let code = null;
    if (cfg.action === 'on') {
      const configured = remoteSetting(loadBackends(resolve(cfg.config ?? BACKENDS), { ...process.env, PROJECT_ROOT: process.cwd() }));
      fields.settings = remoteSetting({ interactive: { remote: { ...configured, enabled: true,
        origin: cfg.origin ?? configured.origin, host: cfg.host ?? configured.host, port: cfg.port === undefined ? configured.port : Number(cfg.port) } } });
    }
    if (cfg.action === 'pair') { code = randomBytes(16).toString('base64url'); fields.codeHash = createHash('sha256').update(code).digest('hex'); }
    if (cfg.action === 'remove') { if (!cfg.device) throw new Error('--device ID 를 줘.'); fields.deviceId = cfg.device; }
    const receipt = await waitReceipt(run.folder, sendCommand(run.folder, 'remote', fields));
    console.log(receipt.message);
    if (receipt.ok && code) console.log('폰 등록 코드(3분·한 번만): ' + code);
    if (receipt.devices) console.log(JSON.stringify(receipt.devices, null, 2));
    if (receipt.enabled) console.log(receipt.origin + ' → http://127.0.0.1:' + receipt.port);
    process.exitCode = receipt.ok ? 0 : 1; return;
  }
  // Retired preset commands are kept below for three or more AIs; no file access while retired.
  if (['init', 'presets', 'restore', 'export'].includes(mode)) throw new Error('프리셋은 지금 쓰지 않아. sup-claude 또는 sup-codex 로 시작해.');
  if (mode === 'presets') { console.log(JSON.stringify(readStore(resolve(cfg.presets)), null, 2)); return; }
  if (mode === 'restore') {
    const file = resolve(cfg.presets), current = readStore(file);
    console.log(JSON.stringify(restoreBackup(file, cfg.backup, current.revision), null, 2)); return;
  }
  if (mode === 'init') {
    const source = cfg.source ?? fileURLToPath(new URL('../../config/presets.json', import.meta.url));
    const doc = importProduction(JSON.parse(readFileSync(source, 'utf8').replace(/^\uFEFF/, '')), ['claude-code','codex']);
    const result = saveStore(resolve(cfg.presets), doc, null); console.log(JSON.stringify(result)); return;
  }
  if (mode === 'status') {
    if (cfg.run) { console.log(JSON.stringify(liveView(JSON.parse(readFileSync(join(resolve(cfg.run), 'state.json'), 'utf8'))), null, 2)); return; }
    const runs = liveRuns(resolve(cfg.sessions ?? SESSIONS));
    if (!runs.length) { console.log('켜진 실행 없음'); return; }
    for (const r of runs) console.log(`${r.state.backend}${r.state.next_backend ? ' → ' + r.state.next_backend : ''} · ${r.state.auto_status?.text ?? '자동 전환 상태 모름'} · ${r.state.project}\n  ${r.folder}`);
    return;
  }
  // off: automatic switching and the overlay only. quit: also end the CLI normally at a quiet completed turn.
  // quit --force: without waiting for background work (the same as pressing quit twice, 10-21).
  // switch: 지금 턴이 끝나고 조용해지면 다음 CLI 로 넘긴다(12-24, 전에는 command --run DIR --type switch 만 있었다).
  if (mode === 'off' || mode === 'quit' || mode === 'switch') {
    const run = target(cfg), id = sendCommand(run.folder, mode === 'off' ? 'auto-off' : mode, mode === 'quit' && cfg.force === true ? { force: true } : {});
    const receipt = await waitReceipt(run.folder, id);
    console.log(receipt.message ?? (receipt.ok ? '반영했어.' : '거부됐어.')); process.exitCode = receipt.ok ? 0 : 1; return;
  }
  // away on|off: away mode for the running session (10-21).
  if (mode === 'away') {
    if (!['on', 'off'].includes(cfg.state)) throw new Error('away --state on|off');
    const run = target(cfg), id = sendCommand(run.folder, 'away', { on: cfg.state === 'on' }), receipt = await waitReceipt(run.folder, id);
    console.log(receipt.message ?? (receipt.ok ? '반영했어.' : '거부됐어.')); process.exitCode = receipt.ok ? 0 : 1; return;
  }
  if (mode === 'preflight') {
    const p = preflight(cfg);
    // Said before the overlay opens (stderr: the launcher discards stdout). The run still starts.
    for (const line of compatibilityNotice(p.versions, cfg['allow-unverified'] === true)) console.error(line);
    console.log(JSON.stringify(p)); return;
  }
  // captures: the screen captures the retention setting would remove (11-10). Only lists; never deletes.
  if (mode === 'captures') {
    const setting = retentionSetting(loadBackends(resolve(cfg.config ?? BACKENDS), { ...process.env, PROJECT_ROOT: process.cwd() }));
    const days = cfg.days === undefined ? setting.days : Number(cfg.days);
    console.log(previewText(expiredCaptures(resolve(cfg.sessions ?? SESSIONS), { days }), { ...setting, days })); return;
  }
  // markers: does the installed CLI still hold what sup's code expects (11-11, cli-markers.mjs)? Reads the executable only.
  // --base: an executable of a version checked on a real run, to compare the strings after each window's title with.
  if (mode === 'markers') {
    const clis = cfg.cli ? [cfg.cli] : ['claude', 'codex'];
    if (cfg.exe && clis.length > 1) throw new Error('--exe 는 --cli 와 같이 줘.');
    let missing = 0;
    for (const cli of clis) {
      const exe = cfg.exe ? (platform.requireNativeExecutable?findNative(cli,process.env,{explicit:resolve(cfg.exe)}):resolve(cfg.exe)) : findNative(cli);
      if (!exe) { console.log(cli + ': 실행 파일을 못 찾았어 · --cli ' + cli + ' --exe PATH'); missing++; continue; }
      const r = markerReport({ cli, exe, buf: readFileSync(exe), ...(cfg.base ? { base: readFileSync(resolve(cfg.base)), baseExe: resolve(cfg.base) } : {}) });
      console.log(r.text + '\n'); missing += r.missing.length;
    }
    process.exitCode = missing ? 1 : 0; return;
  }
  if (mode === 'command') {
    const fields = cfg.input ? JSON.parse(readFileSync(resolve(cfg.input), 'utf8').replace(/^\uFEFF/, '')) : {};
    console.log(sendCommand(resolve(cfg.run), cfg.type, fields)); return;
  }
  if (mode === 'export') {
    const body = exportProduction(readStore(resolve(cfg.presets)).document);
    writeFileSync(resolve(cfg.output), JSON.stringify(body, null, 2) + '\n', { flag: 'wx' }); return;
  }
  if (mode === 'run') {
    (await import('./terminal-recovery.mjs')).installTerminalRecovery();
    const problem = projectProblem(resolve(cfg.project));
    if (problem) throw new Error(problem);
    reviewPreflight(cfg);
    const definitions = definitionsFrom(cfg);
    const versions = versionsOf(startOrder(cfg.start).chain, definitions);
    const thresholds = cfg.thresholds === 'config' ? configThresholds(resolve(cfg.config ?? BACKENDS), resolve(cfg.project)) : null;
    // Screen captures of runs that ended long ago, once at the start (11-10). Off by default: then runtime/sessions is not read.
    const retention = retentionAtStart({ setting: retentionSetting(loadBackends(resolve(cfg.config ?? BACKENDS), { ...process.env, PROJECT_ROOT: resolve(cfg.project) })),
      sessions: resolve(cfg.sessions ?? SESSIONS) });
    if (retention?.removed || retention?.failed.length)
      console.log(`[Supervisor] 화면 캡처 정리 · ${retention.days}일 지난 run · ${retention.removed}개 · ${(retention.bytes / 1048576).toFixed(1)} MB${retention.failed.length ? ' · 못 지움 ' + retention.failed.length : ''}`);
    const state = await startSession({ folder: resolve(cfg.run), project: resolve(cfg.project), start: cfg.start, definitions,
      taskFile: cfg.task ? resolve(cfg.task) : null, initialPromptFile: cfg['initial-prompt'] ? resolve(cfg['initial-prompt']) : null,
      autoThreshold: cfg['auto-threshold'] === undefined ? null : Number(cfg['auto-threshold']), thresholds,
      capacityThresholds: configThresholds(resolve(cfg.config ?? BACKENDS), resolve(cfg.project)),
      warnings: configWarnings(resolve(cfg.config ?? BACKENDS), resolve(cfg.project)), warnAt: cfg['warn-threshold'] === undefined ? null : Number(cfg['warn-threshold']),
      returnAtMinutes: cfg['return-at'] === undefined ? null : Number(cfg['return-at']),
      autoReview:cfg['auto-review']===true,
      remoteConfig: remoteSetting(loadBackends(resolve(cfg.config ?? BACKENDS), { ...process.env, PROJECT_ROOT: resolve(cfg.project) })),
      ptyBridge: cfg['pty-bridge'] ? resolve(cfg['pty-bridge']) : null, versions, allowUnverified: cfg['allow-unverified'] === true });
    process.exitCode = state.phase === 'failed' ? 1 : 0; return;
  }
  throw new Error('preflight|run --run NEW_DIR --project DIR --start claude|codex [--demo | --claude EXE --codex EXE] [--task FILE] [--thresholds config | --auto-threshold N --pty-bridge EXE] [--warn-threshold N] [--allow-unverified] [--auto-review] | status [--run DIR] | off|quit|switch [--run DIR] [--force] | away --state on|off [--run DIR] | command --run DIR --type switch|cancel|quit|auto-off | captures [--sessions DIR] [--days N] | markers [--cli claude|codex] [--exe PATH] [--base PATH]');
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url)
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
