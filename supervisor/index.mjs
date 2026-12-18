// index.mjs — 진입점. 이벤트를 받아 machine 에 넣고, 돌아온 action 을 실행한다.
//
// 여기만 양쪽을 안다. machine 은 판단만 하고, runner 는 이벤트를 올리기만 한다.
//
// v0.1 은 수동 트리거만이다. 임계값 자동 전환은 안 붙어 있다 —
// 자동 감지와 전환을 동시에 디버깅하면 뭐가 틀렸는지 못 가른다.
// switch 명령 하나로 전환이 되는지부터 보고, 되면 트리거만 갈아끼운다.

import readline from 'node:readline';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { dirname, join, resolve } from 'node:path';
import { readFileSync, realpathSync, statSync } from 'node:fs';

import * as config from './config.mjs';
import * as machine from './machine.mjs';
import * as probe from './probe.mjs';
import * as watchdog from './watchdog.mjs';
import * as activity from './activity.mjs';
import { spawnBackend } from './runner.mjs';
import { startApiBackend } from './api-runner.mjs';
import { createLogger, openOutput } from './log.mjs';
import { createNarrator, localTime, stateWord } from './narrate.mjs';
import { graceMsFor, transcriptDir, projectSlug, isAlive, STOP_SIGNALS } from './platform.mjs';
import * as handoff from './handoff.mjs';
import { notify, channelFor, cooldownTitle, failedTitle } from './notify.mjs';
import { isMain } from './is-main.mjs';
import { findOldNames, describe as describeOldNames, readEnvFiles } from './env-names.mjs';

const DEFAULT_CONFIG = fileURLToPath(new URL('../config/backends.json', import.meta.url));

/**
 * 생존 신호 주기. 읽는 쪽은 이 값의 세 배가 지나면 끊긴 것으로 본다.
 *
 * 짧게 잡으면 로그가 신호로만 불어나고, 길게 잡으면 죽은 걸 늦게 안다.
 * 10초면 사람이 화면을 보다가 "멈췄나" 싶을 때쯤 이미 표시가 바뀐다.
 */
export const HEARTBEAT_MS = 10_000;

/**
 * 프리셋 파일은 설정 파일의 형제로 찾는다.
 *
 * 체인이 그 설정의 백엔드 id 를 가리키므로 둘은 한 쌍이다. 설정만 다른 데로
 * 돌려놓고 프리셋을 기본 위치에서 읽으면 있지도 않은 백엔드를 가리키는 체인이 된다.
 */
export function presetsPathFor(configPath) {
  return process.env.SUPERVISOR_PRESETS ?? join(dirname(configPath), 'presets.json');
}

// ---- classify: 벤더 이벤트를 상태 머신이 아는 트리거로 번역한다 ----------------

/**
 * 순수 함수다. 상태를 읽기만 하고 바꾸지 않는다.
 *
 * 현재 상태를 받는 이유: exit_ok 와 turn_done 은 둘 다 exit code 0 이라
 * 같은 사건이고, 어느 쪽인지는 지금이 running 인지 draining 인지를 봐야 갈린다.
 *
 * @param {object} evt        {kind: 'event'|'exit'|'error', ...}
 * @param {object|null} reading
 * @param {number} denials
 * @param {object} backend
 * @param {string} stateName
 * @returns {string|null} 트리거. 전이를 일으키지 않는 줄이면 null
 */
export function classify(evt, reading, denials, backend, stateName, opts = {}) {
  const maxDenials = opts.maxDenials ?? 3;

  if (evt.kind === 'error') return 'exit_fail';

  if (evt.kind === 'exit') {
    if (evt.code !== 0) return 'exit_fail';
    return stateName === 'draining' ? 'turn_done' : 'exit_ok';
  }

  if (evt.kind === 'event') {
    // running 에서만 본다. 이미 draining 이면 다시 발행하지 않는다 — 중복 전이가 된다.
    if (stateName !== 'running') return null;

    // 자식이 우회를 반복하는 쪽이 더 급하다. 한도보다 먼저 본다.
    if (watchdog.limitReached(denials, maxDenials)) return 'denial_limit';

    // probe 가 없는 백엔드는 사후 감지뿐이다. reading 도 null 이라 애초에 안 걸린다.
    if (backend?.probe && probe.exceeded(reading, backend.probe.threshold)) {
      return 'threshold';
    }
    return null;
  }

  return null;
}

// ---- 백엔드 선택 ------------------------------------------------------------

/**
 * 이번 run 의 후보를 우선순위 순으로. 순서를 정하는 곳은 여기 하나다.
 *
 * 체인이 있으면 그것이 priority 를 덮어쓴다. 체인은 id 를 나열하는 데이터고
 * 코드는 그 배열의 자리만 본다 — 어떤 id 인지는 모른다.
 *
 * 체인에 없는 백엔드는 이번 run 의 후보가 아니다. 거꾸로 체인에 명시됐으면
 * priority: null 이어도 후보다 — 테스트 백엔드를 의도적으로 쓰는 경우가 그것이다.
 * priority 는 "보통 이 순서로 쓴다"는 기본값일 뿐이라 명시적 지정을 이길 이유가 없다.
 */
export function candidateOrder(backends, chain = null) {
  if (!chain) {
    return backends.filter((b) => b.priority !== null).sort((a, b) => a.priority - b.priority);
  }
  return backends
    .filter((b) => chain.includes(b.id))
    .sort((a, b) => chain.indexOf(a.id) - chain.indexOf(b.id));
}

/**
 * 자동 전환 후보 중 다음 것. 없으면 null.
 * 런타임 상태(cooldownUntil, 이번 전환에서 이미 시도한 것)에 의존하므로
 * config 가 아니라 여기 산다.
 */
export function nextBackend(backends, now, exclude = [], chain = null) {
  return (
    candidateOrder(backends, chain)
      .filter((b) => !exclude.includes(b.id))
      .filter((b) => !b.cooldownUntil || b.cooldownUntil <= now)[0] ?? null
  );
}

/**
 * 가장 이른 cooldown 해제 시각. 추정값이면 source 가 'guess' 다.
 *
 * 후보 집합은 nextBackend 와 같아야 한다. 체인 덕에 후보가 된 백엔드를 여기서
 * 빼면 "깨울 시각을 모른다"가 되어 sleep_until_reset 이 타이머를 안 건다.
 */
export function earliestReset(backends, now, chain = null) {
  const candidates = candidateOrder(backends, chain)
    .filter((b) => b.cooldownUntil)
    .sort((a, b) => a.cooldownUntil - b.cooldownUntil);

  if (candidates.length === 0) return null;
  const first = candidates[0];
  return {
    backend: first.id,
    at: first.cooldownUntil,
    source: first.cooldownSource ?? 'guess',
    inMs: Math.max(0, first.cooldownUntil - now),
  };
}

// ---- runner 선택 -----------------------------------------------------------

// kind 가 코드 경로를 가르는 유일한 분기다. 백엔드 id 로 고르는 곳은 만들지 않는다 —
// 그래야 백엔드 추가가 설정 항목 하나로 끝난다(KB B8.4 규칙 5).
// 두 runner 는 같은 모양({on, stop, sessionId, ...})을 내므로 여기서 고른 뒤로는 경로가 안 갈린다.
export const STARTERS = Object.freeze({ cli: spawnBackend, api: startApiBackend });

/** 이 백엔드를 띄울 함수. 표에 없는 kind 면 던진다 — 조용히 건너뛰면 "왜 안 불리지"가 된다. */
export function starterFor(backend) {
  const kind = backend?.kind;
  if (!Object.hasOwn(STARTERS, kind)) {
    throw new Error(`index: 띄울 줄 모르는 kind ${JSON.stringify(kind)}`);
  }
  return STARTERS[kind];
}

// ---- supervisor ------------------------------------------------------------

