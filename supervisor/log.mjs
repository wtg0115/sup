// log.mjs — supervisor 자신의 동작 기록. JSONL 한 줄씩.
//
// events.jsonl 과 같은 형식이라 기존 집계 도구를 거의 그대로 쓸 수 있다.
//
// 다섯 종류만 남긴다:
//   transition  상태가 바뀔 때  — "왜 이 시점에 전환했지"를 사후 재구성
//   reading     사용률이 잡힐 때 — 임계값 튜닝의 유일한 근거
//   action      action 실행 직전 — 실행 순서와 실패 지점
//   heartbeat   살아 있는 동안 주기적으로, 그리고 끝날 때 한 번
//   activity    자식이 무엇을 했나 — 파일 만들기·고치기·읽기, 명령, 말의 첫 줄
//
// 네 번째는 나중에 붙었다. 앞의 셋은 전부 "무슨 일이 있었나"를 적는데,
// 아무 일도 안 일어난 것과 프로세스가 사라진 것을 구분하지 못한다.
// 마지막 전이가 running 이면 읽는 쪽은 영원히 running 으로 읽는다 —
// 실제로 끝난 run 을 22시간째 "돌고 있다"로 띄운 사고가 났다.
// 생존은 사건이 아니라 상태라서 주기적으로 찍어야 한다.
//
// 다섯 번째도 나중에 붙었다(09-26). 첫 실물 체험에서 사람 눈엔 "돌아가는지"가 안 보였다 —
// 앞의 넷은 supervisor 의 일이고 자식의 일은 하나도 없다. 생존 신호는 "살아 있다"까지만
// 말하고 "일하고 있다"는 못 말한다. 자식의 일은 어느 supervisor 사건에도 안 딸려서
// 기존 종류의 필드로 못 싣는다.
//
// 남기지 않는 것: 프롬프트 본문, 자식의 응답, 인계 문서 전문, 파일 내용, 명령 출력.
// 크기도 크고 이미 다른 데 있다 — 자식의 날것 출력은 openOutput 이 따로 남긴다.

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const KINDS = ['transition', 'reading', 'action', 'heartbeat', 'activity'];

function now() {
  return new Date().toISOString();
}

function assertKind(kind) {
  if (!KINDS.includes(kind)) {
    throw new Error(`log: 알 수 없는 kind ${JSON.stringify(kind)}`);
  }
}

/**
 * JSONL 기록기를 만든다.
 *
 * @param {object} opts
 * @param {string|null} opts.file   기록할 파일. null 이면 파일에 안 쓴다
 * @param {boolean} opts.echo       JSON 줄을 stderr 로도 흘릴지. run --raw 일 때만 켠다 —
 *                                  사람이 보는 터미널엔 onRecord 가 사람 말로 바꿔 낸다
 * @param {Function} opts.clock     시각 생성기. 테스트가 고정값을 넣는다
 * @param {Function} opts.onRecord  줄을 쓴 뒤 레코드를 받는다. 화면 줄을 만드는 쪽이 붙는다
 */
