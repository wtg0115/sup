/**
 * hook.mjs
 * Claude Code 훅 — 명령 기록 + 되돌릴 수 없는 명령 하드 차단.
 *
 * 설계 원칙
 *  1) auto mode 를 방해하지 않는다. `ask` 를 절대 리턴하지 않는다.
 *  2) 작업 중엔 LLM 을 부르지 않는다. JSONL 한 줄 append 하고 끝.
 *  3) 위험 명령만 정규식으로 즉시 deny. classifier 보다 먼저 걸린다.
 *  4) 검사에는 실제로 실행되는 문자열 전체를 넣는다. 자르는 건 기록할 때뿐이다.
 *     전에는 앞 4000자만 검사해서 그 뒤에 붙은 위험 명령을 통과시켰다(09-28 외부 감사 N1).
 *  5) 검사를 끝내지 못하면 막는다. 전에는 무슨 일이 있어도 exit 0 이라 훅이 예외로 죽으면
 *     안전 층이 소리 없이 꺼졌다. Claude Code 는 exit 2 만 코드만으로 막고, 1·크래시·시작 실패는
 *     "non-blocking error" 로 도구 호출을 그대로 진행한다(hooks 문서, Exit code output).
 *
 * 무엇을 막고 무엇을 흘려보내나 (5 의 자세한 판단)
 *  - PreToolUse 인데 명령이 있고 검사를 못 끝냈다 → exit 2(막는다).
 *  - 입력(JSON)을 못 읽었다 → exit 2. 어느 이벤트인지 모르니 PreToolUse 일 수 있다.
 *    다른 두 이벤트에서 exit 2 는 막지 못한다 — PostToolUse 는 stderr 를 Claude 에 보여줄 뿐이고
 *    PermissionDenied 는 무시한다(같은 문서의 exit code 2 표). 그래서 비용은 PreToolUse 에만 있다.
 *    대가: 훅 버그 하나(입력 형식이 바뀌는 등)면 이 훅을 건 모든 세션의 Bash·PowerShell 이 막힌다.
 *    그래도 막는 쪽을 골랐다. 막히면 매번 이유가 보이고, Edit 도구는 훅 대상이 아니라 설정을
 *    고칠 수 있고, SUPERVISOR_HOOK_DISABLE=1 로 끌 수 있다. 반대로 흘려보내면 결정론 층이
 *    말없이 사라진 채 몇 주가 갈 수 있다 — 이 저장소가 계속 잡아온 조용한 실패다.
 *  - 이미 실행된 뒤의 이벤트(PostToolUse·PermissionDenied)에서 난 오류 → 기록만 하고 exit 0.
 *  - 이 파일 자체의 문법 오류는 여기서 못 잡는다. node 가 1 로 끝나고 호출이 진행된다.
 *
 * 하나의 파일이 세 이벤트를 처리한다 (stdin 의 hook_event_name 으로 분기).
 * 설치 스크립트(tools/install-hooks.mjs 의 EVENTS)가 거는 것도 이 셋이다:
 *   PreToolUse        — 시도된 명령 기록 + deny
 *   PostToolUse       — 실제로 실행된 명령 기록 (= auto mode 가 통과시킨 것)
 *   PermissionDenied  — auto mode classifier 가 막은 것 + 그 이유 기록
 * 그 밖의 이벤트는 아무것도 안 하고 통과한다. StopFailure·Notification·PreCompact 는
 * 09-28 에 뺐다 — 쓰기만 하고 읽는 쪽이 없었다(docs/v0.1/audit-2026-09-27.md A5-5~7).
 *
 * 의존성 없음.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";

const LOG_DIR = process.env.SUPERVISOR_HOOK_LOG_DIR || path.join(os.homedir(), ".claude", "ko-log");
const JSONL = path.join(LOG_DIR, "events.jsonl");
const ERRLOG = path.join(LOG_DIR, "hook-error.log");
const DISABLED = process.env.SUPERVISOR_HOOK_DISABLE === "1";
// 09-28 에 BANDI_·KOEX_ 를 SUPERVISOR_ 로 바꿨다. 옛 이름은 읽지 않는다.
const OLD_ENV_PREFIX = /^(BANDI|KOEX)_/;
const OLD_ENV_MARK = path.join(LOG_DIR, "old-env-names.txt");
// 기록에 남길 명령 길이. 검사에는 쓰지 않는다.
const RECORD_LIMIT = 4000;

// 긴 명령의 검사 시간 상한. `동사[^|;\n]*꼬리` 모양 규칙은 구분자 없는 긴 한 줄에 동사가 여러 번
// 나오면 동사마다 줄 끝까지 훑어 제곱으로 느려진다(09-28 실측: 64KB 에 규칙 하나 약 100ms,
// 1MB 면 규칙 하나에 수십 초). 설치가 거는 훅 시간 상한은 10초이고, 그걸 넘긴 PreToolUse 가
// 어떻게 되는지는 공식 문서에 없다 — 다른 오류처럼 호출이 진행된다고 보고 대비한다.
// 규칙을 고쳐 빠르게 만들면 차단 범위가 바뀐다. 그래서 규칙은 그대로 두고, 긴 명령은 worker 에서
// 검사하다 상한을 넘기면 끊고 막는다. 짧은 명령은 worker 를 띄우는 비용(수십 ms)을 안 낸다.
const INLINE_LIMIT = 16 * 1024;
const CHECK_BUDGET_MS = 4000;

// ─────────────────────────── 유틸 ───────────────────────────

function errlog(msg) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(ERRLOG, `[${new Date().toISOString()}] ${msg}\n`, "utf8");
  } catch {}
}

function record(obj) {
  try {
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.appendFileSync(JSONL, JSON.stringify(obj) + "\n", "utf8");
  } catch (e) {
    errlog(`기록 실패: ${e.message}`);
  }
}

/** 아무 결정도 내리지 않고 통과. auto mode 가 알아서 판단한다. */
function passThrough() {
  process.exit(0);
}

