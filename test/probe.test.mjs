// probe.mjs 테스트 — 순수 함수. 프로세스 없이 다 본다.
// 이벤트 형태는 09-02 실측 로그의 실물 구조를 그대로 쓴다.

import test from 'node:test';
import assert from 'node:assert/strict';

import { extract, exceeded, breach, dig } from '../supervisor/probe.mjs';

const PROBE = {
  type: 'stream-event',
  event: 'rate_limit_event',
  fields: {
    short: 'rate_limit_info.unifiedWindows.five_hour.utilization',
    long: 'rate_limit_info.unifiedWindows.seven_day.utilization',
    short_reset: 'rate_limit_info.unifiedWindows.five_hour.resetsAt',
    long_reset: 'rate_limit_info.unifiedWindows.seven_day.resetsAt',
  },
  threshold: { short: 0.9, long: 0.95 },
};

function rateLimitEvent(short, long, shortReset = 1788359400, longReset = 1788681600) {
  return {
    type: 'rate_limit_event',
    session_id: 'sess-1',
    rate_limit_info: {
      status: 'allowed',
      unifiedWindows: {
        five_hour: { utilization: short, resetsAt: shortReset },
        seven_day: { utilization: long, resetsAt: longReset },
      },
    },
  };
}

// ---- dig ----

test('dig 는 점 경로를 따라간다', () => {
  assert.equal(dig({ a: { b: { c: 7 } } }, 'a.b.c'), 7);
  assert.equal(dig({ a: 1 }, 'a'), 1);
});

test('dig 는 경로가 없으면 undefined 다 — 예외가 아니다', () => {
  assert.equal(dig({ a: 1 }, 'a.b.c'), undefined);
  assert.equal(dig({}, 'x'), undefined);
  assert.equal(dig(null, 'x'), undefined);
  assert.equal(dig({ a: null }, 'a.b'), undefined);
  assert.equal(dig({ a: 1 }, ''), undefined);
});

// ---- extract ----

test('probeCfg 가 null 이면 항상 null 이다 — 사후 감지 백엔드가 정상값이다', () => {
  assert.equal(extract(null, rateLimitEvent(0.99, 0.99)), null);
  assert.equal(extract(undefined, rateLimitEvent(0.99, 0.99)), null);
});

test('사용률과 reset 을 뽑는다', () => {
  assert.deepEqual(extract(PROBE, rateLimitEvent(0.96, 0.08)), {
    short: 0.96,
    long: 0.08,
    shortReset: 1788359400,
    longReset: 1788681600,
  });
});

test('해당 이벤트가 아닌 줄은 null 이다 — 대부분의 줄이 그렇다', () => {
  const others = [
    { type: 'system', subtype: 'init', session_id: 's' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }] } },
    { type: 'result', subtype: 'success' },
    { type: 'user', message: { content: [] } },
  ];
  for (const e of others) assert.equal(extract(PROBE, e), null, `${e.type} 이 값을 냈다`);
});

test('이벤트 종류는 맞는데 경로가 없으면 null 이다 — 예외가 아니다', () => {
  assert.equal(extract(PROBE, { type: 'rate_limit_event' }), null);
  assert.equal(extract(PROBE, { type: 'rate_limit_event', rate_limit_info: {} }), null);
});

test('한 창만 있으면 값을 안 낸다', () => {
  const half = {
    type: 'rate_limit_event',
    rate_limit_info: { unifiedWindows: { five_hour: { utilization: 0.9 } } },
  };
  assert.equal(extract(PROBE, half), null);
});

test('숫자가 아닌 사용률은 값으로 안 본다', () => {
  assert.equal(extract(PROBE, rateLimitEvent('0.9', 0.1)), null);
  assert.equal(extract(PROBE, rateLimitEvent(null, 0.1)), null);
  assert.equal(extract(PROBE, rateLimitEvent(NaN, 0.1)), null);
});

