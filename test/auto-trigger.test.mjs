// 7단계: 자동 임계값 트리거.
//
// classify 가 reading 을 실제로 쓴다. 수동 switch 와 같은 threshold 트리거를
// 발행하므로 그 아래 경로는 갈리지 않는다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { createSupervisor, classify } from '../supervisor/index.mjs';
import { validate, SCHEMA_VERSION } from '../supervisor/config.mjs';
import { createLogger } from '../supervisor/log.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MOCK = join('tools', 'mock-backend.mjs');

function mockBackend(id, priority, scenario, overrides = {}) {
  const { exitDelayMs, rateLimitRepeat, ...rest } = overrides;
  const args = [MOCK, '--scenario', scenario];
  if (exitDelayMs) args.push('--exit-delay', String(exitDelayMs));
  if (rateLimitRepeat) args.push('--rate-limit-repeat', String(rateLimitRepeat));

  return {
    id,
    kind: 'cli',
    priority,
    spawn: { cmd: process.execPath, args, cwd: REPO_ROOT },
    safety: { args: ['--mock-safety', 'test'] },
    handoff: { via: 'arg' },
    probe: {
      type: 'stream-event',
      event: 'rate_limit_event',
      fields: {
        short: 'rate_limit_info.unifiedWindows.five_hour.utilization',
        long: 'rate_limit_info.unifiedWindows.seven_day.utilization',
        short_reset: 'rate_limit_info.unifiedWindows.five_hour.resetsAt',
        long_reset: 'rate_limit_info.unifiedWindows.seven_day.resetsAt',
      },
      threshold: { short: 0.9, long: 0.95 },
    },
    cooldown_guess_sec: 60,
    ...rest,
  };
}

function cfgWith(backends) {
  const cfg = {
    schema_version: SCHEMA_VERSION,
    grace_ms: { win32: 3000, default: 1000 },
    first_event_timeout_ms: 15000,
    drain_timeout_ms: 120000,
    backends,
    watchdog: { max_consecutive_denials: 3 },
  };
  validate(cfg);
  return cfg;
}