function deny(label, reason) {
  const msg = `🚫 ${label}: ${reason}`;
  process.stdout.write(
    JSON.stringify({
      systemMessage: msg,
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: msg,
      },
    })
  );
  process.exit(0);
}

/** 검사를 끝내지 못해 막는다. exit 2 는 stdout JSON 없이도 막고, stderr 가 Claude 에 이유로 간다. */
function refuse(msg) {
  errlog(msg);
  process.stderr.write(`🚫 훅이 ${msg}\n`);
  process.exit(2);
}

/**
 * 실행 문자열. PreToolUse·PostToolUse 는 matcher 가 Bash|PowerShell 이라 command 만 온다.
 * PermissionDenied 는 matcher 가 없어 Write·Edit 거절도 오므로 그때만 file_path 를 본다.
 * script 는 어느 도구도 안 주는 필드라 뺐다(감사 A5-8).
 */
function extractCommand(ti, event) {
  if (typeof ti?.command === "string" && ti.command) return ti.command;
  if (event === "PermissionDenied" && typeof ti?.file_path === "string") return ti.file_path;
  return "";
}

/**
 * 옛 이름을 봤다고 한 번만 남긴다. 훅은 도구를 쓸 때마다 불리므로 멈추지 않고,
 * 매번 쌓지도 않는다 — 본 이름 목록이 전과 같으면 아무것도 안 한다.
 */
function noteOldEnvNames() {
  const names = Object.keys(process.env).filter((k) => OLD_ENV_PREFIX.test(k)).sort();
  if (names.length === 0) return;
  const key = names.join(",");
  try {
    if (fs.existsSync(OLD_ENV_MARK) && fs.readFileSync(OLD_ENV_MARK, "utf8") === key) return;
    fs.mkdirSync(LOG_DIR, { recursive: true });
    fs.writeFileSync(OLD_ENV_MARK, key, "utf8");
  } catch (e) {
    errlog(`옛 환경변수 표시 실패: ${e.message}`);
    return;
  }
  record({
    ts: new Date().toISOString(),
    kind: "old_env_names",
    names,
    hint: "09-28 에 SUPERVISOR_ 로 바뀌었다. 옛 이름은 안 읽는다 — .env.example 참고",
  });
}

/** 차단 목록과 이 기계 전용 규칙. 모듈을 여기서 읽는다 — 정적 import 가 깨지면 main 전에 죽어 못 막는다. */
async function loadRules() {
  const danger = await import("./danger.mjs");
  const local = danger.loadLocalRules(); // 없으면 null, 깨졌으면 던진다
  return {
    rules: [
      ...danger.DANGER.map((d) => ({ ...d, label: "훅 규칙 차단" })),
      ...(local?.danger ?? []).map((d) => ({ ...d, label: "이 기계 전용 규칙 차단" })),
    ],
    isNoise: (cmd) => danger.isNoise(cmd, [...danger.NOISE, ...(local?.noise ?? [])]),
  };
}

// worker 쪽 코드. 규칙은 같은 모듈에서 같은 순서로 읽는다 — 돌려주는 번호가 main 의 rules 번호다.
const CHECK_WORKER = `
const { parentPort, workerData } = require("node:worker_threads");
(async () => {
  const d = await import(workerData.dangerUrl);
  const local = d.loadLocalRules();
  const all = [...d.DANGER, ...(local?.danger ?? [])];
  parentPort.postMessage({ index: all.findIndex((r) => r.re.test(workerData.command)) });
})().catch((e) => parentPort.postMessage({ error: e?.message || String(e) }));
`;

/**
 * 처음 걸리는 규칙의 번호. 없으면 -1. 긴 명령은 worker 에서 상한 안에 검사한다.
 * @returns {Promise<{index: number}|{timeout: true}>}
 */
