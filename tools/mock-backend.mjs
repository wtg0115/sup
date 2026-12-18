// mock-backend.mjs — 테스트용 가짜 백엔드.
//
// 실제 CLI 를 안 띄우고 전환 시퀀스를 검증하는 수단이다. 정해진 NDJSON 을
// stdout 으로 뱉고 종료한다. runner 쪽에서 보면 kind: "cli" 경로를 그대로 탄다.
//
// 사용: node tools/mock-backend.mjs --scenario <이름> [프롬프트...]
//
// 옵션
//   --exit-delay <ms>        시나리오를 다 뱉고도 그만큼 살아 있는다
//   --start-delay <ms>       시나리오를 그만큼 늦게 시작한다. 손자가 살아 있는 걸 확인한 뒤에
//                            끊는 경로가 돌게 하는 용도 — 안 늦추면 denials 처럼 바로 끊기는
//                            시나리오에서 확인보다 종료가 먼저 온다
//   --rate-limit-repeat <n>  threshold 시나리오에서 사용률 줄을 n 번 뱉는다 (기본 1).
//                            임계값을 넘긴 줄이 여러 개여도 전이가 한 번인지 보는 용도
//   --grandchild-ignore-term 위 손자가 SIGTERM 을 무시한다. 그룹 종료가 강제 종료까지 가는지 보는 용도
//   --mock-safety <값>       받아서 버린다. 테스트 설정의 safety.args 자리다 — kind cli 는 안전 인자가
//                            비어 있으면 설정 검증이 던진다(09-28)
//   --grandchild-pid-file <경로>
//                            시작하자마자 자식(= supervisor 의 손자)을 하나 띄워 두고
//                            그 pid 를 파일에 적는다. 실물 CLI 도 셸·도구를 자식으로
//                            띄운다. supervisor 가 끊을 때 손자까지 죽는지 보는 용도
//
// 시나리오
//   normal    init → assistant → 사용률 낮음 → result, exit 0
//   threshold init → 사용률 높음 → result, exit 0
//   denials   init → 거절 5회 → result, exit 0
//   crash     init → 중간에 exit 1
//   stderr-fail stderr 한 줄만 내고 exit 1
//   garbage   깨진 줄을 섞어서 출력
//   hang      아무것도 안 뱉고 대기
//
// 필드 이름은 설정(config/backends.json)의 probe.fields 점 경로와 맞춰야 한다.
// 그래야 mock 으로 통과한 probe 코드가 실물에서도 돈다.

import process from 'node:process';
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isMain } from '../supervisor/is-main.mjs';

const SESSION_ID = process.env.MOCK_SESSION_ID || randomUUID();

// ---- 인자 ------------------------------------------------------------------

function parseArgs(argv) {
  let scenario = null;
  let exitDelayMs = 0;
  let startDelayMs = 0;
  let rateLimitRepeat = 1;
  let grandchildPidFile = null;
  let grandchildIgnoreTerm = false;
  const rest = [];

  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--scenario') {
      scenario = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--exit-delay') {
      exitDelayMs = Number(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--start-delay') {
      startDelayMs = Number(argv[i + 1]);
      i += 1;
    } else if (argv[i] === '--rate-limit-repeat') {
      rateLimitRepeat = Math.max(1, Number(argv[i + 1]) || 1);
      i += 1;
    } else if (argv[i] === '--grandchild-pid-file') {
      grandchildPidFile = argv[i + 1];
      i += 1;
    } else if (argv[i] === '--grandchild-ignore-term') {
      grandchildIgnoreTerm = true;
    } else if (argv[i] === '--mock-safety') {
      i += 1; // 테스트 설정의 safety.args 자리. kind cli 는 안전 인자가 비면 안 되므로 받아서 버린다
    } else {
      rest.push(argv[i]);
    }
  }
  return {
    scenario,
    exitDelayMs,
    startDelayMs,
    rateLimitRepeat,
    grandchildPidFile,
    grandchildIgnoreTerm,
    prompt: rest.join(' '),
  };
}

// 손자를 띄운다. detached 를 주지 않는다 — 실물 CLI 가 도구를 띄울 때처럼 부모의
// 프로세스 그룹을 그대로 물려받아야 supervisor 의 그룹 종료가 닿는지 볼 수 있다.
// unref 해서 mock 자신의 수명은 시나리오와 --exit-delay 가 정하게 둔다.
function spawnGrandchild(pidFile, ignoreTerm = false) {
  // ignoreTerm: SIGTERM 을 무시하는 손자. 그룹에 SIGTERM 을 보내 leader 만 죽고 이 손자가 남는 경로를 만든다(N5)
  const body = (ignoreTerm ? "process.on('SIGTERM', () => {}); " : '') + 'setInterval(() => {}, 1 << 30)';
  const g = spawn(process.execPath, ['-e', body], {
    stdio: 'ignore',
    windowsHide: true,
  });
  g.unref();
  writeFileSync(pidFile, String(g.pid));
}

// ---- 출력 도우미 -----------------------------------------------------------

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

function emitRaw(line) {
  process.stdout.write(line + '\n');
}

function init() {
  emit({
    type: 'system',
    subtype: 'init',
    session_id: SESSION_ID,
    cwd: process.cwd(),
    tools: ['Read', 'Write', 'Bash'],
    model: 'mock-model',
    permissionMode: 'default',
  });
}

function assistantText(text) {
  emit({
    type: 'assistant',
    session_id: SESSION_ID,
    message: {
      role: 'assistant',
      type: 'message',
      content: [{ type: 'text', text }],
    },
  });
}

