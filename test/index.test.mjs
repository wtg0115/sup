// index.mjs 테스트 — mock 두 개를 후보로 걸고 switch 한 번으로
// 첫 번째 → 두 번째 전환이 실제로 일어나는지 본다.
// 실제 백엔드 바이너리는 띄우지 않는다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

import {
  createSupervisor,
  classify,
  candidateOrder,
  nextBackend,
  earliestReset,
  statusFromLog,
  parseRunArgs,
  exitCodeFor,
  EXIT,
} from '../supervisor/index.mjs';
import { validate, SCHEMA_VERSION } from '../supervisor/config.mjs';
import { createLogger } from '../supervisor/log.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MOCK = join('tools', 'mock-backend.mjs');

function mockBackend(id, priority, scenario, overrides = {}) {
  // exitDelayMs 를 주면 시나리오를 다 뱉고도 그만큼 살아 있는다.
  // draining 을 검증하려면 자식이 정상적으로(exit 0) 끝나야 한다 —
  // 죽이면 exit code 가 0 이 아니라서 turn_done 이 아니라 exit_fail 이 된다.
  const { exitDelayMs, ...rest } = overrides;
  const args = [MOCK, '--scenario', scenario];
  if (exitDelayMs) args.push('--exit-delay', String(exitDelayMs));

  return {
    id,
    kind: 'cli',
    priority,
    spawn: {
      cmd: process.execPath,
      args,
      cwd: REPO_ROOT,
    },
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
  validate(cfg); // 테스트 픽스처도 실제 스키마를 지킨다
  return cfg;
}

// 상태가 target 에 닿을 때까지 기다린다.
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

// ---- classify (순수) ----

test('classify: exit code 0 은 상태에 따라 갈린다', () => {
  assert.equal(classify({ kind: 'exit', code: 0 }, null, 0, {}, 'running'), 'exit_ok');
  assert.equal(classify({ kind: 'exit', code: 0 }, null, 0, {}, 'draining'), 'turn_done');
});

test('classify: exit code 가 0 이 아니면 상태와 무관하게 exit_fail', () => {
  for (const s of ['running', 'draining', 'switching']) {
    assert.equal(classify({ kind: 'exit', code: 1 }, null, 0, {}, s), 'exit_fail');
  }
});

test('classify: spawn 오류는 exit_fail 이다', () => {
  assert.equal(classify({ kind: 'error' }, null, 0, {}, 'switching'), 'exit_fail');
});

test('classify: 거절이 한계에 닿으면 denial_limit', () => {
  const opts = { maxDenials: 3 };
  assert.equal(classify({ kind: 'event' }, null, 2, {}, 'running', opts), null);
  assert.equal(classify({ kind: 'event' }, null, 3, {}, 'running', opts), 'denial_limit');
});

test('classify: running 이 아니면 거절을 세지 않는다', () => {
  assert.equal(classify({ kind: 'event' }, null, 9, {}, 'draining', { maxDenials: 3 }), null);
});

// 임계값 자동 트리거는 7단계에 붙었다. 이 테스트는 backend 에 probe 가 없어서 null 이 나오는
// 경우만 본다 — auto-trigger.test 의 "probe 가 없는 백엔드는 임계값을 안 본다" 와 같은 내용이다.
// 발행하는 쪽은 auto-trigger.test 가 본다.
test('classify: probe 가 없는 백엔드는 사용률이 높아도 threshold 를 안 낸다', () => {
  const hot = { short: 0.99, long: 0.99 };
  assert.equal(classify({ kind: 'event' }, hot, 0, {}, 'running'), null);
});

test('classify 는 순수하다 — 인자를 안 건드린다', () => {
  const evt = { kind: 'exit', code: 0 };
  const before = JSON.stringify(evt);
  classify(evt, null, 0, {}, 'running');
  assert.equal(JSON.stringify(evt), before);
});

// ---- nextBackend / earliestReset (순수) ----

test('nextBackend: priority 순으로 고른다', () => {
  const bs = [
    { id: 'b', priority: 2 },
    { id: 'a', priority: 1 },
  ];
  assert.equal(nextBackend(bs, 0).id, 'a');
});

test('nextBackend: priority 가 null 이면 후보가 아니다 — 로컬 폴백은 없다', () => {
  const bs = [{ id: 'local', priority: null }];
  assert.equal(nextBackend(bs, 0), null);
});

test('nextBackend: 이미 시도한 것과 cooldown 중인 것을 건너뛴다', () => {
  const bs = [
    { id: 'a', priority: 1 },
    { id: 'b', priority: 2, cooldownUntil: 5000 },
    { id: 'c', priority: 3 },
  ];
  assert.equal(nextBackend(bs, 1000, ['a']).id, 'c', 'cooldown 중인 b 를 골랐다');
  assert.equal(nextBackend(bs, 9000, ['a']).id, 'b', 'cooldown 이 풀렸는데 안 골랐다');
  assert.equal(nextBackend(bs, 1000, ['a', 'c']), null);
});

test('earliestReset: 가장 이른 것을 고르고 추정 여부를 표시한다', () => {
  const bs = [
    { id: 'a', priority: 1, cooldownUntil: 9000, cooldownSource: 'exact' },
    { id: 'b', priority: 2, cooldownUntil: 5000, cooldownSource: 'guess' },
  ];
  const r = earliestReset(bs, 1000);
  assert.equal(r.backend, 'b');
  assert.equal(r.source, 'guess');
  assert.equal(r.inMs, 4000);
});

test('earliestReset: cooldown 이 없으면 null', () => {
  assert.equal(earliestReset([{ id: 'a', priority: 1 }], 0), null);
});

// ---- 프리셋 체인이 priority 를 덮어쓴다 (순수) ----

test('candidateOrder: 체인이 없으면 priority 순이다', () => {
  const bs = [
    { id: 'b', priority: 2 },
    { id: 'a', priority: 1 },
    { id: 'local', priority: null },
  ];
  assert.deepEqual(
    candidateOrder(bs).map((b) => b.id),
    ['a', 'b'],
  );
});

test('candidateOrder: 체인 순서가 priority 를 덮어쓴다', () => {
  const bs = [
    { id: 'a', priority: 1 },
    { id: 'b', priority: 2 },
  ];
  assert.deepEqual(
    candidateOrder(bs, ['b', 'a']).map((b) => b.id),
    ['b', 'a'],
  );
});

test('candidateOrder: 체인에 없는 백엔드는 이번 run 의 후보가 아니다', () => {
  const bs = [
    { id: 'a', priority: 1 },
    { id: 'b', priority: 2 },
    { id: 'c', priority: 3 },
  ];
  assert.deepEqual(
    candidateOrder(bs, ['c', 'a']).map((b) => b.id),
    ['c', 'a'],
  );
});

test('candidateOrder: priority 가 null 이어도 체인에 있으면 후보다', () => {
  const bs = [
    { id: 'a', priority: 1 },
    { id: 'local', priority: null },
  ];
  assert.deepEqual(
    candidateOrder(bs, ['local', 'a']).map((b) => b.id),
    ['local', 'a'],
  );
  // 체인이 없으면 여전히 후보가 아니다 — 자동 전환의 로컬 폴백은 없다(KB C2).
  assert.deepEqual(
    candidateOrder(bs).map((b) => b.id),
    ['a'],
  );
});

test('nextBackend: 체인 순서대로 고른다', () => {
  const bs = [
    { id: 'a', priority: 1 },
    { id: 'b', priority: 2 },
  ];
  assert.equal(nextBackend(bs, 0, [], ['b', 'a']).id, 'b');
  assert.equal(nextBackend(bs, 0, ['b'], ['b', 'a']).id, 'a');
  assert.equal(nextBackend(bs, 0, ['b', 'a'], ['b', 'a']), null);
});

test('nextBackend: 체인 안에서도 cooldown 중인 것은 건너뛴다', () => {
  const bs = [
    { id: 'a', priority: 1 },
    { id: 'b', priority: 2, cooldownUntil: 5000 },
  ];
  assert.equal(nextBackend(bs, 1000, [], ['b', 'a']).id, 'a');
  assert.equal(nextBackend(bs, 9000, [], ['b', 'a']).id, 'b');
});

test('nextBackend: 체인이 없으면 기존 동작 그대로다', () => {
  const bs = [
    { id: 'b', priority: 2 },
    { id: 'a', priority: 1 },
    { id: 'local', priority: null },
  ];
  assert.equal(nextBackend(bs, 0).id, 'a');
  assert.equal(nextBackend(bs, 0, [], null).id, 'a');
});

test('earliestReset: 후보 집합이 nextBackend 와 같다 — 체인 덕에 후보가 된 것도 본다', () => {
  const bs = [
    { id: 'a', priority: 1 },
    { id: 'local', priority: null, cooldownUntil: 5000, cooldownSource: 'guess' },
  ];
  // 체인이 없으면 priority: null 은 후보가 아니라 깨울 시각도 없다.
  assert.equal(earliestReset(bs, 1000), null);
  assert.equal(earliestReset(bs, 1000, ['local', 'a']).backend, 'local');
});

// ---- 프리셋이 실제 전환 순서를 정한다 ----

test('프리셋 체인이 priority 를 덮어써 두 번째 백엔드부터 시작한다', async () => {
  const logger = createLogger({});
  const cfg = cfgWith([
    mockBackend('m1', 1, 'normal', { exitDelayMs: 1500 }),
    mockBackend('m2', 2, 'normal', { exitDelayMs: 1500 }),
  ]);
  // priority 로는 m1 이 먼저다. 체인이 뒤집는다.
  const preset = { id: 'reversed', name: '거꾸로', chain: ['m2', 'm1'] };
  const sup = createSupervisor(cfg, { logger, preset });

  const running = waitFor(sup, 'running');
  sup.run('작업');
  await running;
  assert.equal(sup.status().backend, 'm2', '체인의 첫 항목으로 안 떴다');
  assert.equal(sup.status().preset, 'reversed');

  const backToRunning = waitFor(sup, 'running');
  assert.equal(sup.switch(), true);
  await backToRunning;
  assert.equal(sup.status().backend, 'm1');

  await sup.stop();
});

test('체인에 없는 백엔드는 후보가 아니라 cooldown 으로 간다', async () => {
  const logger = createLogger({});
  const cfg = cfgWith([
    mockBackend('m1', 1, 'normal', { exitDelayMs: 1500 }),
    mockBackend('m2', 2, 'normal'),
  ]);
  // m2 가 체인에 없다. m1 을 넘기면 갈 곳이 없어야 한다.
  const sup = createSupervisor(cfg, { logger, preset: { id: 'only-one', name: '하나만', chain: ['m1'] } });

  const running = waitFor(sup, 'running');
  sup.run('작업');
  await running;

  const cooldown = waitFor(sup, 'cooldown');
  assert.equal(sup.switch(), true);
  await cooldown;
  await sup.settle();

  const picked = logger
    .records()
    .filter((r) => r.kind === 'action' && r.action === 'spawn_next')
    .map((r) => r.backend);
  assert.deepEqual(picked, ['m1', null], 'm2 를 골랐다 — 체인 밖인데 후보가 됐다');

  await sup.stop();
});

test('priority: null 인 백엔드도 체인에 명시되면 뜬다', async () => {
  const logger = createLogger({});
  const cfg = cfgWith([
    mockBackend('m1', 1, 'normal', { exitDelayMs: 1500 }),
    mockBackend('probe-off', null, 'normal', { exitDelayMs: 1500 }),
  ]);
  const sup = createSupervisor(cfg, {
    logger,
    preset: { id: 'test-backend', name: '테스트용', chain: ['probe-off', 'm1'] },
  });

  const running = waitFor(sup, 'running');
  sup.run('작업');
  await running;
  assert.equal(sup.status().backend, 'probe-off');

  await sup.stop();
});

test('어느 프리셋으로 이 순서가 나왔는지 spawn_next 기록에 남는다', async () => {
  const logger = createLogger({});
  const cfg = cfgWith([mockBackend('m1', 1, 'normal')]);
  const preset = { id: 'quick', name: '빠른 확인', chain: ['m1'] };
  const sup = createSupervisor(cfg, { logger, preset });

  const idle = waitFor(sup, 'idle');
  sup.run('작업');
  await idle;
  await sup.settle();

  const spawn = logger.records().find((r) => r.kind === 'action' && r.action === 'spawn_next');
  assert.equal(spawn.detail.preset, 'quick');
  assert.deepEqual(spawn.detail.chain, ['m1']);

  await sup.stop();
});

test('프리셋이 없으면 기록의 preset 이 null 이고 priority 순으로 돈다', async () => {
  const logger = createLogger({});
  const cfg = cfgWith([mockBackend('m2', 2, 'normal'), mockBackend('m1', 1, 'normal')]);
  const sup = createSupervisor(cfg, { logger });

  const idle = waitFor(sup, 'idle');
  sup.run('작업');
  await idle;
  await sup.settle();

  const spawn = logger.records().find((r) => r.kind === 'action' && r.action === 'spawn_next');
  assert.equal(spawn.backend, 'm1', 'priority 순이 아니다');
  assert.equal(spawn.detail.preset, null);
  assert.equal('chain' in spawn.detail, false);
  assert.equal(sup.status().preset, null);

  await sup.stop();
});

// ---- parseRunArgs (순수) ----

test('parseRunArgs: --preset 을 떼고 나머지를 프롬프트로 이어붙인다', () => {
  assert.deepEqual(parseRunArgs(['--preset', 'quick', '작업', '내용']), {
    presetId: 'quick',
    raw: false,
    allowNoGit: false, allowPids: [], prompt: '작업 내용',
  });
  assert.deepEqual(parseRunArgs(['--preset=quick', '작업 내용']), {
    presetId: 'quick',
    raw: false,
    allowNoGit: false, allowPids: [], prompt: '작업 내용',
  });
});

test('parseRunArgs: --preset 이 없으면 presetId 가 null 이다', () => {
  assert.deepEqual(parseRunArgs(['작업 내용']), { presetId: null, raw: false, allowNoGit: false, allowPids: [], prompt: '작업 내용' });
});

test('parseRunArgs: 프롬프트 뒤에 붙여도 된다', () => {
  assert.deepEqual(parseRunArgs(['작업 내용', '--preset', 'quick']), {
    presetId: 'quick',
    raw: false,
    allowNoGit: false, allowPids: [], prompt: '작업 내용',
  });
});

test('parseRunArgs: 값이 빠진 --preset 은 던진다 — 프롬프트 첫 단어를 집어먹는다', () => {
  assert.throws(() => parseRunArgs(['--preset']), /--preset/);
  assert.throws(() => parseRunArgs(['--preset=']), /--preset/);
  assert.throws(() => parseRunArgs(['--preset', '--other', '작업']), /--preset/);
});

test('parseRunArgs: --raw 는 어디에 붙어도 떼고, 프롬프트에 안 섞인다', () => {
  assert.deepEqual(parseRunArgs(['--raw', '작업', '내용']), { presetId: null, raw: true, allowNoGit: false, allowPids: [], prompt: '작업 내용' });
  assert.deepEqual(parseRunArgs(['작업', '--preset', 'q', '--raw']), { presetId: 'q', raw: true, allowNoGit: false, allowPids: [], prompt: '작업' });
});

// ---- action 매핑 ----

// execute 는 createSupervisor 안에 닫혀 있어 표에 없는 action 을 밖에서 넣을 길이 없고,
// machine 도 선언 밖의 action 을 못 낸다(machine.test 가 목록 정합성을 본다).
// 그래서 둘의 어긋남은 소스 대조로 잡는다.
// 참고: 실행 중 default 에 닿으면 던지지만 enqueue 가 받아 stderr 한 줄로 남기고
// 큐는 계속 돈다. 프로세스를 죽이지는 않는다.
test('machine 의 action 이 execute 에 전부 case 로 있고 default 는 던진다 (소스 대조)', async () => {
  const { readFileSync } = await import('node:fs');
  const { ACTIONS } = await import('../supervisor/machine.mjs');
  const src = readFileSync(join(REPO_ROOT, 'supervisor', 'index.mjs'), 'utf8');

  const start = src.indexOf('function execute(action) {');
  const end = src.indexOf('default:', start);
  assert.ok(start >= 0 && end > start, 'execute 의 switch 를 못 찾았다');

  const cases = [...src.slice(start, end).matchAll(/case '([a-z_]+)':/g)].map((m) => m[1]);
  assert.deepEqual([...cases].sort(), [...ACTIONS].sort(), 'machine 과 execute 의 action 목록이 어긋난다');
  assert.match(src.slice(end, src.indexOf('\n    }', end)), /throw new Error/, 'default 가 던지지 않는다');
});

test('idle 이 아니면 run 을 못 부른다', async () => {
  const sup = createSupervisor(cfgWith([mockBackend('m1', 1, 'hang')]));
  sup.run('첫 작업');
  assert.throws(() => sup.run('두 번째'), /idle 이 아니라/);
  await sup.stop();
});

test('running 이 아니면 switch 는 아무것도 안 한다', () => {
  const sup = createSupervisor(cfgWith([mockBackend('m1', 1, 'normal')]));
  assert.equal(sup.status().state, 'idle');
  assert.equal(sup.switch(), false);
  assert.equal(sup.status().state, 'idle');
});

// ---- 전환 시퀀스 ----

test('switch 한 번으로 첫 번째 → 두 번째 백엔드로 전환된다', async () => {
  const logger = createLogger({});
  const cfg = cfgWith([
    // switch 를 칠 틈이 있게 살아 있다가 정상 종료한다
    mockBackend('m1', 1, 'normal', { exitDelayMs: 1500 }),
    mockBackend('m2', 2, 'normal'),
  ]);
  const sup = createSupervisor(cfg, { logger });

  const running = waitFor(sup, 'running');
  sup.run('첫 작업');
  await running;

  assert.equal(sup.status().backend, 'm1');

  // switch → draining. 다음 호출을 안 할 뿐이고 자식은 알아서 끝난다.
  const backToRunning = waitFor(sup, 'running');
  assert.equal(sup.switch(), true);
  assert.equal(sup.status().state, 'draining');

  await backToRunning;

  assert.equal(sup.status().backend, 'm2', '두 번째 백엔드로 안 넘어갔다');

  // 상태 로그가 순서대로 찍혀야 한다.
  const states = logger
    .records()
    .filter((r) => r.kind === 'transition')
    .map((r) => `${r.from}→${r.to}`);
  assert.deepEqual(states.slice(0, 4), [
    'idle→running',
    'running→draining',
    'draining→switching',
    'switching→running',
  ]);

  await sup.stop();
});

test('전환 시 make_handoff 와 spawn_next 가 이 순서로 실행된다', async () => {
  const logger = createLogger({});
  const cfg = cfgWith([
    mockBackend('m1', 1, 'normal', { exitDelayMs: 1500 }),
    mockBackend('m2', 2, 'normal'),
  ]);
  const sup = createSupervisor(cfg, { logger });

  await (async () => {
    const p = waitFor(sup, 'running');
    sup.run('작업');
    await p;
  })();

  const back = waitFor(sup, 'running');
  sup.switch();
  await back;

  const actions = logger
    .records()
    .filter((r) => r.kind === 'action')
    .map((r) => r.action);

  const handoffAt = actions.indexOf('make_handoff');
  assert.ok(handoffAt >= 0, 'make_handoff 가 없다');
  assert.equal(actions[handoffAt + 1], 'spawn_next');

  await sup.stop();
});

test('후보가 하나뿐이면 전환에서 cooldown 으로 떨어진다', async () => {
  const logger = createLogger({});
  const cfg = cfgWith([mockBackend('only', 1, 'normal', { exitDelayMs: 1500 })]);
  const sup = createSupervisor(cfg, { logger });

  const running = waitFor(sup, 'running');
  sup.run('작업');
  await running;

  const cooldown = waitFor(sup, 'cooldown');
  sup.switch();
  await cooldown;
  await sup.settle(); // 상태 도달과 action 완료는 별개다

  const states = logger
    .records()
    .filter((r) => r.kind === 'transition')
    .map((r) => r.to);
  assert.deepEqual(states, ['running', 'draining', 'switching', 'cooldown']);

  const actions = logger.records().filter((r) => r.kind === 'action').map((r) => r.action);
  assert.ok(actions.includes('notify_cooldown'));
  assert.ok(actions.includes('sleep_until_reset'));

  await sup.stop();
});

test('턴이 정상 종료하면 idle 로 돌아간다', async () => {
  const cfg = cfgWith([mockBackend('m1', 1, 'normal')]);
  const sup = createSupervisor(cfg);

  const idle = waitFor(sup, 'idle');
  sup.run('작업');
  await idle;

  assert.equal(sup.status().state, 'idle');
});

test('자식이 비정상 종료하면 evaluating 을 거쳐 다음 후보를 시도한다', async () => {
  const logger = createLogger({});
  const cfg = cfgWith([mockBackend('m1', 1, 'crash'), mockBackend('m2', 2, 'normal')]);
  const sup = createSupervisor(cfg, { logger });

  const idle = waitFor(sup, 'idle');
  sup.run('작업');
  await idle;

  const states = logger
    .records()
    .filter((r) => r.kind === 'transition')
    .map((r) => r.to);

  assert.ok(states.includes('evaluating'), `evaluating 을 안 거쳤다: ${states.join(',')}`);
  assert.equal(sup.status().state, 'idle');
});

test('사용률이 잡히면 reading 로그가 남는다', async () => {
  const logger = createLogger({});
  const cfg = cfgWith([mockBackend('m1', 1, 'threshold')]);
  const sup = createSupervisor(cfg, { logger });

  // 0.95 는 임계값을 넘으므로 자동 전환이 걸리고, 후보가 하나뿐이라 cooldown 으로 간다.
  const done = waitFor(sup, 'cooldown');
  sup.run('작업');
  await done;
  await sup.settle();

  const readings = logger.records().filter((r) => r.kind === 'reading');
  assert.equal(readings.length, 1);
  assert.equal(readings[0].short, 0.95);
  assert.equal(readings[0].backend, 'm1');

  await sup.stop();
});

// 임계값 자동 전환은 test/auto-trigger.test.mjs 가 덮는다.

test('연속 거절이 한계에 닿으면 자식을 끊고 전환한다', async () => {
  const logger = createLogger({});
  const cfg = cfgWith([mockBackend('m1', 1, 'denials'), mockBackend('m2', 2, 'normal')]);
  const sup = createSupervisor(cfg, { logger });

  const back = waitFor(sup, 'running');
  sup.run('작업');
  await back;

  // 첫 running 인지 전환 후 running 인지 구분한다.
  await waitFor(sup, 'idle');

  const transitions = logger.records().filter((r) => r.kind === 'transition');
  const byTrigger = transitions.map((r) => r.trigger);
  assert.ok(byTrigger.includes('denial_limit'), `denial_limit 이 안 났다: ${byTrigger.join(',')}`);

  const stops = logger.records().filter((r) => r.kind === 'action' && r.action === 'stop_child');
  assert.equal(stops.length, 1);
  // 유예값이 추측이라는 표시가 남아야 한다.
  assert.equal(stops[0].cooldown_source, 'guess');
  assert.equal(typeof stops[0].detail.grace_ms, 'number');
  assert.equal(stops[0].detail.estimated, true);

  await sup.stop();
});

test('spawn 실패(ENOENT)는 evaluating 으로 간다', async () => {
  const logger = createLogger({});
  const cfg = cfgWith([
    mockBackend('bad', 1, 'normal', {
      spawn: { cmd: 'sup-없는-실행파일', args: [], cwd: REPO_ROOT },
    }),
    mockBackend('m2', 2, 'normal'),
  ]);
  const sup = createSupervisor(cfg, { logger });

  const idle = waitFor(sup, 'idle');
  sup.run('작업');
  await idle;

  const states = logger.records().filter((r) => r.kind === 'transition').map((r) => r.to);
  assert.ok(states.includes('evaluating'), `evaluating 을 안 거쳤다: ${states.join(',')}`);
  assert.equal(sup.status().state, 'idle', '두 번째 백엔드로 복구했어야 한다');
});

// 프로세스를 안 띄우는 가짜 자식. runner 가 쓰는 만큼만 흉내 낸다.
//
// 타이밍을 쥐어야 하는 테스트 전용이다. 진짜 mock 을 띄우면 그 기동 시간이 대기
// 상한과 경쟁한다 — 이 기계에서 node 기동은 170~580ms 로 흔들리고 상한은 300ms 다.
// mock 에 "즉시 뱉는" 시나리오를 더해도 소용없다. 늦는 건 스크립트 첫 줄이 돌기 전,
// node 자체가 뜨는 시간이다. 상한을 올려도 여유만 늘 뿐 경쟁은 그대로 남는다.
// 그래서 여기서는 프로세스를 빼고 index 로직만 본다. 실제 spawn 은 다른 테스트가 덮는다.
//
// 시나리오:
//   normal   init → result, exit 0
//   denials  init → 거절 5회, exit 1. watchdog 이 끊은 자식이 죽은 모습이다.
//            stdout 이 다 읽히자마자 닫혀서, 인계를 만드는 동안 exit 가 먼저 도착한다
//   hang     아무것도 안 뱉고 안 끝난다
//
// timeline 에 spawn 과 close 순서를 남긴다. 순서 전제를 테스트가 직접 확인하게.
//
// pid 를 주지 않는다. stop() 은 pid 없는 자식에 killTree 를 안 부른다 —
// 지어낸 pid 를 주면 그 번호의 엉뚱한 프로세스를 끊는다.
async function fakeSpawn(calls, timeline = []) {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');

  const line = (obj) => `${JSON.stringify({ session_id: 'fake-session', ...obj })}\n`;
  const init = line({ type: 'system', subtype: 'init' });
  const SCRIPTS = {
    normal: { out: init + line({ type: 'result', subtype: 'success' }), code: 0 },
    denials: {
      out:
        init +
        [1, 2, 3, 4, 5]
          .map((i) => line({ type: 'system', subtype: 'permission_denied', tool_use_id: `tool_${i}` }))
          .join(''),
      code: 1,
    },
  };

  return (cmd, args) => {
    const scenario = args[args.indexOf('--scenario') + 1];
    calls.push(scenario);
    timeline.push(`spawn:${scenario}`);

    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    // 끊으면 끝난다. pid 가 없어 runner 는 신호 대신 이걸 부르고 끝나길 기다린다
    let closed = false;
    const close = (code, signal) => {
      if (closed) return;
      closed = true;
      timeline.push(`close:${scenario}`);
      child.emit('close', code, signal);
    };
    child.kill = () => setImmediate(() => close(null, 'SIGTERM'));

    const script = SCRIPTS[scenario];
    if (script) {
      // 진짜 자식처럼 stdout 이 다 읽힌 뒤에 close 가 온다.
      child.stdout.once('end', () => setImmediate(() => close(script.code, null)));
      setImmediate(() => {
        child.stdout.end(script.out);
        child.stderr.end();
      });
    }
    // hang 은 아무것도 안 뱉고 안 끝난다.
    return child;
  };
}

// ---- 끊거나 버린 자식의 뒤늦은 exit ----
//
// 자식을 끊는 자리에서 state.run 을 먼저 비우지 않으면, 그 자식의 exit 가 다음 자식을
// 띄우기 전에 도착했을 때 "지금 자식"의 exit 로 읽힌다. first-event 타임아웃과
// drain 상한은 이미 state.run = null 을 먼저 한다.

test('watchdog 이 끊은 자식의 exit 가 인계 중에 먼저 와도 전환은 한 번이다', async (t) => {
  const { mkdirSync } = await import('node:fs');
  const { projectSlug } = await import('../supervisor/platform.mjs');

  // make_handoff 가 실제 기록 경로를 타게 한다. transcript_rel 에 절대경로를 주면
  // 홈 기준 해석 결과가 그 경로 그대로다. extract 가 자식 프로세스로 도는 수백 ms 동안
  // 끊긴 자식의 exit 가 먼저 도착한다.
  const root = mkdtempSync(join(tmpdir(), 'sup-late-exit-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const sessionDir = join(root, projectSlug(REPO_ROOT));
  mkdirSync(sessionDir);
  writeFileSync(
    join(sessionDir, 'fake-session.jsonl'),
    JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { content: '인계 대상 대화' } }) +
      '\n',
    'utf8',
  );

  const logger = createLogger({});
  const calls = [];
  const timeline = [];
  const cfg = cfgWith([
    mockBackend('m1', 1, 'denials', { handoff: { via: 'arg', transcript_rel: root } }),
    mockBackend('m2', 2, 'normal'),
    mockBackend('m3', 3, 'normal'),
  ]);
  const sup = createSupervisor(cfg, { logger, spawnImpl: await fakeSpawn(calls, timeline) });

  const idle = waitFor(sup, 'idle');
  sup.run('작업');
  await idle;
  await sup.settle();

  // 전제 1: 인계가 실제 기록 경로를 탔다 — extract 가 즉시 실패하지 않았다
  const made = logger.records().find((r) => r.action === 'make_handoff');
  assert.equal(made.detail.extract_ok, true, JSON.stringify(made.detail));
  // 전제 2: 끊긴 자식의 exit 가 다음 spawn 보다 먼저 왔다
  assert.ok(
    timeline.indexOf('close:denials') < timeline.indexOf('spawn:normal'),
    `순서 전제가 안 섰다: ${timeline.join(' → ')}`,
  );

  const states = logger.records().filter((r) => r.kind === 'transition').map((r) => `${r.from}→${r.to}`);
  assert.deepEqual(
    states,
    ['idle→running', 'running→switching', 'switching→running', 'running→idle'],
    '끊긴 자식의 exit 가 두 번째 전이를 일으켰다',
  );
  assert.deepEqual(calls, ['denials', 'normal'], '후보를 하나 더 띄웠다');
  assert.equal(sup.status().backend, 'm2');

  await sup.stop();
});

test('stop() 이 끊은 자식의 exit 가 돌아와도 다음 후보를 띄우지 않는다', async () => {
  const logger = createLogger({});
  const children = [];
  const realSpawn = (await import('node:child_process')).spawn;
  const spy = (cmd, args, opts) => {
    const child = realSpawn(cmd, args, opts);
    // runner 보다 먼저 붙인다. 닫힌 걸 테스트가 놓치지 않게.
    child.closed = new Promise((r) => child.once('close', r));
    children.push(child);
    return child;
  };

  const cfg = cfgWith([mockBackend('m1', 1, 'hang'), mockBackend('m2', 2, 'normal')]);
  cfg.grace_ms = { win32: 300, default: 300 }; // 검증 통과 뒤에 줄인다. 끊는 시간만 짧게

  const sup = createSupervisor(cfg, { logger, spawnImpl: spy });
  const running = waitFor(sup, 'running');
  sup.run('작업');
  await running;

  await sup.stop();
  await children[0].closed; // 끊긴 자식의 exit 가 index 에 도달할 때까지
  await sup.settle();
  await new Promise((r) => setImmediate(r));
  await sup.settle();

  const states = logger.records().filter((r) => r.kind === 'transition').map((r) => r.to);
  assert.deepEqual(states, ['running'], `stop() 뒤에 전이가 났다: ${states.join(',')}`);
  assert.equal(children.length, 1, 'stop() 뒤에 다음 후보를 띄웠다');
});

test('첫 이벤트가 제때 안 오면 spawn 실패로 본다', async () => {
  const logger = createLogger({});
  const calls = [];
  const cfg = cfgWith([mockBackend('slow', 1, 'hang'), mockBackend('m2', 2, 'normal')]);
  cfg.first_event_timeout_ms = 300; // 검증 통과한 뒤에 줄인다

  const sup = createSupervisor(cfg, { logger, spawnImpl: await fakeSpawn(calls) });
  const idle = waitFor(sup, 'idle');
  sup.run('작업');
  await idle;

  const failures = logger
    .records()
    .filter((r) => r.kind === 'action' && r.detail?.reason === 'first_event_timeout');
  assert.equal(failures.length, 1);
  assert.equal(failures[0].backend, 'slow');
  assert.equal(sup.status().state, 'idle', '두 번째 백엔드로 복구했어야 한다');

  await sup.stop();
});

test('status 는 지금 상태와 시도한 목록을 준다', async () => {
  const cfg = cfgWith([mockBackend('m1', 1, 'hang')]);
  const sup = createSupervisor(cfg);

  assert.deepEqual(sup.status(), {
    state: 'idle',
    preset: null,
    backend: null,
    denials: 0,
    reading: null,
    tried: [],
    banned: [],
    cooldown: null,
  });

  const running = waitFor(sup, 'running');
  sup.run('작업');
  await running;

  const s = sup.status();
  assert.equal(s.state, 'running');
  assert.equal(s.backend, 'm1');
  assert.deepEqual(s.tried, ['m1']);

  await sup.stop();
});

// ---- 6단계: 인계 결선 / drain / retire 분기 / status ----

test('전환 시 인계 문자열이 실제로 두 번째 백엔드 인자에 들어간다', async () => {
  const calls = [];
  const realSpawn = (await import('node:child_process')).spawn;
  const spy = (cmd, args, opts) => {
    calls.push({ cmd, args });
    return realSpawn(cmd, args, opts);
  };

  const cfg = cfgWith([
    mockBackend('m1', 1, 'normal', { exitDelayMs: 1200 }),
    mockBackend('m2', 2, 'normal'),
  ]);
  const sup = createSupervisor(cfg, { spawnImpl: spy });

  const running = waitFor(sup, 'running');
  sup.run('원래 작업 지시');
  await running;
  assert.equal(calls[0].args.at(-1), '원래 작업 지시');

  const back = waitFor(sup, 'running');
  sup.switch();
  await back;
  await sup.settle();

  assert.equal(calls.length, 2, '두 번째 spawn 이 없다');
  const handoffPrompt = calls[1].args.at(-1);
  assert.notEqual(handoffPrompt, '원래 작업 지시', '인계 문서 대신 원래 프롬프트가 갔다');
  assert.ok(handoffPrompt.includes('이전 세션이 중단되어'), '인계 머리말이 없다');
  assert.ok(handoffPrompt.includes('m1'), '직전 백엔드가 안 적혔다');
  assert.ok(handoffPrompt.includes('m2'), '이어받는 쪽이 안 적혔다');

  await sup.stop();
});

test('watchdog 사유 전환이면 인계 머리말에 그 사실이 들어간다', async () => {
  const calls = [];
  const realSpawn = (await import('node:child_process')).spawn;
  const spy = (cmd, args, opts) => {
    calls.push({ cmd, args });
    return realSpawn(cmd, args, opts);
  };

  const cfg = cfgWith([mockBackend('m1', 1, 'denials'), mockBackend('m2', 2, 'normal')]);
  const sup = createSupervisor(cfg, { spawnImpl: spy });

  await waitFor(sup, 'idle', 30000).catch(() => {});
  sup.run('작업');
  await waitFor(sup, 'idle');
  await sup.settle();

  assert.equal(calls.length, 2);
  const p = calls[1].args.at(-1);
  assert.ok(p.includes('권한 거절이 연속'), `거절 사실이 없다: ${p.slice(0, 200)}`);
  assert.ok(p.includes('같은 명령을 다시 시도하지 마라'));
});

test('extract 가 실패해도 전환은 진행되고 로그에 남는다', async () => {
  const logger = createLogger({});
  // transcript_rel 이 없으면 세션 파일 경로를 못 만든다 = extract 실패 경로
  const cfg = cfgWith([
    mockBackend('m1', 1, 'normal', { exitDelayMs: 1200 }),
    mockBackend('m2', 2, 'normal'),
  ]);
  const sup = createSupervisor(cfg, { logger });

  const running = waitFor(sup, 'running');
  sup.run('작업');
  await running;

  const back = waitFor(sup, 'running');
  sup.switch();
  await back;
  await sup.settle();

  assert.equal(sup.status().backend, 'm2', '전환이 막혔다');

  const rec = logger.records().find((r) => r.action === 'make_handoff');
  assert.equal(rec.detail.extract_ok, false);
  assert.equal(rec.detail.extract_error, 'no_session_file');

  await sup.stop();
});

test('retire: threshold(수동 전환 포함)는 cooldown 을 기록한다', async () => {
  const cfg = cfgWith([
    mockBackend('m1', 1, 'normal', { exitDelayMs: 1200 }),
    mockBackend('m2', 2, 'normal'),
  ]);
  const sup = createSupervisor(cfg);

  const running = waitFor(sup, 'running');
  sup.run('작업');
  await running;

  const back = waitFor(sup, 'running');
  sup.switch();
  await back;
  await sup.settle();

  const m1 = sup.backends().find((b) => b.id === 'm1');
  assert.ok(m1.cooldownUntil > 0, 'cooldown 이 안 박혔다');
  assert.equal(m1.cooldownSource, 'guess');

  await sup.stop();
});

test('retire: watchdog 은 cooldown 대신 이번 run 동안 후보에서 뺀다', async () => {
  const cfg = cfgWith([mockBackend('m1', 1, 'denials'), mockBackend('m2', 2, 'normal')]);
  const sup = createSupervisor(cfg);

  sup.run('작업');
  await waitFor(sup, 'idle');
  await sup.settle();

  const m1 = sup.backends().find((b) => b.id === 'm1');
  assert.equal(m1.cooldownUntil, null, 'watchdog 인데 cooldown 이 박혔다');
  assert.deepEqual(sup.status().banned, ['m1']);
});

// crash(exit_fail) 는 evaluating 으로 가고 make_handoff 를 안 거친다. retire 는
// make_handoff 안에서만 불리므로 crash 사유로 retire 가 불리는 경로가 지금은 없다.
// 그래서 retire 의 crash 분기 자체는 여기서 못 본다. 보는 건 그 경로의 결과다.
test('crash 전환은 인계와 retire 를 안 거친다 — cooldown 도 ban 도 안 남는다', async () => {
  const logger = createLogger({});
  const cfg = cfgWith([mockBackend('m1', 1, 'crash'), mockBackend('m2', 2, 'normal')]);
  const sup = createSupervisor(cfg, { logger });

  sup.run('작업');
  await waitFor(sup, 'idle');
  await sup.settle();

  const actions = logger.records().filter((r) => r.kind === 'action').map((r) => r.action);
  assert.equal(actions.includes('make_handoff'), false, 'crash 인데 인계를 만들었다 — retire 가 불렸을 수 있다');

  const m1 = sup.backends().find((b) => b.id === 'm1');
  assert.equal(m1.cooldownUntil, null);
  assert.deepEqual(sup.status().banned, []);
});

// ---- reset: failed 는 terminal 이 아니다 (KB B8.3) ----

test('reset: failed 가 아니면 아무것도 안 한다', () => {
  const sup = createSupervisor(cfgWith([mockBackend('m1', 1, 'normal')]));
  assert.equal(sup.reset(), false);
  assert.equal(sup.status().state, 'idle');
});

test('reset: failed 에서 user_reset 으로 idle 에 돌아가고 run 을 다시 받는다', async () => {
  const logger = createLogger({});
  const calls = [];
  const realSpawn = (await import('node:child_process')).spawn;
  const spy = (cmd, args, opts) => {
    calls.push(args);
    return realSpawn(cmd, args, opts);
  };

  const cfg = cfgWith([mockBackend('only', 1, 'crash')]);
  const sup = createSupervisor(cfg, { logger, spawnImpl: spy });

  const failed = waitFor(sup, 'failed');
  sup.run('작업');
  await failed;
  await sup.settle();

  assert.equal(sup.reset(), true);
  assert.equal(sup.status().state, 'idle');
  const last = logger.records().filter((r) => r.kind === 'transition').at(-1);
  assert.deepEqual([last.from, last.to, last.trigger], ['failed', 'idle', 'user_reset']);

  const again = waitFor(sup, 'failed');
  sup.run('작업');
  await again;
  await sup.settle();

  assert.equal(calls.length, 2, 'reset 뒤 run 이 다시 안 돌았다');
  await sup.stop();
});

test('run 이 새로 시작하면 ban 이 초기화된다', async () => {
  const cfg = cfgWith([mockBackend('m1', 1, 'denials'), mockBackend('m2', 2, 'normal')]);
  const sup = createSupervisor(cfg);

  sup.run('첫 작업');
  await waitFor(sup, 'idle');
  await sup.settle();
  assert.deepEqual(sup.status().banned, ['m1']);

  sup.run('두 번째 작업');
  assert.deepEqual(sup.status().banned, []);
  await waitFor(sup, 'idle');
  await sup.stop();
});

test('draining 중 stop() 은 자식을 죽이지 않고 턴이 끝나기를 기다린다 — 그 뒤 전이는 안 일어난다', async () => {
  const logger = createLogger({});
  const cfg = cfgWith([mockBackend('m1', 1, 'normal', { exitDelayMs: 1200 }), mockBackend('m2', 2, 'normal')]);
  const sup = createSupervisor(cfg, { logger });

  const running = waitFor(sup, 'running');
  sup.run('작업');
  await running;

  sup.switch();
  assert.equal(sup.status().state, 'draining');

  const { stopped, ignored } = await sup.stop(); // 죽이지 않고 기다린다

  // 턴은 스스로 끝났다(exit 0). 그 exit 가 일으키려던 turn_done 은 기록만 하고 무시했다 —
  // 전에는 turn_done 이 spawn_next 를 큐에 넣어 stop 뒤에 m2 가 떴다(09-28 외부 감사 N4)
  assert.deepEqual(ignored.map((x) => x.trigger), ['turn_done']);
  assert.equal(stopped.killed, true);
  const triggers = logger.records().filter((r) => r.kind === 'transition').map((r) => r.trigger);
  assert.deepEqual(triggers, ['spawn', 'threshold']);
  assert.equal(logger.records().filter((r) => r.action === 'spawn_next').length, 1, 'stop 뒤에 다음을 띄웠다');
  assert.deepEqual(logger.records().filter((r) => r.action === 'stop_child'), [], 'draining 중에 자식을 죽였다');
  const final = logger.records().find((r) => r.kind === 'heartbeat' && r.final);
  assert.deepEqual(final.ignored.map((x) => x.trigger), ['turn_done']);
});

test('drain 상한을 넘으면 끊고, 끝난 걸 확인한 뒤 인계하고 넘긴다', async () => {
  const logger = createLogger({});
  const cfg = cfgWith([mockBackend('m1', 1, 'normal', { exitDelayMs: 60000 })]);
  cfg.drain_timeout_ms = 400; // 검증 통과 뒤에 줄인다

  const sup = createSupervisor(cfg, { logger });
  const running = waitFor(sup, 'running');
  sup.run('작업');
  await running;

  // 후보가 m1 하나라 넘길 곳이 없다 — 인계까지 하고 cooldown 으로 간다
  const done = waitFor(sup, 'cooldown');
  sup.switch();
  await done;
  await sup.settle();

  // 끊은 사실과 확인 결과는 make_handoff 줄에 drain_cut 으로 실린다. 실패가 아니라 한도 전환이다
  const made = logger.records().find((r) => r.action === 'make_handoff');
  assert.ok(made, 'make_handoff 가 없다');
  assert.equal(made.detail.drain_cut.drain_timeout_ms, 400);
  assert.equal(made.detail.drain_cut.stopped.killed, true);
  assert.equal(made.detail.drain_cut.stopped.estimated, true);
  assert.equal(logger.records().some((r) => r.action === 'log_failure'), false, '한도 전환에 실패가 찍혔다');
  assert.equal(logger.records().some((r) => r.action === 'stop_child'), false, '선언 안 된 stop_child 가 찍혔다');

  const triggers = logger.records().filter((r) => r.kind === 'transition').map((r) => r.trigger);
  assert.deepEqual(triggers, ['spawn', 'threshold', 'drain_timeout', 'no_backend']);

  await sup.stop();
});

// ---- status: 로그 조회 ----

test('로그가 없으면 실행 중 아님으로 답한다', () => {
  const s = statusFromLog(join(tmpdir(), 'sup-없는-로그.jsonl'));
  assert.equal(s.running, false);
  assert.equal(s.reason, 'no_log');
  assert.equal(s.state, null);
});

test('마지막 transition 이 idle 이면 실행 중 아님이다', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-status-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'sup.jsonl');

  writeFileSync(
    file,
    [
      JSON.stringify({ ts: '2026-09-10T10:00:00.000Z', kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', backend: 'm1' }),
      JSON.stringify({ ts: '2026-09-10T10:00:05.000Z', kind: 'transition', from: 'running', to: 'idle', trigger: 'exit_ok', backend: 'm1' }),
    ].join('\n') + '\n',
    'utf8',
  );

  const s = statusFromLog(file);
  assert.equal(s.running, false);
  assert.equal(s.reason, 'idle');
  assert.equal(s.state, 'idle');
});

test('마지막 transition 과 마지막 reading 을 보여준다', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-status-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'sup.jsonl');

  writeFileSync(
    file,
    [
      JSON.stringify({ ts: '2026-09-10T10:00:00.000Z', kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', backend: 'm1' }),
      JSON.stringify({ ts: '2026-09-10T10:00:01.000Z', kind: 'reading', backend: 'm1', short: 0.3, long: 0.05, short_reset: 111 }),
      JSON.stringify({ ts: '2026-09-10T10:00:09.000Z', kind: 'reading', backend: 'm1', short: 0.91, long: 0.06, short_reset: 222 }),
      JSON.stringify({ ts: '2026-09-10T10:00:10.000Z', kind: 'transition', from: 'running', to: 'draining', trigger: 'threshold', backend: 'm1' }),
    ].join('\n') + '\n',
    'utf8',
  );

  const s = statusFromLog(file);
  assert.equal(s.running, true);
  assert.equal(s.state, 'draining');
  assert.equal(s.backend, 'm1');
  assert.equal(s.trigger, 'threshold');
  assert.equal(s.since, '2026-09-10T10:00:10.000Z');
  assert.equal(s.reading.short, 0.91, '마지막 reading 이 아니다');
  assert.equal(s.reading.short_reset, 222);
});

test('깨진 줄이 섞여도 조회가 실패하지 않는다', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-status-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'sup.jsonl');

  writeFileSync(
    file,
    [
      '{ 깨진 줄',
      JSON.stringify({ ts: '2026-09-10T10:00:00.000Z', kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', backend: 'm1' }),
      '',
    ].join('\n'),
    'utf8',
  );

  const s = statusFromLog(file);
  assert.equal(s.running, true);
  assert.equal(s.state, 'running');
});

test('transition 이 하나도 없으면 실행 중 아님이다', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-status-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'sup.jsonl');
  writeFileSync(file, JSON.stringify({ ts: 'x', kind: 'action', action: 'spawn_next' }) + '\n', 'utf8');

  const s = statusFromLog(file);
  assert.equal(s.running, false);
  assert.equal(s.reason, 'no_transition');
});

