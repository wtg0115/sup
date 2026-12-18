#!/usr/bin/env node
// extract.mjs  v2
// Claude Code transcript(jsonl)에서 실제 대화만 추려낸다.
// tool 호출 / attachment / system 블록은 전부 버린다.
//
//   node extract.mjs <session.jsonl>     특정 세션
//   node extract.mjs --today             최근 24시간 세션 전부, 시간순
//   node extract.mjs --hours=5           최근 5시간 세션 전부
//   node extract.mjs --today > out.txt   파일로 저장 (PS에서 파이프 대신 리다이렉션)
//
//   --project-dir=<경로>  --today/--hours 가 훑을 폴더. 환경변수 SUPERVISOR_TRANSCRIPT_DIR 도 같다.
//                        안 주면 기존 값 그대로다. 세션 파일을 직접 지정하면 안 쓰인다.
//
// stdout = 추려낸 대화만. stderr = 통계 — 사람이 읽는 한 줄과, 뺀 것을 센 "extract-stats {json}" 한 줄.
// 인계 머리말(supervisor/handoff.mjs)이 그 개수로 "무엇이 빠졌나"를 말한다. 원본이 아니라 규칙으로 추린 기록이다.
// 인계 문서 생성기(handoff)의 전처리 단계.
//
// v2 변경:
//   - user 발화도 클립. /context 붙여넣기가 38k 중 대부분을 차지했음
//   - 마크다운 표 연속 줄을 접음. MCP 툴 목록 130줄 같은 것
//   - timestamp가 UTC라 로컬 시간으로 변환. 안 하면 9시간 밀려 보임

import fs from "node:fs";
import path from "node:path";
import { platform } from "../tools/interactive-supervisor/platform.mjs";

// 이 기계의 기존 경로. 인자나 환경변수를 안 주면 이 값이라 기존 호출부가 안 깨진다.
const DEFAULT_PROJECT_DIR = platform.settingsPaths().transcript;

// --today / --hours 가 훑을 폴더. 세션 파일을 직접 지정하는 경로에서는 안 쓰인다.
function projectDir(argv) {
  const flag = argv.find((a) => a.startsWith("--project-dir="));
  if (flag) return flag.slice("--project-dir=".length);
  // 옛 이름(09-28 에 바꿨다)은 안 읽는다. 사람이 돌리는 도구라 멈추지 않고 알리기만 한다
  if (process.env.BANDI_PROJECT_DIR) {
    process.stderr.write("BANDI_PROJECT_DIR 는 안 읽는다 — SUPERVISOR_TRANSCRIPT_DIR 로 바꿀 것\n");
  }
  if (process.env.SUPERVISOR_TRANSCRIPT_DIR) return process.env.SUPERVISOR_TRANSCRIPT_DIR;
  return DEFAULT_PROJECT_DIR;
}

// 응답은 앞부분에 결론이 오는 경우가 많아 앞에서 자른다.
const ASSISTANT_CLIP = 300;
// 요청은 앞이 의도, 뒤가 붙여넣은 로그인 패턴이라 역시 앞에서.
const USER_CLIP = 500;
// 이 줄 수 이상 연속된 표는 접는다.
const TABLE_RUN_MIN = 4;
// --hours 미지정 시 기본 시간 범위. --today도 이 값으로 동작한다.
const DEFAULT_HOURS = 24;

// 슬래시 명령이 user 턴으로 들어올 때의 래퍼, 스킬 본문 주입. 인계에 가치가 없어 버린다.
const SKIP_PREFIXES = [
  "<command-message>",
  "<command-name>",
  "<local-command",
  "<system-reminder>",
  "Base directory for this skill:",
];

// 백그라운드 작업이 끝나 Claude 를 깨우는 알림. user 턴으로 들어오지만 사람이 쓴 게 아니다(10-19 시험 2·3,
// transcript 의 promptSource=system). 전에는 "사용자:" 로 나가 받는 쪽이 사람 지시로 읽을 수 있었다(10-21).
const TASK_NOTIFICATION = "<task-notification>";

// 무엇을 얼마나 뺐나. 파일을 여러 개 읽으면 합친다.
const stats = { clippedUser: 0, clippedAssistant: 0, toolUse: 0, toolResult: 0, thinking: 0, tables: 0, backgroundNotices: 0 };

function isTableLine(s) {
  const t = s.trim();
  return t.startsWith("|") || /^\|?[\s:|-]+\|[\s:|-]*$/.test(t);
}

// 연속된 표 줄을 한 줄 마커로 접는다. 표 사이의 산문은 남긴다.
function collapseTables(text) {
  const lines = text.split("\n");
  const out = [];
  let run = [];

  const flush = () => {
    if (run.length === 0) return;
    if (run.length >= TABLE_RUN_MIN) {
      stats.tables += 1;
      out.push(`[표 ${run.length}줄 생략]`);
    } else {
      out.push(...run);
    }
    run = [];
  };

  for (const line of lines) {
    if (isTableLine(line)) {
      run.push(line);
    } else {
      flush();
      out.push(line);
    }
  }
  flush();
  return out.join("\n");
}

