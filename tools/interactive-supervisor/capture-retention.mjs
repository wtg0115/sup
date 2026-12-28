// capture-retention.mjs — how long a run keeps the relay's screen capture (11-10, check 5.1 #3). child-N/pty/output.ansi is
// every frame the CLI drew and by far the largest file a run leaves; the rest (events, signals, handoff, state) is small and is
// what a run is read back from. So only the capture goes, and only N days after the run ended.
//
// What is looked at: folders directly under runtime/sessions whose name is a run's (yyyyMMdd-HHmmss-8 hex, Start-Interactive),
// and in them only child-N/pty/output.ansi. Anything else there — other folders, other files, links — is never touched.
// A run still alive (run-finder runLive) is skipped. A run whose end cannot be read (neither state.json nor events.jsonl)
// is skipped: what is not known to be over is not cleaned.
// Ended = the newest modification time of its state.json, events.jsonl and captures.
import { readdirSync, readFileSync, lstatSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { runLive, processAlive } from './run-finder.mjs';

// Windows(Start-Interactive): yyyyMMdd-HHmmss-8 hex. Mac·Linux(start-posix): ISO 시각(: . 을 -)-UUID — 12-24 맥 평가 전에는
// 이 이름을 못 알아봐 정리를 켜도 맥 기록이 그대로 남았다.
export const RUN_NAME = /^(?:\d{8}-\d{6}-[0-9a-f]{8}|\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;
const CHILD = /^child-\d+$/;
const DAY_MS = 86_400_000;
// The setting's default: off. Turning it on for runs that already exist is the person's call (11-10).
export const RETENTION_DEFAULT = Object.freeze({ enabled: false, days: 7 });

const fileStat = path => { try { const s = lstatSync(path); return s.isFile() ? s : null; } catch { return null; } };
const dirStat = path => { try { const s = lstatSync(path); return s.isDirectory() ? s : null; } catch { return null; } };

/** The setting from a backend config's top-level `interactive.capture_retention`; the default when absent. Wrong values throw. */
export function retentionSetting(config) {
  const v = config?.interactive?.capture_retention;
  if (v === undefined) return RETENTION_DEFAULT;
  if (!v || typeof v !== 'object' || Array.isArray(v) || typeof v.enabled !== 'boolean' || !Number.isInteger(v.days) || v.days < 1)
    throw new Error('interactive.capture_retention 은 { enabled: true|false, days: 1 이상 정수 } 여야 해.');
  return { enabled: v.enabled, days: v.days };
}

/** The captures to remove: [{ run, file, bytes, ended_at }], oldest run first. Reads only; never deletes. */
export function expiredCaptures(sessions, { days, now = Date.now(), alive = processAlive }) {
  if (!Number.isInteger(days) || days < 1) throw new Error('보존 일수는 1 이상 정수여야 해.');
  if (!dirStat(sessions)) return [];
  const out = [];
  for (const name of readdirSync(sessions).filter(n => RUN_NAME.test(n)).sort()) {
    const run = join(sessions, name);
    if (!dirStat(run)) continue;
    let state = null; try { state = JSON.parse(readFileSync(join(run, 'state.json'), 'utf8')); } catch { }
    if (state && runLive(state, now, alive)) continue;
    const captures = readdirSync(run).filter(n => CHILD.test(n) && dirStat(join(run, n)))
      .map(n => join(run, n, 'pty', 'output.ansi')).map(file => ({ file, stat: dirStat(join(file, '..')) && fileStat(file) })).filter(c => c.stat);
    // The run's own records say it ran and when it last wrote; a capture's time alone does not say the run is over.
    const records = [fileStat(join(run, 'state.json')), fileStat(join(run, 'events.jsonl'))].filter(Boolean);
    if (!captures.length || !records.length) continue;
    const times = [...records, ...captures.map(c => c.stat)].map(s => s.mtimeMs);
    const ended = Math.max(...times);
    if (now - ended < days * DAY_MS) continue;
    for (const c of captures) out.push({ run: name, file: c.file, bytes: c.stat.size, ended_at: new Date(ended).toISOString() });
  }
  return out;
}

/** Deletes exactly the files listed (expiredCaptures). Returns { removed, bytes, failed }. */
export function removeCaptures(list) {
  let removed = 0, bytes = 0; const failed = [];
  for (const c of list) {
    try { unlinkSync(c.file); removed++; bytes += c.bytes; } catch (error) { failed.push({ file: c.file, error: error.code ?? error.message }); }
  }
  return { removed, bytes, failed };
}

const mb = n => (n / 1048576).toFixed(1) + ' MB';
/** What `sup captures` prints: the setting, then each capture that would go, then the total. */
export function previewText(list, setting) {
  const head = `화면 캡처 보존: ${setting.enabled ? '켜짐' : '꺼짐(설정 interactive.capture_retention.enabled)'} · 끝난 지 ${setting.days}일 지난 run 의 child-N\\pty\\output.ansi 만`;
  if (!list.length) return head + '\n지울 것 없음';
  return [head, ...list.map(c => `  ${c.run} · ${c.file.split(/[\\/]/).slice(-3).join('\\')} · ${mb(c.bytes)} · 끝남 ${c.ended_at}`),
    `합계 ${list.length}개 · ${mb(list.reduce((n, c) => n + c.bytes, 0))}${setting.enabled ? ' · 다음 sup 시작 때 지운다' : ' · 꺼져 있어 안 지운다'}`].join('\n');
}

/** At sup's start (cli run): off → nothing is read; on → the expired captures go. Returns null (off) or removeCaptures' result. */
export function retentionAtStart({ setting, sessions, now = Date.now(), alive = processAlive }) {
  if (!setting?.enabled) return null;
  return { ...removeCaptures(expiredCaptures(sessions, { days: setting.days, now, alive })), days: setting.days };
}
