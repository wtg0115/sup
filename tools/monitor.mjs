// monitor.mjs — supervisor 로그를 읽어 정적 HTML 하나를 만든다.
//
// 얼렸다(09-27, KB B19.4). 기능을 더하지 않는다 — 고치는 건 버그와 로그 형식이 바뀐 데 맞추는 것뿐이다.
// 화면을 더 하고 싶으면 오버레이로 따로 만든다.
//
// 로그는 쌓이는데 볼 방법이 status 명령뿐이었다. 사용률이 어떤 곡선을 그리는지
// 못 보면 임계값 0.90 을 조정할 근거가 영원히 안 생긴다(설계 4.10).
//
// 성격은 계측이다. 그래서 곡선보다 임계선이 눈에 띄어야 하고, 추정값은
// 실측값과 한눈에 구분돼야 한다 — 표시가 없으면 몇 주 뒤에 추정치를 실측으로 읽는다.
//
// 읽기만 한다. 이 도구도, 만들어진 HTML 도 파일을 쓰거나 프로세스를 띄우지 않는다.
// 실행 결정은 사람이 터미널에서 한다.
//
// 의존성 0 을 지킨다. 차트 라이브러리를 쓰지 않는다 — polyline 하나는 좌표 계산뿐이다.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

import { openInBrowser } from '../supervisor/platform.mjs';
import { validatePresets } from '../supervisor/config.mjs';
import { isMain } from '../supervisor/is-main.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

// supervisor 가 쓰는 자리와 같은 규칙으로 찾는다. 한쪽만 바뀌면 빈 화면이 나온다.
export function logPath() {
  return process.env.SUPERVISOR_LOG ?? join(process.cwd(), 'logs', 'supervisor.jsonl');
}

// 임계값이 없을 때 쓰는 대비값. 설정을 읽었으면 그 값이 이긴다.
export const FALLBACK_THRESHOLD = { short: 0.9, long: 0.95 };

// 생존 신호가 이만큼 조용하면 끊긴 것으로 본다. supervisor 의 주기(10초)의 세 배다.
// 한 번 놓친 것과 죽은 것을 가르려면 여유가 필요하고, 세 번 연속은 우연이 아니다.
export const HEARTBEAT_STALE_MS = 30_000;

// 전환 사유. 트리거 이름을 사람이 읽는 말로 바꾼다.
const REASON_OF = Object.freeze({
  threshold: 'threshold',
  denial_limit: 'watchdog',
  exit_fail: 'crash',
});

// ---- 읽기 -------------------------------------------------------------------

/**
 * JSONL 을 레코드 배열로. 깨진 줄은 건너뛴다 —
 * 조회 도구가 로그 한 줄 때문에 죽을 이유가 없다.
 */
export function parseLog(text) {
  const out = [];
  for (const line of String(text ?? '').split('\n')) {
    if (line.trim() === '') continue;
    try {
      const rec = JSON.parse(line);
      // JSON 으로는 맞지만 레코드가 아닌 줄(null·숫자·배열·문자열)도 건너뛴다(09-28 외부 감사 N14)
      if (rec !== null && typeof rec === 'object' && !Array.isArray(rec)) out.push(rec);
    } catch {
      // 건너뛴다
    }
  }
  return out;
}

