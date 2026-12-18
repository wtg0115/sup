// 8단계: notify.mjs — OSC 2(창 제목) + BEL.
//
// 실제 터미널이 없으므로 가짜 스트림으로 쓰인 문자열을 본다.
// 한글이 터미널에서 제대로 그려지는지는 KB B1.11 실측 기록에 기댄다. 여기서 보는 건
// 그 앞 단계 — 한글이 시퀀스 안에 손상 없이 실리는지다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import {
  sanitizeTitle,
  titleSequence,
  channelFor,
  formatWake,
  cooldownTitle,
  failedTitle,
  notify,
} from '../supervisor/notify.mjs';
import { createSupervisor } from '../supervisor/index.mjs';
import { validate, SCHEMA_VERSION } from '../supervisor/config.mjs';
import { createLogger } from '../supervisor/log.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MOCK = join('tools', 'mock-backend.mjs');

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);

function fakeStream(isTTY) {
  const chunks = [];
  return {
    isTTY,
    chunks,
    write(s) {
      chunks.push(s);
      return true;
    },
  };
}

// ---- 시퀀스 (순수) ----

test('시퀀스는 ESC ] 2 ; 제목 BEL BEL 이다', () => {
  assert.equal(titleSequence('abc'), `${ESC}]2;abc${BEL}${BEL}`);
});

test('한글이 UTF-8 바이트 그대로 시퀀스에 실린다', () => {
  const title = '[supervisor] 전부 소진 · 해제 ~14:30 (추정)';
  const bytes = Buffer.from(titleSequence(title), 'utf8');
  const expected = Buffer.concat([
    Buffer.from([0x1b, 0x5d, 0x32, 0x3b]), // ESC ] 2 ;
    Buffer.from(title, 'utf8'),
    Buffer.from([0x07, 0x07]),
  ]);
  assert.deepEqual(bytes, expected);
  assert.equal(bytes.toString('utf8').includes('전부 소진'), true);
});

test('제목 안의 제어 문자는 공백이 된다 — 시퀀스가 중간에 안 끝난다', () => {
  const seq = titleSequence(`a${BEL}b${ESC}]2;c`);
  assert.equal(seq, `${ESC}]2;a b ]2;c${BEL}${BEL}`);
  assert.equal(seq.split(BEL).length - 1, 2, 'BEL 은 끝의 두 개뿐이어야 한다');
  assert.equal(seq.split(ESC).length - 1, 1, 'ESC 는 맨 앞 하나뿐이어야 한다');
});

test('sanitizeTitle 은 한글과 기호를 안 건드리고 제어 문자만 바꾼다', () => {
  assert.equal(sanitizeTitle('모델 · ~09/12 14:30 (추정)'), '모델 · ~09/12 14:30 (추정)');
  assert.equal(sanitizeTitle(`줄${String.fromCharCode(10)}바꿈`), '줄 바꿈');
  assert.equal(sanitizeTitle(`c1${String.fromCharCode(0x9b)}x`), 'c1 x');
  assert.equal(sanitizeTitle(`del${String.fromCharCode(0x7f)}x`), 'del x');
});

// ---- TTY 판정 ----

test('TTY 가 아니면 아무것도 안 쓴다', () => {
  const s = fakeStream(false);
  const r = notify('제목', { stream: s });
  assert.deepEqual(s.chunks, []);
  assert.deepEqual(r, { channel: 'none', title: '제목' });
});

test('isTTY 가 없는 스트림도 TTY 가 아닌 것으로 본다', () => {
  assert.equal(channelFor({ write() {} }), 'none');
  assert.equal(channelFor({ isTTY: 1, write() {} }), 'none', 'true 가 아닌 값을 TTY 로 봤다');
});

test('TTY 면 시퀀스를 한 번에 쓴다', () => {
  const s = fakeStream(true);
  const r = notify('전부 소진', { stream: s });
  assert.deepEqual(s.chunks, [titleSequence('전부 소진')]);
  assert.equal(r.channel, 'title');
});

// ---- 깨어날 시각 (순수) ----
// 로컬 시각 기준이라 기대값도 로컬 성분으로 만든다. 시간대가 달라도 안 흔들린다.

const AT = new Date(2026, 8, 11, 14, 30).getTime();
const SAME_DAY = new Date(2026, 8, 11, 9, 0).getTime();
const DAY_BEFORE = new Date(2026, 8, 10, 23, 0).getTime();

test('정확한 시각은 표시 없이 쓴다', () => {
  assert.equal(formatWake(AT, 'exact', SAME_DAY), '14:30');
});

test('추정값이면 ~ 와 (추정) 이 붙는다', () => {
  assert.equal(formatWake(AT, 'guess', SAME_DAY), '~14:30 (추정)');
});

test('source 를 모르면 추정으로 본다 — exact 로 확인된 것만 표시를 뗀다', () => {
  assert.equal(formatWake(AT, null, SAME_DAY), '~14:30 (추정)');
  assert.equal(formatWake(AT, undefined, SAME_DAY), '~14:30 (추정)');
});

