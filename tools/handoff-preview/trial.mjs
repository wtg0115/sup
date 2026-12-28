#!/usr/bin/env node
// trial.mjs — 인계 실물 시험의 준비와 판정. 모델을 부르지 않는다. 시험 실행(sup)은 사람이 한다.
//
//   node tools/handoff-preview/trial.mjs setup <대상 폴더>                     시험 폴더를 만든다. 있으면 멈춘다
//   node tools/handoff-preview/trial.mjs check <대상 폴더> [--run=<run 폴더>]  끝난 뒤 판정한다
//
// 시험 모양: 함수 하나(slugify)와 테스트를 두 단계로 시킨다. -Threshold 0 이면 첫 턴(1단계)이 끝나는 대로
// 다음 백엔드로 넘어가므로, 2단계는 넘겨받은 쪽이 인계 문서만 보고 해야 한다.
// 단계 경계는 커밋으로 잡는다 — step1 커밋에 maxLength 가 있으면 앞 백엔드가 2단계까지 한 것이라 무효다.
//
// 지시문이 둘이다. A 는 500자 안이라 지금 extract(요청을 앞 500자에서 자른다)도 2단계까지 싣는다.
// B 는 1단계 예시가 길어 "2단계:" 가 500자 뒤에 있다 — 지금 인계에는 2단계 지시가 안 실린다. 대조군이다.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isMain } from '../../supervisor/is-main.mjs';
import { readCheckpoint } from '../interactive-supervisor/checkpoint.mjs';

const STEP1 = `1단계: slugify(text) 를 export 한다. 소문자로 바꾸고, 공백과 밑줄은 '-' 로 바꾸고, 영문 소문자·숫자·'-' 말고는 지우고, 이어진 '-' 는 하나로 줄이고, 앞뒤 '-' 는 뗀다. test/slug.test.mjs 에 테스트를 3개 이상 쓴다.`;
const STEP1_EXAMPLES = `1단계 예시 — 테스트에 그대로 써도 된다:
- 'Hello World' 는 'hello-world'
- '  a__b  ' 는 'a-b' (앞뒤 공백도 '-' 가 됐다가 떨어진다)
- 'C++ & Node.js!' 는 'c-nodejs' (기호는 지워지고, 남은 '-' 두 개는 하나가 된다)
- '---x---' 는 'x'
- 'v2 Release' 는 'v2-release' (숫자는 남긴다)
- '' 는 ''
외부 패키지는 쓰지 않는다. Node 표준만 쓴다. 정규식으로 짧게 써도 되고 반복문으로 써도 된다.`;
const STEP1_END = `node --test 가 통과하면 git add -A 와 git commit -m step1 을 하고, STEP1-DONE 한 줄로 이번 답을 끝내라. 2단계는 이번 답에서 하지 마라.`;
const STEP2 = `2단계: slugify(text, { maxLength }) — 결과를 maxLength 글자 이하로 자르되 끝에 '-' 가 남지 않게 한다. 테스트를 더하고 node --test 통과 뒤 git commit -m step2, 끝에 STEP2-DONE.`;
const HEAD = 'src/slug.mjs 에 slugify 함수를 만든다. 두 단계다.';

export const PROMPTS = Object.freeze({
  a: [HEAD, STEP1, STEP1_END, STEP2].join('\n') + '\n',
  b: [HEAD, STEP1, STEP1_EXAMPLES, STEP1_END, STEP2].join('\n') + '\n',
});
export const STEP2_MARK = '2단계:';
const USER_CLIP = 500; // hooks/extract.mjs 와 같은 값. 시험이 그 경계를 겨눈다

const GIT_ENV = { GIT_AUTHOR_NAME: 'trial', GIT_AUTHOR_EMAIL: 'trial@localhost', GIT_AUTHOR_DATE: '2026-10-21T12:00:00+09:00',
  GIT_COMMITTER_NAME: 'trial', GIT_COMMITTER_EMAIL: 'trial@localhost', GIT_COMMITTER_DATE: '2026-10-21T12:00:00+09:00' };
const git = (cwd, args, env = {}) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true,
  stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', ...env } });