export function createSupervisor(cfg, opts = {}) {
  const rawLog = opts.logger ?? createLogger({ file: opts.logFile ?? null, echo: opts.echo ?? false });

  /**
   * 기록을 못 쓰면 멈춘다(09-28 외부 감사 N12). 전에는 첫 전이의 기록이 실패하면 상태만 running 이 되고
   * 자식은 안 떠서 "자식 없는 running" 이 남았다. 판단 기준: transition·action·heartbeat·reading·activity
   * 다섯 종류가 한 파일에 쓰이므로 하나라도 실패하면 기록 전체가 깨진 것으로 본다. 그 뒤로는 새 자식을
   * 안 띄우고 전이도 안 한다. 부르는 쪽(CLI)은 onFatal 을 받아 지금 자식을 끊고 실패로 끝낸다.
   */
  function onLogBroken(e) {
    if (state.logBroken) return;
    state.logBroken = e?.code ?? e?.message ?? String(e);
    process.stderr.write(`[supervisor] 기록을 못 쓴다 (${state.logBroken}) — 새 일을 시키지 않고 멈춘다\n`);
    opts.onFatal?.({ reason: 'log_write_failed', error: state.logBroken });
  }
  const log = {
    records: () => rawLog.records?.() ?? [],
  };
  for (const kind of ['transition', 'reading', 'action', 'heartbeat', 'activity']) {
    log[kind] = (fields) => {
      if (state.logBroken) throw new Error(`log: 기록이 깨진 뒤다 (${state.logBroken})`);
      try {
        return rawLog[kind](fields);
      } catch (e) {
        onLogBroken(e);
        throw e;
      }
    };
  }
  const now = opts.now ?? (() => Date.now());

  // 타이머도 주입받는다. cooldown 해제·drain 상한·첫 이벤트 대기가 전부 여기를 거친다.
  // 안 그러면 "타이머가 실제로 울리는가" 를 확인하는 방법이 실제 시간을 기다리는 것뿐이고,
  // 그렇게 쓴 테스트는 느린 기계에서 흔들린다. 기본값은 전역 타이머라 운용 동작은 그대로다.
  const setTimer = opts.setTimer ?? ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h) => clearTimeout(h));

  // 생존 신호는 상태 타이머와 따로 둔다. 같은 주입점을 쓰면 "깨울 시각이 없으면
  // 타이머를 안 건다" 같은 단언이 heartbeat 때문에 흐려진다.
  const heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_MS;
  const setBeat = opts.setBeat ?? ((fn, ms) => setInterval(fn, ms));
  const clearBeat = opts.clearBeat ?? ((h) => clearInterval(h));

  // 테스트 주입용. 각 runner 는 자기 것만 본다.
  const runnerOpts = {
    ...(opts.spawnImpl ? { spawnImpl: opts.spawnImpl } : {}),
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
  };
  // 알림을 쓸 곳. TTY 가 아니면 notify 가 이스케이프를 안 쓴다.
  const notifyStream = opts.notifyStream ?? process.stderr;

  // 이번 run 의 프리셋. null 이면 priority 순으로 돈다.
  // 설정이 아니라 opts 로 받는다 — 프리셋은 backends.json 이 아닌 별도 파일에서 오고,
  // 어느 것을 쓸지는 명령줄이 정한다.
  // 인계 문서를 남길 곳. null 이면 안 남긴다(테스트 기본값). CLI 는 기록 파일 옆 handoffs/ 를 준다.
  const handoffDir = opts.handoffDir ?? null;
  // 자식의 날것 출력을 남길 곳. null 이면 안 남긴다(테스트 기본값). CLI 는 기록 파일 옆 output/ 을 준다.
  // 첫 체험에서 넘겨받은 백엔드의 출력이 어디에도 안 남아 되짚을 수 없었다(09-26).
  const outputDir = opts.outputDir ?? null;

  const preset = opts.preset ?? null;
  const presetChain = preset?.chain ?? null;

  // 런타임 상태를 붙인 백엔드 사본. 설정 원본은 안 건드린다.
  const backends = cfg.backends.map((b) => ({ ...b, cooldownUntil: null, cooldownSource: null }));

  // 이 supervisor 가 실제로 쓰는 설정. run 이 시작하는 전이에 싣는다.
  // 09-26 체험에서 모니터는 기본 설정 파일을 읽어 90%·95% 선을 그렸는데, 실제 판단은
  // 체험용 설정의 1% 였다. 화면이 판단과 다른 값을 그리지 않게 로그가 말하게 한다.
  const settings = {
    config_file: opts.configFile ?? null,
    thresholds: Object.fromEntries(
      backends.map((b) => [
        b.id,
        b.probe?.threshold ? { short: b.probe.threshold.short, long: b.probe.threshold.long } : null,
      ]),
    ),
  };

  const state = {
    name: 'idle',
    backend: null, // 지금 도는 백엔드
    denials: 0,
    lastReading: null,
    prompt: null,
    handoff: null, // make_handoff 가 채운다
    tried: [], // 이번 전환 시퀀스에서 이미 시도한 것
    banned: [], // 이번 run 동안 후보에서 뺀 것 (watchdog)
    switchReason: null, // 지금 전환의 사유. 인계 머리말과 cooldown 기록을 가른다
    lastExitCode: null,
    run: null, // 지금 도는 runner 핸들
    sleepTimer: null,
    firstEventTimer: null,
    drainTimer: null,
    drainStartedAt: null, // drain 상한을 잰 기준. stop 이 남은 시간을 여기서 계산한다
    drainCut: null, // drain 상한에 끊고 넘길 때만. 인계 머리말과 make_handoff 줄이 말한다
    pendingKill: null, // 끊고 결과를 기다리는 중이면 그 약속. stop 이 받아 간다
    stopping: false, // stop 이 불렸다. 그 뒤로는 어떤 전이도 안 일어난다(N4)
    stopPromise: null,
    epoch: 0, // 전이마다 오른다. 큐에 남은 action 이 지난 전이 몫인지 가른다
    ignored: [], // stop 뒤에 와서 무시한 전이
    outputErrors: [], // 자식 출력 원본을 못 남긴 것(N12)
    logBroken: null, // 기록을 못 쓴 이유. 있으면 새 일을 안 시킨다(N12)
    beatTimer: null,
    runId: null, // run 시작 시각. 인계 문서 폴더 이름
    handoffSeq: 0, // 이번 run 의 인계 순번
    spawnSeq: 0, // 이번 run 에서 띄운 자식 순번. 날것 출력 파일 이름
    failure: null, // 실패를 알아챈 자리가 이유를 두고 간다. log_failure 가 싣고 비운다
  };

  /**
   * 생존 신호 한 줄. 주기적으로, 그리고 끝날 때 final 로 한 번.
   *
   * 여기서 남기는 것은 "이 프로세스가 이 시각에 살아 있었다"뿐이다.
   * 무슨 일이 있었는지는 앞의 세 kind 가 이미 적는다.
   */
  function beat({ final = false, reason = null, ...extra } = {}) {
    log.heartbeat({
      pid: process.pid,
      state: state.name,
      backend: state.backend?.id ?? null,
      final,
      reason,
      child_pid: state.run?.pid?.() ?? null,
      ...extra,
    });
  }

  function startBeatSafe() {
    try {
      beat();
    } catch {
      // guardedLog 가 멈춤을 알렸다
    }
  }

  function startBeat() {
    if (state.beatTimer !== null) return;
    state.beatTimer = setBeat(() => startBeatSafe(), heartbeatMs);
    state.beatTimer?.unref?.();
  }

  function stopBeat() {
    if (state.beatTimer === null) return;
    clearBeat(state.beatTimer);
    state.beatTimer = null;
  }

  const listeners = [];
  const onTransition = (fn) => listeners.push(fn);

  // action 은 순서대로 하나씩 끝내야 한다. make_handoff 가 extract 를 기다리므로
  // 비동기이고, 그게 끝나기 전에 spawn_next 가 돌면 인계 문서가 빈 채로 나간다.
  let chain = Promise.resolve();

  function enqueue(fn) {
    chain = chain.then(fn).catch((e) => {
      process.stderr.write(`[supervisor] action 실행 실패: ${e?.message ?? e}\n`);
    });
    return chain;
  }

  function reasonFor(trigger) {
    if (trigger === 'denial_limit') {
      return { kind: 'watchdog', count: state.denials };
    }
    if (trigger === 'exit_fail') {
      return { kind: 'crash', code: state.lastExitCode };
    }
    if (trigger === 'threshold') {
      const b = state.lastReading
        ? probe.breach(state.lastReading, state.backend?.probe?.threshold ?? {})
        : null;
      return b
        ? { kind: 'threshold', window: b.window, utilization: b.utilization, resetsAt: b.resetsAt }
        : { kind: 'manual' };
    }
    return null;
  }

  /**
   * 전이 하나. stop 뒤에는 어떤 전이도 안 일어난다 — 뒤늦게 온 exit·이벤트가 일으키려던 전이는
   * ignored 에 모아 마지막 생존 신호에 싣는다. 전에는 draining 중 stop 을 불러도 턴이 끝나며
   * turn_done 이 spawn_next 를 먼저 큐에 넣어, stop 뒤에 새 백엔드가 떴다(09-28 외부 감사 N4).
   *
   * 기록을 못 쓰면 상태를 안 바꾸고 action 도 안 한다(N12). 기록이 판단의 유일한 흔적이라,
   * 못 남긴 채 자식을 띄우면 status·모니터가 사실과 다른 것을 보여 준다.
   */
  function fire(trigger) {
    const from = state.name;
    if (state.stopping || state.logBroken) {
      state.ignored.push({ trigger, state: from, at: new Date(now()).toISOString() });
      return;
    }
    const { state: to, actions } = machine.next(from, trigger);

    try {
      log.transition({
        from,
        to,
        trigger,
        backend: state.backend?.id ?? null,
        actions,
        ...(from === 'idle' && to === 'running' ? { settings } : {}),
      });
    } catch {
      return; // guardedLog 가 이미 멈춤을 알렸다. 상태는 그대로 둔다
    }

    state.name = to;
    state.epoch += 1;
    const epoch = state.epoch;

    const reason = reasonFor(trigger);
    if (reason) state.switchReason = reason;

    if (from === 'draining' && to !== 'draining') clearDrainTimer();
    if (to === 'draining') armDrainTimer();

    for (const fn of listeners) fn({ from, to, trigger, actions });

    enqueue(async () => {
      for (const action of actions) {
        // 그 사이 다른 전이가 났거나(끊기 실패 → stop_failed) stop 이 불렸으면 나머지는 안 한다
        if (state.epoch !== epoch || state.stopping || state.logBroken) break;
        await execute(action);
      }

      // evaluating 은 판단하지 않는다. 재시도 가능 여부는 여기서 후보 목록을 보고
      // 정하고, 그 결과를 spawn 또는 no_backend 로 발행한다.
      if (state.name === 'evaluating' && state.epoch === epoch) decideEvaluating();
    });
  }
  function decideEvaluating() {
    if (state.name !== 'evaluating') return; // 그 사이 다른 전이가 있었다
    fire(nextBackend(backends, now(), excluded(), presetChain) ? 'spawn' : 'no_backend');
  }

  function excluded() {
    return [...state.tried, ...state.banned];
  }

  /**
   * spawn_next 기록에 붙일 프리셋 표시.
   *
   * 고른 백엔드와 그 근거를 같은 줄에 남긴다. 나중에 "이 전환이 왜 이 순서였지"를
   * 재구성하려면 무엇을 골랐는지만으로는 부족하고 후보 순서가 같이 있어야 한다.
   * 로그 종류는 셋(transition/reading/action) 그대로다 — 넷째를 만들지 않는다.
   */
  function presetDetail() {
    return preset ? { preset: preset.id, chain: [...preset.chain] } : { preset: null };
  }

  // 설계 4.8 표 그대로. 표에 없는 action 이 오면 던진다 —
  // machine 과 여기가 어긋난 채로 조용히 돌면 "왜 전환이 안 되지"가 된다.
  function execute(action) {
    switch (action) {
      case 'spawn_next':
        return doSpawnNext();
      case 'retire':
        return doRetire();
      case 'make_handoff':
        return doMakeHandoff();
      case 'stop_child':
        return doStopChild();
      case 'notify_cooldown':
        return doNotifyCooldown();
      case 'sleep_until_reset':
        return doSleepUntilReset();
      case 'log_failure':
        return doLogFailure();
      case 'notify_failed':
        return doNotifyFailed();
      default:
        throw new Error(`index: 실행할 줄 모르는 action ${JSON.stringify(action)}`);
    }
  }

  // ---- draining ----
  //
  // draining 은 "다음 호출을 안 한다"이지 "죽인다"가 아니다. 죽이면 마지막 턴이
  // 기록 파일에 flush 안 된 상태로 인계 문서를 만들게 된다.
  // 다만 자식이 영영 안 끝나면 supervisor 가 멈추므로 상한을 둔다.
  // 상한은 CLI 안에서 이어지는 호출까지 막는 게 아니다 — 자식이 스스로 끝내길 기다리다 끊을 뿐이다.

  function clearDrainTimer() {
    if (state.drainTimer) {
      clearTimer(state.drainTimer);
      state.drainTimer = null;
    }
  }

  /**
   * 자식을 끊고 결과를 기다린 뒤 다음을 정한다. 끝났다고 확인되면(killed === true) onConfirmed,
   * 아니면 stop_failed 로 멈춘다. 전에는 끊기만 하고 기다리지도 결과를 보지도 않은 채 다음을
   * 띄웠다(09-28 외부 감사 N3) — 이전 자식이 살아 있는 동안 다음 자식이 같은 폴더에서 돌 수 있었다.
   * 기다리는 동안 이 자식의 늦은 exit 는 무시된다(state.run 을 먼저 비웠다).
   */
  function killThen(run, why, onConfirmed) {
    const { ms, source } = graceMsFor(cfg.grace_ms);
    const p = (async () => {
      let res;
      try {
        res = await run.stop(ms);
      } catch (e) {
        res = { killed: null, error: e?.message ?? String(e) };
      }
      const stopped = { grace_ms: ms, grace_source: source, estimated: true, ...res };
      if (state.pendingKill === p) state.pendingKill = null;
      if (state.stopping || state.logBroken) return stopped; // stop 이 결과를 넘겨받아 마지막 신호에 싣는다
      if (res.killed === true) onConfirmed(stopped);
      else {
        state.failure = { reason: `${why}_unconfirmed`, stopped };
        fire('stop_failed');
      }
      return stopped;
    })();
    state.pendingKill = p;
    return p;
  }

  function armDrainTimer() {
    clearDrainTimer();
    state.drainStartedAt = now();
    state.drainTimer = setTimer(() => {
      state.drainTimer = null;
      if (state.name !== 'draining' || state.stopping) return;

      const run = state.run;
      state.run = null; // 버린 자식의 뒤늦은 exit 가 두 번째 전이를 일으키면 안 된다
      const cut = (stopped) => {
        // 마지막 턴이 끊겼다. 인계 머리말과 make_handoff 줄이 이걸 말한다
        state.drainCut = { drain_timeout_ms: cfg.drain_timeout_ms, stopped };
        fire('drain_timeout');
      };
      if (!run) cut(null);
      else killThen(run, 'drain_timeout', cut);
    }, cfg.drain_timeout_ms);
    state.drainTimer.unref?.();
  }
  // ---- action 구현 ----

  /**
   * 물러나는 백엔드를 처리한다. 전환 사유마다 다르다.
   *
   *   threshold / manual  한도 문제다. cooldown 을 기록한다
   *   watchdog            한도와 무관하다. cooldown 대신 이번 run 동안 후보에서 뺀다.
   *                       같은 벽에 다시 박을 이유가 없다
   *   crash               한도와 무관하다. 아무것도 안 한다 — 재시도 여지를 남긴다
   *
   * cooldown 을 쓸 때는 정확한 reset 을 받았는지 추정했는지를 구분해 남긴다.
   * 표시가 없으면 나중에 추정치를 실측값으로 착각한다.
   */
  function retire(backend, reason) {
    if (!backend) return null;

    if (reason?.kind === 'watchdog') {
      if (!state.banned.includes(backend.id)) state.banned.push(backend.id);
      return null;
    }
    if (reason?.kind === 'crash') return null;

    if (reason?.kind === 'threshold' && reason.resetsAt) {
      backend.cooldownUntil = reason.resetsAt * 1000;
      backend.cooldownSource = 'exact';
    } else if (backend.cooldown_guess_sec) {
      backend.cooldownUntil = now() + backend.cooldown_guess_sec * 1000;
      backend.cooldownSource = 'guess';
    } else {
      return null; // 언제 풀리는지 모른다. 거짓 시각을 지어내지 않는다
    }
    return backend.cooldownSource;
  }

  /**
   * 물러나는 백엔드를 쉬게 한다. 전이가 선언한 action 이다(turn_done, denial_limit).
   *
   * 전에는 make_handoff 안에서 하고 log_failure 로 남겼다 — 정상 전환인데 실패가 찍혔고,
   * 전이가 선언한 목록과 실제로 실행한 것이 달랐다(09-26 체험). 실패가 아니라 은퇴다.
   * 언제까지 쉬는지 모르면(사유가 watchdog, 추정치도 없음) until 은 null 이다.
   */
  function doRetire() {
    const outgoing = state.backend;
    const reason = state.switchReason ?? { kind: 'manual' };
    const cooldownSource = retire(outgoing, reason);
    log.action({
      action: 'retire',
      backend: outgoing?.id ?? null,
      cooldownSource,
      detail: {
        reason: reason.kind,
        until: cooldownSource ? outgoing.cooldownUntil : null,
        banned: outgoing ? state.banned.includes(outgoing.id) : false,
      },
    });
  }

  /**
   * 실패를 남긴다. 이유는 그 실패를 알아챈 자리가 state.failure 에 두고 간다 —
   * 알아챈 자리에서 따로 줄을 남기면 전이가 선언하지 않은 action 줄이 생기고,
   * 같은 실패가 두 줄이 된다(spawn 오류가 그랬다).
   */
  function doLogFailure() {
    const detail = state.failure ?? { reason: 'unknown' };
    state.failure = null;
    log.action({ action: 'log_failure', backend: state.backend?.id ?? null, detail });
  }

  async function doMakeHandoff() {
    const outgoing = state.backend;
    const reason = state.switchReason ?? { kind: 'manual' };

    // 이번 전환 시퀀스의 시도 목록을 새로 연다. 나가는 쪽만 빼고 시작한다 —
    // 이전 전환에서 썼던 백엔드는 cooldown 이 판단하지, tried 가 판단하지 않는다.
    state.tried = outgoing ? [outgoing.id] : [];

    const incoming = nextBackend(backends, now(), excluded(), presetChain);
    const { file: sessionFile, lookup } = sessionFileForBackend(outgoing);

    // extract 가 실패해도 던지지 않는다. 인계 없이라도 전환은 계속돼야 한다.
    // 문서는 run 별 폴더에 순번을 붙여 남긴다 — 사람이 "인계가 말이 되는지" 읽을 수 있게(09-26).
    state.handoffSeq += 1;
    const name = `${state.handoffSeq}-${fileSafe(outgoing?.id)}-to-${fileSafe(incoming?.id)}.md`;
    const built = await handoff.build({
      sessionFile,
      from: outgoing?.id ?? null,
      to: incoming?.id ?? null,
      reason,
      lookup,
      log,
      save: handoffDir ? (text) => handoff.saveHandoff(join(handoffDir, state.runId), name, text) : null,
      drainCut: state.drainCut,
    });
    state.drainCut = null;

    state.handoff = {
      from: outgoing?.id ?? null,
      reason: reason.kind,
      prompt: built.prompt,
      extractOk: built.extract.ok,
    };
  }

  /**
   * 백엔드 설정의 transcript_rel 과 그 세션 id 로 기록 파일 경로를 만든다.
   *
   * transcript_rel 은 부모 폴더까지만 담는다. 그 아래 작업 디렉터리별 폴더 이름은
   * spawn.cwd 에서 계산한다 — 설정에 박아두면 다른 프로젝트에서 그대로 틀린다.
   *
   * 어떻게 찾았는지(lookup)는 make_handoff 줄에 싣는다. 여기서 따로 줄을 남기면 전이가
   * 선언하지 않은 action 이 찍힌다(09-26).
   *
   * @returns {{file: string|null, lookup: object|null}}
   */
  function sessionFileForBackend(backend) {
    const rel = backend?.handoff?.transcript_rel;
    const cwd = backend?.spawn?.cwd;
    const sessionId = state.run?.sessionId?.() ?? state.lastSessionId ?? null;
    if (!rel || !cwd || !sessionId) return { file: null, lookup: null };

    // 설정의 경로와, 링크를 따라간 실제 경로 둘 다 본다. 링크를 cwd 로 준 자식의
    // process.cwd() 는 실제 경로라(09-25 WSL 확인) 자식이 그걸로 폴더를 만들면 이름이
    // 갈린다. macOS 는 /tmp·/var 자체가 링크다. 설정 경로를 먼저 본다 — 지금까지 맞던 경우는 그대로.
    // 그래도 안 되면 session id 로 뒤진다 — 폴더 이름 규칙은 실물 CLI 의 것을 흉내 낸 것이라
    // 바뀔 수 있다(09-26). 뒤져서 찾았으면 따로 남긴다. 조용히 메우면 규칙이 어긋났다는 게 묻힌다.
    const root = transcriptDir(rel);
    const names = [...new Set([cwd, realCwd(cwd)].filter(Boolean))].map((c) => projectSlug(c));
    const found = handoff.findSessionFile(root, names, sessionId);
    if (found.file) {
      const lookup = found.via === 'scan' ? { via: 'scan', found: found.file, expected: found.tried } : null;
      return { file: found.file, lookup };
    }

    // 못 찾아도 넘어간다. 인계가 없다고 전환까지 막지 않는다 — 대신 handoff 가 첫 줄에 크게 적는다.
    return {
      file: handoff.sessionFileFor(found.tried[0], sessionId),
      lookup: { via: 'missing', dirs: found.tried, scanned: root },
    };
  }

  function fileSafe(id) {
    return String(id ?? 'none').replace(/[^A-Za-z0-9._-]/g, '-');
  }

  function realCwd(p) {
    try {
      return realpathSync(p);
    } catch {
      return null; // 없는 경로면 설정 경로만 본다
    }
  }

  async function doSpawnNext() {
    // stop 뒤나 기록이 깨진 뒤에는 새 자식을 띄우지 않는다(N4·N12). fire 가 이미 막지만 action 이
    // 큐에서 돌던 중에 stop 이 불릴 수 있다
    if (state.stopping || state.logBroken) return;

    const candidate = nextBackend(backends, now(), excluded(), presetChain);

    if (!candidate) {
      log.action({ action: 'spawn_next', backend: null, detail: { ...presetDetail(), picked: null } });
      // running 에는 no_backend 전이가 없다(첫 spawn 이나 evaluating 뒤). 실패 길로 보낸다 —
      // evaluating 이 후보가 없음을 다시 보고 failed 로 간다. run() 이 미리 막지만 그 사이 cooldown 이 걸릴 수 있다
      if (state.name === 'running') {
        state.failure = { reason: 'no_candidate' };
        queueMicrotask(() => fire('exit_fail'));
      } else {
        queueMicrotask(() => fire('no_backend'));
      }
      return;
    }

    state.backend = candidate;
    state.tried = [...state.tried, candidate.id];
    state.denials = 0;
    state.lastReading = null;

    const prompt = state.handoff?.prompt ?? state.prompt ?? '';

    state.spawnSeq += 1;
    const sink = outputDir
      ? openOutput(join(outputDir, state.runId), `${state.spawnSeq}-${fileSafe(candidate.id)}`)
      : null;

    let run;
    let startError = null;
    try {
      // kind 로만 고른다. 고른 뒤로는 cli 든 api 든 같은 wire 를 탄다.
      run = starterFor(candidate)(candidate, prompt, runnerOpts);
    } catch (e) {
      startError = e;
    }

    // 띄운 뒤에 남긴다 — 자식 pid 와 인자 길이 맞춤 결과를 같은 줄에 싣는다. 다음에 같은 로그로
    // 시작할 때 "깨끗이 안 끝난 run 의 자식이 살아 있나"를 이 pid 로 본다(N6).
    // 이 줄을 못 쓰면 방금 띄운 자식을 바로 끊는다. 기록 없는 자식을 남기지 않는다(N12)
    try {
      log.action({
        action: 'spawn_next',
        backend: candidate.id,
        cooldownSource: candidate.probe ? 'exact' : 'guess',
        detail: {
          ...presetDetail(),
          // 실물인지 모의인지는 설정만 안다. 안 실어 보내면 로그를 읽는 쪽이
          // id 를 보고 추측하게 되고, 그러면 id 로 분기하는 코드가 생긴다.
          mock: candidate.mock === true,
          handoff: state.handoff !== null,
          handoff_extract_ok: state.handoff?.extractOk ?? null,
          prompt_chars: prompt.length,
          output_file: sink?.file ?? null,
          pid: run?.pid?.() ?? null,
          ...(run?.argFit?.truncated ? { arg_truncated: { before: run.argFit.before, after: run.argFit.after, limit: run.argFit.limit, unit: run.argFit.unit } } : {}),
        },
      });
    } catch {
      if (run) await run.stop(graceMsFor(cfg.grace_ms).ms).catch(() => {});
      return;
    }

    if (startError) {
      queueMicrotask(() => onRunnerError(startError));
      return;
    }
    state.run = run;
    wire(run, candidate, sink);
  }

  async function doStopChild() {
    const run = state.run;
    if (!run) return;

    // 끊은 자식은 버린다. first-event 타임아웃·drain 상한과 같은 자리다.
    // 안 비우면 인계를 만드는 동안 이 자식의 exit 가 먼저 도착해 "지금 자식"의 exit 로
    // 읽히고, switching 에서 evaluating 으로 두 번째 전이가 나 후보를 하나 더 띄운다.
    // 세션 id 는 이벤트 때 lastSessionId 에 남겨뒀으므로 인계 경로는 그대로 찾는다.
    state.run = null;

    // 끝났는지 확인한 뒤에야 인계하고 다음을 띄운다. 확인 못 하면 stop_failed 로 멈추고,
    // 이 전이가 선언한 나머지 action(retire·make_handoff·spawn_next)은 fire 의 epoch 검사가 건너뛴다
    let confirmed = false;
    await killThen(run, 'stop_child', (stopped) => {
      confirmed = true;
      // 유예값이 어디서 왔고 얼마였는지, 끝난 것을 어디까지 확인했는지 남긴다. 유예는 실측이 아니라 추측값이다.
      log.action({ action: 'stop_child', backend: state.backend?.id ?? null, cooldownSource: 'guess', detail: stopped });
    });
    return confirmed;
  }
  function doNotifyCooldown() {
    const soonest = earliestReset(backends, now(), presetChain);
    const title = cooldownTitle(soonest, now());
    // TTY 가 아니면 알림은 이 로그 줄이 전부다. 그래서 제목과 채널을 같이 남긴다.
    log.action({
      action: 'notify_cooldown',
      backend: soonest?.backend ?? null,
      cooldownSource: soonest?.source ?? null,
      detail: {
        ...(soonest ? { at: soonest.at, in_ms: soonest.inMs } : { at: null }),
        title,
        channel: channelFor(notifyStream),
      },
    });
    notify(title, { stream: notifyStream });
  }

  function doSleepUntilReset() {
    const soonest = earliestReset(backends, now(), presetChain);
    log.action({
      action: 'sleep_until_reset',
      backend: soonest?.backend ?? null,
      cooldownSource: soonest?.source ?? null,
      detail: { in_ms: soonest?.inMs ?? null },
    });

    if (!soonest) return; // 깨울 시각을 모르면 사용자가 깨워야 한다
    clearTimer(state.sleepTimer);
    state.sleepTimer = setTimer(() => fire('reset_time'), soonest.inMs);
    state.sleepTimer.unref?.();
  }

  function doNotifyFailed() {
    const title = failedTitle();
    log.action({
      action: 'notify_failed',
      backend: state.backend?.id ?? null,
      detail: { title, channel: channelFor(notifyStream) },
    });
    notify(title, { stream: notifyStream });
  }

  // ---- runner 배선 ----

  function clearFirstEventTimer() {
    if (state.firstEventTimer) {
      clearTimer(state.firstEventTimer);
      state.firstEventTimer = null;
    }
  }

  function onRunnerError(e) {
    clearFirstEventTimer();
    const error = e?.code ?? e?.message ?? String(e);
    if (state.name === 'switching' || state.name === 'running') {
      // 이유는 exit_fail 이 선언한 log_failure 가 싣는다. 여기서 따로 남기면 같은 실패가 두 줄이 된다
      state.failure = { reason: 'spawn_error', error };
      fire('exit_fail');
      return;
    }
    // 전이를 일으키지 않는 자리의 오류다. 로그 action 으로는 안 남기되 버리지도 않는다
    process.stderr.write(`[supervisor] ${state.backend?.id ?? '?'} 오류 (${error}) — 지금은 넘길 자리가 아니라 그대로 둔다\n`);
  }

  function wire(run, backend, sink = null) {
    let sawFirstEvent = false;
    let sinkReported = false;
    let stderrTail = null;

    run.on('stderr', (line) => {
      if (state.run !== run) return;
      stderrTail = activity.stderrTail(line) ?? stderrTail;
    });
    const stderrDetail = () => ({ stderr_tail: stderrTail, stderr_file: sink?.errFile ?? null });

    // 날것 출력은 버린 자식의 늦은 줄까지 남긴다. 판단에는 안 쓰고 되짚는 데만 쓴다 —
    // 끊긴 자식이 마지막에 뭘 뱉었는지가 오히려 궁금한 쪽이다.
    // 못 남기면 전환은 계속하되 한 번 크게 알리고 끝 요약(마지막 생존 신호)에 싣는다(N12)
    if (sink) {
      const note = () => {
        if (sinkReported || !sink.error()) return;
        sinkReported = true;
        state.outputErrors.push({ backend: backend.id, file: sink.file, error: sink.error() });
        process.stderr.write(`[supervisor] ${backend.id} 의 출력 원본을 못 남긴다 (${sink.error()}) — ${sink.file}\n`);
      };
      run.on('stdout', (line) => {
        sink.stdout(line);
        note();
      });
      run.on('stderr', (line) => {
        sink.stderr(line);
        note();
      });
    }

    // spawn 성공 판정은 첫 이벤트 도착이다. 프로세스 생성 시점을 성공으로 치면
    // ENOENT 가 비동기로 오기 때문에 실패를 running 에서 받게 된다.
    clearFirstEventTimer();
    state.firstEventTimer = setTimer(() => {
      state.firstEventTimer = null;
      if (sawFirstEvent || state.run !== run || state.stopping) return;

      // 이 자식은 버린다. 뒤늦은 exit 가 evaluating 에서 두 번째 전이를 일으키면 안 된다.
      // 끝났는지 확인한 뒤에 다음으로 간다(N3 과 같은 이유). 확인 못 하면 stop_failed
      state.run = null;
      killThen(run, 'first_event_timeout', (stopped) => {
        // 첫 spawn 은 running 에서, 전환 후 spawn 은 switching 에서 기다린다.
        // 이유와 끊은 사실은 exit_fail 이 선언한 log_failure 에 싣는다.
        if (state.name === 'running' || state.name === 'switching') {
          state.failure = { reason: 'first_event_timeout', ms: cfg.first_event_timeout_ms, stopped };
          fire('exit_fail');
        }
      });
    }, cfg.first_event_timeout_ms);
    state.firstEventTimer.unref?.();

    // 이벤트 처리 중 기록이 깨지면(guardedLog 가 던진다) 여기서 멈춘다. 처리기 밖으로 던지면
    // runner 의 줄 읽기에서 처리 안 된 예외가 된다
    const guarded = (fn) => (arg) => {
      try {
        fn(arg);
      } catch (e) {
        if (!state.logBroken) process.stderr.write(`[supervisor] 처리 실패: ${e?.message ?? e}\n`);
      }
    };

    run.on('event', guarded((evt) => {
      if (state.run !== run) return; // 지난 자식의 늦은 줄

      if (!sawFirstEvent) {
        sawFirstEvent = true;
        clearFirstEventTimer();
        if (state.name === 'switching') fire('next_ok');
      }

      // 자식이 끝난 뒤에도 기록 파일을 찾으려면 세션 id 가 남아 있어야 한다.
      const sid = run.sessionId();
      if (sid) state.lastSessionId = sid;

      const reading = probe.extract(backend.probe, evt);
      if (reading) {
        state.lastReading = reading;
        log.reading({ backend: backend.id, reading });
      }

      // 무엇을 했나. 판단에는 안 쓴다 — 사람이 "일하고 있나"를 보는 용도다
      for (const a of activity.extract(backend.activity, evt)) {
        log.activity({ backend: backend.id, what: a.what, target: a.target });
      }

      state.denials = watchdog.observe(evt, state.denials);

      const trigger = classify({ kind: 'event', evt }, reading, state.denials, backend, state.name, {
        maxDenials: cfg.watchdog.max_consecutive_denials,
      });
      if (trigger) fire(trigger);
    }));

    run.on('garbage', (line) => {
      if (state.run !== run) return;
      // 예외가 아니다. 계속 읽는다.
      process.stderr.write(`[supervisor] 읽지 못한 출력 한 줄(${line.length}자) — 건너뛰고 계속한다\n`);
    });

    run.on('error', guarded((e) => {
      if (state.run !== run) return;
      onRunnerError(e);
    }));

    run.on('exit', guarded(({ code }) => {
      if (state.run !== run) return;
      clearFirstEventTimer();
      state.run = null;

      state.lastExitCode = code;
      // 첫 이벤트 없이 끝난 것은 완료가 아니다. exit 0 이어도 한 일이 보이지 않았다 — 실패 길로 보내고
      // 이유를 따로 남긴다. 전에는 running 에서 exit 0 이면 그대로 "작업 완료"(exit 0)였다(09-28 외부 감사 N8)
      if (!sawFirstEvent) {
        state.failure = { reason: 'exit_without_output', code, ...stderrDetail() };
        fire('exit_fail');
        return;
      }
      const trigger = classify({ kind: 'exit', code }, null, state.denials, backend, state.name);
      if (trigger === 'exit_fail') state.failure = { reason: 'exit_code', code, ...stderrDetail() };
      if (trigger) fire(trigger);
    }));
  }
  // ---- 밖에서 부르는 것 ----

  return {
    state: () => ({ ...state, run: undefined }),
    backends: () => backends.map((b) => ({ ...b })),
    log,
    onTransition,

    /** 작업 시작 */
    run(prompt) {
      if (state.stopping) throw new Error('index: stop 뒤라 시작 못 한다');
      if (state.logBroken) throw new Error(`index: 기록을 못 써서 시작하지 않는다 — ${state.logBroken}`);
      if (state.name !== 'idle') throw new Error(`index: idle 이 아니라 시작 못 한다 (${state.name})`);
      // 후보가 하나도 없으면 시작하지 않는다. 전에는 running 에서 no_backend 를 발행해 machine 이
      // 던지고 그 예외가 처리되지 않아 프로세스가 죽었다(09-28 외부 감사 N9).
      if (candidateOrder(backends, presetChain).length === 0) {
        throw new Error(
          presetChain
            ? `index: 후보가 하나도 없다 — 프리셋 ${preset.id} 의 체인이 비었다`
            : 'index: 후보가 하나도 없다 — priority 가 정수인 백엔드가 없다. 백엔드에 priority 를 주거나 --preset 으로 체인을 고른다',
        );
      }
      state.prompt = prompt;
      state.tried = [];
      state.banned = []; // run 이 끝나면 초기화된다
      state.handoff = null;
      state.switchReason = null;
      state.lastSessionId = null;
      // 인계 문서 폴더 이름. 시작 시각이라 run 끼리 안 겹치고 정렬하면 순서대로다
      state.runId = new Date(now()).toISOString().replace(/[:.]/g, '-');
      state.handoffSeq = 0;
      state.spawnSeq = 0;
      fire('spawn');
      // 첫 전이를 못 남겼으면 상태는 idle 그대로이고 아무것도 안 띄웠다. 부르는 쪽에 알린다
      if (state.logBroken) throw new Error(`index: 기록을 못 써서 시작하지 않는다 — ${state.logBroken}`);
      startBeat();
      // 첫 신호는 바로 남긴다. 주기를 기다리면 그 사이에 죽었을 때
      // 로그에 생존 기록이 하나도 없어 "돌긴 했나"부터 모른다.
      startBeatSafe();
    },

    /** 수동 전환. 자동 트리거가 붙으면 같은 threshold 를 발행하고 경로는 그대로 쓴다. */
    switch() {
      if (state.stopping) {
        process.stderr.write('[supervisor] 끝내는 중이라 넘기지 않는다\n');
        return false;
      }
      if (state.name !== 'running' || !state.run) {
        process.stderr.write(`[supervisor] 지금은 넘길 수 없다 — ${stateWord(state.name)}. 일하는 중에만 넘긴다\n`);
        return false;
      }
      fire('threshold');
      // -p 한 번이 한 턴이라 draining 은 "다음 호출을 하지 않는다"는 뜻이다.
      // 자식은 알아서 끝나고, 그 exit 가 turn_done 이 된다.
      return true;
    },

    /**
     * 사용자 개입. failed 에서만 받고 idle 로 돌린다.
     * failed 는 terminal 이 아니다 — 상주 프로세스에서 terminal state 는 그냥 죽은 것이다(KB B8.3).
     * 다시 시작할지는 부르는 쪽이 정한다. CLI 는 같은 프롬프트로 run 을 다시 부른다.
     */
    reset() {
      if (state.stopping) return false;
      if (state.name !== 'failed') {
        process.stderr.write(`[supervisor] 지금은 reset 할 게 없다 — ${stateWord(state.name)}. 멈췄을 때만 쓴다\n`);
        return false;
      }
      fire('user_reset');
      return true;
    },

    /**
     * 지금 넘기면 누구에게 가나. 화면이 "지금 일이 끝나면 X 로 넘긴다"를 말하는 데 쓴다.
     * 로그에 없는 유일한 것이라 여기서 묻는다. 고르는 규칙은 spawn_next 와 같다.
     */
    upcoming() {
      return nextBackend(backends, now(), excluded(), presetChain)?.id ?? null;
    },

    status() {
      const soonest = earliestReset(backends, now(), presetChain);
      return {
        state: state.name,
        preset: preset?.id ?? null,
        backend: state.backend?.id ?? null,
        denials: state.denials,
        reading: state.lastReading,
        tried: [...state.tried],
        banned: [...state.banned],
        cooldown: soonest,
      };
    },

    /** action 큐가 빌 때까지. 테스트가 쓴다. */
    async settle() {
      await chain;
    },

    /**
     * 끝낸다. quit·신호가 이 길이다.
     *
     * 부르는 즉시 새 전이를 막는다 — 어느 상태(draining·switching·cooldown·evaluating)에서든 새 백엔드가
     * 안 뜬다. 걸어 둔 타이머는 다 끄고, 뒤늦게 온 exit·이벤트가 일으키려던 전이는 ignored 에 모은다(N4).
     * draining 이면 자식을 죽이지 않고 턴이 끝나기를 기다린다. 상한은 drain 이 시작된 때부터
     * drain_timeout_ms 이다. 그다음 자식을 끊고, 끝났는지 확인한 결과를 마지막 생존 신호에 싣는다.
     *
     * @returns {Promise<{stopped: object|null, ignored: object[]}>}  stopped.killed 가 true 가 아니면 못 끝낸 것이다
     */
    stop({ reason = 'stop' } = {}) {
      if (state.stopPromise) return state.stopPromise;
      state.stopping = true;
      state.epoch += 1;
      clearFirstEventTimer();
      clearTimer(state.sleepTimer);
      state.sleepTimer = null;

      state.stopPromise = (async () => {
        const draining = state.run;
        if (draining && state.name === 'draining') {
          const left = Math.max(0, (state.drainStartedAt ?? now()) + cfg.drain_timeout_ms - now());
          await new Promise((resolve) => {
            const t = setTimer(resolve, left);
            t?.unref?.();
            draining.exited.then(() => {
              clearTimer(t);
              resolve();
            });
          });
        }
        clearDrainTimer();
        await chain; // 큐에 남은 action 은 stopping 을 보고 건너뛴다

        // 다른 자리(drain 상한·첫 이벤트 대기·stop_child)가 끊던 중이면 그 결과를 받는다
        let stopped = state.pendingKill ? await state.pendingKill : null;

        const current = state.run ?? (draining && stopped === null ? draining : null);
        state.run = null;
        if (current) {
          const { ms, source } = graceMsFor(cfg.grace_ms);
          try {
            stopped = { grace_ms: ms, grace_source: source, estimated: true, ...(await current.stop(ms)) };
          } catch (e) {
            stopped = { killed: null, error: e?.message ?? String(e) };
          }
        }
        stopBeat();
        // 끝났다는 사실은 여기서만 남는다. 상태 전이로는 안 남는다 —
        // 마지막 전이가 running 인 채로 프로세스가 사라지는 게 정상 경로다.
        try {
          beat({
            final: true,
            reason,
            stopped,
            ignored: state.ignored.length ? [...state.ignored] : null,
            output_errors: state.outputErrors.length ? [...state.outputErrors] : null,
          });
        } catch {
          // 기록이 깨져 멈추는 길이다. 부르는 쪽이 stderr 와 종료 코드로 알린다
        }
        return { stopped, ignored: [...state.ignored], outputErrors: [...state.outputErrors] };
      })();
      return state.stopPromise;
    },
  };
}

