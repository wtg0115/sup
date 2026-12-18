// runner.mjs — kind: "cli" 백엔드를 자식 프로세스로 띄우고 NDJSON 을 읽는다.
//
// 이벤트를 올리기만 한다. 해석하지 않는다. 임계값도 거절 카운트도 여기서 안 본다.
// 그건 probe / watchdog / machine 의 일이다.
//
// stdout 파싱은 readline 으로 한다. 직접 split('\n') 하면 청크가 줄 중간에서
// 잘리는 경계 버그가 나중에 재현 안 되는 형태로 터진다.

import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { EventEmitter } from 'node:events';

import { spawnOptions, killTree, resolveCommand, fitPromptArg, DEFAULT_GRACE_MS } from './platform.mjs';

/**
 * 백엔드를 띄운다.
 *
 * 이벤트:
 *   'stdout'  자식의 stdout 한 줄. 해석 전 그대로 — 아래 event/garbage 보다 먼저 난다
 *   'event'   NDJSON 한 줄이 객체로 파싱됐을 때
 *   'garbage' 파싱 못 한 줄. 예외가 아니라 정상 입력이다
 *   'stderr'  자식의 stderr 한 줄
 *   'exit'    {code, signal}
 *   'error'   spawn 실패 등
 *
 * @param {object} backend  검증된 설정의 백엔드 항목 (kind: "cli")
 * @param {string} prompt   첫 프롬프트
 * @param {object} [opts]   {spawnImpl, resolveOpts} — 테스트 주입용
 * @returns {{on, once, off, stop, pid, sessionId, exited}}
 */
export function spawnBackend(backend, prompt, opts = {}) {
  if (!backend || backend.kind !== 'cli') {
    throw new Error(`runner: cli 백엔드가 아니다: ${JSON.stringify(backend?.kind)}`);
  }
  if (typeof prompt !== 'string') {
    throw new Error('runner: prompt 가 문자열이 아니다');
  }

  const spawnImpl = opts.spawnImpl ?? spawn;
  const via = backend.handoff.via;
  if (via !== 'arg' && via !== 'stdin') {
    throw new Error(`runner: cli 백엔드에 쓸 수 없는 handoff.via: ${via}`);
  }

  // 자식 인자는 전부 설정에서 온다: spawn.args, 안전 인자 safety.args, (via 가 arg 면) 프롬프트.
  // 여기서 플래그를 지어내지 않는다 — 전에는 한 도구 전용 플래그를 여기서 붙여 다른 도구에서
  // 전환 순간 죽었다(감사 A2-3). test/safety-args.test.mjs 가 이걸 본다.
  const args = [...backend.spawn.args, ...backend.safety.args];

  const emitter = new EventEmitter();
  let sessionId = null;
  let settled = false;

  let child;
  let argFit = null;
  try {
    // 셸 없이 띄운다. .cmd 셔틀뿐인 명령은 platform 이 셔틀 안의 대상으로 푼다 — 셸로 띄우면
    // 인자로 넘어가는 인계 문서를 셸이 다시 해석한다.
    const target = resolveCommand(backend.spawn.cmd, args, opts.resolveOpts);
    // 인자로 넘길 때는 실제로 띄울 명령줄로 길이를 잰다. 넘치면 앞을 잘랐다는 표시와 함께 줄인다(N16)
    if (via === 'arg') {
      argFit = fitPromptArg(prompt, { cmd: target.cmd, args: target.args, platformName: opts.resolveOpts?.platformName });
      target.args.push(argFit.text);
    }
    child = spawnImpl(target.cmd, target.args, {
      cwd: backend.spawn.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...spawnOptions(),
    });
  } catch (e) {
    // 동기 throw 도 비동기 'error' 와 같은 경로로 흘린다. 호출부가 두 갈래를 안 봐도 되게.
    queueMicrotask(() => emitter.emit('error', e));
    child = null;
  }

  const exited = new Promise((resolveExit) => {
    if (!child) {
      queueMicrotask(() => resolveExit({ code: null, signal: null, spawnFailed: true }));
      return;
    }

    child.on('error', (e) => {
      emitter.emit('error', e);
      if (!settled) {
        settled = true;
        resolveExit({ code: null, signal: null, spawnFailed: true });
      }
    });

    child.on('close', (code, signal) => {
      if (settled) return;
      settled = true;
      emitter.emit('exit', { code, signal });
      resolveExit({ code, signal, spawnFailed: false });
    });
  });

  if (child) {
    child.stdin?.on('error', () => {}); // 자식이 먼저 닫으면 EPIPE 가 난다
    if (via === 'stdin') {
      child.stdin?.write(prompt);
    }
    child.stdin?.end();

    const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      // 해석하기 전의 줄 그대로. index 가 날것 출력 파일에 남긴다 — 파싱 못 한 줄도 남아야 한다
      emitter.emit('stdout', line);
      if (line.trim() === '') return;

      let evt;
      try {
        evt = JSON.parse(line);
      } catch {
        emitter.emit('garbage', line); // 예외가 아니다. 계속 읽는다
        return;
      }
      if (evt === null || typeof evt !== 'object' || Array.isArray(evt)) {
        emitter.emit('garbage', line); // JSON 이긴 한데 이벤트 객체가 아니다
        return;
      }

      // 전환 시퀀스에서 세션 파일을 직접 지정하는 데 쓴다.
      if (sessionId === null && typeof evt.session_id === 'string') {
        sessionId = evt.session_id;
      }

      emitter.emit('event', evt);
    });

    const errRl = readline.createInterface({ input: child.stderr, crlfDelay: Infinity });
    errRl.on('line', (line) => emitter.emit('stderr', line));
  }

  return {
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    off: emitter.off.bind(emitter),

    pid: () => child?.pid ?? null,
    sessionId: () => sessionId,
    exited,
    // 인자로 넘긴 프롬프트를 길이 한도에 맞춰 줄였나. via 가 stdin 이면 null
    argFit,

    /**
     * 자식과 그 자손을 끊는다. 정상 경로에서는 쓰지 않는다 —
     * 한 번의 호출이 한 턴이라 알아서 끝난다. watchdog 과 hang 대응 전용이다.
     */
    async stop(graceMs = DEFAULT_GRACE_MS) {
      // pid 가 없으면(띄우지 못했거나 테스트의 가짜 자식) 신호를 보낼 수 없다. 유예 안에 끝나면 끝난 것,
      // 아니면 모름이다 — 전에는 무조건 killed: false 를 돌려줬다. 부르는 쪽은 true 일 때만 끝났다고 본다
      if (!child?.pid) {
        child?.kill?.(); // 띄우다 실패한 실물이면 아무 일도 안 한다. 가짜 자식은 이걸로 끝난다
        const done = await Promise.race([
          exited.then(() => true),
          new Promise((r) => setTimeout(() => r(false), graceMs).unref?.()),
        ]);
        return { killed: done ? true : null, forced: false, scope: 'leader' };
      }
      return killTree(child.pid, graceMs, { leaderExited: settled });
    },
  };
}
