import { SIGNAL_CHANNELS } from './cli-adapters.mjs';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { signalState } from './signal-adapter.mjs';

// [정한 값] Remembered readings age after 24 h; live switching still uses the existing 90 s freshness check.
export const MEMORY_STALE_MS = 24 * 60 * 60_000;
const validWindow = (w, minutes) => w?.window_minutes === minutes && Number.isFinite(w.used_percent)
  && w.used_percent >= 0 && w.used_percent <= 100 && Number.isFinite(w.resets_at)
  ? { used_percent: w.used_percent, window_minutes: minutes, resets_at: w.resets_at } : null;
export function rememberUsage(memory, backend, observation) {
  if (!['claude-code', 'codex'].includes(backend) || !observation?.usage_fresh) return memory;
  const measured = Date.parse(observation.observed_at);
  if (!Number.isFinite(measured) || measured <= Date.parse(memory[backend]?.observed_at)) return memory;
  const short = validWindow(observation.short, 300), long = validWindow(observation.long, 10080);
  if (!short && !long) return memory;
  return { ...memory, [backend]: { observed_at: observation.observed_at, short, long } };
}
export const memoryStale = (reading, now) => !Number.isFinite(Date.parse(reading?.observed_at))
  || now - Date.parse(reading.observed_at) > MEMORY_STALE_MS || Date.parse(reading.observed_at) > now + 1000;
const localTime = seconds => new Date(seconds * 1000).toLocaleString('ko-KR', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
export function usageView(memory, now = Date.now()) {
  const label = (id, name) => {
    const reading = memory[id];
    const window = (key, title, minutes) => {
      const w = validWindow(reading?.[key], minutes);
      if (!w) return title + ': 정보 없음';
      return title + ': ' + w.used_percent + '% · ' + localTime(w.resets_at) + ' 풀림'
        + (w.resets_at * 1000 <= now ? ' (지난 창 · 현재 사용량 모름)' : '');
    };
    return name + (reading && memoryStale(reading, now) ? ' · 낡은 값(24시간 넘음 또는 시각 오류)' : reading ? ' · 마지막 값' : '')
      + '\n' + window('short', '5시간', 300) + '\n' + window('long', '주간', 10080);
  };
  return { claude: label('claude-code', 'Claude'), codex: label('codex', 'Codex') };
}
// Only our saved signals; never opens a CLI. Depth matches sessions/run/child/collector/signals.jsonl.
export function previousClaude(sessions, now = Date.now()) {
  let memory = {};
  const visit = (dir, depth) => {
    let entries; try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const file = join(dir, entry.name);
      if (entry.isDirectory() && depth > 0) visit(file, depth - 1);
      else if (entry.isFile() && entry.name === 'signals.jsonl') {
        let content; try { content = readFileSync(file, 'utf8'); } catch { continue; }
        const rows = content.split('\n').flatMap(line => { try { return [JSON.parse(line)]; } catch { return []; } });
        const statuses = rows.filter(r => r.schema === 1 && r.source === SIGNAL_CHANNELS.hooks.source && r.kind === 'status'
          && Date.parse(r.received_at) <= now && Number.isFinite(Date.parse(r.received_at)))
          .sort((a, b) => Date.parse(b.received_at) - Date.parse(a.received_at));
        for (const status of statuses) {
          const session = rows.find(r => r.kind === 'SessionStart' && r.session_key === status.session_key);
          if (!session) continue;
          const o = signalState('claude-signals', rows.filter(r => r.session_key === status.session_key),
            { startedAt: Date.parse(session.received_at), now: Date.parse(status.received_at), alive: true });
          memory = rememberUsage(memory, 'claude-code', o);
          if (o.usage_fresh) break;
        }
      }
    }
  };
  visit(sessions, 3);
  return memory;
}