// ---- CLI -------------------------------------------------------------------

function logPath() {
  return process.env.SUPERVISOR_LOG ?? join(process.cwd(), 'logs', 'supervisor.jsonl');
}

/**
 * 상태를 로그에서 읽는다.
 *
 * 별도 상태 파일을 만들지 않는다. 상태의 두 번째 소스가 생기면 메모리와
 * 어긋나는 순간이 반드시 오고, 그때 어느 쪽이 진짜인지 판단할 근거가 없다.
 * 로그는 이미 transition 과 reading 을 다 갖고 있다.
 */
export function statusFromLog(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return { running: false, reason: 'no_log', file, state: null, backend: null, reading: null };
  }

  let lastTransition = null;
  let lastReading = null;
  let lastBeat = null;
  let backend = null; // 지금 백엔드. 전이·spawn_next·생존 신호 중 마지막에 나온 것

  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue; // 깨진 줄은 건너뛴다. 조회가 실패할 이유가 없다
    }
    // JSON 으로는 맞지만 레코드가 아닌 줄(null·숫자·배열·문자열)도 건너뛴다. 전에는 null 줄 하나에
    // rec.kind 에서 던져 조회 자체가 죽었다(09-28 외부 감사 N14)
    if (!isRecord(rec)) continue;
    if (rec.kind === 'transition') {
      lastTransition = rec;
      lastBeat = null; // 이 전이 뒤의 신호만 본다
      if (rec.backend) backend = rec.backend;
    } else if (rec.kind === 'reading') lastReading = rec;
    else if (rec.kind === 'heartbeat') {
      lastBeat = rec;
      if (rec.backend) backend = rec.backend;
    } else if (rec.kind === 'action' && rec.action === 'spawn_next' && rec.backend) backend = rec.backend;
  }

  if (!lastTransition) {
    return { running: false, reason: 'no_transition', file, state: null, backend: null, reading: null };
  }

  // 끝났나: idle 로 돌아왔거나, 마지막 전이 뒤에 마지막 생존 신호(final)가 있다. 전에는 idle 만 봐서
  // quit·신호로 끝난 run 을 영원히 running 으로 보였다(09-28 외부 감사 N13). 프로세스가 처리기 없이
  // 죽은 경우(final 없음)는 로그만으로는 모른다 — 생존 신호의 나이를 보는 건 모니터의 몫이다.
  const ended = lastBeat?.final === true ? { at: lastBeat.ts, reason: lastBeat.reason ?? null } : null;
  const running = lastTransition.to !== 'idle' && !ended;

  return {
    running,
    reason: running ? null : ended ? 'ended' : 'idle',
    file,
    state: lastTransition.to,
    backend,
    since: lastTransition.ts,
    trigger: lastTransition.trigger,
    ...(ended ? { ended } : {}),
    heartbeat_at: lastBeat?.ts ?? null,
    reading: lastReading
      ? {
          backend: lastReading.backend,
          short: lastReading.short,
          long: lastReading.long,
          short_reset: lastReading.short_reset,
          long_reset: lastReading.long_reset,
          at: lastReading.ts,
        }
      : null,
  };
}