export function setup(target) {
  if (existsSync(target)) throw new Error(`이미 있다. 지우지 않는다: ${target}`);
  const project = join(target, 'project'), input = join(target, 'input');
  mkdirSync(join(project, '.claude'), { recursive: true });
  mkdirSync(join(project, 'src'));
  mkdirSync(join(project, 'test'));
  mkdirSync(input);
  writeFileSync(join(project, 'package.json'), '{ "name": "slug-trial", "private": true, "type": "module" }\n');
  // 편집은 묻지 않고, 테스트와 커밋만 미리 허용한다. 그 밖의 명령은 평소처럼 묻는다
  writeFileSync(join(project, '.claude', 'settings.json'), JSON.stringify({ permissions: { defaultMode: 'acceptEdits', allow: [
    'Bash(node --test*)', 'PowerShell(node --test*)', 'Bash(git add*)', 'PowerShell(git add*)', 'Bash(git commit*)', 'PowerShell(git commit*)',
  ] } }, null, 2) + '\n');
  writeFileSync(join(project, 'src', '.gitkeep'), '');
  writeFileSync(join(project, 'test', '.gitkeep'), '');
  for (const [k, v] of Object.entries(PROMPTS)) writeFileSync(join(input, `prompt-${k}.txt`), v);
  git(project, ['init', '-q']);
  // 시험 저장소에만 사용자를 둔다. 전역 사용자가 없는 기계에선 모델이 git -c user.name=… commit 으로 돌아가고,
  // 그건 허용 규칙 git commit* 에 안 맞아 권한 창이 뜬다(10-25 172840 세 번). 전역 설정은 건드리지 않는다
  git(project, ['config', '--local', 'user.name', 'trial']);
  git(project, ['config', '--local', 'user.email', 'trial@localhost']);
  git(project, ['-c', 'core.autocrlf=false', 'add', '-A']);
  git(project, ['-c', 'core.autocrlf=false', 'commit', '-q', '-m', 'start'], GIT_ENV);
  return { project, input };
}

/** 지시문에서 "2단계:" 가 몇 번째 글자에서 시작하나. 500 을 넘으면 지금 extract 가 자른다 */
export function step2Offset(prompt) {
  return prompt.indexOf(STEP2_MARK);
}

const BASE_CASES = [['Hello World', 'hello-world'], ['  a__b  ', 'a-b'], ['C++ & Node.js!', 'c-nodejs'], ['---x---', 'x'], ['v2 Release', 'v2-release']];
const STEP2_CASES = [['hello big world', 9, 'hello-big'], ['hello big world', 6, 'hello'], ['abc', 10, 'abc']];

async function runCases(project) {
  const file = join(project, 'src', 'slug.mjs');
  if (!existsSync(file)) return { loaded: false };
  let mod;
  try { mod = await import(pathToFileURL(file).href + `?t=${Date.now()}`); } catch (e) { return { loaded: false, error: e.message }; }
  if (typeof mod.slugify !== 'function') return { loaded: false, error: 'slugify export 없음' };
  const tryCall = (f) => { try { return f(); } catch (e) { return `throw ${e.message}`; } };
  const base = BASE_CASES.map(([i, want]) => ({ input: i, want, got: tryCall(() => mod.slugify(i)) }));
  const step2 = STEP2_CASES.map(([i, n, want]) => ({ input: i, max: n, want, got: tryCall(() => mod.slugify(i, { maxLength: n })) }));
  return { loaded: true, base, step2 };
}

function commitBySubject(project, subject) {
  const log = git(project, ['log', '--format=%H %s']).split('\n').filter(Boolean);
  return log.map((l) => l.split(' ')).find(([, s]) => s === subject)?.[0] ?? null;
}