function readTextIfExists(file) {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

function readJsonIfExists(file) {
  const raw = readTextIfExists(file);
  if (raw === null) return null;
  try {
    return JSON.parse(raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw);
  } catch (e) {
    return { __error: e.message };
  }
}

/**
 * 설정에서 임계값을 가져온다. 여기 숫자를 박으면 설정과 화면이 어긋난다 —
 * 조정할 근거를 보는 도구가 조정 전 값을 그리면 쓸모가 없다.
 *
 * 검증까지 하지는 않는다. ${} 치환이 필요한 필드가 있어 환경변수 없이는
 * load 가 던지고, 그러면 로그를 보려는데 설정 때문에 막힌다(설계 4.9 status 와 같은 이유).
 */
export function thresholdsFrom(backendsJson) {
  const backends = Array.isArray(backendsJson?.backends) ? backendsJson.backends : [];
  const withProbe = backends.find((b) => b?.probe?.threshold);
  const t = withProbe?.probe?.threshold;
  if (typeof t?.short === 'number' && typeof t?.long === 'number') {
    return { short: t.short, long: t.long, source: withProbe.id ?? null };
  }
  return { ...FALLBACK_THRESHOLD, source: null };
}

/**
 * 로그의 시작 기록(idle → running 의 settings)에서 임계값을 꺼낸다. 없으면 null.
 *
 * 09-26 체험에서 화면은 기본 설정 파일의 90%·95% 를 그렸는데 실제 판단은 체험용 설정의 1% 였다.
 * 설정 파일을 따로 읽으면 supervisor 가 읽은 것과 다른 파일일 수 있다. 로그는 supervisor 가
 * 실제로 쓴 값을 적는다 — 이게 이긴다. 지금 도는 백엔드의 값을 먼저, 없으면 값이 있는 첫 백엔드.
 */
export function thresholdFromLog(collected) {
  const s = collected?.settings;
  if (!s || typeof s.thresholds !== 'object' || s.thresholds === null) return null;
  const entries = Object.entries(s.thresholds).filter(
    ([, t]) => typeof t?.short === 'number' && typeof t?.long === 'number',
  );
  const pick = entries.find(([id]) => id === collected.currentBackend) ?? entries[0];
  if (!pick) return null;
  const [id, t] = pick;
  return { short: t.short, long: t.long, source: id, from: 'log', file: s.config_file ?? null };
}

/** 로그 값이 있으면 그것, 없으면 설정 파일 값(구버전 로그). 어느 쪽인지 from 에 적는다 */
export function pickThreshold(collected, configThreshold) {
  return thresholdFromLog(collected) ?? { ...configThreshold, from: 'config' };
}

// ---- 집계 -------------------------------------------------------------------

function num(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

/**
 * 레코드를 화면에 쓸 모양으로 접는다. 순수 함수.
 *
 * 전환은 별도 레코드가 없다. spawn_next 가 고른 백엔드가 바뀐 지점이 전환이고,
 * 사유는 그 직전 transition 의 트리거다. 상태 파일을 새로 만들지 않는다는
 * 원칙(설계 4.9)을 조회 도구도 지킨다 — 로그가 이미 다 갖고 있다.
 */
export function collect(records) {
  const readings = [];
  const transitions = [];
  const switches = [];

  let current = null; // 지금 도는 백엔드
  let reasonTrigger = null; // 전환을 일으킨 트리거
  let retiredSource = null; // 물러난 쪽 cooldown 이 실측인지 추정인지
  let preset = null;
  let chain = null;
  let lastHeartbeat = null;
  let settings = null; // 마지막 run 이 시작할 때 실제로 쓴 설정(09-26)
  const mockBackends = [];

  // run 번호. 곡선이 run 경계를 가로질러 이어지면 12시간 떨어진 두 run 이
  // 한 곡선으로 보인다 — 실제로 그렇게 보였다. 번호를 붙여 끊을 수 있게 한다.
  let runIndex = 0;

  for (const r of records) {
    if (r.kind === 'heartbeat') {
      lastHeartbeat = {
        ts: r.ts,
        pid: num(r.pid),
        state: r.state ?? null,
        backend: r.backend ?? null,
        final: r.final === true,
        reason: r.reason ?? null,
      };
      continue;
    }

    if (r.kind === 'reading') {
      readings.push({
        ts: r.ts,
        backend: r.backend ?? null,
        short: num(r.short),
        long: num(r.long),
        run: runIndex,
      });
      continue;
    }

    if (r.kind === 'transition') {
      transitions.push({
        ts: r.ts,
        from: r.from,
        to: r.to,
        trigger: r.trigger,
        backend: r.backend ?? null,
      });
      if (REASON_OF[r.trigger]) reasonTrigger = r.trigger;
      // run 이 새로 시작하면 이전 run 의 마지막 백엔드는 잊는다. 안 그러면
      // 별개 run 의 경계가 전환 한 건으로 잡힌다 — 전환이 아니라 재시작이다.
      if (r.from === 'idle' && r.to === 'running') {
        if (r.settings) settings = r.settings;
        current = null;
        reasonTrigger = null;
        retiredSource = null;
        if (readings.length > 0) runIndex += 1;
      }
      continue;
    }

    if (r.kind !== 'action') continue;

    // 물러나는 일은 09-26 부터 retire 로 선언된다. 그 전 로그는 log_failure + retired 였다
    if (r.action === 'retire' || (r.action === 'log_failure' && r.detail?.retired)) {
      retiredSource = r.cooldown_source ?? null;
    }

    if (r.action === 'spawn_next') {
      const picked = r.backend ?? null;
      if (r.detail && 'preset' in r.detail) {
        preset = r.detail.preset;
        chain = Array.isArray(r.detail.chain) ? r.detail.chain : null;
      }
      // 실물인지 모의인지는 supervisor 가 설정에서 읽어 실어 보낸다.
      // 여기서 id 를 보고 추측하지 않는다.
      if (picked && r.detail?.mock === true && !mockBackends.includes(picked)) {
        mockBackends.push(picked);
      }
      if (picked && current && picked !== current) {
        switches.push({
          ts: r.ts,
          from: current,
          to: picked,
          reason: REASON_OF[reasonTrigger] ?? null,
          cooldownSource: retiredSource,
        });
      }
      if (picked) current = picked;
      retiredSource = null;
    }
  }

  const lastTransition = transitions.at(-1) ?? null;
  const lastAnyReading = readings.at(-1) ?? null;

  // 지금 도는 백엔드는 마지막 spawn_next 가 고른 쪽이다. 전이의 backend 는
  // idle→running 에서 null 이라 여기서 쓸 수 없다.
  const currentBackend = current ?? lastTransition?.backend ?? null;

  // 헤더가 읽는 값은 지금 도는 백엔드의 것이어야 한다. 백엔드를 안 가리면
  // 물러난 쪽의 30% 를 띄워 놓고 95% 로 도는 백엔드를 "안전"이라 부른다.
  // 실제로 그렇게 보였다. 그 백엔드의 기록이 아직 없으면 없다고 말한다.
  const lastReading = currentBackend
    ? (readings.filter((r) => r.backend === currentBackend).at(-1) ?? null)
    : lastAnyReading;

  return {
    readings,
    transitions,
    switches,
    preset,
    chain,
    lastTransition,
    currentBackend,
    lastReading,
    lastAnyReading,
    runs: new Set(readings.map((r) => r.run)).size,
    mockBackends,
    currentMock: currentBackend !== null && mockBackends.includes(currentBackend),
    lastHeartbeat,
    settings,
    // 마지막 transition 이 idle 이면 그 run 은 끝난 것이다(설계 4.9).
    // 이건 상태 머신의 이야기지 프로세스 생존이 아니다 — 그건 livenessOf 가 답한다.
    running: lastTransition ? lastTransition.to !== 'idle' : false,
  };
}

/**
 * 프로세스가 실제로 도는가. 순수 함수.
 *
 * 셋을 구분해야 한다 — 모니터 서버가 떠 있는 것, 로그가 갱신되는 것,
 * supervisor 가 도는 것. 앞의 둘을 보고 셋째라고 말하면 죽은 run 을
 * 22시간째 "돌고 있다"로 띄우게 된다. 실제로 그랬다.
 *
 * PID 생존 확인이 아니라 신호의 나이로 판정한다. PID 는 재사용되고,
 * 로그를 읽는 쪽이 supervisor 와 같은 기계에 있다는 보장도 없다.
 * 신호는 크로스플랫폼이고 확인 비용이 0 이다.
 *
 * @param {object|null} lastHeartbeat  collect 의 lastHeartbeat
 * @param {number} nowMs
 * @param {number} staleMs  이만큼 조용하면 끊긴 것으로 본다
 */
export function livenessOf(lastHeartbeat, nowMs, staleMs = HEARTBEAT_STALE_MS) {
  if (!lastHeartbeat) {
    // 신호를 안 남기는 구버전 로그일 수도 있다. 모른다고 해야지 살아 있다고 하면 안 된다.
    return { level: 'unknown', label: '생존 신호 없음', ageMs: null, pid: null, reason: null };
  }

  const at = Date.parse(lastHeartbeat.ts);
  const ageMs = Number.isNaN(at) ? null : Math.max(0, nowMs - at);
  const { pid = null, reason = null } = lastHeartbeat;

  // 끊긴 것과 끝난 것은 다르다. 끝난 건 시간이 아무리 지나도 끝난 것이다.
  if (lastHeartbeat.final) {
    return { level: 'stopped', label: '끝났다', ageMs, pid, reason };
  }
  if (ageMs === null || ageMs > staleMs) {
    return { level: 'stale', label: '응답 없음', ageMs, pid, reason };
  }
  return { level: 'live', label: '살아 있다', ageMs, pid, reason };
}

/**
 * "지금 안전한가" 한 줄. 이 화면이 먼저 답해야 하는 질문이다.
 * headroom 은 두 창 중 임계선까지 남은 여유가 더 적은 쪽이다.
 */
export function verdictOf(lastReading, threshold, { mock = false } = {}) {
  // 모의 기록으로는 판정하지 않는다. 숫자만 보면 30% 라 "안전"이 나오는데,
  // 그 숫자는 실제 한도와 아무 관계가 없다. 안전하다고 믿다가 한도에 박는다.
  if (mock) return { level: 'mock', label: '모의 기록 — 판정 안 함', headroom: null };
  if (!lastReading) return { level: 'none', label: '기록 없음', headroom: null };

  const gaps = [
    lastReading.short === null ? null : threshold.short - lastReading.short,
    lastReading.long === null ? null : threshold.long - lastReading.long,
  ].filter((g) => g !== null);

  if (gaps.length === 0) return { level: 'none', label: '기록 없음', headroom: null };

  const headroom = Math.min(...gaps);
  if (headroom <= 0) return { level: 'over', label: '임계 초과', headroom };
  if (headroom <= 0.1) return { level: 'warn', label: '주의', headroom };
  return { level: 'ok', label: '안전', headroom };
}

// ---- 렌더 -------------------------------------------------------------------

const ESCAPES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

function esc(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ESCAPES[c]);
}

function pct(v, digits = 1) {
  return v === null || v === undefined ? '—' : `${(v * 100).toFixed(digits)}%`;
}

// 로그의 ts 는 ISO(UTC)다. 보는 사람 기준으로 바꿔 찍는다.
function clock(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts ?? '');
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function ago(ms) {
  if (ms === null || ms === undefined) return '—';
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}초`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}분`;
  return `${Math.floor(m / 60)}시간 ${m % 60}분`;
}