/**
 * 로그의 마지막 run 이 깨끗이 끝났나, 아니면 그 run 의 자식 pid 는 무엇이었나. 순수 함수.
 *
 * supervisor 가 처리기를 못 돌리고 죽으면(Windows 강제 종료, SIGKILL) 자식이 남을 수 있다.
 * 다음에 같은 로그로 시작하면 둘이 한 폴더를 쓰게 된다. 깨끗이 끝난 run 은 final 생존 신호를 남긴다.
 *
 * @param {object[]} records  로그의 레코드들(레코드가 아닌 줄은 이미 뺐다)
 * @returns {{clean: boolean, supervisorPid: number|null, childPids: number[], startedAt: string|null}}
 */
export function lastRunFrom(records) {
  let start = -1;
  records.forEach((r, i) => {
    if (r.kind === 'transition' && r.from === 'idle' && r.to === 'running') start = i;
  });
  if (start < 0) return { clean: true, supervisorPid: null, childPids: [], startedAt: null };
  const tail = records.slice(start);
  const clean = tail.some((r) => r.kind === 'heartbeat' && r.final === true);
  const pids = new Set();
  let supervisorPid = null;
  for (const r of tail) {
    if (r.kind === 'action' && r.action === 'spawn_next' && Number.isInteger(r.detail?.pid)) pids.add(r.detail.pid);
    if (r.kind === 'heartbeat') {
      if (Number.isInteger(r.child_pid)) pids.add(r.child_pid);
      if (Number.isInteger(r.pid)) supervisorPid = r.pid;
    }
  }
  return { clean, supervisorPid, childPids: [...pids], startedAt: records[start].ts ?? null };
}