test('오늘이 아니면 날짜를 붙인다', () => {
  assert.equal(formatWake(AT, 'exact', DAY_BEFORE), '09/11 14:30');
  assert.equal(formatWake(AT, 'guess', DAY_BEFORE), '~09/11 14:30 (추정)');
});

test('시와 분은 두 자리로 쓴다', () => {
  assert.equal(formatWake(new Date(2026, 8, 11, 7, 5).getTime(), 'exact', SAME_DAY), '07:05');
});

test('cooldown 제목에 깨어날 시각이 들어간다', () => {
  assert.equal(cooldownTitle({ at: AT, source: 'guess' }, SAME_DAY), '[supervisor] 전부 소진 · 해제 ~14:30 (추정)');
  assert.equal(cooldownTitle({ at: AT, source: 'exact' }, SAME_DAY), '[supervisor] 전부 소진 · 해제 14:30');
  assert.equal(cooldownTitle(null, SAME_DAY), '[supervisor] 전부 소진 · 해제 시각 모름');
});

test('failed 제목은 개입 요청이다', () => {
  assert.match(failedTitle(), /복구 불가/);
});

// ---- index 결선 ----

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

function mockBackend(id, priority, scenario, overrides = {}) {
  const { exitDelayMs, ...rest } = overrides;
  const args = [MOCK, '--scenario', scenario];
  if (exitDelayMs) args.push('--exit-delay', String(exitDelayMs));
  return {
    id,
    kind: 'cli',
    priority,
    spawn: { cmd: process.execPath, args, cwd: REPO_ROOT },
    safety: { args: ['--mock-safety', 'test'] },
    handoff: { via: 'arg' },
    probe: PROBE,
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

async function runToCooldownByManualSwitch(notifyStream) {
  const logger = createLogger({});
  const cfg = cfgWith([mockBackend('only', 1, 'normal', { exitDelayMs: 1200 })]);
  const sup = createSupervisor(cfg, { logger, notifyStream });

  const running = waitFor(sup, 'running');
  sup.run('작업');
  await running;

  const cooldown = waitFor(sup, 'cooldown');
  sup.switch();
  await cooldown;
  await sup.settle();
  await sup.stop();
  return logger;
}

test('cooldown 알림: TTY 면 창 제목에 추정 시각이 들어가고 로그에도 남는다', async () => {
  const tty = fakeStream(true);
  const logger = await runToCooldownByManualSwitch(tty);

  assert.equal(tty.chunks.length, 1);
  const seq = tty.chunks[0];
  assert.ok(seq.startsWith(`${ESC}]2;[supervisor] 전부 소진 · 해제 ~`), seq);
  assert.ok(seq.endsWith(`(추정)${BEL}${BEL}`), seq);

  const rec = logger.records().find((r) => r.action === 'notify_cooldown');
  assert.equal(rec.cooldown_source, 'guess');
  assert.equal(rec.detail.channel, 'title');
  assert.ok(rec.detail.title.includes('(추정)'));
});

test('cooldown 알림: TTY 가 아니면 이스케이프 없이 로그에만 남는다', async () => {
  const pipe = fakeStream(false);
  const logger = await runToCooldownByManualSwitch(pipe);

  assert.deepEqual(pipe.chunks, []);
  const rec = logger.records().find((r) => r.action === 'notify_cooldown');
  assert.equal(rec.detail.channel, 'none');
  assert.ok(rec.detail.title.includes('(추정)'), '로그에 제목이 없으면 알림이 어디에도 안 남는다');
  assert.equal(rec.detail.title.includes(ESC), false);
});

test('cooldown 알림: 정확한 reset 이면 (추정) 이 안 붙는다', async () => {
  const tty = fakeStream(true);
  const logger = createLogger({});
  const sup = createSupervisor(cfgWith([mockBackend('only', 1, 'threshold')]), { logger, notifyStream: tty });

  const cooldown = waitFor(sup, 'cooldown');
  sup.run('작업');
  await cooldown;
  await sup.settle();
  await sup.stop();

  const rec = logger.records().find((r) => r.action === 'notify_cooldown');
  assert.equal(rec.cooldown_source, 'exact');
  assert.equal(tty.chunks.length, 1);
  assert.equal(tty.chunks[0].includes('(추정)'), false, tty.chunks[0]);
  assert.equal(tty.chunks[0].includes('~'), false, tty.chunks[0]);
});

test('failed 알림: 복구 불가를 창 제목에 쓴다', async () => {
  const tty = fakeStream(true);
  const logger = createLogger({});
  const sup = createSupervisor(cfgWith([mockBackend('only', 1, 'crash')]), { logger, notifyStream: tty });

  const failed = waitFor(sup, 'failed');
  sup.run('작업');
  await failed;
  await sup.settle();
  await sup.stop();

  assert.deepEqual(tty.chunks, [titleSequence(failedTitle())]);
  const rec = logger.records().find((r) => r.action === 'notify_failed');
  assert.equal(rec.detail.channel, 'title');
  assert.equal(rec.detail.title, failedTitle());
});
