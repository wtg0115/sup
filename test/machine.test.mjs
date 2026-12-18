// machine.mjs 테스트 — 전이표 전체를 프로세스 없이 훑는다.
// 설계 5장 상태 전이표가 이 파일의 EDGES 와 1:1 로 대응한다.

import test from 'node:test';
import assert from 'node:assert/strict';

import { next, accepted, STATES, TRIGGERS, ACTIONS } from '../supervisor/machine.mjs';

// [현재 상태, 트리거, 다음 상태, actions]
const EDGES = [
  ['idle', 'spawn', 'running', ['spawn_next']],
  ['running', 'threshold', 'draining', []],
  ['running', 'exit_ok', 'idle', []],
  ['running', 'exit_fail', 'evaluating', ['log_failure']],
  ['running', 'denial_limit', 'switching', ['stop_child', 'retire', 'make_handoff', 'spawn_next']],
  ['draining', 'turn_done', 'switching', ['retire', 'make_handoff', 'spawn_next']],
  ['draining', 'exit_fail', 'evaluating', ['log_failure']],
  ['switching', 'next_ok', 'running', []],
  ['switching', 'exit_fail', 'evaluating', ['log_failure']],
  ['switching', 'no_backend', 'cooldown', ['notify_cooldown', 'sleep_until_reset']],
  ['cooldown', 'reset_time', 'idle', []],
  ['evaluating', 'spawn', 'running', ['spawn_next']],
  ['evaluating', 'no_backend', 'failed', ['notify_failed']],
  ['failed', 'user_reset', 'idle', []],
  // 09-28: drain 상한에 끊고 종료를 확인했다 — 정상 인계와 같은 길로 넘긴다(외부 감사 N3).
  // 끊었는데 끝났는지 확인 못 했다 — 다음을 띄우지 않고 멈춘다. 둘이 한 폴더를 쓰는 것보다 낫다
  ['draining', 'drain_timeout', 'switching', ['retire', 'make_handoff', 'spawn_next']],
  ['running', 'stop_failed', 'failed', ['log_failure', 'notify_failed']],
  ['draining', 'stop_failed', 'failed', ['log_failure', 'notify_failed']],
  ['switching', 'stop_failed', 'failed', ['log_failure', 'notify_failed']],
];

for (const [from, trigger, to, actions] of EDGES) {
  test(`${from} + ${trigger} → ${to}`, () => {
    assert.deepEqual(next(from, trigger), { state: to, actions });
  });
}

test('EDGES 가 전이표를 남김없이 덮는다', () => {
  const covered = EDGES.map(([f, t]) => `${f}+${t}`).sort();
  const declared = STATES.flatMap((s) => accepted(s).map((t) => `${s}+${t}`)).sort();
  assert.deepEqual(covered, declared);
});

// ---- 예외 ----

test('알 수 없는 상태면 던진다', () => {
  assert.throws(() => next('nope', 'spawn'), /알 수 없는 상태/);
  assert.throws(() => next(undefined, 'spawn'), /알 수 없는 상태/);
  assert.throws(() => accepted('nope'), /알 수 없는 상태/);
});

test('알 수 없는 트리거면 던진다', () => {
  assert.throws(() => next('idle', 'nope'), /알 수 없는 트리거/);
  assert.throws(() => next('idle', undefined), /알 수 없는 트리거/);
});

test('상태에 그 전이가 없으면 조용히 넘어가지 않고 던진다', () => {
  assert.throws(() => next('idle', 'threshold'), /전이가 없다/);
  assert.throws(() => next('cooldown', 'spawn'), /전이가 없다/);
  assert.throws(() => next('failed', 'spawn'), /전이가 없다/);
  assert.throws(() => next('running', 'turn_done'), /전이가 없다/);
});