/** 로그 파일을 읽어 레코드만 돌려준다. 깨진 줄·레코드가 아닌 줄은 건너뛴다. 없으면 빈 배열. */
function readRecords(file) {
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const out = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const rec = JSON.parse(line);
      if (isRecord(rec)) out.push(rec);
    } catch {
      // 깨진 줄
    }
  }
  return out;
}

/** JSON 으로는 맞지만 레코드가 아닌 줄(null, 숫자, 배열, 문자열)을 가른다. */
export function isRecord(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/**
 * 시작해도 되나. 같은 로그의 이전 run 이 깨끗이 안 끝났고 그 run 의 자식(또는 supervisor 자신)이
 * 살아 있으면 멈춘다. 확인을 못 해도(null) 멈춘다 — 모르면 성공이 아니다. 자동으로 죽이지 않는다.
 *
 * @returns {Promise<string|null>}  멈출 이유. 시작해도 되면 null
 */
export async function staleRunProblem(logFile, { allowPids = [], alive = isAlive, selfPid = process.pid } = {}) {
  const last = lastRunFrom(readRecords(logFile));
  if (last.clean) return null;
  const suspects = [];
  for (const pid of [...last.childPids, ...(last.supervisorPid && last.supervisorPid !== selfPid ? [last.supervisorPid] : [])]) {
    if (allowPids.includes(pid)) continue;
    const a = await alive(pid);
    if (a !== false) suspects.push({ pid, alive: a, role: pid === last.supervisorPid ? 'supervisor' : '자식' });
  }
  if (suspects.length === 0) return null;
  const list = suspects
    .map((s) => `  pid ${s.pid} (${s.role}) — ${s.alive === null ? '살았는지 확인하지 못했다' : '살아 있다'}`)
    .join('\n');
  return [
    `같은 로그(${logFile})의 이전 run(${last.startedAt ?? '?'} 시작)이 깨끗이 끝나지 않았다.`,
    '그 run 의 프로세스가 아직 남아 있을 수 있다. 그대로 시작하면 둘이 한 작업 폴더를 쓸 수 있어 시작하지 않는다:',
    list,
    'pid 는 재사용된다. 지금 그 번호의 프로세스가 그 run 의 것이 아닐 수도 있다 — 프로세스 목록에서 명령줄을 보고 확인할 것.',
    '그 run 의 것이면 끝낸 뒤 다시 실행한다. 아니면 --allow-stale-pid <pid> 를 붙여 실행한다(여러 개면 여러 번).',
    '자동으로 죽이지 않는다.',
  ].join('\n');
}

/**
 * run 의 인자를 가른다. 순수 함수.
 *
 * --preset <id> 와 --preset=<id> 를 떼고 나머지를 프롬프트로 이어붙인다.
 * 값이 빠진 --preset 은 던진다 — 프롬프트의 첫 단어를 프리셋 이름으로 집어먹는다.
 * --raw 는 터미널에 사람 말 대신 로그 JSON 줄을 그대로 낸다.
 */
export function parseRunArgs(args) {
  const words = [];
  let presetId = null;
  let raw = false;
  let allowNoGit = false;
  // --allow-stale-pid <pid>: 이전 run 의 남은 프로세스로 보이는 pid 를 사람이 확인하고 넘길 때(N6)
  const allowPids = [];

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];

    if (arg === '--allow-no-git') {
      allowNoGit = true;
      continue;
    }

    if (arg === '--raw') {
      raw = true;
      continue;
    }

    if (arg === '--preset') {
      const next = args[i + 1];
      if (!next || next.startsWith('--')) throw new Error('index: --preset 에 프리셋 이름이 없다');
      presetId = next;
      i += 1;
      continue;
    }
    if (arg === '--allow-stale-pid') {
      const n = Number(args[i + 1]);
      if (!Number.isInteger(n) || n <= 0) throw new Error('index: --allow-stale-pid 에 pid 가 없다');
      allowPids.push(n);
      i += 1;
      continue;
    }
    if (arg.startsWith('--preset=')) {
      presetId = arg.slice('--preset='.length);
      if (!presetId) throw new Error('index: --preset 에 프리셋 이름이 없다');
      continue;
    }
    words.push(arg);
  }

  return { presetId, raw, allowNoGit, allowPids, prompt: words.join(' ') };
}

