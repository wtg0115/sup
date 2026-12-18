/**
 * report.mjs
 * 쌓인 훅 기록(events.jsonl)을 읽어서 명령 목록 리포트를 만든다.
 *
 * 작업 중이 아니라 "끝나고" 사람이 돌리는 배치다. 목록만 쓴다 —
 * 로컬 모델로 명령 설명을 붙이던 경로는 09-28 에 뺐다(감사 C-3e). 부른 기록이 09-04 가 마지막이었다.
 *
 * 사용:
 *   node report.mjs                 오늘 기록
 *   node report.mjs --days 7        최근 7일
 *   node report.mjs --session <id>  특정 세션
 *   node report.mjs --out <파일>    리포트를 쓸 곳 (기록 폴더/report-<날짜>.md)
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const LOG_DIR = process.env.SUPERVISOR_HOOK_LOG_DIR || path.join(os.homedir(), ".claude", "ko-log");
const JSONL = path.join(LOG_DIR, "events.jsonl");

// ─────────────────────────── 인자 ───────────────────────────

const argv = process.argv.slice(2);
const arg = (k, d) => {
  const i = argv.indexOf(k);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const days = Number(arg("--days", 0));
const sessionFilter = arg("--session", null);
const outPath = arg("--out", path.join(LOG_DIR, `report-${new Date().toISOString().slice(0, 10)}.md`));

// ─────────────────────────── 기록 읽기 ───────────────────────────

if (!fs.existsSync(JSONL)) {
  console.error(`기록이 없어: ${JSONL}`);
  console.error("훅이 아직 한 번도 안 돌았거나 settings.json 설정이 안 됐어.");
  process.exit(1);
}

const since = days > 0
  ? Date.now() - days * 86400_000
  : new Date(new Date().toDateString()).getTime(); // 오늘 0시

const events = fs
  .readFileSync(JSONL, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => { try { return JSON.parse(l); } catch { return null; } })
  // JSON 으로는 맞지만 레코드가 아닌 줄(null·숫자·배열·문자열)은 건너뛴다(09-28 외부 감사 N14)
  .filter((e) => e !== null && typeof e === "object" && !Array.isArray(e))
  .filter((e) => new Date(e.ts).getTime() >= since)
  .filter((e) => !sessionFilter || e.session === sessionFilter);

if (!events.length) {
  console.error("해당 기간에 기록이 없어.");
  process.exit(1);
}

// ─────────────────────────── 호출 단위로 접기 ───────────────────────────

const STATUS_RANK = { blocked_by_rule: 3, blocked_by_classifier: 2, executed: 1, attempted: 0 };

// PreToolUse 와 PostToolUse 는 같은 tool_use_id 를 공유한다. id 로 먼저 접어야
// 한 번의 호출이 두 번으로 세지지 않는다.
//
// id 가 없는 기록은 같은 세션·도구·명령의 "아직 끝 기록이 없는 시도"에 붙인다.
// 전에는 줄마다 anon-N 을 새로 붙여, 시도와 실행이 두 호출로 세졌다(감사 C-3e).
const byCall = new Map();
const openAnon = new Map(); // 세션·도구·명령 → 끝 기록을 기다리는 호출 id 들 (오래된 것부터)
let anon = 0;

function callIdFor(e) {
  if (e.id) return e.id;
  const key = `${e.session}\u0000${e.tool}\u0000${e.command}`;
  const open = openAnon.get(key) ?? [];
  if (e.event === "attempted") {
    const id = `anon-${anon++}`;
    open.push(id);
    openAnon.set(key, open);
    return id;
  }
  // 끝 기록(실행·차단)은 가장 오래 기다린 시도에 붙는다. 기다리는 게 없으면 새 호출이다
  return open.shift() ?? `anon-${anon++}`;
}

for (const e of events) {
  if (!e.command) continue;
  const callId = callIdFor(e);
  const cur = byCall.get(callId) || {
    tool: e.tool,
    command: e.command,
    status: "attempted",
    reason: null,
    ts: e.ts,
    session: e.session,
  };
  if ((STATUS_RANK[e.event] ?? -1) > (STATUS_RANK[cur.status] ?? -1)) {
    cur.status = e.event;
    cur.reason = e.reason || cur.reason;
  }
  byCall.set(callId, cur);
}

// 머리 줄의 수는 호출 단위다. 명령 단위 상태(가장 나쁜 것)에 그 명령의 호출 수를 곱해 세면
// 한 번 막히고 세 번 실행된 명령이 "차단 4"가 된다(감사 C-3e, 헤더 단위 불일치).
const calls = [...byCall.values()];
const callCounts = calls.reduce((a, c) => ((a[c.status] = (a[c.status] || 0) + 1), a), {});

// 목록은 명령 단위로 묶는다. 같은 명령이 여러 번 나오면 하나로, 상태별 횟수를 같이 적는다.
const byCommand = new Map();
for (const c of calls) {
  const key = `${c.tool}\u0000${c.command}`;
  const cur = byCommand.get(key) || {
    tool: c.tool,
    command: c.command,
    count: 0,
    byStatus: {},
    status: "attempted",
    reason: null,
    last: c.ts,
  };
  cur.count++;
  cur.byStatus[c.status] = (cur.byStatus[c.status] || 0) + 1;
  cur.last = c.ts;
  if ((STATUS_RANK[c.status] ?? -1) > (STATUS_RANK[cur.status] ?? -1)) {
    cur.status = c.status;
    cur.reason = c.reason || cur.reason;
  }
  byCommand.set(key, cur);
}

const items = [...byCommand.values()].sort(
  (a, b) => (STATUS_RANK[b.status] ?? 0) - (STATUS_RANK[a.status] ?? 0) || b.count - a.count
);

// ─────────────────────────── 리포트 ───────────────────────────

const LABEL = {
  blocked_by_rule: { icon: "🚫", name: "훅 규칙이 차단" },
  blocked_by_classifier: { icon: "🛑", name: "auto mode 가 차단" },
  executed: { icon: "✅", name: "실행됨" },
  attempted: { icon: "•", name: "시도됨" },
};

function fmtRange() {
  if (sessionFilter) return `세션 ${sessionFilter.slice(0, 8)}`;
  if (days > 0) return `최근 ${days}일`;
  return "오늘";
}

function times(it) {
  if (it.count <= 1) return "";
  const parts = ["executed", "attempted", "blocked_by_rule", "blocked_by_classifier"]
    .filter((k) => it.byStatus[k])
    .map((k) => `${LABEL[k].name} ${it.byStatus[k]}`);
  return `  ·  ${it.count}회 (${parts.join(", ")})`;
}

function main() {
  // 실행 / 시도만 / 차단은 서로 다른 것이다. 하나로 뭉쳐 "N회 실행"이라고 쓰면
  // 실행되지 않은 호출까지 실행된 것처럼 읽힌다.
  const nExecuted = callCounts.executed || 0;
  const nAttempted = callCounts.attempted || 0;
  const nBlocked = (callCounts.blocked_by_rule || 0) + (callCounts.blocked_by_classifier || 0);

  const L = [];
  L.push(`# Claude Code 작업 기록 — ${fmtRange()}`);
  L.push("");
  L.push(`> 생성: ${new Date().toLocaleString("ko-KR")}`);
  L.push(`> 호출 ${calls.length}번: 실행 ${nExecuted} / 시도만 ${nAttempted} / 차단 ${nBlocked} · 고유 명령 ${items.length}개`);
  L.push("");
  L.push("| 결과 | 호출 수 |");
  L.push("|---|---|");
  for (const k of ["executed", "blocked_by_classifier", "blocked_by_rule", "attempted"]) {
    if (callCounts[k]) L.push(`| ${LABEL[k].icon} ${LABEL[k].name} | ${callCounts[k]} |`);
  }
  L.push("");

  const blocked = items.filter((i) => i.status.startsWith("blocked"));
  if (blocked.length) {
    L.push("---");
    L.push("");
    L.push("## 차단된 것 — 여기부터 보면 돼");
    L.push("");
    for (const it of blocked) {
      L.push(`### ${LABEL[it.status].icon} \`${it.command}\`${times(it)}`);
      L.push("");
      L.push(`**차단 주체**: ${LABEL[it.status].name}`);
      if (it.reason) L.push(`**이유**: ${it.reason}`);
      L.push("");
    }
  }

  const ran = items.filter((i) => i.status === "executed");
  if (ran.length) {
    L.push("---");
    L.push("");
    L.push("## 실행된 명령");
    L.push("");
    for (const it of ran) L.push(`- \`${it.command}\`${times(it)}`);
    L.push("");
  }

  // attempted = PreToolUse 는 왔는데 PostToolUse 가 안 온 호출.
  // 실행 안 됐을 수도, 실행됐는데 기록이 안 남았을 수도 있다. 단정하지 않는다.
  const onlyAttempted = items.filter((i) => i.status === "attempted");
  if (onlyAttempted.length) {
    L.push("---");
    L.push("");
    L.push("## 시도만 된 명령");
    L.push("");
    L.push("_시작 기록만 있고 끝난 기록이 없는 호출이야. 실행이 안 됐을 수도 있고, 실행은 됐는데 결과가 안 남았을 수도 있어._");
    L.push("");
    for (const it of onlyAttempted) L.push(`- \`${it.command}\`${times(it)}`);
    L.push("");
  }

  L.push("---");
  L.push("");
  L.push("## 다음에 할 것");
  L.push("");
  L.push("- 매번 나오는데 이제 뜻을 아는 명령 → `hook.mjs` 의 `NOISE` 배열에 추가하면 기록에서 빠져");
  L.push("- 반복해서 차단되는 명령 → 정말 필요한 거면 `DANGER` 규칙을 좁히거나, `CLAUDE.md` 에 왜 필요한지 문장으로 써두면 classifier 가 반영해");
  L.push("- auto mode 가 막은 것들은 `/permissions` 의 Recently denied 탭에서도 볼 수 있어");
  L.push("");

  fs.mkdirSync(path.dirname(outPath), { recursive: true });
  fs.writeFileSync(outPath, L.join("\n"), "utf8");

  console.error(`리포트: ${outPath}`);
  console.log(outPath);
}

try {
  main();
} catch (e) {
  console.error("리포트 생성 실패:", e?.stack || e);
  process.exit(1);
}