// ---- cooldown 타이머가 실제로 울리는 경로 ----
//
// 위 테스트는 cooldown 에 닿고 sleep_until_reset 이 불렸다는 것까지만 본다.
// 걸어둔 타이머가 실제로 울려 reset_time 이 발행되는지는 안 본다 —
// action 이름만 보는 테스트는 "타이머를 안 걸어도" 통과한다.
//
// 실제 시간을 기다리지 않는다. 타이머를 주입해 언제 울릴지 테스트가 정한다.
// cooldown_guess_sec 를 아주 작게 잡아 기다리는 방법도 있지만 느린 기계에서 흔들리고,
// 무엇보다 "몇 ms 로 걸었는가" 를 확인할 수 없다.
function fakeTimers() {
  const pending = new Map();
  let seq = 0;
  return {
    setTimer(fn, ms) {
      seq += 1;
      pending.set(seq, { fn, ms });
      return seq;
    },
    clearTimer(h) {
      pending.delete(h);
    },
    /** 걸려 있는 타이머 [{ms}] — 건 적 없으면 빈 배열 */
    armed() {
      return [...pending.values()].map(({ ms }) => ({ ms }));
    },
    /** ms 가 가장 긴 것 하나를 울린다. cooldown 대기는 drain 상한보다 훨씬 길다. */
    fireLongest() {
      const entries = [...pending.entries()].sort((a, b) => b[1].ms - a[1].ms);
      if (entries.length === 0) throw new Error('걸린 타이머가 없다');
      const [handle, { fn }] = entries[0];
      pending.delete(handle);
      fn();
      return true;
    },
  };
}

