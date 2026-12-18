// api-runner.mjs — kind: "api" 백엔드에 요청을 보내고 스트림 응답을 읽는다.
//
// runner 와 같은 모양을 낸다. index 는 kind 로 둘 중 하나를 고를 뿐이고
// 그 뒤로는 같은 코드로 다룬다 — on('event'), on('exit'), on('error'), stop().
//
// CLI 는 "떴다 죽는 것"이고 API 는 "요청마다 새로"다. 대응은 이렇다:
//
//   runner                  api-runner
//   자식 프로세스 1개        요청 1회
//   stdout NDJSON 한 줄      응답 본문 NDJSON 한 줄
//   exit code 0              2xx 응답 본문을 끝까지 읽음
//   exit code ≠ 0            2xx 가 아닌 응답. status 를 같이 싣는다
//   spawn 실패 (ENOENT)      연결 실패 (ECONNREFUSED 등). 'error'
//   kill                     요청 abort
//
// 이벤트를 해석하지 않는다. 사용률이 없는 게 정상이고(probe: null), 세션 id 도 없다.
// 인계는 기록 파일이 아니라 messages[0] 으로 넘어온다.
//
// v0.1 에서 이 경로의 목적은 실용이 아니라 검증이다. CLI 두 개만으로 만들면
// CLI 전용 설계가 되고 있어도 모른다. 그래서 요청 모양은 가장 단순한 하나만 쓴다 —
// model, messages, stream 세 키. 백엔드별 옵션은 넣지 않는다.

import { EventEmitter } from 'node:events';
import readline from 'node:readline';
import { Readable } from 'node:stream';

// fetch 는 연결 실패를 "fetch failed" 하나로 뭉쳐 던지고 진짜 원인은 cause 에 둔다.
// index 는 code 를 로그에 남기므로 그걸 꺼내 올린다 — runner 의 ENOENT 와 같은 자리다.
function toError(e) {
  const cause = e?.cause;
  const err = new Error(`api-runner: 요청 실패: ${cause?.message ?? e?.message ?? String(e)}`, {
    cause: e,
  });
  err.code = cause?.code ?? e?.code ?? null;
  return err;
}

/**
 * 요청을 보낸다.
 *
 * 이벤트:
 *   'stdout'  본문 한 줄. 해석 전 그대로 — runner 의 stdout 과 같은 자리
 *   'event'   본문 NDJSON 한 줄이 객체로 파싱됐을 때
 *   'garbage' 파싱 못 한 줄. 예외가 아니라 정상 입력이다
 *   'exit'    {code, signal, status}  code 0 = 본문 완독, 1 = 2xx 아님, null = stop() 으로 끊음
 *   'error'   연결 실패, 본문을 읽다 끊김
 *
 * exit 와 error 는 합쳐서 한 번만 난다.
 *
 * @param {object} backend  검증된 설정의 백엔드 항목 (kind: "api")
 * @param {string} prompt   첫 프롬프트. 인계 문서면 그대로 messages[0] 이 된다
 * @param {object} [opts]   {fetchImpl} — 테스트 주입용
 * @returns {{on, once, off, stop, pid, sessionId, exited}}
 */
export function startApiBackend(backend, prompt, opts = {}) {
  if (!backend || backend.kind !== 'api') {
    throw new Error(`api-runner: api 백엔드가 아니다: ${JSON.stringify(backend?.kind)}`);
  }
  if (typeof prompt !== 'string') {
    throw new Error('api-runner: prompt 가 문자열이 아니다');
  }
  // handoff.via 가 전달 방식을 가른다. 요청으로 넘길 수 있는 건 messages 하나다.
  if (backend.handoff?.via !== 'messages') {
    throw new Error(`api-runner: api 백엔드에 쓸 수 없는 handoff.via: ${backend.handoff?.via}`);
  }

  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const emitter = new EventEmitter();
  const controller = new AbortController();
  let aborted = false;
  let settled = false;

  let resolveExit;
  const exited = new Promise((r) => {
    resolveExit = r;
  });

  // 늦게 온 두 번째 신호가 전이를 또 일으키면 안 된다.
  function settle(kind, payload) {
    if (settled) return;
    settled = true;
    if (kind === 'error') {
      emitter.emit('error', payload);
      resolveExit({ code: null, signal: null, status: null, spawnFailed: true });
    } else {
      emitter.emit('exit', payload);
      resolveExit({ ...payload, spawnFailed: false });
    }
  }

  // 우리가 끊은 거면 stop() 이 이미 exit 를 냈다. 뒤따라오는 abort 오류는 실패가 아니다.
  function fail(e) {
    if (!aborted) settle('error', toError(e));
  }

  // 호출부가 리스너를 붙인 뒤에 신호가 나가야 한다. 첫 await 전까지는 아무것도 안 낸다.
  (async () => {
    let res;
    try {
      res = await fetchImpl(backend.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: backend.model,
          messages: [{ role: 'user', content: prompt }],
          stream: true,
        }),
        signal: controller.signal,
      });
    } catch (e) {
      fail(e);
      return;
    }

    if (!res.ok) {
      // 연결은 됐는데 상대가 거절했다. 프로세스가 떴다가 비정상 종료한 것에 해당한다.
      await res.body?.cancel().catch(() => {});
      settle('exit', { code: 1, signal: null, status: res.status });
      return;
    }

    try {
      if (res.body) {
        // 청크가 줄 중간에서 잘리므로 runner 와 같이 readline 으로 읽는다.
        const rl = readline.createInterface({ input: Readable.fromWeb(res.body), crlfDelay: Infinity });
        for await (const line of rl) {
          if (aborted) return; // stop() 뒤에 남은 줄은 올리지 않는다
          emitter.emit('stdout', line); // 해석 전 그대로. runner 와 같은 자리
          if (line.trim() === '') continue;

          let evt;
          try {
            evt = JSON.parse(line);
          } catch {
            emitter.emit('garbage', line); // 예외가 아니다. 계속 읽는다
            continue;
          }
          if (evt === null || typeof evt !== 'object' || Array.isArray(evt)) {
            emitter.emit('garbage', line); // JSON 이긴 한데 이벤트 객체가 아니다
            continue;
          }
          emitter.emit('event', evt);
        }
      }
    } catch (e) {
      fail(e);
      return;
    }

    settle('exit', { code: 0, signal: null, status: res.status });
  })();

  return {
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    off: emitter.off.bind(emitter),

    pid: () => null, // 프로세스가 없다
    sessionId: () => null, // 세션 개념이 없다. 인계는 messages 로 온다
    exited,

    /**
     * 요청을 끊는다. graceMs 는 받기만 한다 — 연결에는 유예 종료라는 단계가 없다.
     * runner.stop 과 같은 모양을 돌려준다.
     *
     * 끊는 즉시 exit 를 낸다. 읽던 스트림이 abort 를 오류로 올리는지에 기대지 않는다.
     */
    async stop() {
      if (settled) return { killed: false, forced: false };
      aborted = true;
      controller.abort();
      settle('exit', { code: null, signal: 'abort', status: null });
      return { killed: true, forced: true };
    },
  };
}