function clip(text, limit, key) {
  if (text.length <= limit) return text;
  stats[key] += 1;
  return text.slice(0, limit) + " …";
}

function extractFile(file) {
  const out = [];
  let raw;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    process.stderr.write(`읽기 실패: ${file}\n`);
    return out;
  }

  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;

    let j;
    try {
      j = JSON.parse(line);
    } catch {
      continue; // 깨진 줄은 조용히 건너뛴다
    }

    if (j.type === "user") {
      // 주입된 메타 줄(스킬 안내 등)은 사람이 쓴 요청이 아니다
      if (j.isMeta) continue;
      const c = j.message?.content;
      // 배열이면 대개 도구 결과지만, 그림을 붙인 요청처럼 text 가 같이 올 수 있다. 전에는 배열을
      // 통째로 버려 그런 첫 지시까지 사라질 수 있었다(09-28). 도구 결과만 버리고 text 는 남긴다
      let parts;
      if (typeof c === "string") parts = [c];
      else if (Array.isArray(c)) {
        parts = [];
        for (const b of c) {
          if (b?.type === "tool_result") stats.toolResult += 1;
          else if (b?.type === "text" && typeof b.text === "string") parts.push(b.text);
        }
      } else continue;
      for (const part of parts) {
        let t = part.trim();
        if (!t) continue;
        if (SKIP_PREFIXES.some((p) => t.startsWith(p))) continue;
        const notice = t.startsWith(TASK_NOTIFICATION);
        if (notice) stats.backgroundNotices += 1;
        t = clip(collapseTables(t), USER_CLIP, "clippedUser");
        out.push({ ts: j.timestamp, role: notice ? "백그라운드 알림" : "사용자", text: t });
      }
    } else if (j.type === "assistant") {
      const blocks = j.message?.content;
      if (!Array.isArray(blocks)) continue;
      for (const b of blocks) {
        if (b.type === "tool_use") stats.toolUse += 1;
        if (b.type === "thinking" || b.type === "redacted_thinking") stats.thinking += 1;
        if (b.type !== "text") continue; // tool_use / thinking 제외
        let t = (b.text || "").trim();
        if (!t) continue;
        t = clip(collapseTables(t), ASSISTANT_CLIP, "clippedAssistant");
        out.push({ ts: j.timestamp, role: "CC", text: t });
      }
    }
  }
  return out;
}

// 자정 기준으로 자르면 작업이 날짜를 걸칠 때 결과가 비어버린다. 최근 N시간으로 자른다.
function recentFiles(hours, dir) {
  const cutoff = new Date(Date.now() - hours * 3600 * 1000);
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => path.join(dir, f))
    .filter((f) => fs.statSync(f).mtime >= cutoff);
}

// transcript의 timestamp는 UTC. 로컬로 바꿔서 표시한다.
function localStamp(iso) {
  if (!iso) return "--/-- --:--";
  const d = new Date(iso);
  if (isNaN(d)) return "--/-- --:--";
  const p = (n) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}/${p(d.getDate())} ${p(d.getHours())}:${p(
    d.getMinutes()
  )}`;
}

function main() {
  const argv = process.argv.slice(2);
  const dir = projectDir(argv);
  // --project-dir 은 어디 있어도 되고, 남은 첫 인자가 대상이다.
  const arg = argv.find((a) => !a.startsWith("--project-dir="));
  if (!arg) {
    process.stderr.write(
      "사용: node extract.mjs <session.jsonl> | --today | --hours=N [--project-dir=<경로>]\n"
    );
    process.exit(1);
  }

  // --today는 하위호환 별칭이다. 24시간과 같게 동작한다.
  let files;
  if (DEFAULT_PROJECT_DIR === null && (arg === "--today" || arg === "--hours" || arg.startsWith("--hours=")) && !dir) {
    process.stderr.write("POSIX에서는 --project-dir 또는 SUPERVISOR_TRANSCRIPT_DIR로 transcript 프로젝트를 명시해 줘.\n");
    process.exit(1);
  }
  if (arg === "--today") {
    files = recentFiles(DEFAULT_HOURS, dir);
  } else if (arg === "--hours" || arg.startsWith("--hours=")) {
    const n = Number(arg.slice("--hours=".length));
    files = recentFiles(Number.isFinite(n) && n > 0 ? n : DEFAULT_HOURS, dir);
  } else {
    files = [arg];
  }
  if (files.length === 0) {
    process.stderr.write("대상 파일 없음\n");
    process.exit(1);
  }

  let all = [];
  for (const f of files) all = all.concat(extractFile(f));

  // 세션이 섞여 있으므로 timestamp로 재정렬 (ISO 문자열은 사전순 = 시간순)
  all.sort((a, b) => (a.ts || "").localeCompare(b.ts || ""));

  let chars = 0;
  for (const e of all) {
    const s = `[${localStamp(e.ts)}] ${e.role}: ${e.text}`;
    process.stdout.write(s + "\n\n");
    chars += s.length;
  }

  process.stderr.write(
    `\n--- 파일 ${files.length}개 / 턴 ${all.length}개 / ${chars}자 ---\n`
  );
  process.stderr.write(`extract-stats ${JSON.stringify(stats)}\n`);
}

main();
