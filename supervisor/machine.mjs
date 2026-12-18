// machine.mjs — 상태 머신. 순수 함수다.
//
// spawn·kill·파일 IO 를 하지 않는다. "이걸 해라"를 문자열 배열로 돌려주고
// 실제 실행은 index 가 한다. 그래야 전이 그래프 전체를 프로세스 없이 검증할 수 있고,
// action 이 로그에 그대로 찍혀 "왜 이 시점에 전환했지"를 사후 재구성할 수 있다.

export const STATES = [
  'idle',
  'running',
  'draining',
  'switching',
  'cooldown',
  'evaluating',
  'failed',
];

export const TRIGGERS = [
  'spawn',
  'threshold',
  'exit_ok',
  'exit_fail',
  'turn_done',
  'denial_limit',
  'next_ok',
  'no_backend',
  'reset_time',
  'user_reset',
  'drain_timeout',
  'stop_failed',
];

export const ACTIONS = [
  'spawn_next',
  'retire',
  'make_handoff',
  'stop_child',
  'notify_cooldown',
  'sleep_until_reset',
  'log_failure',
  'notify_failed',
];

// [다음 상태, action[]]
const TABLE = {
  idle: {
    spawn: ['running', ['spawn_next']],
  },
  running: {
    // 임계값을 넘어도 죽이지 않는다. draining 은 "다음 호출을 하지 않는다"는 뜻이다.
    threshold: ['draining', []],
    exit_ok: ['idle', []],
    exit_fail: ['evaluating', ['log_failure']],
    denial_limit: ['switching', ['stop_child', 'retire', 'make_handoff', 'spawn_next']],
    // 자식을 끊었는데 끝났는지 확인하지 못했다(조회 실패·강제 종료 뒤에도 남음). 다음 백엔드를
    // 띄우면 둘이 한 폴더를 쓸 수 있다. 사람 없는 동안 그러느니 멈춘다(09-28). draining·switching 도 같다
    stop_failed: ['failed', ['log_failure', 'notify_failed']],
  },
  draining: {
    // 물러나는 백엔드를 쉬게 하는 것(retire)도 선언한다. 전에는 make_handoff 안에서 몰래 하고
    // log_failure 라는 이름으로 남겨, 정상 전환인데 실패가 찍혔다(09-26 체험). 선언한 목록과
    // 실제로 실행한 것이 같아야 로그로 "무엇을 했나"를 되짚을 수 있다.
    turn_done: ['switching', ['retire', 'make_handoff', 'spawn_next']],
    // drain 상한에 끊고 종료를 확인했다. 한도 때문에 넘기는 것이니 정상 인계와 같은 길이다 — 전에는
    // 끊는 걸 기다리지도 않고 exit_fail 로 보내 인계 없이 다음을 띄웠다(09-28 외부 감사 N3).
    // 마지막 턴이 끊겼다는 사실은 인계 머리말과 make_handoff 줄이 말한다
    drain_timeout: ['switching', ['retire', 'make_handoff', 'spawn_next']],
    exit_fail: ['evaluating', ['log_failure']],
    stop_failed: ['failed', ['log_failure', 'notify_failed']],
  },
  switching: {
    next_ok: ['running', []],
    exit_fail: ['evaluating', ['log_failure']],
    no_backend: ['cooldown', ['notify_cooldown', 'sleep_until_reset']],
    stop_failed: ['failed', ['log_failure', 'notify_failed']],
  },
  cooldown: {
    reset_time: ['idle', []],
  },
  // evaluating 은 판단하지 않는다. 재시도 가능 여부는 index 가 후보 목록을 보고
  // 정하고, 그 결과를 spawn 또는 no_backend 로 발행한다.
  evaluating: {
    spawn: ['running', ['spawn_next']],
    no_backend: ['failed', ['notify_failed']],
  },
  failed: {
    user_reset: ['idle', []],
  },
};

/**
 * @param {string} state   현재 상태
 * @param {string} trigger 전이 트리거
 * @returns {{state: string, actions: string[]}}
 * @throws 알 수 없는 상태/트리거이거나 그 조합이 정의되지 않았으면 던진다.
 *         조용히 현재 상태를 유지하면 잘못된 전이가 무한 대기로 보인다.
 */
export function next(state, trigger) {
  if (!STATES.includes(state)) {
    throw new Error(`machine: 알 수 없는 상태 ${JSON.stringify(state)}`);
  }
  if (!TRIGGERS.includes(trigger)) {
    throw new Error(`machine: 알 수 없는 트리거 ${JSON.stringify(trigger)}`);
  }

  const edge = TABLE[state][trigger];
  if (edge === undefined) {
    throw new Error(`machine: ${state} 상태에 ${trigger} 전이가 없다`);
  }

  const [to, actions] = edge;
  return { state: to, actions: [...actions] }; // 사본. 호출부가 표를 못 건드리게.
}

/**
 * 어떤 상태에서 받을 수 있는 트리거 목록. 테스트와 진단용.
 * @param {string} state
 * @returns {string[]}
 */
export function accepted(state) {
  if (!STATES.includes(state)) {
    throw new Error(`machine: 알 수 없는 상태 ${JSON.stringify(state)}`);
  }
  return Object.keys(TABLE[state]);
}