test('cooldown 타이머가 울리면 reset_time 이 나고 idle 로 돌아간다', async () => {
  const logger = createLogger({});
  const timers = fakeTimers();
  const cfg = cfgWith([mockBackend('only', 1, 'normal', { exitDelayMs: 1500 })]);
  // now 를 고정해야 걸린 시간이 추정치와 정확히 맞는지 볼 수 있다.
  const T = 1_700_000_000_000;
  const sup = createSupervisor(cfg, {
    logger,
    now: () => T,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const running = waitFor(sup, 'running');
  sup.run('작업');
  await running;

  const cooldown = waitFor(sup, 'cooldown');
  sup.switch();
  await cooldown;
  await sup.settle();

  // probe 가 없는 수동 전환이라 추정치로 박힌다. 60 초를 설정에 뒀다.
  const armed = timers.armed().map((x) => x.ms);
  assert.ok(armed.includes(60_000), `추정치대로 안 걸렸다: ${JSON.stringify(armed)}`);

  const idle = waitFor(sup, 'idle');
  timers.fireLongest();
  await idle;
  await sup.settle();

  const triggers = logger.records().filter((r) => r.kind === 'transition').map((r) => r.trigger);
  assert.ok(triggers.includes('reset_time'), `reset_time 이 안 났다: ${triggers.join(',')}`);

  const states = logger.records().filter((r) => r.kind === 'transition').map((r) => r.to);
  assert.deepEqual(states.slice(-2), ['cooldown', 'idle']);
  assert.equal(sup.status().state, 'idle');

  await sup.stop();
});

test('깨울 시각을 모르면 타이머를 안 걸고 cooldown 에 머문다', async () => {
  const logger = createLogger({});
  const timers = fakeTimers();
  // probe 도 없고 추정치도 없는 백엔드는 검증이 막으므로, 추정치는 두되
  // 전환 사유가 watchdog 이라 cooldown 이 안 박히는 경로를 쓴다.
  // 그러면 earliestReset 이 null 이고 깨울 시각이 없다.
  const cfg = cfgWith([mockBackend('only', 1, 'denials')]);
  const sup = createSupervisor(cfg, {
    logger,
    setTimer: timers.setTimer,
    clearTimer: timers.clearTimer,
  });

  const cooldown = waitFor(sup, 'cooldown');
  sup.run('작업');
  await cooldown;
  await sup.settle();

  const sleep = logger.records().find((r) => r.action === 'sleep_until_reset');
  assert.ok(sleep, 'sleep_until_reset 이 안 불렸다');
  assert.equal(sleep.detail.in_ms, null, '깨울 시각이 없는데 값이 찍혔다');

  // watchdog 은 cooldown 을 안 박는다. 박을 시각이 없으니 타이머도 없어야 한다.
  assert.deepEqual(timers.armed(), [], '깨울 시각이 없는데 타이머를 걸었다');
  assert.equal(sup.status().state, 'cooldown', '사용자가 깨워야 하는데 혼자 나갔다');

  await sup.stop();
});

// ---- 생존 신호 ----
//
// 마지막 전이가 running 인 채로 프로세스가 사라지면 로그만 읽는 쪽은
// 영원히 running 으로 읽는다. 실제로 모니터가 죽은 run 을 22시간째
// "돌고 있다" 로 띄웠다. 상태 전이가 아니라 별도 신호가 필요하다.

function fakeBeat() {
  let fn = null;
  let ms = null;
  let cleared = false;
  return {
    setBeat(f, m) {
      fn = f;
      ms = m;
      return 1;
    },
    clearBeat() {
      cleared = true;
    },
    tick() {
      if (!fn) throw new Error('heartbeat 타이머가 안 걸렸다');
      fn();
    },
    get ms() {
      return ms;
    },
    get cleared() {
      return cleared;
    },
  };
}

test('run 을 시작하면 heartbeat 타이머를 건다', async () => {
  const logger = createLogger({});
  const beat = fakeBeat();
  const sup = createSupervisor(cfgWith([mockBackend('m1', 1, 'normal', { exitDelayMs: 1500 })]), {
    logger,
    heartbeatMs: 250,
    setBeat: beat.setBeat,
    clearBeat: beat.clearBeat,
  });

  const running = waitFor(sup, 'running');
  sup.run('작업');
  await running;

  assert.equal(beat.ms, 250, 'heartbeat 주기가 안 넘어갔다');
  beat.tick();

  const hb = logger.records().filter((r) => r.kind === 'heartbeat' && !r.final);
  assert.ok(hb.length >= 1, 'heartbeat 이 한 줄도 안 남았다');
  assert.equal(hb.at(-1).state, 'running');
  assert.equal(hb.at(-1).backend, 'm1');
  assert.equal(typeof hb.at(-1).pid, 'number');

  await sup.stop();
});

test('정상 종료하면 끝났다는 사실을 로그에 남긴다', async () => {
  const logger = createLogger({});
  const beat = fakeBeat();
  const sup = createSupervisor(cfgWith([mockBackend('m1', 1, 'normal', { exitDelayMs: 1500 })]), {
    logger,
    setBeat: beat.setBeat,
    clearBeat: beat.clearBeat,
  });

  const running = waitFor(sup, 'running');
  sup.run('작업');
  await running;
  await sup.stop();

  const last = logger.records().filter((r) => r.kind === 'heartbeat').at(-1);
  assert.ok(last, '생존 기록이 하나도 없다');
  assert.equal(last.final, true, '끝났다는 기록이 없다 — 로그만 보면 아직 도는 중이다');
  assert.equal(beat.cleared, true, 'heartbeat 타이머를 안 껐다');
});

test('mock 백엔드는 spawn_next 에 그렇게 적힌다', async () => {
  const logger = createLogger({});
  const backends = [mockBackend('m1', 1, 'normal', { exitDelayMs: 1500, mock: true })];
  const sup = createSupervisor(cfgWith(backends), { logger });

  const running = waitFor(sup, 'running');
  sup.run('작업');
  await running;

  const spawn = logger.records().find((r) => r.kind === 'action' && r.action === 'spawn_next');
  assert.equal(spawn.detail.mock, true, '모의 백엔드라는 사실이 로그에 안 남는다');

  await sup.stop();
});

test('표시가 없는 백엔드는 mock 이 아니라고 적힌다', async () => {
  const logger = createLogger({});
  const sup = createSupervisor(cfgWith([mockBackend('m1', 1, 'normal', { exitDelayMs: 1500 })]), {
    logger,
  });

  const running = waitFor(sup, 'running');
  sup.run('작업');
  await running;

  const spawn = logger.records().find((r) => r.kind === 'action' && r.action === 'spawn_next');
  assert.equal(spawn.detail.mock, false);

  await sup.stop();
});

// ---- 자식이 한 일 · 날것 출력 (09-26) ----
//
// 첫 실물 체험에서 사람 눈엔 "돌아가는지"가 안 보였다. 자식이 한 일을 activity 로 남기고,
// 자식의 원래 출력은 run 별 파일로 남긴다. 가짜 자식은 실물 고정값 줄을 그대로 뱉는다.

async function scriptedSpawn({ out, err = [], code = 0 }) {
  const { EventEmitter } = await import('node:events');
  const { PassThrough } = await import('node:stream');
  return () => {
    const child = new EventEmitter(); // pid 를 주지 않는다 — stop() 이 남의 프로세스를 끊는다
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdout.once('end', () => setImmediate(() => child.emit('close', code, null)));
    setImmediate(() => {
      child.stderr.end(err.map((l) => l + '\n').join(''));
      child.stdout.end(out.map((l) => l + '\n').join(''));
    });
    return child;
  };
}

function fixtureLines(name) {
  return readFileSync(join(REPO_ROOT, 'test', 'fixtures', name), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '');
}

const CLAUDE_ACTIVITY = JSON.parse(readFileSync(join(REPO_ROOT, 'config', 'backends.json'), 'utf8')).backends.find(
  (b) => b.probe !== null && b.activity,
).activity;

test('자식이 한 일을 activity 로 남긴다 — 백엔드 이름과 함께, 내용 없이', async () => {
  const logger = createLogger({});
  const init = JSON.stringify({ type: 'system', subtype: 'init', session_id: 's' });
  const [read, write, edit, say] = fixtureLines('claude-stream.ndjson');
  const cfg = cfgWith([mockBackend('m1', 1, 'normal', { activity: CLAUDE_ACTIVITY })]);
  const sup = createSupervisor(cfg, { logger, spawnImpl: await scriptedSpawn({ out: [init, read, write, edit, say] }) });

  const idle = waitFor(sup, 'idle');
  sup.run('작업');
  await idle;

  const acts = logger.records().filter((r) => r.kind === 'activity');
  assert.deepEqual(
    acts.map((a) => [a.backend, a.what]),
    [
      ['m1', 'read'],
      ['m1', 'write'],
      ['m1', 'edit'],
      ['m1', 'say'],
    ],
  );
  assert.equal(acts[1].target, 'C:\\supervisor-trial\\work\\notes\\hello.md');
  // 말(say)에는 Claude 가 "'안녕, 전환 체험' 한 줄을 적었고" 라고 한 게 그대로 있다. 그건 말이다
  const files = acts.filter((a) => a.what !== 'say');
  assert.equal(JSON.stringify(files).includes('안녕'), false, '파일 내용이 로그에 샜다');
  await sup.stop();
});

test('activity 가 없는 백엔드는 activity 를 안 남긴다', async () => {
  const logger = createLogger({});
  const [, write] = fixtureLines('claude-stream.ndjson');
  const cfg = cfgWith([mockBackend('m1', 1, 'normal')]);
  const sup = createSupervisor(cfg, { logger, spawnImpl: await scriptedSpawn({ out: [write] }) });
  const idle = waitFor(sup, 'idle');
  sup.run('작업');
  await idle;
  assert.equal(logger.records().filter((r) => r.kind === 'activity').length, 0);
  await sup.stop();
});

test('자식마다 날것 출력을 run 폴더에 남기고 spawn_next 에 경로를 싣는다', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-output-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const logger = createLogger({});
  const out = fixtureLines('codex-exec.ndjson');
  const lines = [...out.slice(0, 3), '파싱 안 되는 줄', ...out.slice(3)];
  const cfg = cfgWith([mockBackend('m 1', 1, 'normal')]);
  const sup = createSupervisor(cfg, {
    logger,
    outputDir: dir,
    spawnImpl: await scriptedSpawn({ out: lines, err: ['Reading additional input from stdin...'] }),
  });

  const idle = waitFor(sup, 'idle');
  sup.run('작업');
  await idle;
  await sup.stop();

  const spawn = logger.records().find((r) => r.action === 'spawn_next');
  const file = spawn.detail.output_file;
  assert.ok(file, 'spawn_next 에 경로가 없다');
  assert.equal(file.startsWith(dir), true, file);
  assert.match(file, /1-m-1\.ndjson$/, '순번-백엔드 이름이 아니다');
  assert.equal(readFileSync(file, 'utf8'), lines.join('\n') + '\n', '받은 줄 그대로가 아니다');
  assert.equal(
    readFileSync(file.replace(/\.ndjson$/, '.stderr.txt'), 'utf8'),
    'Reading additional input from stdin...\n',
  );
});

test('outputDir 를 안 주면 날것 출력을 안 남기고 경로도 null', async () => {
  const logger = createLogger({});
  const sup = createSupervisor(cfgWith([mockBackend('m1', 1, 'normal')]), {
    logger,
    spawnImpl: await scriptedSpawn({ out: ['{"type":"x"}'] }),
  });
  const idle = waitFor(sup, 'idle');
  sup.run('작업');
  await idle;
  assert.equal(logger.records().find((r) => r.action === 'spawn_next').detail.output_file, null);
  await sup.stop();
});

// ---- 선언한 action = 기록된 action (09-26) ----
//
// 첫 체험에서 정상 전환인데 log_failure 가 찍혔다. 전이는 [make_handoff, spawn_next] 라고 해놓고
// make_handoff 안에서 cooldown 을 박으며 log_failure 를 따로 남겼다. 이제 물러나는 일은 retire 로
// 선언하고, 전이 하나 뒤에 기록된 action 줄의 이름·순서가 그 전이의 actions 와 같아야 한다.
// 실패의 이유(첫 응답 없음·drain 상한·spawn 오류·종료 코드)는 log_failure 의 detail 에 싣는다.

function undeclared(records) {
  const problems = [];
  let cur = null;
  let got = [];
  const flush = () => {
    if (cur && JSON.stringify(got) !== JSON.stringify(cur.actions)) {
      problems.push(`${cur.from}→${cur.to}(${cur.trigger}) 선언 [${cur.actions}] / 기록 [${got}]`);
    }
  };
  for (const r of records) {
    if (r.kind === 'transition') {
      flush();
      cur = r;
      got = [];
    } else if (r.kind === 'action') {
      got.push(r.action);
    }
  }
  flush();
  return problems;
}

async function runToEnd(backends, { setup = (cfg) => cfg, end = 'idle', spawnImpl = null } = {}) {
  const logger = createLogger({});
  const cfg = setup(cfgWith(backends));
  const sup = createSupervisor(cfg, { logger, ...(spawnImpl ? { spawnImpl } : {}) });
  const reached = waitFor(sup, end);
  sup.run('작업');
  await reached;
  await sup.settle();
  await sup.stop();
  return logger.records();
}

test('불변식: 임계값 전환 — retire 가 선언되고 log_failure 는 안 찍힌다', async () => {
  const recs = await runToEnd([mockBackend('m1', 1, 'threshold'), mockBackend('m2', 2, 'normal')]);
  assert.deepEqual(undeclared(recs), []);
  const retire = recs.find((r) => r.action === 'retire');
  assert.equal(retire.backend, 'm1');
  assert.equal(retire.cooldown_source, 'exact');
  assert.equal(retire.detail.reason, 'threshold');
  assert.equal(typeof retire.detail.until, 'number');
  assert.equal(recs.some((r) => r.action === 'log_failure'), false, '정상 전환인데 실패가 찍혔다');
});

test('불변식: 거절 한계 — 끊고 쉬게 하고 넘긴다', async () => {
  const recs = await runToEnd([mockBackend('m1', 1, 'denials'), mockBackend('m2', 2, 'normal')], {
    spawnImpl: await fakeSpawn([]),
  });
  assert.deepEqual(undeclared(recs), []);
  const retire = recs.find((r) => r.action === 'retire');
  assert.equal(retire.detail.reason, 'watchdog');
  assert.equal(retire.detail.banned, true);
});

test('불변식: 첫 응답 없음 — 이유는 log_failure 한 줄에', async () => {
  const recs = await runToEnd([mockBackend('slow', 1, 'hang'), mockBackend('m2', 2, 'normal')], {
    setup: (cfg) => ({ ...cfg, first_event_timeout_ms: 300 }),
    spawnImpl: await fakeSpawn([]),
  });
  assert.deepEqual(undeclared(recs), []);
  const fails = recs.filter((r) => r.action === 'log_failure');
  assert.equal(fails.length, 1);
  assert.equal(fails[0].detail.reason, 'first_event_timeout');
  assert.equal(fails[0].detail.ms, 300);
});

test('불변식: spawn 실패 — 이유는 log_failure 한 줄에', async () => {
  // 절대 경로 — PATH 탐색을 빼야 어느 기계에서든 ENOENT 다(integration.test.mjs 의 같은 이유)
  const missing = mockBackend('gone', 1, 'normal', {
    spawn: { cmd: join(REPO_ROOT, 'sup-이런-실행파일은-없다'), args: [], cwd: REPO_ROOT },
  });
  const recs = await runToEnd([missing, mockBackend('m2', 2, 'normal')]);
  assert.deepEqual(undeclared(recs), []);
  const fails = recs.filter((r) => r.action === 'log_failure');
  assert.equal(fails.length, 1, '두 번 찍혔다 — 오류 때 한 번, 전이 때 한 번');
  assert.equal(fails[0].detail.reason, 'spawn_error');
  assert.equal(fails[0].detail.error, 'ENOENT');
});

test('불변식: 비정상 종료 — 종료 코드가 log_failure 에', async () => {
  const recs = await runToEnd([mockBackend('m1', 1, 'crash'), mockBackend('m2', 2, 'normal')]);
  assert.deepEqual(undeclared(recs), []);
  const fail = recs.find((r) => r.action === 'log_failure');
  assert.deepEqual(fail.detail, { reason: 'exit_code', code: 1, stderr_tail: null, stderr_file: null });
});

test('불변식: 후보가 다 떨어지면 cooldown·failed 의 action 도 선언 그대로', async () => {
  const cooled = await runToEnd([mockBackend('m1', 1, 'threshold')], { end: 'cooldown' });
  assert.deepEqual(undeclared(cooled), []);
  const failed = await runToEnd([mockBackend('m1', 1, 'crash')], { end: 'failed' });
  assert.deepEqual(undeclared(failed), []);
});

test('불변식 검사기 자체: 선언 밖의 줄을 잡는다', () => {
  const recs = [
    { kind: 'transition', from: 'draining', to: 'switching', trigger: 'turn_done', actions: ['make_handoff', 'spawn_next'] },
    { kind: 'action', action: 'log_failure' },
    { kind: 'action', action: 'make_handoff' },
    { kind: 'action', action: 'spawn_next' },
  ];
  assert.equal(undeclared(recs).length, 1);
});

// ---- 실제로 쓰는 설정을 로그에 (09-26) ----
//
// 체험에서 모니터는 기본 설정 파일을 읽어 90%·95% 선을 그렸는데 실제 판단은 1% 였다.
// run 이 시작하는 전이에 설정 경로와 백엔드별 임계값을 싣는다.

test('run 이 시작하는 전이에 설정 파일과 백엔드별 임계값을 싣는다 — 다른 전이엔 없다', async () => {
  const logger = createLogger({});
  const hot = mockBackend('m1', 1, 'threshold');
  hot.probe.threshold = { short: 0.01, long: 0.02 };
  const plain = mockBackend('m2', 2, 'normal', { probe: null });
  const sup = createSupervisor(cfgWith([hot, plain]), { logger, configFile: 'X:/trial/backends.trial.json' });

  const idle = waitFor(sup, 'idle');
  sup.run('작업');
  await idle;
  await sup.stop();

  const trs = logger.records().filter((r) => r.kind === 'transition');
  assert.deepEqual(trs[0].settings, {
    config_file: 'X:/trial/backends.trial.json',
    thresholds: { m1: { short: 0.01, long: 0.02 }, m2: null },
  });
  assert.equal(trs.slice(1).some((r) => 'settings' in r), false, '시작 말고 다른 전이에도 실렸다');
});

test('configFile 을 안 주면 경로는 null 이고 임계값은 그대로 싣는다', async () => {
  const logger = createLogger({});
  const sup = createSupervisor(cfgWith([mockBackend('m1', 1, 'normal')]), { logger });
  const idle = waitFor(sup, 'idle');
  sup.run('작업');
  await idle;
  await sup.stop();
  const start = logger.records().find((r) => r.kind === 'transition');
  assert.equal(start.settings.config_file, null);
  assert.deepEqual(start.settings.thresholds.m1, { short: 0.9, long: 0.95 });
});

// ---- 종료 코드 (09-27) ----
//
// 0 은 작업 완료에만 쓴다. 한 일 없이 0 으로 끝나던 게 stdin 을 닫고 띄운 경우였다.

test('종료 코드 — 완료 0, 실패 1, quit 3, 한도가 풀렸는데 이어 하지 않음 4', () => {
  assert.equal(exitCodeFor('idle', 'idle'), EXIT.done);
  assert.equal(exitCodeFor('quit', 'running'), EXIT.quit);
  assert.equal(exitCodeFor('quit', 'cooldown'), EXIT.quit);
  assert.equal(exitCodeFor('quit', 'failed'), EXIT.failed, 'failed 에서 quit 은 실패다');
  assert.equal(exitCodeFor('no_input', 'failed'), EXIT.failed);
  assert.equal(exitCodeFor('no_input', 'cooldown'), EXIT.failed);
  assert.equal(exitCodeFor('cooldown_over', 'idle'), EXIT.cooldownOver);
  assert.deepEqual(Object.values(EXIT), [0, 1, 2, 3, 4], '코드가 겹친다');
});

test('모르는 종료 이유는 던진다 — 조용히 0 으로 끝내지 않는다', () => {
  assert.throws(() => exitCodeFor('closed', 'running'), /모르는 종료 이유/);
});

// ---- 후보가 하나도 없으면 (09-28 외부 감사 N9) ----
//
// 전에는 running 에서 no_backend 를 발행해 machine 이 던지고, 그 예외가 처리되지 않은 채 프로세스를
// 죽였다. 시작 전에 후보를 보고 무엇이 문제인지 말하며 던진다.

test('후보가 하나도 없으면 run 이 이유를 대며 던지고 아무것도 안 띄운다', async () => {
  const logger = createLogger({});
  const calls = [];
  const cfg = cfgWith([mockBackend('only', null, 'normal')]);
  const sup = createSupervisor(cfg, { logger, spawnImpl: await fakeSpawn(calls) });
  assert.throws(() => sup.run('작업'), /후보가 하나도 없다.*priority/s);
  assert.deepEqual(calls, []);
  assert.equal(sup.status().state, 'idle');
  await sup.stop();
});

test('parseRunArgs: --allow-stale-pid 는 pid 를 모으고 프롬프트에 안 섞인다', () => {
  assert.deepEqual(parseRunArgs(['--allow-stale-pid', '123', '작업', '--allow-stale-pid', '45']), {
    presetId: null,
    raw: false,
    allowNoGit: false, allowPids: [123, 45],
    prompt: '작업',
  });
  assert.throws(() => parseRunArgs(['--allow-stale-pid', 'x', '작업']), /allow-stale-pid/);
});

// ---- status: 끝남·지금 백엔드·long_reset·레코드 아닌 줄 (09-28 외부 감사 N13·N14, 감사 B-4) ----

function statusOf(t, recs) {
  const dir = mkdtempSync(join(tmpdir(), 'sup-status-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'sup.jsonl');
  writeFileSync(file, recs.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n', 'utf8');
  return statusFromLog(file);
}

test('status: 마지막 생존 신호가 final 이면 끝난 run 이다 — 마지막 전이가 running 이어도', (t) => {
  const s = statusOf(t, [
    { ts: 't1', kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', backend: 'm1' },
    { ts: 't2', kind: 'heartbeat', pid: 1, state: 'running', backend: 'm1', final: true, reason: 'quit' },
  ]);
  assert.equal(s.running, false);
  assert.equal(s.reason, 'ended');
  assert.equal(s.ended.reason, 'quit');
  assert.equal(s.ended.at, 't2');
  assert.equal(s.state, 'running');
});

test('status: 전환 뒤 지금 백엔드는 새로 띄운 쪽이다', (t) => {
  const s = statusOf(t, [
    { ts: 't1', kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', backend: null },
    { ts: 't2', kind: 'action', action: 'spawn_next', backend: 'm1' },
    { ts: 't3', kind: 'transition', from: 'running', to: 'draining', trigger: 'threshold', backend: 'm1' },
    { ts: 't4', kind: 'transition', from: 'draining', to: 'switching', trigger: 'turn_done', backend: 'm1' },
    { ts: 't5', kind: 'action', action: 'spawn_next', backend: 'm2' },
  ]);
  assert.equal(s.running, true);
  assert.equal(s.state, 'switching');
  assert.equal(s.backend, 'm2');
});

test('status: 사용률에 long_reset 도 싣는다', (t) => {
  const s = statusOf(t, [
    { ts: 't1', kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', backend: 'm1' },
    { ts: 't2', kind: 'reading', backend: 'm1', short: 0.5, long: 0.6, short_reset: 1, long_reset: 2 },
  ]);
  assert.equal(s.reading.long_reset, 2);
});

test('status: JSON 이지만 레코드가 아닌 줄(null·숫자·배열·문자열)은 건너뛴다', (t) => {
  const s = statusOf(t, ['null', '42', '[1]', '"x"', { ts: 't1', kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', backend: 'm1' }]);
  assert.equal(s.running, true);
  assert.equal(s.state, 'running');
});