test('정의된 조합을 뺀 모든 (상태, 트리거) 쌍이 던진다', () => {
  const defined = new Set(EDGES.map(([f, t]) => `${f}+${t}`));
  let checked = 0;
  for (const s of STATES) {
    for (const t of TRIGGERS) {
      if (defined.has(`${s}+${t}`)) continue;
      assert.throws(() => next(s, t), /전이가 없다/, `${s}+${t} 가 조용히 통과했다`);
      checked += 1;
    }
  }
  assert.equal(checked, STATES.length * TRIGGERS.length - EDGES.length);
});

// ---- 순수성 ----

test('반환된 actions 를 건드려도 표가 오염되지 않는다', () => {
  const first = next('idle', 'spawn');
  first.actions.push('오염');
  assert.deepEqual(next('idle', 'spawn').actions, ['spawn_next']);
});

test('같은 입력이면 항상 같은 출력이다', () => {
  for (const [from, trigger] of EDGES) {
    assert.deepEqual(next(from, trigger), next(from, trigger));
  }
});

// ---- 목록 정합성 ----

test('전이표에 쓰인 상태·트리거·action 이 전부 선언 목록 안에 있다', () => {
  for (const [from, trigger, to, actions] of EDGES) {
    assert.ok(STATES.includes(from), `${from} 미선언`);
    assert.ok(STATES.includes(to), `${to} 미선언`);
    assert.ok(TRIGGERS.includes(trigger), `${trigger} 미선언`);
    for (const a of actions) assert.ok(ACTIONS.includes(a), `${a} 미선언`);
  }
});

test('선언된 트리거 중 어디에도 안 쓰이는 것이 없다', () => {
  const used = new Set(EDGES.map(([, t]) => t));
  assert.deepEqual([...TRIGGERS].sort().filter((t) => !used.has(t)), []);
});

test('선언된 action 중 어디에도 안 쓰이는 것이 없다', () => {
  const used = new Set(EDGES.flatMap(([, , , a]) => a));
  assert.deepEqual([...ACTIONS].sort().filter((a) => !used.has(a)), []);
});

test('idle 을 뺀 모든 상태에 도달 경로가 있다', () => {
  const reachable = new Set(EDGES.map(([, , to]) => to));
  for (const s of STATES) {
    if (s === 'idle') continue;
    assert.ok(reachable.has(s), `${s} 로 가는 전이가 없다`);
  }
});

test('failed 는 terminal 이 아니다 — 상주 프로세스라 빠져나갈 길이 있어야 한다', () => {
  // 전이표만 보는 테스트다. index 가 user_reset 을 실제로 내는지는
  // index.test 의 reset 테스트와 cli.test 의 reset 명령 테스트가 본다.
  assert.ok(accepted('failed').length > 0);
  assert.equal(next('failed', 'user_reset').state, 'idle');
});

// ---- 시퀀스 ----

test('임계값 전환 시퀀스: running → draining → switching → running', () => {
  let s = 'running';
  const log = [];
  for (const t of ['threshold', 'turn_done', 'next_ok']) {
    const r = next(s, t);
    log.push(...r.actions);
    s = r.state;
  }
  assert.equal(s, 'running');
  assert.deepEqual(log, ['retire', 'make_handoff', 'spawn_next']);
});

test('전부 소진 시퀀스: running → draining → switching → cooldown → idle', () => {
  let s = 'running';
  for (const [t, expected] of [
    ['threshold', 'draining'],
    ['turn_done', 'switching'],
    ['no_backend', 'cooldown'],
    ['reset_time', 'idle'],
  ]) {
    s = next(s, t).state;
    assert.equal(s, expected);
  }
});

test('watchdog 시퀀스는 stop_child 를 먼저 낸다', () => {
  const r = next('running', 'denial_limit');
  assert.equal(r.state, 'switching');
  assert.equal(r.actions[0], 'stop_child');
});

test('복구 불가 시퀀스: running → evaluating → failed → idle', () => {
  const a = next('running', 'exit_fail');
  assert.equal(a.state, 'evaluating');
  const b = next(a.state, 'no_backend');
  assert.deepEqual(b, { state: 'failed', actions: ['notify_failed'] });
  assert.equal(next(b.state, 'user_reset').state, 'idle');
});