test('reset 이 없으면 null 로 두고 사용률은 낸다', () => {
  const evt = rateLimitEvent(0.5, 0.1);
  delete evt.rate_limit_info.unifiedWindows.five_hour.resetsAt;
  delete evt.rate_limit_info.unifiedWindows.seven_day.resetsAt;
  assert.deepEqual(extract(PROBE, evt), {
    short: 0.5,
    long: 0.1,
    shortReset: null,
    longReset: null,
  });
});

test('reset 이 ISO 문자열이어도 epoch 초로 바꾼다', () => {
  const evt = rateLimitEvent(0.5, 0.1, '2026-09-04T10:00:00.000Z', 1788681600);
  const r = extract(PROBE, evt);
  assert.equal(r.shortReset, Math.floor(Date.parse('2026-09-04T10:00:00.000Z') / 1000));
  assert.equal(r.longReset, 1788681600);
});

test('이벤트가 객체가 아니면 null 이다', () => {
  for (const e of [null, undefined, 'x', 42, [1, 2]]) {
    assert.equal(extract(PROBE, e), null);
  }
});

test('모르는 probe.type 이면 던진다 — 조용히 건너뛰지 않는다', () => {
  assert.throws(() => extract({ ...PROBE, type: 'poll' }, rateLimitEvent(0.5, 0.1)), /probe\.type/);
});

test('probe.event 가 없으면 이벤트 종류를 안 가리고 경로만 본다', () => {
  const cfg = { ...PROBE };
  delete cfg.event;
  const r = extract(cfg, { type: '아무거나', ...rateLimitEvent(0.7, 0.2) });
  assert.equal(r.short, 0.7);
});

// ---- exceeded ----

test('어느 한 창이라도 닿으면 true 다', () => {
  const t = PROBE.threshold;
  assert.equal(exceeded({ short: 0.91, long: 0.06 }, t), true);
  assert.equal(exceeded({ short: 0.10, long: 0.96 }, t), true);
  assert.equal(exceeded({ short: 0.91, long: 0.96 }, t), true);
});

test('둘 다 미달이면 false 다', () => {
  assert.equal(exceeded({ short: 0.89, long: 0.94 }, PROBE.threshold), false);
});

test('초과가 아니라 도달이다 — 정확히 임계값이면 넘긴다', () => {
  assert.equal(exceeded({ short: 0.9, long: 0.0 }, PROBE.threshold), true);
  assert.equal(exceeded({ short: 0.0, long: 0.95 }, PROBE.threshold), true);
});

test('reading 이 null 이면 false 다', () => {
  assert.equal(exceeded(null, PROBE.threshold), false);
});

test('threshold 가 없으면 던진다', () => {
  assert.throws(() => exceeded({ short: 0.5, long: 0.1 }, null), /threshold/);
});

test('threshold 에 한쪽만 있으면 그쪽만 본다', () => {
  assert.equal(exceeded({ short: 0.99, long: 0.99 }, { short: 0.9 }), true);
  assert.equal(exceeded({ short: 0.1, long: 0.99 }, { short: 0.9 }), false);
});

// ---- breach ----

test('breach 는 어느 창이 넘었는지 알려준다', () => {
  const r = extract(PROBE, rateLimitEvent(0.96, 0.08));
  assert.deepEqual(breach(r, PROBE.threshold), {
    window: 'short',
    utilization: 0.96,
    resetsAt: 1788359400,
  });
});

test('breach 는 긴 창이 넘은 경우도 짚는다', () => {
  const r = extract(PROBE, rateLimitEvent(0.1, 0.97));
  assert.deepEqual(breach(r, PROBE.threshold), {
    window: 'long',
    utilization: 0.97,
    resetsAt: 1788681600,
  });
});

test('안 넘었으면 breach 는 null 이다', () => {
  const r = extract(PROBE, rateLimitEvent(0.3, 0.05));
  assert.equal(breach(r, PROBE.threshold), null);
});

// ---- 순수성 ----

test('입력 이벤트를 건드리지 않는다', () => {
  const evt = rateLimitEvent(0.5, 0.1);
  const before = JSON.stringify(evt);
  extract(PROBE, evt);
  exceeded(extract(PROBE, evt), PROBE.threshold);
  assert.equal(JSON.stringify(evt), before);
});
