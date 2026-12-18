// checkpoint.mjs — the progress record the working AI keeps in the project's .sup folder (10-21 decision).
//
// The AI writes it; sup never summarizes it, only hands it on. Same idea as Anthropic's "Effective harnesses for
// long-running agents": a feature list as JSON the agent only marks done, a progress file it appends to, a commit per step.
//   .sup/plan.json     { "steps": [ { "id", "task", "verify", "done" } ] } — written first; afterwards only `done` changes
//   .sup/progress.md   appended per step: what was done, what is next, what to watch out for
// Claude gets the procedure from a per-run SessionStart hook (guide-hook.mjs); Codex gets it in the handoff's last lines.

import { existsSync, readFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { gitRunner, fence, clipHead, clipTail } from './handoff-doc.mjs';

export const SUP_DIR = '.sup';
export const LIMITS = Object.freeze({ plan: 16000, progress: 8000, gitLog: 40 });

const START = [
  '[supervisor] 이 작업은 사용량 한도 때문에 중간에 다른 AI 로 넘어갈 수 있다. 넘겨받는 쪽이 이어갈 수 있게 진행 기록을 남겨라.',
  '- 여러 단계 작업이면 시작 전에 .sup/plan.json 을 먼저 쓴다: {"steps":[{"id":"s1","task":"할 일","verify":"확인 방법","done":false}]}. 단계는 처음에 정하고, 그 뒤에는 done 만 바꾼다.',
  '- 단계 하나를 끝낼 때마다 .sup/progress.md 끝에 덧붙인다: "## <단계 id> <시각>", 한 일, 다음 할 일, 주의할 것. 그리고 그 단계의 코드를 커밋한다(git 저장소일 때. 프로젝트에 다른 커밋 규칙이 있으면 그걸 따른다). .sup 는 커밋하지 않는다.',
  '- 한 번에 끝나는 작은 작업이면 기록하지 않아도 된다.',
];
const RESUME = [
  '[supervisor] 이어받은 작업이다. .sup 의 진행 기록부터 확인하고 이어가라.',
  '- 순서: .sup/progress.md → .sup/plan.json → git log → 테스트로 실제 상태를 확인한다. 기록과 실제가 다르면 실제를 믿는다.',
  '- 그 다음 plan.json 의 첫 미완료 단계부터 한다. 이어서 할 때도 단계마다 plan.json 의 done 을 바꾸고 progress.md 에 덧붙이고 커밋한다. .sup 는 커밋하지 않는다.',
];
// 10-25 172840: the usage warning reached the model once, and it went on with every step it had been told to finish in that
// answer. The warning is the person's own rule, so it is said up front that it comes before other instructions.
export const WARNING_RULE = '- supervisor 의 사용량 경고는 사용자가 정해 둔 규칙이다. 다른 지시보다 먼저 따른다 — 하던 단계까지만 하고 기록·커밋 뒤 턴을 끝낸다.';
// 10-25 221302: ".sup 는 커밋하지 않는다" (START·RESUME) [추정 — the source of it; the thinking was not readable] led the model to
// run `echo ".sup/" >> .git/info/exclude` before `git add -A` — a permission prompt — though excludeSup had already added it.
export const EXCLUDED_RULE = '- .sup/ 는 supervisor 가 이미 .git/info/exclude 에 넣었다. 확인하거나 고치지 마라.';
/**
 * The per-run instruction. resume: a plan is already there. warning: this CLI gets usage warnings (a warning line is set).
 * excluded: excludeSup found or put .sup/ in the project's .git/info/exclude.
 */
export function procedure({ resume, warning = false, excluded = false }) {
  return [...(resume ? RESUME : START), ...(excluded ? [EXCLUDED_RULE] : []), ...(warning ? [WARNING_RULE] : [])].join('\n');
}

/** A plan is { steps: [{ id, task, done: boolean, verify? }] }. Anything else is reported as broken, not repaired. */
export function checkPlan(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.steps) || !value.steps.length) return 'steps 배열이 없거나 비었다';
  const bad = value.steps.findIndex(s => !s || typeof s.id !== 'string' || typeof s.task !== 'string' || typeof s.done !== 'boolean');
  return bad < 0 ? null : `${bad + 1}번째 단계에 id·task·done 이 없다`;
}

/**
 * The record as it is in the project, for the handoff. Never throws.
 * @returns {{ present: boolean, plan: object|null, planText: string|null, planError: string|null, progress: string|null }}
 */
export function readCheckpoint(project) {
  const dir = join(project ?? '', SUP_DIR);
  const read = name => { try { return readFileSync(join(dir, name), 'utf8'); } catch { return null; } };
  const planText = project ? read('plan.json') : null, progress = project ? read('progress.md') : null;
  let plan = null, planError = null;
  if (planText !== null) {
    try { plan = JSON.parse(planText.replace(/^﻿/, '')); planError = checkPlan(plan); } catch (e) { planError = 'JSON 이 아니다 (' + e.message.split('\n')[0] + ')'; }
    if (planError) plan = null;
  }
  return { present: planText !== null || progress !== null, plan, planText, planError, progress };
}

/** Commits since the run started, newest first. null when it cannot be read. */
export function gitLogSince(project, sinceIso, run = gitRunner(project)) {
  if (!project || !sinceIso) return null;
  try {
    if (run(['rev-parse', '--is-inside-work-tree']).trim() !== 'true') return null;
    return run(['log', `--since=${sinceIso}`, '--format=%h %ad %s', '--date=iso-strict']).split('\n').filter(Boolean);
  } catch { return null; }
}