/** git 실행 파일 없이 작업 폴더부터 루트까지 .git 디렉터리·파일을 찾는다. */
function findGitRoot(cwd) {
  let dir = resolve(cwd);
  for (;;) {
    try {
      const marker = statSync(join(dir, '.git'));
      if (marker.isDirectory() || marker.isFile()) return dir;
    } catch (e) {
      if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR') throw e;
    }
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function usage() {
  return [
    'node supervisor/index.mjs run [--preset <이름>] [--raw] [--allow-no-git] [--allow-stale-pid <pid>] "<프롬프트>"   작업 시작',
    '      --raw                 로그 JSON 을 그대로 보기',
    '      --allow-no-git        작업 폴더의 git 검사만 건너뛰기',
    '      --allow-stale-pid     이전 run 의 남은 프로세스로 보이는 pid 를 확인하고 넘기기',
    'node supervisor/index.mjs status             현재 상태·사용률 출력',
    '',
    'run 이 도는 동안 stdin 에 한 줄씩 치는 명령 (하위 명령이 아니다):',
    '  switch   수동 전환',
    '  reset    멈췄을 때 같은 작업 재시작',
    '  status   지금 상태 JSON 한 줄',
    '  quit     끝내기 (자식을 끊는다)',
  ].join('\n');
}

async function main(argv) {
  const [command, ...rest] = argv;

  // 옛 이름(BANDI_·KOEX_)이 남아 있으면 멈춘다. 조용히 무시하면 설정·로그 위치가 말없이
  // 기본값으로 돌아간다(09-28 이름 변경, env-names.mjs). .env 는 --env-file=.env 가 읽을 자리(명령을 친 폴더)를 본다.
  let old;
  try {
    old = findOldNames({ env: process.env, files: readEnvFiles([join(process.cwd(), '.env')]) });
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 2;
  }
  if (old.length > 0) {
    process.stderr.write(`${describeOldNames(old)}\n`);
    return 2;
  }

  // status 는 로그만 읽고 설정은 안 읽는다. 설정이 깨져서 죽었을 때 무슨 일이
  // 있었는지 보려고 쓰는 게 status 인데, 그것까지 설정에 막히면 안 된다.
  if (command === 'status') {
    process.stdout.write(JSON.stringify(statusFromLog(logPath()), null, 2) + '\n');
    return 0;
  }

  if (command !== 'run') {
    process.stderr.write(`${usage()}\n`);
    return 2;
  }

  let parsed;
  try {
    parsed = parseRunArgs(rest);
  } catch (e) {
    process.stderr.write(`${e.message}\n${usage()}\n`);
    return 2;
  }

  const prompt = parsed.prompt;
  if (!prompt) {
    process.stderr.write('index: 프롬프트가 없다\n' + usage() + '\n');
    return 2;
  }

  const cfgPath = process.env.SUPERVISOR_CONFIG ?? DEFAULT_CONFIG;
  const env = {
    ...process.env,
    PROJECT_ROOT: process.env.PROJECT_ROOT ?? process.cwd(),
  };

  // 설정 오류에 필요한 건 스택이 아니라 원인 한 줄이다. 메시지가 이미 무엇이 없는지 댄다.
  let cfg;
  try {
    cfg = config.load(cfgPath, env);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 2;
  }

  // 프리셋은 설정을 읽은 뒤에 읽는다 — 체인의 id 를 그 백엔드 목록과 대조해야 한다.
  // 파일이 없으면 null 이고 priority 순으로 돈다. 다만 --preset 으로 지정했는데
  // 파일이 없으면 던진다 — 지정을 못 지키면서 조용히 다른 순서로 도는 게 제일 나쁘다.
  let preset;
  try {
    const ids = cfg.backends.map((b) => b.id);
    const presets = config.loadPresets(presetsPathFor(cfgPath), ids);
    preset = config.resolvePreset(presets, parsed.presetId);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 2;
  }

  // 띄울 후보가 하나도 없으면 시작 전에 멈춘다(N9). createSupervisor 의 run 도 같은 것을 보지만,
  // 여기서 먼저 보면 stdin·생존 신호를 열기 전에 설정 오류(exit 2)로 끝난다
  if (candidateOrder(cfg.backends, preset?.chain ?? null).length === 0) {
    process.stderr.write(
      'index: 후보가 하나도 없다 — priority 가 정수인 백엔드가 없고 프리셋 체인도 없다. 백엔드에 priority 를 주거나 --preset 으로 체인을 고른다\n',
    );
    return 2;
  }

  if (!parsed.allowNoGit) {
    const folders = new Set([env.PROJECT_ROOT, ...candidateOrder(cfg.backends, preset?.chain ?? null)
      .map(b => b.spawn?.cwd).filter(Boolean)]);
    for (const folder of folders) {
      try {
        if (findGitRoot(folder)) continue;
      } catch (e) {
        process.stderr.write(`작업 폴더의 git 저장소를 확인하지 못했다: ${folder} (${e.code ?? e.message})\n`);
        return 2;
      }
      process.stderr.write(
        `작업 폴더가 git 저장소가 아니다: ${folder}\n` +
        'AI 가 바꾼 것을 되돌릴 수 없고, 일부 도구는 git 저장소가 아니면 일을 거부하므로 시작하지 않는다.\n' +
        '작업 폴더에서 git init 뒤 파일을 git add 하고 첫 커밋(git commit)을 만든 다음 다시 실행한다.\n' +
        '검사를 건너뛰려면 run --allow-no-git 을 쓴다. 각 도구의 git 요구사항은 그대로다.\n',
      );
      return 2;
    }
  }

  if (preset) {
    process.stderr.write(`[supervisor] 프리셋 ${preset.id} — ${preset.chain.join(' → ')}\n`);
  }

  // 터미널엔 사람이 읽는 줄만 낸다. JSON 은 로그 파일에 있고, 보고 싶으면 --raw.
  // 첫 체험(09-26)에서 로그 JSON 만 흘러 돌아가는지조차 안 보였다.
  // 화면 줄은 stderr 로 낸다 — stdout 은 stdin 의 status 명령이 JSON 한 줄을 답하는 자리다.
  let sup = null;
  const narrator = parsed.raw
    ? null
    : createNarrator({ cwd: env.PROJECT_ROOT, peekNext: () => sup?.upcoming() ?? null });
  const say = (text) => process.stderr.write(`${text}\n`);

  const logFile = logPath();

  // 같은 로그의 이전 run 이 깨끗이 안 끝났고 그 프로세스가 남았으면 시작하지 않는다(N6)
  const stale = await staleRunProblem(logFile, { allowPids: parsed.allowPids });
  if (stale) {
    process.stderr.write(`${stale}\n`);
    return 2;
  }

  const logger = createLogger({
    file: logFile,
    echo: parsed.raw,
    onRecord: narrator
      ? (rec) => {
          const text = narrator.line(rec);
          if (text) say(text);
        }
      : null,
  });
  sup = createSupervisor(cfg, {
    logger,
    configFile: resolve(cfgPath),
    preset,
    handoffDir: join(dirname(logFile), 'handoffs'),
    outputDir: join(dirname(logFile), 'output'),
    // 기록을 못 쓰면 새 일을 안 시키고 끝낸다(N12)
    onFatal: () => finish('log_failed'),
  });

  let finish;
  const done = new Promise((resolve) => {
    finish = resolve; // 처음 부른 이유만 남는다
  });

  // 신호를 받으면 quit 과 같은 길로 끝낸다 — 자식 트리를 끊고 마지막 생존 신호를 남긴다(N6).
  // 전에는 처리기가 없어 supervisor 만 죽고 자식이 남았고, 로그에는 끝났다는 기록이 없었다.
  // 두 번째 신호는 기다리지 않는다. 끊는 중에 매달렸을 때 사람이 빠져나갈 길이다.
  let signaled = null;
  const onSignal = (sig) => {
    if (signaled) {
      process.stderr.write(`[supervisor] ${sig} 를 또 받았다 — 끝내기를 기다리지 않고 나간다. 자식이 남았을 수 있다\n`);
      process.exit(EXIT.failed);
    }
    signaled = sig;
    process.stderr.write(`[supervisor] ${sig} 를 받았다 — 자식을 끊고 끝낸다\n`);
    finish('signal');
  };
  for (const sig of STOP_SIGNALS) process.on(sig, onSignal);

  // 명령을 못 받는데 풀어줄 것도 없는가. failed 는 reset 할 사람이 없고,
  // 깨울 시각을 모르는 한도 대기는 깨울 것이 없다.
  const stuck = () => {
    const s = sup.status();
    return s.state === 'failed' || (s.state === 'cooldown' && !s.cooldown);
  };

  // 실행 중 명령은 stdin 한 줄로 받는다. 별도 IPC 나 소켓을 만들지 않는다 — 명령이 넷뿐이다.
  let quitAsked = false;
  let inputOpen = true;
  let ending = false;
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    const cmd = line.trim();
    if (cmd === 'switch') sup.switch();
    else if (cmd === 'reset') {
      // 원인을 치운 사람이 치는 명령이다. idle 에서 멈추면 quit 과 다를 게 없으므로
      // 같은 작업을 처음부터 다시 한다.
      if (sup.reset()) sup.run(prompt);
    } else if (cmd === 'status') process.stdout.write(JSON.stringify(sup.status()) + '\n');
    else if (cmd === 'quit') {
      quitAsked = true;
      rl.close();
    } else if (cmd !== '') process.stderr.write(`[supervisor] 모르는 명령: ${cmd}\n`);
  });

  // stdin 이 닫힌 건 "더 이상 명령을 못 받는다"이지 "그만둬라"가 아니다(09-27).
  // 전에는 quit 과 똑같이 끝내서, stdin 없이 띄우면 아무 일도 안 하고 exit 0 이었다.
  rl.on('close', () => {
    if (ending) return;
    if (quitAsked) return finish('quit');
    inputOpen = false;
    if (stuck()) return finish('no_input');
    const then = sup.status().state === 'cooldown' ? '한도가 풀릴 때까지 기다린다' : '일은 끝까지 한다';
    say(`${localTime(new Date().toISOString())}  이제 명령(quit·switch)을 받을 수 없다 — ${then}`);
  });

  sup.onTransition(({ to, trigger }) => {
    // 한도가 풀려 돌아온 idle 은 작업 완료가 아니다. 이어 하기는 인계를 붙일 수 있을 때 한다(KB B20).
    if (to === 'idle' && trigger === 'reset_time') finish('cooldown_over');
    // reset 으로 돌아온 idle 은 끝이 아니라 재시작 직전이다.
    else if (to === 'idle' && trigger !== 'user_reset') finish('idle');
    if (!inputOpen && (to === 'failed' || to === 'cooldown') && stuck()) finish('no_input');
    // failed 에서는 끝내지 않는다. 상주 프로세스에서 terminal state 는 그냥 죽은 것이다(KB B8.3).
    // 사람 말 화면은 notify_failed 줄이 같은 말을 이미 한다
    if (to === 'failed' && !narrator && inputOpen) {
      process.stderr.write(
        '[supervisor] 복구 불가. 원인을 치운 뒤 reset 을 치면 같은 작업을 다시 한다. 그만두려면 quit\n',
      );
    }
  });

  // 명령을 못 받는 한도 대기에선 이벤트 루프를 붙잡는 게 없다 — 깨우는 타이머는 unref 다.
  // 끝날 이유가 올 때까지 살아 있게 한다.
  const keepAlive = setInterval(() => {}, 1 << 30);

  try {
    sup.run(prompt);
  } catch (e) {
    // 기록을 못 써서 시작하지 못했다. onFatal 이 이미 finish 를 불렀다
    say(e.message);
  }
  const why = await done;
  const endedIn = sup.status().state;
  clearInterval(keepAlive);

  ending = true;
  const ended = await sup.stop({ reason: why === 'signal' ? `signal:${signaled}` : why });
  for (const sig of STOP_SIGNALS) process.off(sig, onSignal);
  if (narrator) for (const text of narrator.summary()) say(text);
  let code = exitCodeFor(why, endedIn);
  // 끊은 자식이 끝났는지 확인하지 못했으면 성공으로 안 끝낸다. 모르면 성공이 아니다
  if (ended.stopped && ended.stopped.killed !== true) {
    say(`끝: 마지막 자식이 끝났는지 확인하지 못했다(${ended.stopped.killed === null ? '조회 실패' : '강제 종료 뒤에도 남음'}, 확인 범위 ${ended.stopped.scope ?? '?'}) — 프로세스 목록에서 직접 확인할 것`);
    code = EXIT.failed;
  }
  for (const o of ended.outputErrors) say(`자식 출력 원본을 못 남겼다: ${o.backend} ${o.file} (${o.error})`);
  if (ENDING_WORDS[code]) say(ENDING_WORDS[code]);
  say(`기록: ${logFile}`);
  rl.close();
  // readline 을 닫아도 파이프로 열린 stdin 핸들이 남아 이벤트 루프를 붙잡는다 —
  // quit 을 치고도 프로세스가 안 끝났다. 입력을 더 받을 일이 없으니 핸들까지 닫는다.
  process.stdin.destroy();
  return code;
}

