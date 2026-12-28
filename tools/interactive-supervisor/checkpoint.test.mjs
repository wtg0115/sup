// The progress record (.sup) the working AI keeps, and what the handoff makes of it (10-21). Synthetic projects only.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { checkpointParts, readCheckpoint, gitLogSince, excludeSup, procedure, LIMITS } from './checkpoint.mjs';
import { answer } from './guide-hook.mjs';
import { writeHandoff } from './handoff-note.mjs';
import { checkpointExtras } from './checkpoint.mjs';

const GUIDE = fileURLToPath(new URL('./guide-hook.mjs', import.meta.url));
const PLAN = { steps: [{ id: 's1', task: 'slugify 기본', verify: 'node --test', done: true },
  { id: 's2', task: 'maxLength', verify: 'node --test', done: false }, { id: 's3', task: '문서', verify: '읽기', done: false }] };
const project = (files = {}) => {
  const dir = mkdtempSync(join(tmpdir(), 'checkpoint-'));
  for (const [rel, text] of Object.entries(files)) { mkdirSync(join(dir, rel, '..'), { recursive: true }); writeFileSync(join(dir, rel), text); }
  return dir;
};
const git = (dir, ...a) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });
const doc = async (dir, sinceIso = '2000-01-01T00:00:00Z', excluded = false) => {
  const run = mkdtempSync(join(tmpdir(), 'checkpoint-run-'));
  const r = await writeHandoff({ folder: run, generation: 1, from: 'a', to: 'b', project: dir, taskFile: null, transcript: null, reason: { kind: 'manual' },
    extras: checkpointExtras({ sinceIso, excluded }) });
  return readFileSync(r.file, 'utf8');
};