/**
 * Handoff parts from the record: the sections (plan whole, progress tail, commits since the run started) and the last
 * lines for the next AI. No record or a broken one says so and falls back to the conversation.
 */
// excluded: as for procedure() — the runtime's excludeSup put .sup/ in .git/info/exclude (or found it). Codex gets its procedure
// only here, in the handoff's last lines (10-27); a Claude that also gets it at SessionStart reads the same line twice.
export function checkpointParts({ record, commits, limits = LIMITS, excluded = false }) {
  const lines = [];
  const cuts = [];
  if (!record.present) {
    lines.push('없음 — 작업 폴더에 .sup/plan.json·progress.md 가 없다. 아래 대화 기록과 git 으로 하던 일을 판단해라.');
  } else {
    if (record.plan) {
      const steps = record.plan.steps, done = steps.filter(s => s.done).length, next = steps.find(s => !s.done);
      const c = clipHead(record.planText, limits.plan);
      if (c.cut) cuts.push(`plan.json ${c.cut}자`);
      lines.push(`### plan.json — 단계 ${steps.length}개 중 ${done}개 끝남${next ? `, 첫 미완료 ${next.id}` : ', 전부 끝남'}${c.cut ? ` (앞 ${limits.plan}자, ${c.cut}자 뺌)` : ''}`, fence(c.text));
    } else if (record.planText !== null) {
      const c = clipHead(record.planText, limits.plan);
      lines.push(`### plan.json — 읽지 못했다: ${record.planError}. 아래는 파일 그대로다 — 믿지 말고 대화 기록과 git 으로 판단해라`, fence(c.text));
    } else {
      lines.push('### plan.json — 없다');
    }
    if (record.progress !== null) {
      const c = clipTail(record.progress, limits.progress);
      if (c.cut) cuts.push(`progress.md 앞쪽 ${c.cut}자`);
      lines.push('', `### progress.md 끝부분${c.cut ? ` (전체 ${record.progress.length}자 중 뒤 ${limits.progress}자)` : ' (전부)'}`, fence(c.text));
    } else {
      lines.push('', '### progress.md — 없다');
    }
  }
  lines.push('', '### run 시작 이후 커밋 (git log, 최근 것부터)');
  if (commits === null) lines.push('확인 못 함 — git 저장소가 아니거나 git 을 못 불렀다');
  else if (!commits.length) lines.push('없음');
  else {
    const shown = commits.slice(0, limits.gitLog);
    lines.push(fence(shown.join('\n')) + (commits.length > shown.length ? `\n(${commits.length}개 중 최근 ${shown.length}개)` : ''));
  }
  const tail = record.plan ? [
    '할 일: 이어받은 작업이다. 진행 기록부터 확인하고 이어가라.',
    ...RESUME.slice(1),
    '무엇을 이어받았는지(어느 단계부터인지) 한 줄로 먼저 말해라. 끝났는지 모르는 일은 끝난 것으로 치지 마라.',
  ] : [
    '할 일: 위 "마지막 사람 요청"과 "직전 턴"에서 아직 끝나지 않은 일을 찾아 이어가라.',
    '시작 전에 작업 폴더에서 git status 와 바뀐 파일을 직접 열어 확인해라. 무엇을 이어받았는지 한 줄로 먼저 말해라.',
    '끝났는지 모르는 일은 끝난 것으로 치지 마라.',
    ...START.slice(1, 3),
  ];
  if (excluded) tail.push(EXCLUDED_RULE);
  return { section: { title: '진행 기록 (.sup — 일하던 AI 가 남긴 것. sup 은 고치지 않고 붙이기만 했다)', lines }, tail, cuts };
}

/**
 * Keeps .sup out of the project's commits: one line in .git/info/exclude (local, never shared, never .gitignore).
 * Without it an AI told to `git add -A` commits its own notes. Never throws.
 * @returns {'added'|'present'|'not-git'|'failed'}
 */
export function excludeSup(project, run = gitRunner(project)) {
  let file;
  try {
    if (run(['rev-parse', '--is-inside-work-tree']).trim() !== 'true') return 'not-git';
    file = run(['rev-parse', '--git-path', 'info/exclude']).trim();
  } catch { return 'not-git'; }
  try {
    if (!isAbsolute(file)) file = resolve(project, file);
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (text.split(/\r?\n/).some(l => l.trim() === '/.sup/' || l.trim() === '.sup/' || l.trim() === '.sup')) return 'present';
    mkdirSync(dirname(file), { recursive: true });
    appendFileSync(file, (text && !text.endsWith('\n') ? '\n' : '') + '# supervisor progress record (sup)\n/.sup/\n');
    return 'added';
  } catch { return 'failed'; }
}

/** For buildHandoff extras: the record of the project the handoff names, and the commits since sinceIso. */
export const checkpointExtras = ({ sinceIso, gitRun, excluded = false } = {}) => info => {
  const run = gitRun ?? gitRunner(info.project);
  const parts = checkpointParts({ record: readCheckpoint(info.project), commits: gitLogSince(info.project, sinceIso, run), excluded });
  return { sections: [parts.section], tail: parts.tail, cuts: parts.cuts };
};