function firstHit(command, rules) {
  if (command.length <= INLINE_LIMIT) {
    return Promise.resolve({ index: rules.findIndex((d) => d.re.test(command)) });
  }
  return new Promise((resolve, reject) => {
    const worker = new Worker(CHECK_WORKER, {
      eval: true,
      workerData: { command, dangerUrl: new URL("./danger.mjs", import.meta.url).href },
    });
    const timer = setTimeout(() => {
      worker.terminate();
      resolve({ timeout: true });
    }, CHECK_BUDGET_MS);
    worker.once("message", (m) => {
      clearTimeout(timer);
      worker.terminate();
      if (m.error) reject(new Error(m.error));
      else resolve({ index: m.index });
    });
    worker.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

// ─────────────────────────── 메인 ───────────────────────────

// main 이 어디까지 알았나. 예외가 나면 이걸 보고 막을지 정한다.
const seen = { parsed: false, event: "", command: "" };

async function main() {
  noteOldEnvNames();
  if (DISABLED) passThrough();

  let input;
  try {
    input = JSON.parse(fs.readFileSync(0, "utf8"));
  } catch (e) {
    refuse(`입력을 읽지 못했다 (${e.message}). 어느 이벤트인지 몰라 막는다 — 훅을 끄려면 SUPERVISOR_HOOK_DISABLE=1`);
  }
  if (input === null || typeof input !== "object") {
    refuse("입력이 객체가 아니다. 어느 이벤트인지 몰라 막는다 — 훅을 끄려면 SUPERVISOR_HOOK_DISABLE=1");
  }

  const event = input.hook_event_name || "";
  const tool = input.tool_name || "";
  const command = extractCommand(input.tool_input, event);
  seen.parsed = true;
  seen.event = event;
  seen.command = command;

  if (!["PreToolUse", "PostToolUse", "PermissionDenied"].includes(event)) {
    // 걸지 않은 이벤트다. 판단도 기록도 안 한다 — 전에는 원본을 unhandled_event 로
    // 쌓았는데 읽는 쪽이 없었다(감사 A5-5·A5-6).
    passThrough();
  }
  if (event === "PreToolUse" && !command) passThrough();

  const { rules, isNoise } = await loadRules();

  const truncated = command.length > RECORD_LIMIT;
  const base = {
    ts: new Date().toISOString(),
    session: input.session_id || null,
    id: input.tool_use_id || null,
    tool,
    command: truncated ? command.slice(0, RECORD_LIMIT) : command,
    ...(truncated ? { command_len: command.length, truncated: true } : {}),
    cwd: input.cwd || null,
  };

  // 전체 문자열로 판정한다. base.command 는 기록용으로 잘린 것이라 쓰지 않는다.
  const noisy = command !== "" && isNoise(command);

  switch (event) {
    case "PreToolUse": {
      const hit = await firstHit(command, rules);
      if (hit.timeout) {
        const why = `${command.length}자 명령을 ${CHECK_BUDGET_MS}ms 안에 다 검사하지 못했다. 모르면 통과시키지 않는다 — 명령을 나누거나 긴 내용은 파일로 넘길 것`;
        record({ ...base, event: "blocked_by_rule", reason: why });
        refuse(`검사를 끝내지 못했다 — 막는다: ${why}`);
      }
      if (hit.index >= 0) {
        const d = rules[hit.index];
        record({ ...base, event: "blocked_by_rule", reason: d.why });
        deny(d.label, d.why);
      }
      if (!noisy) record({ ...base, event: "attempted" });
      passThrough();
      break;
    }

    case "PostToolUse": {
      // 여기까지 왔다 = auto mode 가 통과시켰고 실제로 실행됨
      if (command && !noisy) record({ ...base, event: "executed" });
      passThrough();
      break;
    }

    case "PermissionDenied": {
      // auto mode classifier 가 막은 것. 이유가 같이 온다.
      record({
        ...base,
        event: "blocked_by_classifier",
        reason:
          input.reason ||
          input.permissionDecisionReason ||
          input.message ||
          "(이유 미제공)",
      });
      passThrough();
      break;
    }
  }
}

main().catch((e) => {
  const why = e?.message || String(e);
  if (!seen.parsed || (seen.event === "PreToolUse" && seen.command)) {
    const hint = /danger\.local\.json/.test(why)
      ? " 이 파일을 Edit 도구로 고치거나 지운다(Edit 는 이 훅의 대상이 아니다)."
      : " 훅을 끄려면 SUPERVISOR_HOOK_DISABLE=1.";
    errlog(`치명적 오류: ${e?.stack || e}`);
    refuse(`검사를 끝내지 못했다 — 막는다: ${why}.${hint}`);
  }
  // 이미 실행된 뒤의 이벤트다. 막을 수도 없고 막을 이유도 없다. 흔적만 남긴다.
  errlog(`${seen.event} 처리 실패: ${e?.stack || e}`);
  process.exit(0);
});
