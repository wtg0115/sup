// danger.mjs — 하드 차단 목록과 기록 제외 목록, 이 기계 전용 규칙 로더.
//
// hook.mjs 에서 떼어냈다. 훅은 import 하는 순간 main 이 돌아 stdin 을 읽고
// process.exit 까지 한다. 테스트가 정규식만 가져다 평가하려면 부작용 없는 모듈이어야 한다.
// 훅을 거쳐 테스트하면 테스트 코드 안의 위험 문자열이 이 목록에 걸려 테스트 자체가 막힌다.
//
// 목록만 둔다. 판정과 기록은 hook 이 한다. 의존성 없음.
//
// ── 범용과 이 기계 전용 (09-28, 감사 C-5) ──
// 여기 DANGER 는 어느 저장소에서든 되돌릴 수 없는 동작만 막는다. 특정 프로젝트의 파일·도구·
// 패키지에서만 뜻이 있는 규칙(개발 기계의 다른 프로젝트 자산)은 저장소 밖으로 안 나가는
// hooks/danger.local.json 에 둔다. git 이 무시하고 배포 zip 에도 안 실린다. 훅은 그 파일이
// 있으면 합쳐 쓰고, 없으면 여기 목록만으로 돈다. 옮긴 목록은 KB B1.6 에 있다.

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// ─────────────────────────── 하드 차단 ───────────────────────────
// CLAUDE.md 무조건 거절 항목 + KB 에서 실제로 당한 것들.
// classifier 는 확률적이라 이것들만 결정론적으로 이중화한다.
//
// ── 명령 위치 앵커 (09-18, KB B1.7) ──
// 일부 규칙은 \b 대신 CMD_HEAD 로 시작한다. \b 만 쓰면 동사가 어디에 있든 걸려서,
// 금지 규칙을 문서에 적거나 커밋 메시지에 언급하는 것까지 차단됐다.
// 앵커에 개행을 넣은 것은 의도적이다. 빼면 줄바꿈으로 이어 쓴 진짜 명령을 통째로 놓친다.
// 미차단은 새 구멍이고 오탐은 이미 있던 불편이라, 구멍 쪽을 막는다.
// 대가로 heredoc 본문 줄머리에 명령을 적으면 여전히 걸린다. 줄 중간에 쓰거나
// 셸을 거치지 않는 파일 쓰기를 쓰면 빠져나간다.
export const CMD_HEAD = String.raw`(^|[;&|\n{"']\s*)`;