function waitFor(sup, target, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`${target} 에 못 닿았다. 지금 ${sup.status().state}`)),
      timeoutMs,
    );
    sup.onTransition(({ to }) => {
      if (to === target) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

function spySpawn(calls) {
  return (cmd, args, opts) => {
    calls.push({ cmd, args });
    return spawn(cmd, args, opts);
  };
}

const seq = (logger) =>
  logger.records().filter((r) => r.kind === 'transition').map((r) => `${r.from}→${r.to}`);
const triggers = (logger) =>
  logger.records().filter((r) => r.kind === 'transition').map((r) => r.trigger);

// ---- classify (순수) ----

const THRESHOLD = { short: 0.9, long: 0.95 };
const withProbe = { probe: { threshold: THRESHOLD } };
const noProbe = { probe: null };

test('임계값에 닿으면 threshold 를 발행한다', () => {
  assert.equal(classify({ kind: 'event' }, { short: 0.95, long: 0.4 }, 0, withProbe, 'running'), 'threshold');
});

test('미달이면 발행하지 않는다', () => {
  assert.equal(classify({ kind: 'event' }, { short: 0.3, long: 0.05 }, 0, withProbe, 'running'), null);
});

test('긴 창만 넘어도 발행한다', () => {
  assert.equal(classify({ kind: 'event' }, { short: 0.1, long: 0.96 }, 0, withProbe, 'running'), 'threshold');
});

test('이미 draining 이면 다시 발행하지 않는다 — 중복 전이가 된다', () => {
  const hot = { short: 0.99, long: 0.99 };
  for (const s of ['draining', 'switching', 'cooldown', 'evaluating', 'failed', 'idle']) {
    assert.equal(classify({ kind: 'event' }, hot, 0, withProbe, s), null, `${s} 에서 발행됐다`);
  }
});

test('probe 가 없는 백엔드는 임계값을 안 본다', () => {
  const hot = { short: 0.99, long: 0.99 };
  assert.equal(classify({ kind: 'event' }, hot, 0, noProbe, 'running'), null);
  assert.doesNotThrow(() => classify({ kind: 'event' }, null, 0, noProbe, 'running'));
});

test('reading 이 없는 줄은 판정 대상이 아니다', () => {
  assert.equal(classify({ kind: 'event' }, null, 0, withProbe, 'running'), null);
});

test('거절 한계가 임계값보다 먼저다', () => {
  const hot = { short: 0.99, long: 0.99 };
  assert.equal(
    classify({ kind: 'event' }, hot, 3, withProbe, 'running', { maxDenials: 3 }),
    'denial_limit',
  );
});

// ---- 실제 전환 ----

test('threshold 시나리오(0.95)면 자동으로 전환된다', async () => {
  const logger = createLogger({});
  const sup = createSupervisor(
    cfgWith([mockBackend('m1', 1, 'threshold'), mockBackend('m2', 2, 'normal')]),
    { logger },
  );

  sup.run('작업');
  await waitFor(sup, 'idle');
  await sup.settle();

  assert.deepEqual(seq(logger), [
    'idle→running',
    'running→draining',
    'draining→switching',
    'switching→running',
    'running→idle',
  ]);
  assert.equal(triggers(logger)[1], 'threshold', '수동이 아니라 자동으로 걸려야 한다');
});

test('normal 시나리오(0.3)에서는 전환이 안 일어난다', async () => {
  const logger = createLogger({});
  const sup = createSupervisor(
    cfgWith([mockBackend('m1', 1, 'normal'), mockBackend('m2', 2, 'normal')]),
    { logger },
  );

  sup.run('작업');
  await waitFor(sup, 'idle');
  await sup.settle();

  assert.deepEqual(seq(logger), ['idle→running', 'running→idle']);
  assert.deepEqual(sup.status().tried, ['m1'], '두 번째 백엔드를 건드렸다');
});

test('임계값을 넘긴 줄이 여러 개 와도 전이는 한 번뿐이다', async () => {
  const logger = createLogger({});
  const sup = createSupervisor(
    cfgWith([
      mockBackend('m1', 1, 'threshold', { rateLimitRepeat: 5 }),
      mockBackend('m2', 2, 'normal'),
    ]),
    { logger },
  );

  sup.run('작업');
  await waitFor(sup, 'idle');
  await sup.settle();

  const records = logger.records();
  assert.equal(
    records.filter((r) => r.kind === 'reading' && r.backend === 'm1').length,
    5,
    '사용률 줄이 5개가 아니다',
  );

  const fired = records.filter((r) => r.kind === 'transition' && r.trigger === 'threshold');
  assert.equal(fired.length, 1, `threshold 전이가 ${fired.length}번 일어났다`);

  assert.equal(
    records.filter((r) => r.action === 'make_handoff').length,
    1,
    '인계 문서가 여러 번 만들어졌다',
  );
});

test('인계 머리말에 어느 창이 얼마였는지가 들어간다', async () => {
  const calls = [];
  const sup = createSupervisor(
    cfgWith([mockBackend('m1', 1, 'threshold'), mockBackend('m2', 2, 'normal')]),
    { spawnImpl: spySpawn(calls) },
  );

  sup.run('작업');
  await waitFor(sup, 'idle');
  await sup.settle();

  assert.equal(calls.length, 2, '두 번째 spawn 이 없다');
  const prompt = calls[1].args.at(-1);
  assert.ok(prompt.includes('사용량 한도'), '사유가 안 적혔다');
  assert.ok(prompt.includes('short'), '어느 창인지 안 적혔다');
  assert.ok(prompt.includes('0.95'), `수치가 안 적혔다: ${prompt.slice(0, 200)}`);
});

test('사용률과 reset 시각이 로그에 남는다', async () => {
  const logger = createLogger({});
  const sup = createSupervisor(
    cfgWith([mockBackend('m1', 1, 'threshold'), mockBackend('m2', 2, 'normal')]),
    { logger },
  );

  sup.run('작업');
  await waitFor(sup, 'idle');
  await sup.settle();

  const reading = logger.records().find((r) => r.kind === 'reading');
  assert.equal(reading.short, 0.95);
  assert.ok(reading.short_reset > 0, 'reset 시각이 안 남았다');

  const rec = logger.records().find((r) => r.action === 'make_handoff');
  assert.equal(rec.detail.reason, 'threshold');
});

test('자동 전환은 정확한 reset 으로 cooldown 을 기록한다', async () => {
  const sup = createSupervisor(
    cfgWith([mockBackend('m1', 1, 'threshold'), mockBackend('m2', 2, 'normal')]),
  );

  sup.run('작업');
  await waitFor(sup, 'idle');
  await sup.settle();

  const m1 = sup.backends().find((b) => b.id === 'm1');
  assert.equal(m1.cooldownSource, 'exact', '추정값을 썼다');
  assert.ok(m1.cooldownUntil > Date.now(), 'cooldown 이 과거다');
});

test('수동 switch 는 자동 트리거와 같은 경로를 쓰되 사유만 다르다', async () => {
  const logger = createLogger({});
  const sup = createSupervisor(
    cfgWith([
      mockBackend('m1', 1, 'normal', { exitDelayMs: 1200 }),
      mockBackend('m2', 2, 'normal'),
    ]),
    { logger },
  );

  const running = waitFor(sup, 'running');
  sup.run('작업');
  await running;

  const back = waitFor(sup, 'running');
  sup.switch();
  await back;
  await sup.settle();

  assert.equal(triggers(logger)[1], 'threshold', '수동도 같은 트리거여야 한다');

  const rec = logger.records().find((r) => r.action === 'make_handoff');
  assert.equal(rec.detail.reason, 'manual', '수동인데 사유가 threshold 로 찍혔다');

  await sup.stop();
});

test('probe 가 없는 백엔드는 사용률 줄이 와도 전환되지 않는다', async () => {
  const logger = createLogger({});
  const sup = createSupervisor(
    cfgWith([
      mockBackend('m1', 1, 'threshold', { probe: null, cooldown_guess_sec: 60 }),
      mockBackend('m2', 2, 'normal'),
    ]),
    { logger },
  );

  sup.run('작업');
  await waitFor(sup, 'idle');
  await sup.settle();

  assert.deepEqual(seq(logger), ['idle→running', 'running→idle']);
  assert.equal(logger.records().filter((r) => r.kind === 'reading').length, 0);
});