function dayStamp(ts) {
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return String(ts ?? '');
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

const CHART = { w: 900, h: 280, left: 52, right: 74, top: 20, bottom: 36 };

function chartScales(readings) {
  const times = readings.map((r) => new Date(r.ts).getTime()).filter((t) => !Number.isNaN(t));
  const t0 = times.length ? Math.min(...times) : 0;
  const t1 = times.length ? Math.max(...times) : 0;
  const span = t1 - t0;

  const x = (ts) => {
    const t = new Date(ts).getTime();
    const frac = span > 0 ? (t - t0) / span : 0.5;
    return CHART.left + frac * (CHART.w - CHART.left - CHART.right);
  };
  const y = (v) => CHART.top + (1 - v) * (CHART.h - CHART.top - CHART.bottom);

  return { x, y, t0, t1, span };
}

/**
 * run 하나가 한 선분이다.
 *
 * 별개 run 을 한 선으로 이으면 12시간 떨어진 두 기록 사이에 없던 곡선이 생긴다.
 * 실제로 02:26 run 과 14:23 run 이 한 곡선으로 보였다. 끊어서 그린다.
 */
function segmentsByRun(readings, key) {
  const out = [];
  let cur = null;
  for (const r of readings) {
    if (r[key] === null) continue;
    if (cur === null || cur.run !== r.run) {
      cur = { run: r.run, points: [] };
      out.push(cur);
    }
    cur.points.push(r);
  }
  return out;
}

function polyline(readings, key, scales, cls) {
  return segmentsByRun(readings, key)
    .map((seg) => {
      const pts = seg.points.map((r) => `${scales.x(r.ts).toFixed(1)},${scales.y(r[key]).toFixed(1)}`);
      // 점이 하나면 선이 안 보인다. 그때는 점을 찍는다.
      if (pts.length === 1) {
        const [cx, cy] = pts[0].split(',');
        return `<circle class="${cls}-dot" cx="${cx}" cy="${cy}" r="3.5" />`;
      }
      return `<polyline class="${cls}" points="${pts.join(' ')}" />`;
    })
    .join('');
}

function thresholdLine(value, label, scales) {
  const y = scales.y(value).toFixed(1);
  const x2 = CHART.w - CHART.right;
  return `
      <line class="thr" x1="${CHART.left}" y1="${y}" x2="${x2}" y2="${y}" />
      <text class="thr-label" x="${x2 + 8}" y="${y}" dy="0.32em">${esc(label)}</text>`;
}

function chartSvg(readings, threshold) {
  const scales = chartScales(readings);
  const x2 = CHART.w - CHART.right;

  // 임계선 위쪽은 넘으면 안 되는 구역이다. 옅게 칠해 선을 더 읽히게 한다.
  const overTop = scales.y(1).toFixed(1);
  const overHeight = (scales.y(Math.min(threshold.short, threshold.long)) - scales.y(1)).toFixed(1);

  const grid = [0, 0.25, 0.5, 0.75, 1]
    .map((v) => {
      const y = scales.y(v).toFixed(1);
      return `
      <line class="grid" x1="${CHART.left}" y1="${y}" x2="${x2}" y2="${y}" />
      <text class="axis" x="${CHART.left - 10}" y="${y}" dy="0.32em" text-anchor="end">${pct(v, 0)}</text>`;
    })
    .join('');

  const ticks = (scales.span > 0 ? [0, 0.5, 1] : [0.5])
    .map((frac) => {
      const ts = new Date(scales.t0 + frac * scales.span).toISOString();
      const anchor = frac === 0 ? 'start' : frac === 1 ? 'end' : 'middle';
      const x = CHART.left + frac * (CHART.w - CHART.left - CHART.right);
      return `<text class="axis" x="${x.toFixed(1)}" y="${CHART.h - 12}" text-anchor="${anchor}">${esc(clock(ts))}</text>`;
    })
    .join('');

  return `
    <svg class="chart" viewBox="0 0 ${CHART.w} ${CHART.h}" role="img"
         aria-label="사용률 곡선과 임계선">
      <rect class="danger" x="${CHART.left}" y="${overTop}" width="${x2 - CHART.left}" height="${overHeight}" />
      ${grid}
      ${ticks}
      ${polyline(readings, 'long', scales, 'line-long')}
      ${polyline(readings, 'short', scales, 'line-short')}
      ${thresholdLine(threshold.short, `${pct(threshold.short, 0)} 5시간`, scales)}
      ${thresholdLine(threshold.long, `${pct(threshold.long, 0)} 7일`, scales)}
    </svg>`;
}

function chartPanel(model) {
  const { readings, threshold } = model;

  const body =
    readings.length === 0
      ? `<p class="empty">아직 기록이 없다. supervisor 를 한 번 돌리면 reading 이 쌓인다.</p>`
      : `${chartSvg(readings, threshold)}
      <div class="legend">
        <span><i class="sw sw-short"></i>5시간 창</span>
        <span><i class="sw sw-long"></i>7일 창</span>
        <span><i class="sw sw-thr"></i>임계선 — 판단 기준</span>
        <span class="muted">${readings.length}개 · run ${model.runs}개 / ${esc(dayStamp(readings[0].ts))} ~ ${esc(dayStamp(readings.at(-1).ts))}</span>
      </div>
      ${
        model.runs > 1
          ? `<p class="note">run 이 ${model.runs}개다. <b>곡선은 run 마다 끊어 그린다</b> —
             이어 그리면 별개 run 사이에 없던 곡선이 생긴다.</p>`
          : ''
      }`;

  const src =
    threshold.from === 'log'
      ? `임계값은 supervisor 가 실제로 쓴 값이다 — <code>${esc(threshold.source)}</code>, 설정 <code>${esc(threshold.file ?? '경로 모름')}</code>`
      : threshold.source
        ? `로그에 시작 기록이 없어 기본 설정의 <code>${esc(threshold.source)}</code> 값을 그렸다. 실제 판단값과 다를 수 있다`
        : `설정에서 임계값을 못 읽어 대비값 ${pct(FALLBACK_THRESHOLD.short, 0)} / ${pct(FALLBACK_THRESHOLD.long, 0)} 을 그렸다`;

  return `
  <section class="panel">
    <h2>① 사용률</h2>
    <p class="note">${src}.</p>
    ${body}
  </section>`;
}

function timelinePanel(model) {
  if (model.transitions.length === 0) {
    return `
  <section class="panel">
    <h2>② 상태 타임라인</h2>
    <p class="empty">아직 기록이 없다.</p>
  </section>`;
  }

  const rows = model.transitions
    .map(
      (t) => `
      <li>
        <span class="t">${esc(clock(t.ts))}</span>
        <span class="hop"><b>${esc(t.from)}</b><span class="arrow">→</span><b>${esc(t.to)}</b></span>
        <span class="chip chip-${esc(trigClass(t.trigger))}">${esc(t.trigger)}</span>
        <span class="muted">${esc(t.backend ?? '—')}</span>
      </li>`,
    )
    .join('');

  return `
  <section class="panel">
    <h2>② 상태 타임라인</h2>
    <p class="note">${model.transitions.length}개. 아래로 갈수록 최근이다.</p>
    <ol class="timeline">${rows}</ol>
  </section>`;
}

function trigClass(trigger) {
  if (trigger === 'threshold') return 'thr';
  if (trigger === 'denial_limit') return 'watch';
  if (trigger === 'exit_fail') return 'crash';
  return 'plain';
}

function switchPanel(model) {
  if (model.switches.length === 0) {
    return `
  <section class="panel">
    <h2>③ 전환 기록</h2>
    <p class="empty">전환이 아직 없다.</p>
  </section>`;
  }

  const rows = model.switches
    .map((s) => {
      const reason = s.reason ?? '알 수 없음';
      const guess = s.cooldownSource === 'guess';
      const mark =
        s.cooldownSource === null
          ? '<span class="muted">cooldown 없음</span>'
          : guess
            ? '<span class="est">추정</span>'
            : '<span class="exact">실측</span>';
      return `
        <tr>
          <td class="t">${esc(clock(s.ts))}</td>
          <td class="hop"><b>${esc(s.from)}</b><span class="arrow">→</span><b>${esc(s.to)}</b></td>
          <td><span class="chip chip-${esc(reasonClass(reason))}">${esc(reason)}</span></td>
          <td>${mark}</td>
        </tr>`;
    })
    .join('');

  return `
  <section class="panel">
    <h2>③ 전환 기록</h2>
    <p class="note">
      cooldown 해제 시각이 <span class="est">추정</span>이면 실제로는 더 이르거나 늦다.
      <span class="exact">실측</span>만 그대로 믿는다.
    </p>
    <table class="grid-table">
      <thead><tr><th>언제</th><th>어디서 어디로</th><th>사유</th><th>cooldown</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </section>`;
}

function reasonClass(reason) {
  if (reason === 'threshold') return 'thr';
  if (reason === 'watchdog') return 'watch';
  if (reason === 'crash') return 'crash';
  return 'plain';
}

function presetPanel(model) {
  const { presets, presetsError } = model;

  if (presetsError) {
    return `
  <section class="panel">
    <h2>④ 프리셋</h2>
    <p class="empty">프리셋 파일을 못 읽었다 — ${esc(presetsError)}</p>
  </section>`;
  }
  if (!presets) {
    return `
  <section class="panel">
    <h2>④ 프리셋</h2>
    <p class="empty">
      <code>config/presets.json</code> 이 없다. 지금은 <code>priority</code> 순으로 돈다.
    </p>
  </section>`;
  }

  const cards = presets.presets
    .map((p) => {
      const chain = p.chain
        .map((id) => `<b>${esc(id)}</b>`)
        .join('<span class="arrow">→</span>');
      const cmd = `node supervisor/index.mjs run --preset ${p.id} "작업 내용"`;
      const isDefault = p.id === presets.default;
      return `
      <button class="card" type="button" data-cmd="${esc(cmd)}">
        <span class="card-top">
          <span class="card-name">${esc(p.name)}</span>
          ${isDefault ? '<span class="tag">기본</span>' : ''}
        </span>
        <code class="card-id">${esc(p.id)}</code>
        <span class="card-desc">${esc(p.description ?? '')}</span>
        <span class="card-chain">${chain}</span>
        <span class="card-copy">클릭하면 실행 명령 복사</span>
      </button>`;
    })
    .join('');

  const active = model.preset
    ? `마지막 run 은 <code>${esc(model.preset)}</code> 로 돌았다${
        model.chain ? ` (${esc(model.chain.join(' → '))})` : ''
      }.`
    : '마지막 run 은 프리셋 없이 <code>priority</code> 순으로 돌았다.';

  return `
  <section class="panel">
    <h2>④ 프리셋</h2>
    <p class="note">${active} 실행은 사람이 터미널에서 한다 — 이 화면은 명령만 넘긴다.</p>
    <div class="cards">${cards}</div>
    <p class="copied" id="copied" hidden>복사했다</p>
  </section>`;
}

const LIVE_TAG = Object.freeze({
  live: '<span class="tag tag-live">살아 있다</span>',
  stale: '<span class="tag tag-stale">응답 없음</span>',
  stopped: '<span class="tag">끝났다</span>',
  unknown: '<span class="tag">생존 신호 없음</span>',
});

function headerPanel(model) {
  const v = model.verdict;
  const last = model.lastReading;
  const state = model.lastTransition;
  const live = model.liveness ?? { level: 'unknown', label: '생존 신호 없음', ageMs: null };

  const numbers =
    last === null
      ? '<span class="muted">사용률 기록 없음</span>'
      : `
        <span class="metric">
          <span class="metric-label">5시간</span>
          <span class="metric-value ${overClass(last.short, model.threshold.short)}">${pct(last.short)}</span>
          <span class="metric-of">/ ${pct(model.threshold.short, 0)}</span>
        </span>
        <span class="metric">
          <span class="metric-label">7일</span>
          <span class="metric-value ${overClass(last.long, model.threshold.long)}">${pct(last.long)}</span>
          <span class="metric-of">/ ${pct(model.threshold.long, 0)}</span>
        </span>`;

  const room =
    v.headroom === null
      ? ''
      : `<span class="headroom">임계선까지 ${pct(v.headroom)}</span>`;

  return `
  <header class="head verdict-${esc(v.level)}">
    <div class="head-main">
      <p class="ask">지금 안전한가</p>
      <p class="verdict">${esc(v.label)}</p>
      ${room}
    </div>
    <div class="head-side">
      <div class="metrics">${numbers}</div>
      <p class="state">
        ${
          state
            ? `마지막 상태 <b>${esc(state.to)}</b> · ${esc(model.currentBackend ?? '—')} · ${esc(clock(state.ts))}`
            : '기록 없음'
        }
        ${LIVE_TAG[live.level] ?? LIVE_TAG.unknown}
        ${model.currentMock ? '<span class="tag tag-mock">모의 백엔드</span>' : ''}
      </p>
      ${
        live.level === 'stale'
          ? `<p class="note">마지막 생존 신호가 ${esc(ago(live.ageMs))} 전이다.
             상태 기록이 <b>${esc(state?.to ?? '—')}</b> 에서 멈춰 있을 뿐, 지금 살아 있다는 뜻이 아니다.</p>`
          : ''
      }
      ${
        model.currentMock
          ? `<p class="note">이 기록은 <b>모의 백엔드</b>에서 나왔다. 숫자는 실제 한도와 무관하다.</p>`
          : ''
      }
    </div>
  </header>`;
}

function overClass(value, limit) {
  if (value === null) return '';
  if (value >= limit) return 'over';
  if (value >= limit - 0.1) return 'warn';
  return '';
}

export const STYLE = `
    :root {
      color-scheme: light dark;
      --bg: #f4f4f1;
      --panel: #fffffe;
      --ink: #1a1a18;
      --muted: #6d6d66;
      --rule: #dcdcd5;
      --grid: #e8e8e1;
      --short: #1f6f9c;
      --long: #2f7f63;
      --thr: #c4351f;
      --danger: rgba(196, 53, 31, 0.07);
      --est: #96600a;
      --accent: #1a1a18;
      --mono: 'Cascadia Mono', Consolas, 'D2Coding', ui-monospace, monospace;
      --sans: system-ui, -apple-system, 'Segoe UI', 'Malgun Gothic', 'Apple SD Gothic Neo',
        'Noto Sans KR', sans-serif;
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #15161a;
        --panel: #1d1f24;
        --ink: #e9e9e3;
        --muted: #989992;
        --rule: #2e3137;
        --grid: #292c31;
        --short: #5fb0e0;
        --long: #63c39a;
        --thr: #ff7a5e;
        --danger: rgba(255, 122, 94, 0.10);
        --est: #e0a94a;
        --accent: #e9e9e3;
      }
    }

    * { box-sizing: border-box; }

    body {
      margin: 0;
      background: var(--bg);
      color: var(--ink);
      font-family: var(--sans);
      font-size: 15px;
      line-height: 1.6;
      -webkit-text-size-adjust: 100%;
    }

    main {
      max-width: 980px;
      margin: 0 auto;
      padding: 28px 16px 64px;
    }

    code, .t, .metric-value, .card-id, .mono { font-family: var(--mono); }

    /* ---- 머리 ---- */

    .head {
      display: flex;
      flex-wrap: wrap;
      gap: 20px 32px;
      align-items: flex-end;
      justify-content: space-between;
      padding: 0 0 20px;
      border-bottom: 2px solid var(--accent);
      margin-bottom: 28px;
    }
    .ask {
      margin: 0;
      font-size: 13px;
      letter-spacing: 0.08em;
      color: var(--muted);
    }
    .verdict {
      margin: 2px 0 0;
      font-size: 40px;
      font-weight: 650;
      letter-spacing: -0.02em;
      line-height: 1.1;
    }
    .verdict-over .verdict { color: var(--thr); }
    .verdict-warn .verdict { color: var(--est); }
    .verdict-none .verdict { color: var(--muted); }
    .headroom { font-size: 13px; color: var(--muted); }

    .head-side { text-align: right; }
    .metrics { display: flex; gap: 20px; justify-content: flex-end; flex-wrap: wrap; }
    .metric { display: flex; align-items: baseline; gap: 6px; }
    .metric-label { font-size: 12px; color: var(--muted); }
    .metric-value { font-size: 22px; font-weight: 600; }
    .metric-value.over { color: var(--thr); }
    .metric-value.warn { color: var(--est); }
    .metric-of { font-size: 12px; color: var(--muted); }
    .state { margin: 6px 0 0; font-size: 13px; color: var(--muted); }

    /* ---- 판 ---- */

    .panel {
      background: var(--panel);
      border: 1px solid var(--rule);
      border-radius: 4px;
      padding: 20px;
      margin-bottom: 20px;
    }
    h2 {
      margin: 0 0 4px;
      font-size: 14px;
      font-weight: 600;
      letter-spacing: 0.02em;
    }
    .note, .empty { margin: 0 0 14px; font-size: 13px; color: var(--muted); }
    .empty { margin-bottom: 0; }
    .muted { color: var(--muted); }

    /* ---- 차트 ---- */

    .chart { width: 100%; height: auto; display: block; overflow: visible; }
    .grid { stroke: var(--grid); stroke-width: 1; }
    .danger { fill: var(--danger); }
    .axis { fill: var(--muted); font-size: 11px; font-family: var(--mono); }
    .thr {
      stroke: var(--thr);
      stroke-width: 2;
      stroke-dasharray: 7 4;
    }
    .thr-label { fill: var(--thr); font-size: 11px; font-family: var(--mono); }
    .line-short, .line-long { fill: none; stroke-width: 1.5; stroke-linejoin: round; }
    .line-short { stroke: var(--short); }
    .line-long { stroke: var(--long); }
    .line-short-dot { fill: var(--short); }
    .line-long-dot { fill: var(--long); }

    .legend {
      display: flex;
      flex-wrap: wrap;
      gap: 6px 18px;
      margin-top: 10px;
      font-size: 12px;
      color: var(--muted);
    }
    .sw { display: inline-block; width: 14px; height: 0; margin-right: 6px; vertical-align: middle; }
    .sw-short { border-top: 2px solid var(--short); }
    .sw-long { border-top: 2px solid var(--long); }
    .sw-thr { border-top: 2px dashed var(--thr); }

    /* ---- 타임라인 ---- */

    .timeline {
      list-style: none;
      margin: 0;
      padding: 0 0 0 14px;
      border-left: 1px solid var(--rule);
      max-height: 380px;
      overflow-y: auto;
    }
    .timeline li {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px 14px;
      padding: 5px 0;
      font-size: 13px;
    }
    .timeline li + li { border-top: 1px solid var(--grid); }
    .t { color: var(--muted); font-size: 12px; white-space: nowrap; }
    .hop { display: inline-flex; align-items: center; gap: 6px; }
    .arrow { color: var(--muted); padding: 0 2px; }

    /* ---- 표 ---- */

    .grid-table { width: 100%; border-collapse: collapse; font-size: 13px; }
    .grid-table th {
      text-align: left;
      font-size: 11px;
      font-weight: 600;
      letter-spacing: 0.06em;
      color: var(--muted);
      padding: 0 12px 6px 0;
      border-bottom: 1px solid var(--rule);
    }
    .grid-table td { padding: 7px 12px 7px 0; border-bottom: 1px solid var(--grid); }

    .chip {
      display: inline-block;
      padding: 1px 7px;
      border-radius: 3px;
      font-size: 11px;
      font-family: var(--mono);
      border: 1px solid var(--rule);
      color: var(--muted);
      white-space: nowrap;
    }
    .chip-thr { color: var(--thr); border-color: var(--thr); }
    .chip-watch { color: var(--est); border-color: var(--est); }
    .chip-crash { color: var(--ink); border-color: var(--ink); }

    /* 추정값은 확정값과 같은 모양으로 두지 않는다. */
    .est {
      color: var(--est);
      font-size: 12px;
      border-bottom: 1px dashed var(--est);
    }
    .exact { color: var(--ink); font-size: 12px; }

    /* ---- 프리셋 카드 ---- */

    .cards {
      display: grid;
      gap: 12px;
      grid-template-columns: repeat(auto-fit, minmax(230px, 1fr));
    }
    .card {
      display: flex;
      flex-direction: column;
      gap: 6px;
      text-align: left;
      font: inherit;
      color: inherit;
      background: transparent;
      border: 1px solid var(--rule);
      border-radius: 4px;
      padding: 14px;
      cursor: pointer;
    }
    .card:hover, .card:focus-visible { border-color: var(--accent); }
    .card-top { display: flex; align-items: center; gap: 8px; }
    .card-name { font-weight: 600; }
    .card-id { font-size: 11px; color: var(--muted); }
    .card-desc { font-size: 13px; color: var(--muted); }
    .card-chain { display: flex; flex-wrap: wrap; align-items: center; gap: 4px; font-size: 13px; }
    .card-copy { font-size: 11px; color: var(--muted); }
    .tag {
      font-size: 10px;
      letter-spacing: 0.06em;
      padding: 1px 6px;
      border: 1px solid var(--rule);
      border-radius: 2px;
      color: var(--muted);
    }
    .tag-live { color: var(--long); border-color: var(--long); margin-left: 6px; }
    .tag-stale { color: var(--thr); border-color: var(--thr); margin-left: 6px; }
    .tag-mock { color: var(--est); border-color: var(--est); margin-left: 6px; }
    .copied { margin: 12px 0 0; font-size: 12px; color: var(--long); }

    footer { font-size: 12px; color: var(--muted); }

    @media (max-width: 640px) {
      .head { align-items: flex-start; }
      .head-side, .metrics { text-align: left; justify-content: flex-start; }
      .verdict { font-size: 32px; }
    }
`;

// 클립보드만 건드린다. 파일을 쓰거나 프로세스를 띄우지 않는다.
const SCRIPT = `
    document.querySelectorAll('.card').forEach((card) => {
      card.addEventListener('click', async () => {
        const cmd = card.dataset.cmd;
        try {
          await navigator.clipboard.writeText(cmd);
        } catch {
          // 권한이 없거나 file:// 에서 막히면 고전적인 방법으로.
          const ta = document.createElement('textarea');
          ta.value = cmd;
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
        }
        const note = document.getElementById('copied');
        note.textContent = '복사했다 — ' + cmd;
        note.hidden = false;
      });
    });
`;

/**
 * 모델을 단일 HTML 로. 외부 파일을 참조하지 않는다.
 */
export function renderHtml(model) {
  return `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>supervisor 계측</title>
  <style>${STYLE}  </style>
</head>
<body>
<main>
${headerPanel(model)}
${chartPanel(model)}
${timelinePanel(model)}
${switchPanel(model)}
${presetPanel(model)}
  <footer>
    ${esc(dayStamp(model.generatedAt))} 생성 · 로그 <code>${esc(model.logFile)}</code>
    · 레코드 ${model.recordCount}개
  </footer>
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

// ---- 조립 -------------------------------------------------------------------

/**
 * 로그와 설정을 읽어 모델을 만든다.
 *
 * @param {object} opts {logFile, configFile, presetsFile, now}
 */
export function buildModel(opts = {}) {
  const logFile = opts.logFile ?? logPath();
  const records = parseLog(readTextIfExists(logFile) ?? '');
  const collected = collect(records);

  const backendsJson = readJsonIfExists(opts.configFile ?? join(REPO_ROOT, 'config', 'backends.json'));
  // 설정 파일 값은 로그에 시작 기록이 없을 때(구버전 로그)만 쓴다
  const configThreshold = thresholdsFrom(backendsJson?.__error ? null : backendsJson);
  const threshold = pickThreshold(collected, configThreshold);

  // 프리셋은 backends 와 대조까지 해서 보여준다. 여기서 던지지는 않는다 —
  // 설정이 깨졌을 때 로그를 보려고 쓰는 도구가 설정에 막히면 도구가 아니다.
  const presetsJson = readJsonIfExists(opts.presetsFile ?? join(REPO_ROOT, 'config', 'presets.json'));
  let presets = null;
  let presetsError = null;
  if (presetsJson?.__error) {
    presetsError = presetsJson.__error;
  } else if (presetsJson) {
    const ids = Array.isArray(backendsJson?.backends)
      ? backendsJson.backends.map((b) => b?.id).filter((v) => typeof v === 'string')
      : [];
    try {
      presets = validatePresets(presetsJson, ids);
    } catch (e) {
      presetsError = e.message;
    }
  }

  const generatedAt = (opts.now ?? (() => new Date().toISOString()))();

  return {
    ...collected,
    threshold,
    configThreshold,
    presets,
    presetsError,
    verdict: verdictOf(collected.lastReading, threshold, { mock: collected.currentMock }),
    liveness: livenessOf(collected.lastHeartbeat, Date.parse(generatedAt)),
    logFile,
    recordCount: records.length,
    generatedAt,
  };
}

// ---- CLI --------------------------------------------------------------------

export function parseArgs(argv) {
  let out = null;
  let open = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--open') {
      open = true;
      continue;
    }
    if (arg === '--out') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) throw new Error('monitor: --out 에 경로가 없다');
      out = next;
      i += 1;
      continue;
    }
    if (arg.startsWith('--out=')) {
      out = arg.slice('--out='.length);
      if (!out) throw new Error('monitor: --out 에 경로가 없다');
      continue;
    }
    throw new Error(`monitor: 모르는 인자 ${arg}`);
  }

  return { out, open };
}

function usage() {
  return [
    'node tools/monitor.mjs                  logs/monitor.html 생성',
    'node tools/monitor.mjs --open           생성 후 기본 브라우저로 열기',
    'node tools/monitor.mjs --out <경로>     다른 곳에 생성',
  ].join('\n');
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`${e.message}\n${usage()}\n`);
    return 2;
  }

  const logFile = logPath();
  const model = buildModel({ logFile });
  const outFile = resolve(args.out ?? join(dirname(logFile), 'monitor.html'));

  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, renderHtml(model), 'utf8');

  process.stdout.write(`${outFile}\n`);
  if (!existsSync(logFile)) {
    process.stderr.write(`monitor: 로그가 없다 (${logFile}) — 빈 화면을 만들었다\n`);
  }

  if (args.open) {
    const { ok } = await openInBrowser(outFile);
    if (!ok) process.stderr.write('monitor: 브라우저를 못 띄웠다. 위 경로를 직접 열면 된다\n');
  }
  return 0;
}

// 링크를 지나는 경로로 불려도 돌게 realpath 로 대조한다(is-main.mjs).
if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