function toolUse(id, name, input) {
  emit({
    type: 'assistant',
    session_id: SESSION_ID,
    message: {
      role: 'assistant',
      type: 'message',
      content: [{ type: 'tool_use', id, name, input }],
    },
  });
}

function toolResult(id, content, isError = false) {
  emit({
    type: 'user',
    session_id: SESSION_ID,
    message: {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }],
    },
  });
}

function permissionDenied(id, toolName, message) {
  emit({
    type: 'system',
    subtype: 'permission_denied',
    session_id: SESSION_ID,
    tool_name: toolName,
    tool_use_id: id,
    decision_reason_type: 'subcommandResults',
    message,
  });
}

// utilization 은 0~1. reset 은 epoch 초.
function rateLimit(short, long) {
  const now = Math.floor(Date.now() / 1000);
  emit({
    type: 'rate_limit_event',
    session_id: SESSION_ID,
    rate_limit_info: {
      status: short >= 0.9 ? 'allowed_warning' : 'allowed',
      unifiedWindows: {
        five_hour: { utilization: short, resetsAt: now + 3600 },
        seven_day: { utilization: long, resetsAt: now + 86400 },
      },
    },
  });
}

function result(subtype = 'success', text = 'mock 완료') {
  emit({
    type: 'result',
    subtype,
    session_id: SESSION_ID,
    is_error: subtype !== 'success',
    num_turns: 1,
    duration_ms: 12,
    result: text,
  });
}

// ---- 시나리오 --------------------------------------------------------------
// 무해한 명령 문자열만 쓴다. 진짜 위험 명령을 넣으면 훅 정규식이 그걸 보고
// 테스트를 굴리는 명령 자체를 차단한다.

const SCENARIOS = {
  'stderr-fail'() {
    process.stderr.write('Not inside a trusted directory and --skip-git-repo-check was not specified.\n');
    return 1;
  },

  normal() {
    init();
    assistantText('알겠다. 확인해볼게.');
    toolUse('tool_1', 'Bash', { command: 'echo hello' });
    toolResult('tool_1', 'hello');
    rateLimit(0.3, 0.05);
    assistantText('끝났다.');
    result();
    return 0;
  },

  threshold(opts = {}) {
    init();
    assistantText('작업 중.');
    for (let i = 0; i < (opts.rateLimitRepeat ?? 1); i += 1) rateLimit(0.95, 0.4);
    result();
    return 0;
  },

  denials() {
    init();
    for (let i = 1; i <= 5; i += 1) {
      toolUse(`tool_${i}`, 'Bash', { command: `echo attempt-${i}` });
      permissionDenied(`tool_${i}`, 'Bash', '승인이 필요한 명령이다');
    }
    assistantText('전부 막혔다.');
    result();
    return 0;
  },

  crash() {
    init();
    assistantText('시작한다.');
    toolUse('tool_1', 'Bash', { command: 'echo hello' });
    return 1; // result 를 안 내고 죽는다
  },

  garbage() {
    init();
    emitRaw('{ 닫히지 않은 객체');
    assistantText('중간에 깨진 줄이 있었다.');
    emitRaw('완전히 JSON 이 아닌 줄');
    emitRaw('');
    emitRaw('[1, 2, 3]'); // JSON 이지만 객체가 아니다
    rateLimit(0.42, 0.07);
    emitRaw('null');
    result();
    return 0;
  },

  hang() {
    // 아무것도 안 뱉고 버틴다. supervisor 가 죽이기 전까지 살아 있어야 한다.
    setInterval(() => {}, 1 << 30);
    return null; // 스스로 종료하지 않는다
  },
};

export const SCENARIO_NAMES = Object.keys(SCENARIOS);

// ---- 진입점 ----------------------------------------------------------------

function main() {
  const { scenario, exitDelayMs, startDelayMs, rateLimitRepeat, grandchildPidFile, grandchildIgnoreTerm } = parseArgs(
    process.argv.slice(2),
  );

  if (!scenario) {
    process.stderr.write(`mock-backend: --scenario 가 필요하다 (${SCENARIO_NAMES.join(', ')})\n`);
    process.exit(2);
  }
  if (!Object.hasOwn(SCENARIOS, scenario)) {
    process.stderr.write(
      `mock-backend: 알 수 없는 시나리오 "${scenario}" (${SCENARIO_NAMES.join(', ')})\n`,
    );
    process.exit(2);
  }

  // 시나리오보다 먼저 띄운다. 첫 이벤트가 나갈 때는 손자가 이미 있어야 한다.
  if (grandchildPidFile) spawnGrandchild(grandchildPidFile, grandchildIgnoreTerm);

  const play = () => {
    const code = SCENARIOS[scenario]({ rateLimitRepeat });
    if (code === null) return; // hang — 스스로 안 죽는다

    // process.exit 를 쓰지 않는다. stdout 이 파이프면 아직 안 빠져나간 줄이 잘린다.
    // exitCode 만 세워두면 스트림이 다 비워진 뒤에 알아서 끝난다.
    process.exitCode = code;
    if (exitDelayMs > 0) setTimeout(() => {}, exitDelayMs);
  };

  if (startDelayMs > 0) setTimeout(play, startDelayMs);
  else play();
}

// 직접 실행됐을 때만 돈다. 테스트가 SCENARIO_NAMES 만 가져다 쓸 수 있게.
// 링크를 지나는 경로로 불려도 돌게 realpath 로 대조한다(is-main.mjs).
if (isMain(import.meta.url)) {
  main();
}
