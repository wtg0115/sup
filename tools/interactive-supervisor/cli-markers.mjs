import { platform } from './platform.mjs';
// cli-markers.mjs — what sup's code expects to find in a CLI, and whether an installed executable still has it (11-11).
// B31.6's static comparison as one command (`sup markers`): nothing is run, the executable's bytes are only read.
//
// Markers: the screen words of each CLI's windows (cli-adapters.mjs dialogs — taken from there, never copied), and the names
// the observation code reads (OBSERVED below: launch flags, hook events, status-line keys, RPC methods and keys, rollout line
// kinds). Each OBSERVED entry names the file that relies on it; cli-markers.test.mjs checks the text is still in that file,
// so the list cannot outlive the code. An option's "N. " is drawn at run time, so only its words are looked up.
//
// What a static look cannot tell: which of the strings a window draws (11-11: 0.167.0 still holds "Quit" beside "Back to Agent
// Command Center", and the screen showed the latter). So --base also compares the strings right after each window's title
// with a version that was checked on a real run: a change there says "look at that window on screen", never "it is fine".
import { readFileSync } from 'node:fs';
import { CLIS } from './cli-adapters.mjs';

const of = (file, group, texts) => texts.map(text => ({ group, text, file }));
export const OBSERVED = Object.freeze({
  claude: Object.freeze([
    ...of('codex-approval.mjs','flag',['--permission-mode']),
    ...of('cli-adapters.mjs','screen',['Do you want to proceed?']),
    ...of('remote-approval.mjs','screen',['Yes, allow reading from','during this session']),
    ...of('providers.mjs', 'flag', ['--settings']),
    ...of('claude-collector.mjs', 'hook', ['UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'Notification', 'Stop', 'SessionStart']),
    ...of('claude-run.mjs', 'hook', ['StopFailure', 'SessionEnd']),
    ...of('providers.mjs', 'hook', ['PostToolUse']),
    ...of('signal-adapter.mjs', 'hook-field', ['idle_prompt', 'stop_hook_active', 'background_tasks']),
    ...of('signal-model.mjs', 'status-line', ['rate_limits', 'five_hour', 'seven_day', 'used_percentage', 'resets_at']),
  ]),
  codex: Object.freeze([
    ...of('cli-adapters.mjs','config-key',['approvals_reviewer']),
    ...of('guide-hook.mjs','hook',['PostToolUse','PermissionRequest']),
    ...of('guide-hook.mjs','hook-field',['hookSpecificOutput','additionalContext']),
    ...of('cli-adapters.mjs', 'config-key', ['developer_instructions']),
    ...of('providers.mjs', 'flag', ['--no-daemon', '--no-alt-screen', '--cd']),
    ...of('codex-readonly-rpc.mjs', 'rpc', ['app-server', '--stdio', 'forced_login_method', 'model_provider', 'initialize', 'account/read',
      'account/rateLimits/read', 'refreshToken', 'excludeResetCreditDetails']),
    ...of('codex-live-model.mjs', 'rpc-key', ['rateLimitsByLimitId', 'rateLimits', 'limitId', 'usedPercent', 'resetsAt', 'windowDurationMins',
      'rateLimitReachedType', 'ordinaryUsageAllowed']),
    ...of('codex-live-model.mjs', 'rollout', ['event_msg', 'task_started', 'user_message', 'task_complete', 'turn_aborted', 'token_count']),
    ...of('codex-session.mjs', 'rollout', ['session_meta', 'cli_version', 'rollout-']),
  ]),
});
/** Every marker of a CLI: { group, text, needle, file, dialog? }. needle: what is looked up (null: cannot be looked up). */
export function markers(cli) {
  const c = CLIS[cli]; if (!c) throw new Error('모르는 CLI: ' + cli);
  const screen = c.dialogs.flatMap((d, i) => [{ group: 'screen', text: d.title, needle: d.title, file: 'cli-adapters.mjs', dialog: i },
    ...d.options.map(o => ({ group: 'screen', text: o, needle: d.needles&&Object.hasOwn(d.needles,o)?d.needles[o]:o.replace(/^\d+\.\s+/, ''), file: 'cli-adapters.mjs', dialog: i }))]);
  // The box's mark is one character drawn by the CLI's layout code: present in any binary, so not looked up.
  const box = [{ group: 'input-box', text: c.input.mark + ' (' + c.input.layout + ')', needle: null, file: 'cli-adapters.mjs' }];
  const seen = new Set();
  // A flag is looked up without its dashes: the parser keeps the long name and adds them when it prints [확인-정적 11-11:
  // 0.167.0 has no-alt-screen and stdio, not --no-alt-screen or --stdio].
  const ps = c.ps ? Object.values(c.ps).map(text => ({ group: 'screen', text, needle: text, file: 'cli-adapters.mjs' })) : [];
  const approval=c.away_approval?[{group:'screen',text:c.away_approval.title,needle:c.away_approval.title,file:'cli-adapters.mjs'}]:[];
  return [...screen, ...approval, ...ps, ...box, ...OBSERVED[cli].map(m => ({ ...m, needle: m.text.replace(/^-+/, '') }))].filter(m => { const k = m.group + '\0' + m.text; if (seen.has(k)) return false; seen.add(k); return true; });
}
const count = (buf, needle, max = 99) => { const b = Buffer.from(needle, 'utf8'); let n = 0; for (let i = buf.indexOf(b); i >= 0 && n < max; i = buf.indexOf(b, i + 1)) n++; return n; };
/** Each marker with how often its needle is in the executable's bytes (UTF-8): found null when it cannot be looked up. */
export const scan = (buf, list) => list.map(m => ({ ...m, found: m.needle === null ? null : count(buf, m.needle) }));
/** Portable evidence, not a claim about runtime layout. Ordered words also detect reordered hints. */
export function fingerprint(buf, cli, {platform:host=platform,version=null,screenProfile='unverified'}={}) {
  const list = markers(cli), titles = [...new Set([...CLIS[cli].dialogs.map(d => d.title),...(CLIS[cli].away_approval?[CLIS[cli].away_approval.title]:[]),...(CLIS[cli].remote_approval?[CLIS[cli].remote_approval.title]:[])])];
  const evidence=host.cliEvidence({cli,version,screenProfile}).evidence;
  return { schema: 1, cli,...(evidence?{evidence}:{}),
    markers: Object.fromEntries(list.filter(m => m.needle).map(m => [m.group + ': ' + m.text, buf.includes(Buffer.from(m.needle))])),
    windows: Object.fromEntries(titles.map(title => {
      const at = buf.indexOf(Buffer.from(title));
      const words = at < 0 ? null : buf.subarray(at, at + 1000).toString('latin1').replace(/[^\x20-\x7e]+/g, ' ')
        .replace(/([a-z])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9_/-]+/).filter(w => /^[A-Za-z]/.test(w) && w.length >= 3);
      return [title, words];
    })),
    input: { shape: CLIS[cli].input, binary_mark_present: buf.includes(Buffer.from(CLIS[cli].input.mark)), static_layout_verifiable: false }
  };
}
export function compareFingerprint(base, current) {
  if (base?.schema !== 1 || base.cli !== current?.cli) return ['지문 형식 또는 CLI 가 다름'];
  if(JSON.stringify(base.evidence??null)!==JSON.stringify(current.evidence??null))return ['지문 OS/arch/CLI 판/화면 profile이 다름'];
  const changes = [];
  for (const key of new Set([...Object.keys(base.markers ?? {}), ...Object.keys(current.markers ?? {})]))
    if (base.markers?.[key] !== true || current.markers?.[key] !== true) changes.push('표지 없음 또는 목록 변경: ' + key);
  for (const title of new Set([...Object.keys(base.windows ?? {}), ...Object.keys(current.windows ?? {})]))
    if (!base.windows?.[title] || JSON.stringify(base.windows[title]) !== JSON.stringify(current.windows?.[title])) changes.push('창 제목 뒤 문자열 바뀜: ' + title);
  if (JSON.stringify(base.input) !== JSON.stringify(current.input)) changes.push('입력창 표지 또는 읽기 규칙 바뀜');
  return changes;
}
// The strings right after a title: printable runs within `span` bytes, cut into words (also where a lower-case letter meets an
// upper-case one — string literals sit end to end in the binary).
export function neighbours(buf, title, span = 1000) {
  const at = buf.indexOf(Buffer.from(title, 'utf8')); if (at < 0) return null;
  const text = buf.subarray(at, at + span).toString('latin1').replace(/[^\x20-\x7e]+/g, ' ');
  return new Set(text.replace(/([a-z])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9_/-]+/).filter(w => /^[A-Za-z]/.test(w) && w.length >= 3));
}
/** For each window title: the words after it that differ from the base executable. */
export function compareWindows(base, now, cli) {
  return CLIS[cli].dialogs.map(d => d.title).filter((t, i, all) => all.indexOf(t) === i).map(title => {
    const a = neighbours(base, title), b = neighbours(now, title);
    if (!a || !b) return { title, missing: !a ? 'base' : 'now' };
    return { title, added: [...b].filter(w => !a.has(w)), removed: [...a].filter(w => !b.has(w)) };
  });
}
// Where `sup` finds a native CLI, as Start-Interactive.ps1 does: the first one on PATH; an npm shim's package exe beside it.
export function findNative(cli, env = process.env, options={}) { return platform.findNative(cli,{env,...options}); }
const GROUP = Object.freeze({ screen: '화면', 'input-box': '입력창', flag: '실행 인자', 'config-key':'설정 키', hook: '훅', 'hook-field': '훅 칸', 'status-line': '상태줄', rpc: 'RPC', 'rpc-key': 'RPC 응답', rollout: 'rollout' });
/** The report: a table of every marker, then the window comparison when a base was given. Missing: markers not found. */
export function report({ cli, exe, buf, base = null, baseExe = null }) {
  const rows = scan(buf, markers(cli)), missing = rows.filter(r => r.found === 0);
  const lines = [`${CLIS[cli].label} · ${exe}`, '', '| 결과 | 종류 | 표지 | 기대는 곳 |', '|---|---|---|---|',
    ...rows.map(r => `| ${r.found === null ? '정적 확인 불가' : r.found ? '있음' : '**없음**'} | ${GROUP[r.group]} | ${r.text} | ${r.file} |`), ''];
  lines.push(missing.length ? `없음 ${missing.length}개 — 그 표지에 기대는 코드가 이 판에서 틀릴 수 있다. 실물 확인 전에는 목록에 올리지 않는다.`
    : '표지는 다 있다. 있다는 게 화면에 그렇게 그린다는 뜻은 아니다 — 창 모양은 --base 비교와 실물로 본다.');
  let changed = [];
  if (base) {
    changed = compareWindows(base, buf, cli).filter(w => w.missing || w.added.length || w.removed.length);
    lines.push('', `창 제목 뒤 문자열 비교 · 기준 ${baseExe}`);
    for (const w of compareWindows(base, buf, cli))
      lines.push(w.missing ? `- ${w.title}: ${w.missing === 'base' ? '기준' : '이 판'}에 제목이 없다` : !w.added.length && !w.removed.length ? `- ${w.title}: 같다`
        : `- ${w.title}: **바뀜** · 더해짐 ${w.added.slice(0, 12).join(' ') || '-'} · 빠짐 ${w.removed.slice(0, 12).join(' ') || '-'} — 화면에서 그 창을 다시 본다`);
  }
  return { text: lines.join('\n'), missing, changed };
}
