// monitor.mjs 테스트 — 로그를 접는 부분과 렌더 결과를 본다.
//
// 브라우저를 띄우지 않는다. 화면이 어떻게 보이는지는 사람이 열어 보고,
// 여기서는 "로그가 비었을 때 안 죽는가", "빈 차트를 그리지 않는가",
// "추정값 표시가 남는가" 처럼 판정 가능한 것만 본다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildModel,
  collect,
  livenessOf,
  parseArgs,
  parseLog,
  renderHtml,
  thresholdsFrom,
  thresholdFromLog,
  verdictOf,
  FALLBACK_THRESHOLD,
} from '../tools/monitor.mjs';

const MONITOR = fileURLToPath(new URL('../tools/monitor.mjs', import.meta.url));
const THRESHOLD = { short: 0.9, long: 0.95, source: 'a-cli' };

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sup-monitor-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function jsonl(records) {
  return records.map((r) => JSON.stringify(r)).join('\n') + '\n';
}

// 한 run 이 threshold 로 한 번 전환하는 최소 로그.
function oneSwitch() {
  return [
    { ts: '2026-09-20T01:00:00.000Z', kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', backend: null, actions: ['spawn_next'] },
    { ts: '2026-09-20T01:00:00.100Z', kind: 'action', action: 'spawn_next', backend: 'a-cli', detail: { preset: 'long-work', chain: ['a-cli', 'b-cli'] } },
    { ts: '2026-09-20T01:00:01.000Z', kind: 'reading', backend: 'a-cli', short: 0.4, long: 0.1, short_reset: 1788359400, long_reset: null },
    { ts: '2026-09-20T01:00:02.000Z', kind: 'reading', backend: 'a-cli', short: 0.95, long: 0.2, short_reset: 1788359400, long_reset: null },
    { ts: '2026-09-20T01:00:02.100Z', kind: 'transition', from: 'running', to: 'draining', trigger: 'threshold', backend: 'a-cli', actions: [] },
    { ts: '2026-09-20T01:00:03.000Z', kind: 'transition', from: 'draining', to: 'switching', trigger: 'turn_done', backend: 'a-cli', actions: ['make_handoff', 'spawn_next'] },
    { ts: '2026-09-20T01:00:03.100Z', kind: 'action', action: 'log_failure', backend: 'a-cli', cooldown_source: 'exact', detail: { retired: 'a-cli', until: 1788359400000 } },
    { ts: '2026-09-20T01:00:03.200Z', kind: 'action', action: 'spawn_next', backend: 'b-cli', detail: { preset: 'long-work', chain: ['a-cli', 'b-cli'] } },
    { ts: '2026-09-20T01:00:04.000Z', kind: 'transition', from: 'switching', to: 'running', trigger: 'next_ok', backend: 'b-cli', actions: [] },
  ];
}

// ---- parseLog ----

test('parseLog: 깨진 줄은 건너뛰고 계속 읽는다', () => {
  const text = ['{"kind":"reading","short":0.1}', '{ 닫히지 않은', '', '{"kind":"transition"}'].join('\n');
  assert.equal(parseLog(text).length, 2);
});

test('parseLog: 빈 입력은 빈 배열이다', () => {
  assert.deepEqual(parseLog(''), []);
  assert.deepEqual(parseLog(null), []);
});

// ---- collect ----

test('collect: reading 과 transition 을 시간 순으로 모은다', () => {
  const m = collect(oneSwitch());
  assert.equal(m.readings.length, 2);
  assert.deepEqual(
    m.readings.map((r) => r.short),
    [0.4, 0.95],
  );
  assert.equal(m.transitions.length, 4);
  assert.equal(m.lastTransition.to, 'running');
  assert.equal(m.running, true);
});

test('collect: spawn_next 가 고른 백엔드가 바뀐 지점이 전환이다', () => {
  const m = collect(oneSwitch());
  assert.equal(m.switches.length, 1);
  assert.deepEqual(
    { from: m.switches[0].from, to: m.switches[0].to, reason: m.switches[0].reason },
    { from: 'a-cli', to: 'b-cli', reason: 'threshold' },
  );
});

test('collect: cooldown 이 추정인지 실측인지 그대로 남긴다', () => {
  const exact = collect(oneSwitch());
  assert.equal(exact.switches[0].cooldownSource, 'exact');

  const guessed = oneSwitch();
  guessed[6].cooldown_source = 'guess';
  assert.equal(collect(guessed).switches[0].cooldownSource, 'guess');

  // cooldown 을 안 박은 전환(crash)은 표시가 없다 — 없는 걸 추정으로 적지 않는다.
  const none = oneSwitch().filter((r) => r.action !== 'log_failure');
  assert.equal(collect(none).switches[0].cooldownSource, null);
});

test('collect: 09-26 부터의 retire 줄에서도 추정·실측을 읽는다', () => {
  const recs = oneSwitch();
  recs[5].actions = ['retire', 'make_handoff', 'spawn_next'];
  recs[6] = { ...recs[6], action: 'retire', cooldown_source: 'guess', detail: { reason: 'threshold', until: 1788359400000, banned: false } };
  assert.equal(collect(recs).switches[0].cooldownSource, 'guess');
});

test('collect: 사유는 트리거에서 온다 — watchdog 과 crash 를 가른다', () => {
  for (const [trigger, reason] of [
    ['denial_limit', 'watchdog'],
    ['exit_fail', 'crash'],
  ]) {
    const recs = oneSwitch();
    recs[4].trigger = trigger;
    assert.equal(collect(recs).switches[0].reason, reason, trigger);
  }
});

test('collect: 별개 run 의 경계를 전환으로 세지 않는다', () => {
  // 한 run 이 idle 로 끝나고 다음 run 이 다른 백엔드로 시작한다. 전환이 아니다.
  const recs = [
    { ts: '2026-09-20T01:00:00.000Z', kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', backend: null },
    { ts: '2026-09-20T01:00:00.100Z', kind: 'action', action: 'spawn_next', backend: 'a-cli', detail: { preset: null } },
    { ts: '2026-09-20T01:00:01.000Z', kind: 'transition', from: 'running', to: 'idle', trigger: 'exit_ok', backend: 'a-cli' },
    { ts: '2026-09-20T02:00:00.000Z', kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', backend: null },
    { ts: '2026-09-20T02:00:00.100Z', kind: 'action', action: 'spawn_next', backend: 'b-cli', detail: { preset: null } },
  ];
  assert.deepEqual(collect(recs).switches, []);
});

test('collect: 어느 프리셋으로 돌았는지 기록에서 되찾는다', () => {
  const m = collect(oneSwitch());
  assert.equal(m.preset, 'long-work');
  assert.deepEqual(m.chain, ['a-cli', 'b-cli']);
});

test('collect: 빈 로그에도 안 죽는다', () => {
  const m = collect([]);
  assert.deepEqual(m.readings, []);
  assert.deepEqual(m.switches, []);
  assert.equal(m.lastReading, null);
  assert.equal(m.running, false);
});

// ---- 생존 (A-1) ----
//
// 실제로 난 사고: 데모 run 이 끝났는데 화면이 "돌고 있다 · 경과 22시간" 을 띄웠다.
// 마지막 전이가 idle→running 이면 프로세스가 사라져도 영원히 running 이다.
// 생존 신호를 만들려던 화면이 죽은 걸 살아 있다고 말했다.

const HEARTBEAT = (ts, extra = {}) => ({
  ts,
  kind: 'heartbeat',
  pid: 1234,
  state: 'running',
  backend: 'a-cli',
  final: false,
  ...extra,
});

test('collect: 마지막 heartbeat 를 집어낸다', () => {
  const recs = [...oneSwitch(), HEARTBEAT('2026-09-20T01:00:05.000Z')];
  assert.equal(collect(recs).lastHeartbeat.ts, '2026-09-20T01:00:05.000Z');
  assert.equal(collect(recs).lastHeartbeat.pid, 1234);
});

test('collect: heartbeat 가 없으면 null 이다 — 구버전 로그도 읽힌다', () => {
  assert.equal(collect(oneSwitch()).lastHeartbeat, null);
});

test('livenessOf: heartbeat 가 없으면 살아 있다고 말하지 않는다', () => {
  const v = livenessOf(null, Date.parse('2026-09-20T01:00:00.000Z'));
  assert.equal(v.level, 'unknown');
});

test('livenessOf: 최근 heartbeat 면 살아 있다', () => {
  const hb = HEARTBEAT('2026-09-20T01:00:00.000Z');
  const v = livenessOf(hb, Date.parse('2026-09-20T01:00:05.000Z'));
  assert.equal(v.level, 'live');
  assert.equal(v.pid, 1234);
  assert.equal(v.ageMs, 5000);
});

test('livenessOf: 신호가 끊기면 stale 이다 — 이게 A-1 의 본체다', () => {
  const hb = HEARTBEAT('2026-09-20T01:00:00.000Z');
  // 22시간 뒤. 지금까지는 이게 "돌고 있다 · 경과 22시간" 으로 나왔다.
  const v = livenessOf(hb, Date.parse('2026-09-20T23:00:00.000Z'));
  assert.equal(v.level, 'stale');
  assert.ok(v.ageMs > 30_000);
});

test('livenessOf: final heartbeat 는 끝났다고 말한다', () => {
  const hb = HEARTBEAT('2026-09-20T01:00:00.000Z', { final: true, reason: 'closed' });
  // 한참 지나도 stale 이 아니라 stopped 다. 끊긴 것과 끝난 것은 다르다.
  const v = livenessOf(hb, Date.parse('2026-09-20T23:00:00.000Z'));
  assert.equal(v.level, 'stopped');
  assert.equal(v.reason, 'closed');
});

test('buildModel: 모델에 liveness 가 들어간다', (t) => {
  const dir = sandbox(t);
  const log = join(dir, 'sup.jsonl');
  writeFileSync(log, jsonl([...oneSwitch(), HEARTBEAT('2026-09-20T01:00:05.000Z')]), 'utf8');
  const m = buildModel({ logFile: log, now: () => '2026-09-20T23:00:00.000Z' });
  assert.equal(m.liveness.level, 'stale');
});

test('renderHtml: 신호가 끊겼으면 "돌고 있다" 를 안 띄운다', () => {
  const recs = [...oneSwitch(), HEARTBEAT('2026-09-20T01:00:05.000Z')];
  const html = renderHtml({
    ...collect(recs),
    threshold: THRESHOLD,
    presets: null,
    presetsError: null,
    verdict: verdictOf(null, THRESHOLD),
    liveness: livenessOf(collect(recs).lastHeartbeat, Date.parse('2026-09-20T23:00:00.000Z')),
    logFile: 'x',
    recordCount: recs.length,
    generatedAt: '2026-09-20T23:00:00.000Z',
  });
  assert.ok(!html.includes('도는 중'), '죽은 run 을 도는 중이라고 적었다');
  assert.ok(html.includes('응답 없음'), '끊긴 사실이 화면에 없다');
});

// ---- 지금 도는 백엔드 (A-2) ----
//
// 헤더는 5시간 30.0% 인데 흐름 맨 위는 42.0% 였다. 정렬이 뒤집힌 게 아니라
// lastReading 이 백엔드를 안 가려서, 물러난 백엔드의 값으로 "안전" 을 띄운 것이다.

function mixedBackends() {
  return [
    { ts: '2026-09-20T01:00:00.000Z', kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', backend: null },
    { ts: '2026-09-20T01:00:00.100Z', kind: 'action', action: 'spawn_next', backend: 'quiet-cli', detail: { preset: null } },
    { ts: '2026-09-20T01:00:01.000Z', kind: 'reading', backend: 'quiet-cli', short: 0.3, long: 0.05 },
    { ts: '2026-09-20T01:00:02.000Z', kind: 'transition', from: 'running', to: 'idle', trigger: 'exit_ok', backend: 'quiet-cli' },
    { ts: '2026-09-20T01:00:03.000Z', kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', backend: null },
    // 새 run 은 hot-cli 로 떴고 아직 그 백엔드의 reading 이 없다.
    { ts: '2026-09-20T01:00:03.100Z', kind: 'action', action: 'spawn_next', backend: 'hot-cli', detail: { preset: null } },
  ];
}

test('collect: 지금 도는 백엔드는 마지막 spawn_next 가 고른 쪽이다', () => {
  assert.equal(collect(mixedBackends()).currentBackend, 'hot-cli');
});

test('collect: lastReading 은 지금 도는 백엔드의 것만 쓴다', () => {
  const m = collect(mixedBackends());
  // 물러난 quiet-cli 의 30% 를 지금 값이라고 하면 안 된다.
  assert.equal(m.lastReading, null, '남의 백엔드 기록을 지금 값으로 썼다');
  assert.equal(m.lastAnyReading.backend, 'quiet-cli', '백엔드 무관 마지막 값은 따로 남아야 한다');
});

test('collect: 같은 백엔드의 기록이면 그대로 쓴다', () => {
  const recs = [
    ...mixedBackends(),
    { ts: '2026-09-20T01:00:04.000Z', kind: 'reading', backend: 'hot-cli', short: 0.95, long: 0.4 },
  ];
  const m = collect(recs);
  assert.equal(m.lastReading.short, 0.95);
  assert.equal(m.lastReading.backend, 'hot-cli');
});

test('verdictOf: 지금 백엔드 기록이 없으면 안전하다고 말하지 않는다', () => {
  const m = collect(mixedBackends());
  assert.equal(verdictOf(m.lastReading, THRESHOLD).level, 'none');
});

// ---- run 경계 (A-3) ----
//
// 차트는 11:26 ~ 23:23 인데 흐름의 줄은 한 시각뿐이었다. 시각 파싱은 정상이고
// 12시간 떨어진 별개 run 두 개가 한 곡선으로 이어져 있던 것이다.

function twoRuns() {
  return [
    { ts: '2026-09-20T02:26:21.000Z', kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', backend: null },
    { ts: '2026-09-20T02:26:21.100Z', kind: 'action', action: 'spawn_next', backend: 'a-cli', detail: { preset: null } },
    { ts: '2026-09-20T02:26:22.000Z', kind: 'reading', backend: 'a-cli', short: 0.42, long: 0.07 },
    { ts: '2026-09-20T02:26:23.000Z', kind: 'transition', from: 'running', to: 'idle', trigger: 'exit_ok', backend: 'a-cli' },
    { ts: '2026-09-20T14:23:52.000Z', kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', backend: null },
    { ts: '2026-09-20T14:23:52.100Z', kind: 'action', action: 'spawn_next', backend: 'a-cli', detail: { preset: null } },
    { ts: '2026-09-20T14:23:56.000Z', kind: 'reading', backend: 'a-cli', short: 0.3, long: 0.05 },
  ];
}

test('collect: reading 에 run 번호가 붙는다', () => {
  const m = collect(twoRuns());
  assert.deepEqual(m.readings.map((r) => r.run), [0, 1]);
  assert.equal(m.runs, 2);
});

test('collect: 한 run 안의 reading 은 같은 번호다', () => {
  const m = collect(oneSwitch());
  assert.deepEqual(new Set(m.readings.map((r) => r.run)), new Set([0]));
  assert.equal(m.runs, 1);
});

test('renderHtml: run 이 갈리면 곡선을 잇지 않는다', () => {
  const recs = twoRuns();
  const m = {
    ...collect(recs),
    threshold: THRESHOLD,
    presets: null,
    presetsError: null,
    verdict: verdictOf(collect(recs).lastReading, THRESHOLD),
    liveness: livenessOf(null, Date.now()),
    logFile: 'x',
    recordCount: recs.length,
    generatedAt: '2026-09-20T23:00:00.000Z',
  };
  const html = renderHtml(m);
  // 점이 둘인데 둘을 잇는 선분 하나가 나오면 12시간을 가로지른 거짓 곡선이다.
  assert.ok(!/<polyline class="line-short" points="[^"]+ [^"]+"/.test(html), 'run 을 가로질러 이었다');
  assert.ok(html.includes('run 2개'), 'run 이 몇 개인지 안 적었다');
});

// ---- mock 출처 (A-4) ----
//
// 화면이 mock 백엔드를 읽고 "판정 안전" 을 띄웠다. 실전에서 섞이면
// 안전하다고 믿다가 한도에 박는다. 로그에 출처가 없으면 화면은 알 길이 없다.

function mockRun() {
  return [
    { ts: '2026-09-20T01:00:00.000Z', kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', backend: null },
    { ts: '2026-09-20T01:00:00.100Z', kind: 'action', action: 'spawn_next', backend: 'hot-cli', detail: { preset: null, mock: true } },
    { ts: '2026-09-20T01:00:01.000Z', kind: 'reading', backend: 'hot-cli', short: 0.3, long: 0.05 },
  ];
}

test('collect: spawn_next 가 실어 온 mock 표시를 집어낸다', () => {
  const m = collect(mockRun());
  assert.deepEqual(m.mockBackends, ['hot-cli']);
  assert.equal(m.currentMock, true);
});

test('collect: 표시가 없으면 mock 이 아니다', () => {
  const m = collect(oneSwitch());
  assert.deepEqual(m.mockBackends, []);
  assert.equal(m.currentMock, false);
});

test('verdictOf: 모의 기록으로는 안전 판정을 내리지 않는다', () => {
  const m = collect(mockRun());
  // 숫자만 보면 30% 라 ok 다. 그래서 위험하다.
  assert.equal(verdictOf(m.lastReading, THRESHOLD).level, 'ok');
  assert.equal(verdictOf(m.lastReading, THRESHOLD, { mock: true }).level, 'mock');
});

test('renderHtml: mock 백엔드는 화면에 그렇게 적힌다', () => {
  const recs = mockRun();
  const c = collect(recs);
  const html = renderHtml({
    ...c,
    threshold: THRESHOLD,
    presets: null,
    presetsError: null,
    verdict: verdictOf(c.lastReading, THRESHOLD, { mock: c.currentMock }),
    liveness: livenessOf(null, Date.now()),
    logFile: 'x',
    recordCount: recs.length,
    generatedAt: '2026-09-20T23:00:00.000Z',
  });
  assert.ok(html.includes('모의'), 'mock 이라는 사실이 화면에 없다');
  assert.ok(!html.includes('>안전<'), '모의 기록으로 안전 판정을 띄웠다');
});

// ---- verdictOf ----

test('verdictOf: 임계선까지 남은 여유로 판정한다', () => {
  const t = { short: 0.9, long: 0.95 };
  assert.equal(verdictOf({ short: 0.3, long: 0.1 }, t).level, 'ok');
  assert.equal(verdictOf({ short: 0.85, long: 0.1 }, t).level, 'warn');
  assert.equal(verdictOf({ short: 0.9, long: 0.1 }, t).level, 'over');
  assert.equal(verdictOf({ short: 0.99, long: 0.99 }, t).level, 'over');
});

test('verdictOf: 두 창 중 더 나쁜 쪽이 판정을 정한다', () => {
  const t = { short: 0.9, long: 0.95 };
  assert.equal(verdictOf({ short: 0.1, long: 0.96 }, t).level, 'over');
});

test('verdictOf: 기록이 없으면 판정하지 않는다', () => {
  assert.equal(verdictOf(null, { short: 0.9, long: 0.95 }).level, 'none');
  assert.equal(verdictOf({ short: null, long: null }, { short: 0.9, long: 0.95 }).level, 'none');
});

// ---- thresholdsFrom ----

test('thresholdsFrom: 설정의 임계값을 쓴다 — 화면에 다른 숫자를 그리지 않는다', () => {
  const cfg = { backends: [{ id: 'x', probe: null }, { id: 'y', probe: { threshold: { short: 0.7, long: 0.8 } } }] };
  assert.deepEqual(thresholdsFrom(cfg), { short: 0.7, long: 0.8, source: 'y' });
});

test('thresholdsFrom: 못 읽으면 대비값이고 그 사실을 표시한다', () => {
  for (const bad of [null, {}, { backends: [] }, { backends: [{ probe: null }] }]) {
    const t = thresholdsFrom(bad);
    assert.equal(t.short, FALLBACK_THRESHOLD.short);
    assert.equal(t.source, null, '대비값인데 출처가 붙었다');
  }
});

// ---- renderHtml ----

function model(overrides = {}) {
  return {
    ...collect(oneSwitch()),
    threshold: THRESHOLD,
    presets: null,
    presetsError: null,
    verdict: verdictOf({ short: 0.95, long: 0.2 }, THRESHOLD),
    logFile: 'logs/supervisor.jsonl',
    recordCount: 9,
    generatedAt: '2026-09-20T01:05:00.000Z',
    ...overrides,
  };
}

test('renderHtml: 외부 파일을 참조하지 않는다 — 단일 HTML 이다', () => {
  const html = renderHtml(model());
  assert.equal(/<(script|link|img)[^>]+(src|href)=/i.test(html), false);
});

test('renderHtml: 네 부분이 다 있다', () => {
  const html = renderHtml(model());
  for (const heading of ['① 사용률', '② 상태 타임라인', '③ 전환 기록', '④ 프리셋']) {
    assert.ok(html.includes(heading), `${heading} 이 없다`);
  }
});

test('renderHtml: 임계선이 곡선과 같이 그려진다', () => {
  const html = renderHtml(model());
  assert.equal((html.match(/<polyline/g) ?? []).length, 2, '두 창의 선이 안 나왔다');
  assert.equal((html.match(/class="thr"/g) ?? []).length, 2, '임계선 둘이 안 나왔다');
  assert.ok(html.includes('90%'), '임계값 표시가 없다');
});

test('renderHtml: 기록이 없으면 빈 차트를 그리지 않는다', () => {
  const html = renderHtml(model({ ...collect([]), verdict: verdictOf(null, THRESHOLD) }));
  assert.ok(html.includes('아직 기록이 없다'));
  assert.equal(html.includes('<polyline'), false, '빈 차트를 그렸다');
  assert.equal(html.includes('<svg'), false, '데이터 없이 svg 를 냈다');
});

test('renderHtml: 추정값을 확정값과 다르게 표시한다', () => {
  const guessed = oneSwitch();
  guessed[6].cooldown_source = 'guess';
  const html = renderHtml(model({ ...collect(guessed) }));
  assert.ok(html.includes('class="est"'), '추정 표시가 없다');
  assert.ok(html.includes('추정'));
});

test('renderHtml: 프리셋이 없으면 지금 동작을 알려준다', () => {
  const html = renderHtml(model({ presets: null }));
  assert.ok(html.includes('presets.json'), html.slice(0, 200));
  assert.ok(html.includes('priority'));
});

test('renderHtml: 프리셋 카드가 체인과 실행 명령을 담는다', () => {
  const presets = {
    schema_version: '0.1',
    default: 'quick',
    presets: [
      { id: 'quick', name: '빠른 확인', description: '아낀다', chain: ['b-cli', 'a-cli'] },
      { id: 'long-work', name: '긴 작업', chain: ['a-cli', 'b-cli'] },
    ],
  };
  const html = renderHtml(model({ presets }));
  assert.ok(html.includes('run --preset quick &quot;작업 내용&quot;'), '실행 명령이 없다');
  assert.ok(html.includes('빠른 확인'));
  assert.ok(html.includes('→'), '체인 화살표가 없다');
  assert.ok(html.includes('>기본<'), '기본 프리셋 표시가 없다');
});

test('renderHtml: 프리셋 파일이 틀렸으면 조용히 넘기지 않고 화면에 낸다', () => {
  const html = renderHtml(model({ presetsError: 'presets: default 가 없다' }));
  assert.ok(html.includes('default 가 없다'));
});

test('renderHtml: 로그에서 온 문자열을 이스케이프한다', () => {
  const recs = oneSwitch();
  recs[1].backend = '<script>alert(1)</script>';
  recs[7].backend = '"onload="x';
  const html = renderHtml(model({ ...collect(recs) }));
  assert.equal(html.includes('<script>alert(1)'), false, '태그가 그대로 들어갔다');
  assert.ok(html.includes('&lt;script&gt;'));
  assert.equal(html.includes('"onload="x'), false);
});

// ---- buildModel ----

test('buildModel: 로그 파일이 없어도 모델이 나온다', (t) => {
  const dir = sandbox(t);
  const m = buildModel({ logFile: join(dir, 'nope.jsonl'), configFile: join(dir, 'nope.json'), presetsFile: join(dir, 'nope.json') });
  assert.equal(m.recordCount, 0);
  assert.equal(m.verdict.level, 'none');
  assert.equal(m.presets, null);
  assert.equal(m.presetsError, null);
});

test('buildModel: 설정이 깨져 있어도 로그는 보여준다', (t) => {
  const dir = sandbox(t);
  const log = join(dir, 'sup.jsonl');
  writeFileSync(log, jsonl(oneSwitch()), 'utf8');
  const cfg = join(dir, 'backends.json');
  writeFileSync(cfg, '{ 깨진', 'utf8');

  const m = buildModel({ logFile: log, configFile: cfg, presetsFile: join(dir, 'nope.json') });
  assert.equal(m.readings.length, 2, '설정 때문에 로그를 못 읽었다');
  assert.equal(m.threshold.source, null, '깨진 설정에서 임계값이 나왔다');
});

// ---- 임계값은 로그의 시작 기록이 말한다 (09-26) ----
//
// 체험에서 화면은 기본 설정 파일의 90%·95% 선을 그렸는데 supervisor 는 체험용 설정의 1% 로 판단했다.

function withSettings(thresholds, configFile = 'C:/trial/backends.trial.json') {
  const recs = oneSwitch();
  recs[0] = { ...recs[0], settings: { config_file: configFile, thresholds } };
  return recs;
}

test('buildModel: 설정 파일이 90% 여도 로그의 시작 기록이 1% 면 1% 를 그린다 — 체험 재현', (t) => {
  const dir = sandbox(t);
  const log = join(dir, 'sup.jsonl');
  writeFileSync(log, jsonl(withSettings({ 'a-cli': { short: 0.01, long: 0.01 }, 'b-cli': null })), 'utf8');
  const cfg = join(dir, 'backends.json');
  writeFileSync(cfg, JSON.stringify({ backends: [{ id: 'a-cli', probe: { threshold: { short: 0.9, long: 0.95 } } }] }), 'utf8');

  const m = buildModel({ logFile: log, configFile: cfg, presetsFile: join(dir, 'nope.json') });
  assert.equal(m.threshold.short, 0.01, '설정 파일 값을 그렸다');
  assert.equal(m.threshold.from, 'log');
  assert.equal(m.threshold.file, 'C:/trial/backends.trial.json');
  assert.match(renderHtml(m), /supervisor 가 실제로 쓴 값/);
});

test('buildModel: 시작 기록이 없는 옛 로그는 설정 파일 값을 쓰되 다를 수 있다고 적는다', (t) => {
  const dir = sandbox(t);
  const log = join(dir, 'sup.jsonl');
  writeFileSync(log, jsonl(oneSwitch()), 'utf8');
  const cfg = join(dir, 'backends.json');
  writeFileSync(cfg, JSON.stringify({ backends: [{ id: 'a-cli', probe: { threshold: { short: 0.9, long: 0.95 } } }] }), 'utf8');

  const m = buildModel({ logFile: log, configFile: cfg, presetsFile: join(dir, 'nope.json') });
  assert.equal(m.threshold.short, 0.9);
  assert.equal(m.threshold.from, 'config');
  assert.match(renderHtml(m), /실제 판단값과 다를 수 있다/);
});

test('thresholdFromLog: 지금 도는 백엔드의 값을 먼저, 없으면 값이 있는 첫 백엔드', () => {
  const both = collect(withSettings({ 'a-cli': { short: 0.5, long: 0.6 }, 'b-cli': { short: 0.7, long: 0.8 } }));
  assert.equal(both.currentBackend, 'b-cli');
  assert.equal(thresholdFromLog(both).short, 0.7);

  const onlyA = collect(withSettings({ 'a-cli': { short: 0.5, long: 0.6 }, 'b-cli': null }));
  assert.equal(thresholdFromLog(onlyA).source, 'a-cli');

  assert.equal(thresholdFromLog(collect(withSettings({ 'a-cli': null }))), null);
  assert.equal(thresholdFromLog(collect(oneSwitch())), null);
});

test('thresholdFromLog: 새 run 의 시작 기록이 앞 run 것을 덮는다', () => {
  const first = withSettings({ 'a-cli': { short: 0.01, long: 0.01 } });
  const second = withSettings({ 'a-cli': { short: 0.9, long: 0.95 } }, 'C:/real/backends.json').map((r) => ({
    ...r,
    ts: r.ts.replace('2026-09-20', '2026-09-21'),
  }));
  const t = thresholdFromLog(collect([...first, ...second]));
  assert.equal(t.short, 0.9);
  assert.equal(t.file, 'C:/real/backends.json');
});

test('buildModel: 체인이 설정에 없는 백엔드를 가리키면 그 사실을 모델에 담는다', (t) => {
  const dir = sandbox(t);
  const cfg = join(dir, 'backends.json');
  const presets = join(dir, 'presets.json');
  writeFileSync(cfg, JSON.stringify({ backends: [{ id: 'a-cli', probe: null }] }), 'utf8');
  writeFileSync(
    presets,
    JSON.stringify({ schema_version: '0.1', default: 'x', presets: [{ id: 'x', name: 'x', chain: ['no-such'] }] }),
    'utf8',
  );

  const m = buildModel({ logFile: join(dir, 'nope.jsonl'), configFile: cfg, presetsFile: presets });
  assert.equal(m.presets, null);
  assert.match(m.presetsError, /no-such/);
});

// ---- CLI ----

test('parseArgs: --out 과 --open 을 받는다', () => {
  assert.deepEqual(parseArgs([]), { out: null, open: false });
  assert.deepEqual(parseArgs(['--open']), { out: null, open: true });
  assert.deepEqual(parseArgs(['--out', 'x.html']), { out: 'x.html', open: false });
  assert.deepEqual(parseArgs(['--out=x.html', '--open']), { out: 'x.html', open: true });
});

test('parseArgs: 값 없는 --out 과 모르는 인자는 던진다', () => {
  assert.throws(() => parseArgs(['--out']), /--out/);
  assert.throws(() => parseArgs(['--out=']), /--out/);
  assert.throws(() => parseArgs(['--out', '--open']), /--out/);
  assert.throws(() => parseArgs(['--nope']), /--nope/);
});

function cli(args, env) {
  return spawnSync(process.execPath, [MONITOR, ...args], {
    env,
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
}

test('로그가 없어도 HTML 을 만들고 exit 0 이다', (t) => {
  const dir = sandbox(t);
  const out = join(dir, 'monitor.html');
  const r = cli(['--out', out], { ...process.env, SUPERVISOR_LOG: join(dir, 'nope.jsonl') });

  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(out), 'HTML 이 안 만들어졌다');
  assert.ok(r.stdout.includes(out), '만든 경로를 안 알려준다');
  assert.ok(r.stderr.includes('로그가 없다'), '빈 화면이라는 사실을 안 알려준다');
  assert.ok(readFileSync(out, 'utf8').includes('아직 기록이 없다'));
});

test('실제 로그를 넣으면 곡선과 전환이 들어간 HTML 이 나온다', (t) => {
  const dir = sandbox(t);
  const log = join(dir, 'sup.jsonl');
  writeFileSync(log, jsonl(oneSwitch()), 'utf8');
  const out = join(dir, 'out', 'monitor.html');

  const r = cli(['--out', out], { ...process.env, SUPERVISOR_LOG: log });
  assert.equal(r.status, 0, r.stderr);

  const html = readFileSync(out, 'utf8');
  assert.ok(html.includes('<polyline'), '곡선이 없다');
  assert.ok(html.includes('a-cli'), '백엔드 이름이 없다');
  assert.equal(r.stderr, '', r.stderr);
});

test('모르는 인자면 사용법과 함께 exit 2', (t) => {
  const dir = sandbox(t);
  const r = cli(['--nope'], { ...process.env, SUPERVISOR_LOG: join(dir, 'nope.jsonl') });
  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes('monitor.mjs'), r.stderr);
});

test('parseLog: JSON 이지만 레코드가 아닌 줄은 건너뛴다 (09-28 외부 감사 N14)', () => {
  const recs = parseLog(['null', '42', '[1]', '"x"', JSON.stringify({ ts: 't', kind: 'transition' })].join('\n'));
  assert.deepEqual(recs, [{ ts: 't', kind: 'transition' }]);
});