/**
 * 종료 코드. README 의 "끝나는 방식" 표와 같다. 2 는 설정·인자 오류라 run 전에 난다.
 * 한 일이 없는데 0 으로 끝나는 게 이 저장소가 계속 잡아온 조용한 실패라, 0 은 작업 완료에만 쓴다.
 */
export const EXIT = { done: 0, failed: 1, usage: 2, quit: 3, cooldownOver: 4 };

const ENDING_WORDS = {
  [EXIT.failed]: '끝: 멈춘 채 끝났다 — 작업을 못 마쳤다',
  // quit·신호 둘 다 이 말이다
  [EXIT.quit]: '끝: quit 으로 멈췄다 — 작업을 마치지 않았다',
  [EXIT.cooldownOver]: '끝: 한도가 풀렸지만 이어 하지 않는다 — 같은 작업으로 run 을 다시 부르면 처음부터 한다',
};

/**
 * 왜 끝났나 → 종료 코드. 순수 함수.
 * @param {'idle'|'quit'|'no_input'|'cooldown_over'} why
 * @param {string} endedIn 끝날 때의 상태
 */
export function exitCodeFor(why, endedIn) {
  if (why === 'idle') return EXIT.done;
  if (why === 'cooldown_over') return EXIT.cooldownOver;
  if (why === 'no_input') return EXIT.failed;
  // 신호는 quit 과 같은 길이다. 처리기가 돌 수 있었던 경우만 여기 온다
  if (why === 'quit' || why === 'signal') return endedIn === 'failed' ? EXIT.failed : EXIT.quit;
  if (why === 'log_failed') return EXIT.failed;
  throw new Error(`index: 모르는 종료 이유 ${JSON.stringify(why)}`);
}

// 링크를 지나는 경로로 불려도 돌게 realpath 로 대조한다(is-main.mjs).
if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
