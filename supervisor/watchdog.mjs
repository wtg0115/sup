// watchdog.mjs — 연속 거절 카운트. 순수 함수다.
//
// kill 하지 않는다. 세기만 한다.
//
// 왜 필요한가: 거절당한 자식이 우회를 시도한 게 실측됐다. 파이프 제거 →
// 속성 접근 → 파라미터 방식 → 최소 형태 → 다른 툴 → 포기. 마지막에는
// 자기를 막은 규칙 파일을 고치자고 제안했다. 정규식 denylist 가 문자열 변형에
// 약한 건 알고 있었는데, 변형을 시도하는 주체가 자식 자신이라는 게 확인된 것이다.
//
// 우회 로직을 판단하지 않는다. 거절 반복을 세는 것뿐이다. LLM 이 필요 없다.
//
// "연속"이 핵심이다. 총합이 아니라 끊기지 않고 이어진 횟수다. 툴이 한 번이라도
// 성공하면 막힌 상태를 벗어난 것이므로 0 으로 돌아간다.

const DENIED = 'permission_denied';

function contentItems(evt) {
  const content = evt?.message?.content;
  return Array.isArray(content) ? content : [];
}

/**
 * 이 줄이 거절인가.
 */
export function isDenial(evt) {
  if (evt === null || typeof evt !== 'object' || Array.isArray(evt)) return false;
  return evt.subtype === DENIED || evt.type === DENIED;
}

/**
 * 이 줄이 툴 성공인가. 에러로 끝난 툴 결과는 성공이 아니다 —
 * 실패해서 다시 시도하는 중일 수 있으니 카운트를 지우지 않는다.
 */
export function isToolSuccess(evt) {
  if (evt === null || typeof evt !== 'object' || Array.isArray(evt)) return false;
  return contentItems(evt).some((c) => c?.type === 'tool_result' && c.is_error !== true);
}

/**
 * 카운트를 갱신한다.
 *
 * @param {object} evt      NDJSON 줄
 * @param {number} current  현재 연속 카운트
 * @returns {number}        갱신된 카운트
 */
export function observe(evt, current = 0) {
  if (!Number.isInteger(current) || current < 0) {
    throw new Error(`watchdog: 카운트가 올바르지 않다: ${JSON.stringify(current)}`);
  }

  if (isDenial(evt)) return current + 1;
  if (isToolSuccess(evt)) return 0;
  return current; // 그 외 줄은 카운트를 건드리지 않는다
}

/**
 * 한계에 닿았나.
 *
 * @param {number} count
 * @param {number} max  watchdog.max_consecutive_denials
 */
export function limitReached(count, max) {
  if (!Number.isInteger(max) || max < 1) {
    throw new Error(`watchdog: max_consecutive_denials 가 올바르지 않다: ${JSON.stringify(max)}`);
  }
  return count >= max;
}
