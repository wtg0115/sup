// guide-hook.mjs — per-run hooks that tell the working AI something (10-21). Unlike claude-collector.mjs (an observer that
// never answers), these answer with hookSpecificOutput. They live only in the run's own settings.json — the person's
// ~/.claude and the project's .claude are never touched.
//
//   node guide-hook.mjs <run> SessionStart   the progress-record procedure (checkpoint.mjs) as additionalContext, with the warning rule when warned
//   node guide-hook.mjs <run> PostToolUse    a usage warning at the warning line (guide.json), at most once a turn
//   node guide-hook.mjs <run> PermissionRequest   in away mode: deny (never allow), and note the tool name for the runtime
//
// Any failure prints nothing and exits 0: Claude Code then goes on as if the hook were not there.
import { readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { procedure, readCheckpoint } from './checkpoint.mjs';
import {remoteValid} from './remote-control.mjs';

// A status line reading older than this is not trusted for a warning [추정 — the status line redraws at least every turn].
export const USAGE_FRESH_MS = 5 * 60_000;
const WINDOWS = [['short', '5시간'], ['long', '주간']];
/**
 * The usage warning (10-21 decision): a soft signal under the switch threshold so the model finishes the step it is on,
 * records it and ends the turn. At most once a turn, and once more in the same turn if usage crosses the threshold.
 * Below the warning line: nothing. Pure — memory is what the last call returned.
 *
 * @param {object} o  usage { short, long } percents (null = unknown) · warn / threshold { short, long } percents ·
 *                    turn: the current turn's key · memory: { turn, level } or null
 * @returns {{ text: string|null, memory: object|null }}
 */
export function usageWarning({ usage, warn, threshold, turn, memory = null }) {
  const at = k => Number.isFinite(usage?.[k]) ? usage[k] : null;
  const over = WINDOWS.some(([k]) => at(k) !== null && Number.isFinite(threshold?.[k]) && at(k) >= threshold[k]);
  const hit = WINDOWS.filter(([k]) => at(k) !== null && Number.isFinite(warn?.[k]) && at(k) >= warn[k]);
  const level = over ? 2 : hit.length ? 1 : 0;
  if (!level) return { text: null, memory };
  const same = memory?.turn === turn;
  if (same && !(level === 2 && memory.level < 2)) return { text: null, memory };
  const shown = (hit.length ? hit : WINDOWS.filter(([k]) => at(k) !== null)).map(([k, name]) =>
    `${name} 사용량 ${at(k)}%${Number.isFinite(threshold?.[k]) ? `(전환 기준 ${threshold[k]}%)` : ''}`).join(' · ');
  const text = '[supervisor] ' + shown + '. ' + (level === 2 ? '전환 기준을 넘었다. ' : '')
    + '지금 단계만 끝내고 .sup 기록을 갱신·커밋한 뒤 턴을 끝내라. 새 단계는 시작하지 마라.';
  return { text, memory: { turn, level } };
}

const readJsonl = file => { try { return readFileSync(file, 'utf8').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean); } catch { return []; } };
/** The current turn's key: the last prompt's time, or 'start'. The runtime asks the same of its rows (warnings.jsonl). */
export const turnOf = rows => rows.filter(r => r?.kind === 'UserPromptSubmit').at(-1)?.received_at ?? 'start';
/** The latest fresh usage and the current turn, from the run's own signals (claude-collector writes them). */
export function runUsage(rows, now = Date.now()) {
  const status = rows.filter(r => r.kind === 'status' && (r.short || r.long)).at(-1);
  const fresh = status && now - Date.parse(status.received_at) <= USAGE_FRESH_MS;
  const pct = w => fresh && w && !w.expired && Number.isFinite(w.used_percent) ? w.used_percent : null;
  return { usage: { short: pct(status?.short), long: pct(status?.long) }, turn: turnOf(rows) };
}

// Away without an online remote owner denies requests. With that owner the hook defers to the CLI.
// Off or unreadable: no decision. These hooks never emit allow.
export const AWAY_DENIAL = "supervisor 자리 비움이라 승인이 필요한 명령은 거절됨 — 승인 없이 할 수 있는 방법을 쓰거나, 이 단계는 건너뛰고 .sup/progress.md에 '못 함: <단계>'를 남기고 다음으로";
const awayOn = guide => { try { return JSON.parse(readFileSync(guide.away_file, 'utf8')).on === true; } catch { return false; } };