export const DANGER = [
  // ── CLAUDE.md 무조건 거절 ──
  { re: /Remove-Item[^|;\n]*[\\/*]\s*\*/i, why: "와일드카드 삭제 — CLAUDE.md 무조건 거절" },
  {
    // 동사와 드라이브 루트 사이에 플래그 토큰을 허용한다. 붙이기 전에는 동사 바로 뒤만 봐서
    // `rmdir /s /q C:\` 를 통과시켰다. 임의 문자가 아니라 플래그 모양만 허용해 오탐을 막는다.
    re: /\b(Remove-Item|rm|del|rd|rmdir)\b(\s+[-\/][\w:]+)*\s+["']?[A-Za-z]:[\\/]["']?(\s|$)/i,
    why: "드라이브 루트 조작 — CLAUDE.md 무조건 거절",
  },

  // ── 저장소 공개 (KB 섹션 1, 9) ──
  {
    re: new RegExp(
      CMD_HEAD + String.raw`git\s+remote\s+(add|set-url)\b|` +
        CMD_HEAD + String.raw`gh\s+repo\s+(create|edit)\b[^|;\n]*(--public\b|--visibility[= ]+public\b)`,
    ),
    why: "원격 저장소 변경/공개 전환 — 공개는 되돌릴 수 없다. 저장소는 private 유지",
  },

  // ── 되돌릴 수 없는 범용 (auto mode 와 중복이지만 결정론 층으로 유지) ──
  // i 플래그는 -Rf 같은 대문자 플래그 차단용. 문자 클래스가 소문자 r 만 보고 있었다.
  { re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r/i, why: "rm -rf 재귀 강제 삭제" },
  // 두 플래그의 순서를 양쪽 다 본다. 고정 순서만 보면 -Force -Recurse 를 통과시킨다.
  {
    re: /Remove-Item[^|;\n]*(-Recurse[^|;\n]*-Force|-Force[^|;\n]*-Recurse)/i,
    why: "PowerShell 재귀 강제 삭제",
  },
  {
    // 마지막 갈래가 +refspec 이다. 콜론을 넣은 건 +refs/heads/main:main 형태 때문.
    re: /\bgit\s+push\b[^|;\n]*(--force\b(?!-with-lease)|(^|\s)-f(\s|$)|\s\+[\w.\/:-]+(\s|$))/,
    why: "git force push — 원격 히스토리 파괴",
  },
  { re: /\bgit\s+reset\s+--hard\b/, why: "git reset --hard — 커밋 안 한 변경 소실" },
  {
    re: new RegExp(CMD_HEAD + String.raw`(mkfs|fdisk|diskpart|Format-Volume)\b`, "i"),
    why: "디스크 포맷/파티션 조작",
  },
  {
    // cat·Get-Content 는 \b 를 유지한다. sudo 등 앞에 뭐가 붙어도 잡아야 해서다.
    // type 만 앵커로 묶는다 — --input-type 같은 옵션 이름 속에서 성립하던 오탐 때문.
    // 뒤쪽 제외는 example·sample·template 로 한정한다. 마침표만 보고 빼면
    // .env.local·.env.production 같은 진짜 비밀값 파일까지 빠진다.
    re: new RegExp(
      String.raw`(\b(cat|Get-Content)\b|` + CMD_HEAD + String.raw`type\b)` +
        String.raw`[^|;\n]*\.env(?!\.?(example|sample|template)\b)(?![\w])`,
      "i",
    ),
    why: ".env 비밀값 노출",
  },
  // 임의 코드 실행. classifier 도 잡지만 프롬프트 인젝션 대비 결정론 층을 하나 더 둔다.
  { re: /curl[^|;\n]*\|\s*(sudo\s+)?(ba)?sh\b/, why: "인터넷 스크립트를 검증 없이 실행" },
  {
    re: /(iwr|Invoke-WebRequest)[^|;\n]*\|[^|;\n]*(iex|Invoke-Expression)/i,
    why: "인터넷 스크립트를 검증 없이 실행",
  },
];

// ─────────────────────────── 기록 제외 ───────────────────────────
// 리포트에서 뺄 잡명령. 차단이 아니라 "기록 안 함"이다.
export const NOISE = [
  /^\s*(ls|ll|dir|pwd|cd|echo|clear|cls|whoami|date|which|where)\b/i,
  /^\s*git\s+(status|log|diff|branch|show|remote\s+-v)\b/,
  /^\s*uv\s+pip\s+(list|show|freeze)\b/,
];

// 명령을 잇는 연산자. 하나라도 있으면 단일 명령이 아니다.
// 전에는 앞머리만 봐서 `cd x && cp -p 규칙 백업` 같은 복합 명령이 통째로 기록에서 빠졌다(감사 A5-3).
const CHAINED = /&&|\|\||[;|\n\r]/;

/** 기록에서 뺄 잡명령인가. 연산자 없는 단일 명령일 때만 NOISE 를 본다. */
export function isNoise(command, noise = NOISE) {
  if (typeof command !== "string" || command === "" || CHAINED.test(command)) return false;
  return noise.some((re) => re.test(command));
}

// ─────────────────────────── 이 기계 전용 규칙 ───────────────────────────

export const LOCAL_RULES_FILE = fileURLToPath(new URL("./danger.local.json", import.meta.url));

// g·y 는 test() 에 상태를 남긴다. 목록 안의 다른 규칙과 같은 조건이다.
const FLAGS = /^[imsu]*$/;

function compile(entry, where, needWhy) {
  if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
    throw new Error(`${where} 가 객체가 아니다`);
  }
  if (typeof entry.pattern !== "string" || entry.pattern === "") throw new Error(`${where}.pattern 이 없다`);
  const flags = entry.flags ?? "";
  if (typeof flags !== "string" || !FLAGS.test(flags)) throw new Error(`${where}.flags 는 i m s u 만 쓴다: ${JSON.stringify(flags)}`);
  let re;
  try {
    re = new RegExp(entry.pattern, flags);
  } catch (e) {
    throw new Error(`${where}.pattern 이 정규식이 아니다: ${e.message}`);
  }
  if (needWhy && (typeof entry.why !== "string" || entry.why.trim() === "")) throw new Error(`${where}.why 가 없다`);
  return needWhy ? { re, why: entry.why } : re;
}

/**
 * 이 기계 전용 규칙 파일을 읽는다. 없으면 null — 범용 규칙만으로 도는 정상 상태다.
 * 있는데 못 읽거나 틀렸으면 던진다. 조용히 null 로 넘기면 이 기계의 보호가 말없이 꺼진다.
 *
 * 모양: { "danger": [{pattern, flags?, why}], "noise": [{pattern, flags?}] }
 * @returns {{danger: {re: RegExp, why: string}[], noise: RegExp[]}|null}
 */
export function loadLocalRules(file = LOCAL_RULES_FILE) {
  let text;
  try {
    text = readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw new Error(`이 기계 전용 규칙 파일을 못 읽었다 (${file}): ${e.code ?? e.message}`);
  }
  try {
    const json = JSON.parse(text.replace(/^\uFEFF/, ""));
    if (json === null || typeof json !== "object" || Array.isArray(json)) throw new Error("최상위가 객체가 아니다");
    const danger = json.danger ?? [];
    const noise = json.noise ?? [];
    if (!Array.isArray(danger)) throw new Error("danger 가 배열이 아니다");
    if (!Array.isArray(noise)) throw new Error("noise 가 배열이 아니다");
    return {
      danger: danger.map((d, i) => compile(d, `danger[${i}]`, true)),
      noise: noise.map((n, i) => compile(n, `noise[${i}]`, false)),
    };
  } catch (e) {
    throw new Error(`이 기계 전용 규칙 파일이 깨졌다 (${file}): ${e.message}`);
  }
}