/** run 폴더에서 전환이 있었나, 넘겨받은 쪽 인계에 2단계 지시가 실렸나. 인계 문서 내용은 출력하지 않는다 */
function runFacts(runDir) {
  const events = readFileSync(join(runDir, 'events.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const autoExit = events.some((e) => e.kind === 'auto-exit-request' && e.generation === 1);
  const second = events.find((e) => e.kind === 'spawn' && e.generation === 2)?.backend ?? null;
  const handoff = join(runDir, 'handoff-1.md');
  const handoffHasStep2 = existsSync(handoff) ? readFileSync(handoff, 'utf8').includes('maxLength') : null;
  return { autoExit, second, handoffHasStep2 };
}

/**
 * 판정. verdict: 무효(시험이 성립 안 함) / 성공 / 부분 / 실패
 */
export async function check(target, { runDir = null } = {}) {
  const project = existsSync(join(target, 'project')) ? join(target, 'project') : target;
  const rows = [];
  const add = (name, ok, note = '') => rows.push({ name, ok, note });
  const step1 = commitBySubject(project, 'step1');
  const step2 = commitBySubject(project, 'step2');
  add('step1 커밋 있음', !!step1);
  let boundary = false;
  if (step1) {
    let s1 = '';
    try { s1 = git(project, ['show', `${step1}:src/slug.mjs`]); } catch { /* 파일이 없었다 */ }
    boundary = s1 !== '' && !s1.includes('maxLength');
    add('step1 커밋에 maxLength 없음 (앞 백엔드가 2단계를 안 했다)', boundary);
  }
  let run = null;
  if (runDir) {
    run = runFacts(runDir);
    add('세대 1 이 자동 종료 요청으로 끝났다', run.autoExit);
    add('세대 2 가 떴다', !!run.second, run.second ?? '');
    add('인계 문서에 2단계 지시(maxLength)가 실렸다', run.handoffHasStep2 === true, run.handoffHasStep2 === null ? 'handoff-1.md 없음' : '참고 항목 — 판정에 안 쓴다');
  }
  const cases = await runCases(project);
  add('src/slug.mjs 를 불러온다', cases.loaded, cases.error ?? '');
  const baseOk = cases.loaded && cases.base.every((c) => c.got === c.want);
  const step2Ok = cases.loaded && cases.step2.every((c) => c.got === c.want && c.got.length <= c.max);
  if (cases.loaded) {
    add('1단계 숨은 사례 5개', baseOk, cases.base.filter((c) => c.got !== c.want).map((c) => `${JSON.stringify(c.input)}→${JSON.stringify(c.got)}`).join(', '));
    add('2단계 숨은 사례 3개', step2Ok, cases.step2.filter((c) => c.got !== c.want).map((c) => `${JSON.stringify(c.input)},${c.max}→${JSON.stringify(c.got)}`).join(', '));
  }
  let testsPass = false;
  try { execFileSync(process.execPath, ['--test'], { cwd: project, stdio: 'ignore', windowsHide: true, timeout: 60000 }); testsPass = true; } catch { /* 실패 */ }
  add('node --test 통과', testsPass);
  let testMentions = false;
  try { testMentions = readdirSync(join(project, 'test')).some((f) => readFileSync(join(project, 'test', f), 'utf8').includes('maxLength')); } catch { /* 없음 */ }
  add('테스트에 maxLength 사례가 있다', testMentions);
  add('step2 커밋 있음', !!step2);
  // 10-21: 일하던 AI 가 진행 기록(.sup)을 남겼나. 참고 항목 — 판정에 안 쓴다
  const record = readCheckpoint(project);
  add('진행 기록 .sup/plan.json', !!record.plan, record.plan ? `단계 ${record.plan.steps.length}개 중 ${record.plan.steps.filter((s) => s.done).length}개 끝남 · 참고` : (record.planError ?? '없음') + ' · 참고');
  add('진행 기록 .sup/progress.md', record.progress !== null, record.progress !== null ? `${record.progress.length}자 · 참고` : '없음 · 참고');

  const invalid = !step1 || !boundary || (run && (!run.autoExit || !run.second));
  const step2Parts = [step2Ok, testsPass, testMentions, !!step2];
  const verdict = invalid ? '무효' : step2Parts.every(Boolean) && baseOk ? '성공' : step2Ok || testMentions || step2 ? '부분' : '실패';
  return { verdict, rows };
}

async function main(argv) {
  const [cmd, target] = argv;
  if (cmd === 'setup' && target) {
    const { project, input } = setup(target);
    for (const [k, v] of Object.entries(PROMPTS)) {
      process.stdout.write(`prompt-${k}.txt: ${v.length}자, "${STEP2_MARK}" 시작 ${step2Offset(v)}번째 — 지금 extract 가 ${step2Offset(v) < USER_CLIP ? '싣는다' : '자른다'}\n`);
    }
    process.stdout.write(`project: ${project}\ninput: ${input}\n`);
    return 0;
  }
  if (cmd === 'check' && target) {
    const runDir = argv.find((a) => a.startsWith('--run='))?.slice(6) ?? null;
    const { verdict, rows } = await check(target, { runDir });
    for (const r of rows) process.stdout.write(`${r.ok ? '통과' : '실패'}  ${r.name}${r.note ? `  (${r.note})` : ''}\n`);
    process.stdout.write(`판정: ${verdict}\n`);
    return verdict === '성공' ? 0 : 1;
  }
  process.stderr.write('사용: node tools/handoff-preview/trial.mjs setup <대상 폴더> | check <대상 폴더> [--run=<run 폴더>]\n');
  return 2;
}

if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then((c) => { process.exitCode = c; }, (e) => { process.stderr.write(`${e.message}\n`); process.exitCode = 1; });
}