export function createLogger({ file = null, echo = false, clock = now, onRecord = null } = {}) {
  if (file) mkdirSync(dirname(file), { recursive: true });

  const lines = []; // 파일이 없을 때도 테스트가 확인할 수 있게 들고 있는다

  function write(kind, fields) {
    assertKind(kind);
    if (fields !== undefined && (fields === null || typeof fields !== 'object' || Array.isArray(fields))) {
      throw new Error(`log: ${kind} 의 필드가 객체가 아니다`);
    }

    const record = { ts: clock(), kind, ...fields };
    const line = JSON.stringify(record);

    lines.push(record);
    if (file) appendFileSync(file, line + '\n', 'utf8');
    if (echo) process.stderr.write(line + '\n');
    onRecord?.(record);

    return record;
  }

  return {
    /**
     * settings 는 run 이 시작하는 전이(idle → running)에만 붙는다 — 이 run 이 실제로 쓰는
     * 설정 파일과 임계값이다. 읽는 쪽이 설정 파일을 따로 읽으면 다른 파일을 읽을 수 있다(09-26).
     *
     * @param {object} o {from, to, trigger, backend, actions, settings}
     */
    transition({ from, to, trigger, backend = null, actions = [], settings = null }) {
      if (!from || !to || !trigger) {
        throw new Error('log: transition 에 from/to/trigger 가 다 있어야 한다');
      }
      const fields = { from, to, trigger, backend, actions };
      if (settings !== null) fields.settings = settings;
      return write('transition', fields);
    },

    /**
     * @param {object} o {backend, reading}  reading 은 probe.extract 의 반환값
     */
    reading({ backend, reading }) {
      if (!reading) throw new Error('log: reading 이 비었다');
      return write('reading', {
        backend: backend ?? null,
        short: reading.short,
        long: reading.long,
        short_reset: reading.shortReset ?? null,
        long_reset: reading.longReset ?? null,
      });
    },

    /**
     * cooldown_source 는 값이 추정치일 때 반드시 'guess' 로 박는다.
     * 표시가 없으면 몇 주 뒤에 이걸 실측값으로 착각한다.
     *
     * @param {object} o {action, backend, cooldownSource, detail}
     */
    action({ action, backend = null, cooldownSource = null, detail = null }) {
      if (!action) throw new Error('log: action 이름이 없다');
      if (cooldownSource !== null && !['exact', 'guess'].includes(cooldownSource)) {
        throw new Error(`log: cooldown_source 는 exact/guess 여야 한다: ${cooldownSource}`);
      }
      const fields = { action, backend };
      if (cooldownSource !== null) fields.cooldown_source = cooldownSource;
      if (detail !== null) fields.detail = detail;
      return write('action', fields);
    },

    /**
     * 살아 있다는 신호. 주기적으로 한 줄, 끝날 때 final 로 한 줄.
     *
     * pid 를 같이 남기는 이유는 나중에 "그 번호가 아직 사는가"를 확인할
     * 여지를 남기기 위해서다. 지금 판정은 신호의 나이만 본다 — pid 는
     * 재사용되고, 로그를 읽는 쪽이 같은 기계에 있다는 보장도 없다.
     *
     * @param {object} o {pid, state, backend, final, reason}
     */
    heartbeat({ pid, state, backend = null, final = false, reason = null, child_pid = null, ...extra }) {
      if (!Number.isInteger(pid)) {
        throw new Error(`log: heartbeat 에 pid 가 없다: ${JSON.stringify(pid)}`);
      }
      if (!state) throw new Error('log: heartbeat 에 state 가 없다');
      const fields = { pid, state, backend, final: final === true };
      if (reason !== null) fields.reason = reason;
      // 지금 자식의 pid. 다음에 같은 로그로 시작할 때 "깨끗이 안 끝난 run 의 자식이 살아 있나"를 본다(09-28 N6)
      if (child_pid !== null) fields.child_pid = child_pid;
      // 끝날 때만 붙는 것: 끊은 결과(stopped), stop 뒤에 와서 무시한 전이(ignored),
      // 자식 출력 원본을 못 남긴 파일(output_errors). 끝 요약이 이걸 읽는다
      for (const [k, v] of Object.entries(extra)) if (v !== undefined && v !== null) fields[k] = v;
      return write('heartbeat', fields);
    },

    /**
     * 자식이 한 일 하나. activity.extract 가 이미 가리고 자른 값을 받는다.
     *
     * @param {object} o {backend, what, target}
     */
    activity({ backend, what, target }) {
      if (!what || typeof target !== 'string') {
        throw new Error('log: activity 에 what/target 이 다 있어야 한다');
      }
      return write('activity', { backend: backend ?? null, what, target });
    },

    /** 지금까지 쓴 줄. 테스트와 진단용. */
    records() {
      return [...lines];
    },
  };
}

/**
 * 자식 하나의 날것 출력을 남길 파일을 연다. stdout 은 받은 줄 그대로, stderr 는 따로.
 *
 * 첫 체험에서 넘겨받은 백엔드의 출력이 어디에도 안 남았다. 이상한 일이 생겨도 되짚을 수 없었다.
 * 쓰기가 실패해도 던지지 않는다 — 기록 때문에 전환이 멈추면 안 된다. 대신 error 에 남긴다.
 *
 * @param {string} dir   run 별 폴더
 * @param {string} name  파일 이름 앞부분 (순번-백엔드)
 * @returns {{file: string, errFile: string, stdout(line): void, stderr(line): void, error: () => string|null}}
 */
export function openOutput(dir, name) {
  const file = join(dir, `${name}.ndjson`);
  const errFile = join(dir, `${name}.stderr.txt`);
  let error = null;

  function append(target, line) {
    if (error) return;
    try {
      mkdirSync(dir, { recursive: true });
      appendFileSync(target, line + '\n', 'utf8');
    } catch (e) {
      error = e.code ?? e.message;
    }
  }

  return {
    file,
    errFile,
    stdout: (line) => append(file, line),
    stderr: (line) => append(errFile, line),
    error: () => error,
  };
}