export const CODEX_RUN_ENV = 'SUPERVISOR_CODEX_RUN_DIR';
const CODEX_EVENTS = new Set(['PostToolUse', 'PermissionRequest']);
export function codexHookStatus(run, startedAt, now=Date.now()) {
  const status={PostToolUse:false,PermissionRequest:false};
  for(const row of readJsonl(join(run,'hook-calls.jsonl'))) {
    const at=Date.parse(row.at);
    if(CODEX_EVENTS.has(row.event)&&Number.isFinite(at)&&at>=startedAt&&at<=now+1000)status[row.event]=true;
  }
  return status;
}
// The runtime writes the same window objects as Claude's observer. Never read account/config files here.
export function unifiedUsage(reading,now=Date.now()) {
  const at=Date.parse(reading?.observed_at),fresh=Number.isFinite(at)&&at<=now+1000&&now-at<=USAGE_FRESH_MS;
  const pct=w=>fresh&&!w?.expired&&(!Number.isFinite(w?.resets_at)||w.resets_at*1000>now)
    &&Number.isFinite(w?.used_percent)&&w.used_percent>=0&&w.used_percent<=100?w.used_percent:null;
  return {short:pct(reading?.short),long:pct(reading?.long)};
}
export function answerCodex(run,kind,input={}) {
  if(!run||!CODEX_EVENTS.has(kind))return null;
  appendFileSync(join(run,'hook-calls.jsonl'),JSON.stringify({event:kind,at:new Date().toISOString()})+'\n');
  if(kind==='PermissionRequest')return answer(run,kind,input);
  const guide=JSON.parse(readFileSync(join(run,'guide.json'),'utf8'));
  if(!guide.warn)return null;
  const reading=JSON.parse(readFileSync(join(run,'usage.json'),'utf8'));
  const turn=JSON.parse(readFileSync(join(run,'guide-turn.json'),'utf8')).turn;
  if(typeof turn!=='string'||!turn)return null;
  const usage=unifiedUsage(reading),r=usageWarning({usage,warn:guide.warn,threshold:guide.threshold,turn});
  if(!r.text)return null;
  // Exclusive turn+level claims allow escalation while covering concurrent PostToolUse processes.
  const key=createHash('sha256').update(JSON.stringify([turn,r.memory.level])).digest('hex');
  try{writeFileSync(join(run,'codex-warning-'+key+'.json'),JSON.stringify(r.memory),{flag:'wx'});}catch(error){if(error.code==='EEXIST')return null;throw error;}
  appendFileSync(join(run,'warnings.jsonl'),JSON.stringify({at:new Date().toISOString(),turn,level:r.memory.level,usage,warn:guide.warn,threshold:guide.threshold??null})+'\n');
  return {hookSpecificOutput:{hookEventName:'PostToolUse',additionalContext:r.text}};
}

/** What the hook prints for an event, or null for nothing. input: the event Claude Code sent (only tool_name is read). */
export function answer(run, kind, input = {}) {
  if (kind === 'PermissionRequest') {
    const guide = JSON.parse(readFileSync(join(run, 'guide.json'), 'utf8'));
    if (!guide.away_file || !awayOn(guide)) return null;
    if(guide.remote_file){try{if(remoteValid(JSON.parse(readFileSync(guide.remote_file,'utf8'))))return null;}catch{}}
    const tool = typeof input?.tool_name === 'string' ? input.tool_name.slice(0, 64) : null;
    appendFileSync(join(run, 'denials.jsonl'), JSON.stringify({ at: new Date().toISOString(), tool }) + '\n');
    return { hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'deny', message: AWAY_DENIAL } } };
  }
  if (kind === 'PostToolUse') {
    const guide = JSON.parse(readFileSync(join(run, 'guide.json'), 'utf8'));
    if (!guide.warn) return null;
    let memory = null; try { memory = JSON.parse(readFileSync(join(run, 'guide-state.json'), 'utf8')); } catch { }
    const { usage, turn } = runUsage(readJsonl(join(run, 'signals.jsonl')));
    const r = usageWarning({ usage, warn: guide.warn, threshold: guide.threshold, turn, memory });
    if (!r.text) return null;
    writeFileSync(join(run, 'guide-state.json'), JSON.stringify(r.memory));
    // For the runtime (11-04): this turn was warned — its end is a switch point — and the usage it was warned at.
    appendFileSync(join(run, 'warnings.jsonl'), JSON.stringify({ at: new Date().toISOString(), turn, level: r.memory.level, usage, warn: guide.warn, threshold: guide.threshold ?? null }) + '\n');
    return { hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: r.text } };
  }
  if (kind !== 'SessionStart') return null;
  const project = JSON.parse(readFileSync(join(run, 'owner.json'), 'utf8')).project;
  const resume = readCheckpoint(project).plan !== null;
  // Only a CLI that gets the usage warning is told how to take it. A run without guide.json gets none — nor the exclude line.
  let guide = {}; try { guide = JSON.parse(readFileSync(join(run, 'guide.json'), 'utf8')); } catch { }
  return { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: procedure({ resume, warning: !!guide?.warn, excluded: guide?.sup_excluded === true }) } };
}

async function main([run, kind]) {
  try {
    const modes={codex:answerCodex},mode=modes[run];
    if(mode){run=process.env[CODEX_RUN_ENV];if(!run)return;}
    let text = ''; for await (const chunk of process.stdin) { text += chunk; if (text.length > 1 << 20) break; }
    let input = {}; try { input = JSON.parse(text); } catch { }
    const out = (mode??answer)(resolve(run), kind, input);
    if (out) process.stdout.write(JSON.stringify(out));
  } catch { /* nothing printed: no guidance, no error shown */ }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main(process.argv.slice(2));
