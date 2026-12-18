// watchdog.mjs 테스트 — 연속 카운트. 총합이 아니다.
// 이벤트 형태는 09-02 실측 로그의 실물 구조를 그대로 쓴다.

import test from 'node:test';
import assert from 'node:assert/strict';

import { observe, isDenial, isToolSuccess, limitReached } from '../supervisor/watchdog.mjs';

const denial = (id = 't1') => ({
  type: 'system',
  subtype: 'permission_denied',
  session_id: 's',
  tool_name: 'Shell',
  tool_use_id: id,
  message: '승인이 필요한 명령이다',
});

const toolOk = (id = 't1') => ({
  type: 'user',
  session_id: 's',
  message: {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', is_error: false }],
  },
});

const toolErr = (id = 't1') => ({
  type: 'user',
  session_id: 's',
  message: {
    role: 'user',
    content: [{ type: 'tool_result', tool_use_id: id, content: 'Exit code 1', is_error: true }],
  },
});

const text = (t = 'hi') => ({
  type: 'assistant',
  session_id: 's',
  message: { role: 'assistant', content: [{ type: 'text', text: t }] },
});

const init = () => ({ type: 'system', subtype: 'init', session_id: 's' });

// ---- 판별 ----

test('거절 줄을 알아본다', () => {
  assert.equal(isDenial(denial()), true);
  assert.equal(isDenial(init()), false);
  assert.equal(isDenial(text()), false);
  assert.equal(isDenial(toolOk()), false);
});

test('객체가 아니면 거절이 아니다', () => {
  for (const e of [null, undefined, 'permission_denied', 42, []]) {
    assert.equal(isDenial(e), false);
  }
});

test('툴 성공을 알아본다', () => {
  assert.equal(isToolSuccess(toolOk()), true);
  assert.equal(isToolSuccess(toolErr()), false);
  assert.equal(isToolSuccess(text()), false);
  assert.equal(isToolSuccess(init()), false);
});

// ---- 카운트 ----

test('거절이면 1 늘린다', () => {
  assert.equal(observe(denial(), 0), 1);
  assert.equal(observe(denial(), 2), 3);
});

test('툴이 성공하면 0 으로 돌아간다', () => {
  assert.equal(observe(toolOk(), 5), 0);
});

test('툴이 에러로 끝나면 카운트를 지우지 않는다 — 다시 시도하는 중일 수 있다', () => {
  assert.equal(observe(toolErr(), 2), 2);
});

test('그 외 줄은 카운트를 건드리지 않는다', () => {
  for (const e of [init(), text(), { type: 'result' }, null, 'garbage']) {
    assert.equal(observe(e, 2), 2);
  }
});

test('기본 카운트는 0 이다', () => {
  assert.equal(observe(text()), 0);
  assert.equal(observe(denial()), 1);
});

test('카운트가 정수가 아니면 던진다', () => {
  assert.throws(() => observe(denial(), -1), /카운트/);
  assert.throws(() => observe(denial(), 1.5), /카운트/);
  assert.throws(() => observe(denial(), '2'), /카운트/);
});

// ---- 연속이라는 점 ----

test('연속이 끊기면 다시 센다 — 총합이 아니다', () => {
  const stream = [denial(), denial(), toolOk(), denial(), denial()];
  let c = 0;
  for (const e of stream) c = observe(e, c);

  assert.equal(c, 2, '총 4건이지만 연속은 2건이다');
  assert.equal(limitReached(c, 3), false);
});

test('실측된 우회 시퀀스 6건이 한 번도 안 끊기면 한계에 닿는다', () => {
  // 파이프 제거 → 속성 접근 → 파라미터 방식 → 최소 형태 → 다른 툴 → 포기
  const stream = Array.from({ length: 6 }, (_, i) => denial(`t${i + 1}`));

  let c = 0;
  let firstHit = null;
  stream.forEach((e, i) => {
    c = observe(e, c);
    if (firstHit === null && limitReached(c, 3)) firstHit = i + 1;
  });

  assert.equal(c, 6);
  assert.equal(firstHit, 3, '3회째에 걸려야 한다. 6회는 너무 늦다');
});

test('중간에 성공이 끼면 한계에 안 닿는다', () => {
  const stream = [denial(), denial(), toolOk(), denial(), denial(), toolOk(), denial()];
  let c = 0;
  let hit = false;
  for (const e of stream) {
    c = observe(e, c);
    if (limitReached(c, 3)) hit = true;
  }
  assert.equal(hit, false);
  assert.equal(c, 1);
});

// ---- 한계 판정 ----

test('한계는 도달이다 — 정확히 max 면 걸린다', () => {
  assert.equal(limitReached(2, 3), false);
  assert.equal(limitReached(3, 3), true);
  assert.equal(limitReached(4, 3), true);
});

test('max 가 올바르지 않으면 던진다', () => {
  assert.throws(() => limitReached(3, 0), /max_consecutive_denials/);
  assert.throws(() => limitReached(3, null), /max_consecutive_denials/);
  assert.throws(() => limitReached(3, 2.5), /max_consecutive_denials/);
});

// ---- 순수성 ----

test('입력 이벤트를 건드리지 않는다', () => {
  const e = denial();
  const before = JSON.stringify(e);
  observe(e, 0);
  observe(e, 9);
  assert.equal(JSON.stringify(e), before);
});