test('a record: the plan whole, the progress tail, commits since the run started, and the resume procedure at the end', async () => {
  const dir = project({ '.sup/plan.json': JSON.stringify(PLAN, null, 2), '.sup/progress.md': '## s1 10:00\n한 일: slugify 기본\n다음: s2\n주의: 없음\n', 'a.txt': '1' });
  git(dir, 'init', '-q'); git(dir, 'add', 'a.txt');
  // --since filters on the commit time, not the author time.
  execFileSync('git', ['commit', '-qm', 'old'], { cwd: dir, env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't',
    GIT_COMMITTER_EMAIL: 't@t', GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z' } });
  const since = new Date(Date.now() - 60000).toISOString();
  writeFileSync(join(dir, 'b.txt'), '2'); git(dir, 'add', 'b.txt'); git(dir, 'commit', '-qm', 's1 done');
  const text = await doc(dir, since);
  assert.match(text, /## 진행 기록 \(\.sup — 일하던 AI 가 남긴 것/);
  assert.match(text, /### plan\.json — 단계 3개 중 1개 끝남, 첫 미완료 s2\n`+text\n\{\n {2}"steps"/);
  assert.match(text, /### progress\.md 끝부분 \(전부\)\n`+text\n## s1 10:00\n한 일: slugify 기본/);
  assert.match(text, /### run 시작 이후 커밋[^\n]*\n`+text\n[0-9a-f]+ \S+ s1 done\n`+/);
  assert.doesNotMatch(text, / old\n/, 'a commit from before the run is not listed');
  const tail = text.split('\n---\n')[1];
  assert.match(tail, /할 일: 이어받은 작업이다/);
  assert.match(tail, /\.sup\/progress\.md → \.sup\/plan\.json → git log → 테스트/);
  assert.match(tail, /첫 미완료 단계부터/);
});

test('no record: says so and falls back to the conversation; the next AI is told to start one', async () => {
  const text = await doc(project({ 'a.txt': '1' }));
  assert.match(text, /## 진행 기록[^\n]*\n없음 — 작업 폴더에 \.sup\/plan\.json·progress\.md 가 없다/);
  const tail = text.split('\n---\n')[1];
  assert.match(tail, /할 일: 위 "마지막 사람 요청"/);
  assert.match(tail, /\.sup\/plan\.json 을 먼저 쓴다/);
  assert.doesNotMatch(tail, /이어받은 작업이다/, 'negative: no resume procedure without a plan');
});

test('a broken plan is shown as it is and not trusted: not JSON, or steps without done', async () => {
  const text = await doc(project({ '.sup/plan.json': '{ "steps": [ broken', '.sup/progress.md': 'p' }));
  assert.match(text, /### plan\.json — 읽지 못했다: JSON 이 아니다 \(.*\)\. 아래는 파일 그대로다 — 믿지 말고/);
  assert.match(text, /\{ "steps": \[ broken/);
  assert.doesNotMatch(text.split('\n---\n')[1], /이어받은 작업이다/);
  const schema = readCheckpoint(project({ '.sup/plan.json': JSON.stringify({ steps: [{ id: 's1', task: 'x' }] }) }));
  assert.deepEqual([schema.plan, schema.planError], [null, '1번째 단계에 id·task·done 이 없다']);
  assert.equal(readCheckpoint(project({ '.sup/plan.json': '{"steps":[]}' })).planError, 'steps 배열이 없거나 비었다');
});

test('a long progress file keeps its end and says how much was cut', () => {
  const long = 'x'.repeat(20000) + '\n## s9 끝\n마지막';
  const parts = checkpointParts({ record: readCheckpoint(project({ '.sup/plan.json': JSON.stringify(PLAN), '.sup/progress.md': long })), commits: [] });
  const text = parts.section.lines.join('\n');
  assert.match(text, new RegExp(`### progress\\.md 끝부분 \\(전체 ${long.length}자 중 뒤 ${LIMITS.progress}자\\)`));
  assert.match(text, /## s9 끝\n마지막/);
  assert.deepEqual(parts.cuts, [`progress.md 앞쪽 ${long.length - LIMITS.progress}자`]);
  assert.match(text, /### run 시작 이후 커밋[^\n]*\n없음/);
});

test('git log since: null outside a repo; only commits after the moment', () => {
  assert.equal(gitLogSince(project(), new Date().toISOString()), null);
  const dir = project({ 'a.txt': '1' }); git(dir, 'init', '-q'); git(dir, 'add', '.'); git(dir, 'commit', '-qm', 'one', '--date', '2026-01-01T00:00:00Z');
  assert.deepEqual(gitLogSince(dir, new Date(Date.now() + 60000).toISOString()), []);
});

test('.sup is kept out of commits by .git/info/exclude, once, and git add -A then leaves it out', () => {
  assert.equal(excludeSup(project()), 'not-git');
  const dir = project({ 'a.txt': '1', '.sup/plan.json': '{}' }); git(dir, 'init', '-q');
  assert.equal(excludeSup(dir), 'added');
  assert.equal(excludeSup(dir), 'present');
  assert.equal(readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8').split('\n').filter(l => l === '/.sup/').length, 1);
  git(dir, 'add', '-A');
  assert.deepEqual(git(dir, 'diff', '--cached', '--name-only').split('\n').filter(Boolean), ['a.txt']);
  assert.ok(!readFileSync(join(dir, '.git', 'info', 'exclude'), 'utf8').includes('.gitignore'));
});

test('the SessionStart hook gives the start procedure, or the resume one when a plan exists; a broken run prints nothing', () => {
  const run = mkdtempSync(join(tmpdir(), 'guide-run-')), dir = project();
  writeFileSync(join(run, 'owner.json'), JSON.stringify({ project: dir }));
  const start = answer(run, 'SessionStart');
  assert.equal(start.hookSpecificOutput.hookEventName, 'SessionStart');
  assert.equal(start.hookSpecificOutput.additionalContext, procedure({ resume: false }));
  assert.match(start.hookSpecificOutput.additionalContext, /\.sup\/plan\.json 을 먼저 쓴다/);
  mkdirSync(join(dir, '.sup')); writeFileSync(join(dir, '.sup', 'plan.json'), JSON.stringify(PLAN));
  assert.match(answer(run, 'SessionStart').hookSpecificOutput.additionalContext, /이어받은 작업이다/);
  assert.equal(answer(run, 'Stop'), null);
  // As Claude Code runs it: event JSON on stdin, one JSON object on stdout.
  const ok = spawnSync(process.execPath, [GUIDE, run, 'SessionStart'], { input: '{"hook_event_name":"SessionStart"}', encoding: 'utf8' });
  assert.equal(ok.status, 0); assert.match(JSON.parse(ok.stdout).hookSpecificOutput.additionalContext, /이어받은 작업이다/);
  const bad = spawnSync(process.execPath, [GUIDE, join(run, 'missing'), 'SessionStart'], { input: '{}', encoding: 'utf8' });
  assert.deepEqual([bad.status, bad.stdout], [0, '']);
});

// 10-25 172840: the warning reached the model and it finished every step anyway. A CLI that gets warnings is told at start
// that the warning is the person's rule and comes first; one without a warning line is not.
test('with a warning line the SessionStart procedure says the usage warning comes before other instructions', () => {
  const rule = /supervisor 의 사용량 경고는 사용자가 정해 둔 규칙이다\. 다른 지시보다 먼저 따른다 — 하던 단계까지만 하고 기록·커밋 뒤 턴을 끝낸다\./;
  const context = (guide, plan = false) => {
    const run = mkdtempSync(join(tmpdir(), 'guide-run-')), dir = project();
    writeFileSync(join(run, 'owner.json'), JSON.stringify({ project: dir }));
    if (guide) writeFileSync(join(run, 'guide.json'), JSON.stringify(guide));
    if (plan) { mkdirSync(join(dir, '.sup')); writeFileSync(join(dir, '.sup', 'plan.json'), JSON.stringify(PLAN)); }
    return spawnSync(process.execPath, [GUIDE, run, 'SessionStart'], { input: '{}', encoding: 'utf8' }).stdout;
  };
  const text = out => JSON.parse(out).hookSpecificOutput.additionalContext;
  const warned = { warn: { short: 80, long: 85 }, threshold: { short: 90, long: 95 } };
  assert.match(text(context(warned)), rule, 'start');
  assert.match(text(context(warned, true)), rule, 'resume');
  assert.match(text(context(warned, true)), /이어받은 작업이다/);
  assert.doesNotMatch(text(context({ warn: null, threshold: { short: 0, long: 0 } })), rule, 'no warning line');
  assert.doesNotMatch(text(context(null)), rule, 'no guide.json');
});

// 10-25 221302: told ".sup 는 커밋하지 않는다", the model ran `echo ".sup/" >> .git/info/exclude` — a permission prompt — though
// the runtime had already added it (checkpoint-exclude added). When it has, the procedure says so and says to leave it alone.
test('when the runtime has put .sup/ in .git/info/exclude the SessionStart procedure says so; otherwise it does not', () => {
  const rule = /\.sup\/ 는 supervisor 가 이미 \.git\/info\/exclude 에 넣었다\. 확인하거나 고치지 마라\./;
  const context = (guide, plan = false) => {
    const run = mkdtempSync(join(tmpdir(), 'guide-run-')), dir = project();
    writeFileSync(join(run, 'owner.json'), JSON.stringify({ project: dir }));
    if (guide) writeFileSync(join(run, 'guide.json'), JSON.stringify(guide));
    if (plan) { mkdirSync(join(dir, '.sup')); writeFileSync(join(dir, '.sup', 'plan.json'), JSON.stringify(PLAN)); }
    return JSON.parse(spawnSync(process.execPath, [GUIDE, run, 'SessionStart'], { input: '{}', encoding: 'utf8' }).stdout).hookSpecificOutput.additionalContext;
  };
  assert.match(context({ warn: null, sup_excluded: true }), rule, 'start');
  assert.match(context({ warn: null, sup_excluded: true }, true), rule, 'resume');
  assert.doesNotMatch(context({ warn: null, sup_excluded: false }), rule, 'not a git repository, or the exclude failed');
  assert.doesNotMatch(context(null), rule, 'no guide.json');
  assert.equal(procedure({ resume: false, excluded: true }).split('\n').filter(l => rule.test(l)).length, 1);
});

// 10-27: Codex gets its procedure only in the handoff's last lines; the ".sup/ is already excluded" line goes there too,
// only when the runtime's excludeSup put it there (or found it) — otherwise it would be untrue.
test('the handoff last lines say .sup/ is already excluded only when it is, with a plan or without', async () => {
  const rule = /^- \.sup\/ 는 supervisor 가 이미 \.git\/info\/exclude 에 넣었다\. 확인하거나 고치지 마라\.$/m;
  const tail = text => text.split('\n---\n')[1] ?? '';
  const withPlan = () => project({ '.sup/plan.json': JSON.stringify(PLAN), 'a.txt': '1' });
  for (const make of [withPlan, () => project({ 'a.txt': '1' })]) {
    const yes = tail(await doc(make(), undefined, true)), no = tail(await doc(make()));
    assert.equal(yes.split('\n').filter(l => rule.test(l)).length, 1, 'once, in the last lines');
    assert.doesNotMatch(no, rule, 'control: not excluded, not said');
  }
});
