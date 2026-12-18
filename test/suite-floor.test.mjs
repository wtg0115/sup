// suite-floor.mjs 테스트 — 하한 검사가 실제로 걸리는지 본다.
//
// 전체 스위트를 여기서 다시 돌리지 않는다(재귀고 60초다). 판정 부분은 순수 함수라
// 직접 부르고, 프로세스를 거치는 경로는 테스트 파일 하나만 돌려 확인한다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  FLOOR,
  REPO_ONLY_TESTS,
  floorFor,
  checkFloors,
  countTestFiles,
  parseArgs,
  parseSummary,
  runnerEnv,
  stripAnsi,
  unparsedTail,
} from '../tools/suite-floor.mjs';

const WRAPPER = fileURLToPath(new URL('../tools/suite-floor.mjs', import.meta.url));
const TEST_DIR = fileURLToPath(new URL('../test/', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

// ---- 집계 줄 읽기 ----

test('parseSummary: spec 리포터의 집계를 읽는다', () => {
  const out = [
    '✔ 뭔가 통과했다 (1.2ms)',
    'ℹ tests 543',
    'ℹ suites 0',
    'ℹ pass 543',
    'ℹ fail 0',
    'ℹ duration_ms 59978',
  ].join('\n');
  assert.deepEqual(parseSummary(out), { tests: 543, pass: 543, fail: 0, skipped: null, cancelled: null });
});

test('parseSummary: tap 리포터의 집계도 읽는다 — 어느 쪽이 기본인지 TTY 에 달렸다', () => {
  const out = ['# tests 12', '# pass 11', '# fail 1'].join('\n');
  assert.deepEqual(parseSummary(out), { tests: 12, pass: 11, fail: 1, skipped: null, cancelled: null });
});

test('parseSummary: 건너뛴 수도 읽는다 — OS 전용 테스트가 조용히 빠지는지 보이게', () => {
  const spec = ['ℹ tests 650', 'ℹ pass 646', 'ℹ fail 0', 'ℹ skipped 4'].join('\n');
  assert.equal(parseSummary(spec).skipped, 4);
  const tap = ['# tests 650', '# pass 650', '# fail 0', '# skipped 0'].join('\n');
  assert.equal(parseSummary(tap).skipped, 0);
  // 옛 러너처럼 skipped 줄이 없으면 0 으로 치지 않고 모른다고 둔다
  assert.equal(parseSummary(['ℹ tests 1', 'ℹ pass 1', 'ℹ fail 0'].join('\n')).skipped, null);
});

test('parseSummary: 취소(시간 초과) 수도 읽는다 — fail 에 안 잡힌다', () => {
  const spec = ['ℹ tests 778', 'ℹ pass 773', 'ℹ fail 0', 'ℹ cancelled 1', 'ℹ skipped 4'].join('\n');
  assert.equal(parseSummary(spec).cancelled, 1);
  const tap = ['# tests 778', '# pass 777', '# fail 0', '# cancelled 1'].join('\n');
  assert.equal(parseSummary(tap).cancelled, 1);
});

test('parseSummary: 집계가 없으면 null 이다 — 0 으로 얼버무리지 않는다', () => {
  assert.equal(parseSummary(''), null);
  assert.equal(parseSummary('ℹ tests 5'), null, 'pass/fail 없이 통과로 봤다');
  assert.equal(parseSummary(null), null);
});

test('parseSummary: 테스트 제목이 집계로 오인되지 않는다', () => {
  const out = ['✔ tests 543 개를 센다 (1ms)', 'ℹ tests 7', 'ℹ pass 7', 'ℹ fail 0'].join('\n');
  assert.equal(parseSummary(out).tests, 7);
});

// 09-23: FORCE_COLOR=3 이 켜진 셸에서 집계 줄이 `ESC[34mℹ tests 633ESC[39m` 로 왔다.
// 줄 끝의 색 복원 코드 때문에 `(\d+)$` 가 안 맞아 "집계 줄을 못 찾았다"로 떨어졌다.
// 친구 Mac 이나 CI 에서 색이 켜져 있으면 이유 없이 빨개진다.
const ESC = '\u001b';
const paint = (s, c = 34) => `${ESC}[${c}m${s}${ESC}[39m`;

test('parseSummary: 색 코드가 붙은 집계도 읽는다', () => {
  const out = [
    paint('✔ 뭔가 통과했다 (1.2ms)', 32),
    paint('ℹ tests 633'),
    paint('ℹ pass 632'),
    paint('ℹ fail 1'),
  ].join('\n');
  assert.deepEqual(parseSummary(out), { tests: 633, pass: 632, fail: 1, skipped: null, cancelled: null });
});

test('stripAnsi: 색 코드만 지우고 글자는 그대로 둔다', () => {
  assert.equal(stripAnsi(paint('ℹ tests 7')), 'ℹ tests 7');
  assert.equal(stripAnsi(`${ESC}[1;31m✖ 실패${ESC}[0m`), '✖ 실패');
  assert.equal(stripAnsi('색 없음'), '색 없음');
});

test('runnerEnv: 자식 러너의 색을 끈다 — 부모가 FORCE_COLOR 를 켜 둬도', () => {
  const env = runnerEnv({ FORCE_COLOR: '3', PATH: 'x' });
  assert.equal(env.FORCE_COLOR, '0');
  assert.equal(env.NO_COLOR, '1');
  assert.equal(env.PATH, 'x', '다른 환경 변수를 버렸다');
});

test('unparsedTail: 집계를 못 찾으면 실제로 읽은 마지막 줄을 보이게 찍는다', () => {
  const out = ['a', 'b', paint('ℹ tests 5'), paint('ℹ pass 5'), ''].join('\n');
  const lines = unparsedTail(out, 2);
  assert.equal(lines.length, 2, '빈 꼬리 줄까지 셌다');
  // 색 코드가 화면에서 먹히면 원인이 안 보인다. 이스케이프된 채로 나와야 한다.
  assert.ok(lines[1].includes('\\u001b[34m'), lines[1]);
  assert.ok(!lines.join('').includes(ESC), '날것 ESC 가 그대로 나간다');
});

// ---- 하한 검사 ----

test('checkFloors: 하한을 넘기면 문제가 없다', () => {
  const summary = { tests: FLOOR.tests, pass: FLOOR.tests, fail: 0 };
  assert.deepEqual(checkFloors({ files: FLOOR.files, summary }), []);
});

test('checkFloors: 총합이 하한에 미달이면 잡는다 — 이게 09-20 사건이다', () => {
  // 파일 하나가 통째로 죽어 17개가 빠진 모양. 개별 실패는 0 이다.
  const short = FLOOR.tests - 17;
  const problems = checkFloors({
    files: FLOOR.files,
    summary: { tests: short, pass: short, fail: 0 },
  });
  assert.equal(problems.length, 1, problems.join(' / '));
  assert.match(problems[0], /17개가 집계에서 빠졌다/);
});

test('checkFloors: 파일이 수집되지 않은 것도 잡는다', () => {
  const summary = { tests: FLOOR.tests, pass: FLOOR.tests, fail: 0 };
  const problems = checkFloors({ files: FLOOR.files - 1, summary });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /파일이/);
});

test('checkFloors: 집계를 못 읽었으면 실패로 본다', () => {
  const problems = checkFloors({ files: FLOOR.files, summary: null });
  assert.match(problems[0], /집계 줄을 못 찾았다/);
});

test('checkFloors: 개별 실패가 있으면 하한을 넘겨도 실패다', () => {
  const problems = checkFloors({
    files: FLOOR.files,
    summary: { tests: FLOOR.tests, pass: FLOOR.tests - 2, fail: 2 },
  });
  assert.deepEqual(problems, ['실패 2개']);
});

// 09-27: 시간 초과는 fail 이 아니라 cancelled 로 잡힌다. 러너는 exit 1 인데 이 가드는
// "통과" 줄을 찍었다 — 종료 코드만 빨갛고 사람이 보는 줄은 초록이었다.
test('checkFloors: 시간 초과(취소)가 있으면 fail 이 0 이어도 실패다', () => {
  const problems = checkFloors({
    files: FLOOR.files,
    summary: { tests: FLOOR.tests + 1, pass: FLOOR.tests, fail: 0, cancelled: 1 },
    code: 1,
  });
  assert.equal(problems.length, 1, problems.join(' / '));
  assert.match(problems[0], /시간 초과·취소 1개/);
});

test('checkFloors: 집계엔 문제가 없어도 러너가 0 이 아닌 코드로 끝났으면 실패다', () => {
  const summary = { tests: FLOOR.tests, pass: FLOOR.tests, fail: 0, cancelled: 0 };
  const problems = checkFloors({ files: FLOOR.files, summary, code: 7 });
  assert.equal(problems.length, 1);
  assert.match(problems[0], /종료 코드 7/);
  assert.deepEqual(checkFloors({ files: FLOOR.files, summary, code: 0 }), []);
});

// ---- 하한값이 실제 스위트와 맞나 ----

test('FLOOR.files 가 지금 파일 수보다 크지 않다 — 하한이 이미 깨져 있으면 안 된다', () => {
  // 12-18: 배포 zip 에는 저장소 전용 시험이 없다. 받는 쪽 하한(floorFor)과 대조해야 zip 안에서도 맞다.
  const now = countTestFiles();
  const present = readdirSync(TEST_DIR).filter((f) => Object.hasOwn(REPO_ONLY_TESTS, f));
  const floor = floorFor(FLOOR, present);
  assert.ok(now >= floor.files, `지금 ${now}개인데 하한이 ${floor.files}개다`);
  assert.equal(now, readdirSync(TEST_DIR).filter((f) => f.endsWith('.test.mjs')).length);
});

test('countTestFiles: test/ 가 통째로 없으면 0 이다 — 스택 트레이스로 죽지 않는다', () => {
  // 09-25: test/ 없는 배포본에서 설치 점검이 ENOENT 스택으로 끝났다. 실패는 맞지만
  // 받는 사람이 이유를 못 읽는다. 0 으로 세면 "파일이 0개다. 하한은 N개" 로 말한다.
  assert.equal(countTestFiles(join(TEST_DIR, 'no-such-dir')), 0);
  const problems = checkFloors({ files: 0, summary: null });
  assert.match(problems[0], /파일이 0개다/);
});

// ---- 인자 ----

test('parseArgs: 파일과 하한 지정을 가른다', () => {
  assert.deepEqual(parseArgs([]), { files: [], floor: {} });
  assert.deepEqual(parseArgs(['test/a.test.mjs']), { files: ['test/a.test.mjs'], floor: {} });
  assert.deepEqual(parseArgs(['--floor-tests=9', '--floor-files=2']), {
    files: [],
    floor: { tests: 9, files: 2 },
  });
});

test('parseArgs: 값이 없는 하한 지정은 던진다', () => {
  assert.throws(() => parseArgs(['--floor-tests']), /suite-floor/);
  assert.throws(() => parseArgs(['--floor-tests=x']), /suite-floor/);
});

// ---- 프로세스를 거치는 경로 ----
//
// 가드가 있다는 것과 가드가 작동한다는 것은 다르다(KB B8.7). 실제로 못 미치게 불러
// exit 1 이 나는지 본다.

function wrapper(args, extraEnv = {}) {
  // node:test 는 자기 안에서 또 러너가 도는 것을 막는다(NODE_TEST_CONTEXT 를 물려받으면
  // "skipping running files" 를 내고 아무것도 안 돈다). 그 가드는 여기서 검증하려는
  // 것과 무관하므로 자식 환경에서만 지운다. 운용 경로는 npm 이 부르는 것이라 해당 없다.
  const env = { ...process.env, ...extraEnv };
  delete env.NODE_TEST_CONTEXT;

  return spawnSync(process.execPath, [WRAPPER, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 60000,
    windowsHide: true,
  });
}

test('일부 파일만 돌리면 하한을 안 본다 — 매번 거짓 실패가 나면 못 쓴다', () => {
  const r = wrapper(['test/watchdog.test.mjs']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /하한은 안 본다/);
});

test('하한에 못 미치면 exit 1 이고 몇 개가 빠졌는지 말한다', () => {
  const r = wrapper(['--floor-tests=99999', '--floor-files=1', 'test/watchdog.test.mjs']);
  assert.equal(r.status, 1, '하한에 한참 못 미치는데 통과했다');
  assert.match(r.stderr, /하한 미달/);
  assert.match(r.stderr, /집계에서 빠졌다/);
  assert.match(r.stderr, /FLOOR/, '어디를 고쳐야 하는지 안 알려준다');
});

test('색이 켜진 환경에서도 집계를 읽는다 — FORCE_COLOR=3', () => {
  const r = wrapper(['--floor-tests=99999', '--floor-files=1', 'test/watchdog.test.mjs'], {
    FORCE_COLOR: '3',
  });
  assert.equal(r.status, 1);
  assert.doesNotMatch(r.stderr, /집계 줄을 못 찾았다/, r.stderr);
  assert.match(r.stderr, /집계에서 빠졌다/);
});

test('집계를 못 찾으면 읽은 줄을 그대로 보여준다 — 원인을 코드 말고 가드가 말한다', () => {
  // 러너가 모르는 옵션이면 집계 없이 끝난다. 집계가 없는 출력을 만드는 가장 짧은 길이다.
  const r = wrapper(['--floor-files=1', '--suite-floor-bogus-option']);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /집계 줄을 못 찾았다/);
  assert.match(r.stderr, /실제로 읽은 마지막 줄/);
  assert.match(r.stderr, /suite-floor-bogus-option/, '읽은 줄이 안 찍혔다');
});

test('시간 초과가 나면 exit 1 이고 "통과" 줄 대신 취소를 말한다', () => {
  const fixture = join('test', 'fixtures', 'timeout.fixture.mjs');
  const r = wrapper(['--floor-tests=1', '--floor-files=1', fixture]);
  assert.equal(r.status, 1, r.stderr);
  assert.match(r.stderr, /하한 미달/);
  assert.match(r.stderr, /시간 초과·취소 1개/);
  assert.doesNotMatch(r.stderr, /통과\s*$/m, '시간 초과인데 통과 줄을 찍었다');
  assert.doesNotMatch(r.stderr, /FLOOR 를 같이 내린다/, '수가 모자란 게 아닌데 하한을 내리라고 한다');
});

test('통과 줄에 취소 수가 보인다 — 0 이어도', () => {
  const r = wrapper(['--floor-tests=1', '--floor-files=1', 'test/watchdog.test.mjs']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /테스트 · 취소 0 — 하한 1 \/ 1 통과/);
});

test('러너의 출력을 그대로 흘려보낸다', () => {
  const r = wrapper(['test/watchdog.test.mjs']);
  assert.match(r.stdout, /tests \d+/, '집계가 사라졌다');
  assert.match(r.stdout, /pass \d+/);
});

// ---- 파일마다 실제로 돌았나, 예상 밖 건너뜀 (09-28) ----
//
// 총합만 보면 한 파일이 import 에서 죽어도 다른 파일 수에 묻히고, 건너뛴 테스트는 통과로 센다.
// 리포터(tools/suite-reporter.mjs)가 테스트마다 남긴 줄로 파일별로 본다.

const ev = (file, name, extra = {}) => ({ type: 'test:pass', file: `/r/test/${file}`, name, nesting: 0, skip: null, ...extra });

test('checkRuns: 모든 파일이 하나 이상 돌았고 건너뜀이 없으면 문제 없다', async () => {
  const { checkRuns } = await import('../tools/suite-floor.mjs');
  assert.deepEqual(checkRuns({ events: [ev('a.test.mjs', 'x'), ev('b.test.mjs', 'y')], testFiles: ['a.test.mjs', 'b.test.mjs'], platformName: 'linux' }), []);
});

test('checkRuns: 한 테스트도 안 돈 파일을 이름으로 잡는다 — import 에서 죽은 파일', async () => {
  const { checkRuns } = await import('../tools/suite-floor.mjs');
  // 글롭으로 돌리면 이름이 경로째(test\b.test.mjs) 온다 — 09-28 음성 대조에서 이것 때문에 놓쳤다
  const events = [ev('a.test.mjs', 'x'), { type: 'test:fail', file: '/r/test/b.test.mjs', name: 'test\\b.test.mjs', nesting: 0 }];
  const problems = checkRuns({ events, testFiles: ['a.test.mjs', 'b.test.mjs', 'c.test.mjs'], platformName: 'linux' });
  assert.ok(problems.some((p) => p.includes('b.test.mjs') && p.includes('불러오지 못했다')), problems.join('\n'));
  assert.ok(problems.some((p) => p.includes('c.test.mjs') && p.includes('하나도 안 돌았다')), problems.join('\n'));
});

test('checkRuns: 허용 목록에 없는 건너뜀을 잡는다 — POSIX 전용은 Windows 에서만 허용', async () => {
  const { checkRuns } = await import('../tools/suite-floor.mjs');
  const skipped = ev('posix-tree.test.mjs', '중단: x', { skip: 'POSIX 전용' });
  const others = [ev('a.test.mjs', 'x')];
  assert.deepEqual(checkRuns({ events: [...others, skipped], testFiles: ['a.test.mjs', 'posix-tree.test.mjs'], platformName: 'win32' }), []);
  const onLinux = checkRuns({ events: [...others, skipped], testFiles: ['a.test.mjs', 'posix-tree.test.mjs'], platformName: 'linux' });
  assert.ok(onLinux.some((p) => p.includes('예상 밖 건너뜀') && p.includes('posix-tree.test.mjs')), onLinux.join('\n'));
  const extra = checkRuns({ events: [...others, ev('a.test.mjs', 'y', { skip: true })], testFiles: ['a.test.mjs'], platformName: 'win32' });
  assert.ok(extra.some((p) => p.includes('예상 밖 건너뜀') && p.includes('a.test.mjs')), extra.join('\n'));
});

test('floorFor: 저장소 전용 테스트 파일이 없으면 그 몫만큼 하한을 내린다 — 배포본 설치 점검', async () => {
  // (상단 import 를 쓴다)
  const all = Object.keys(REPO_ONLY_TESTS);
  assert.deepEqual(floorFor({ files: 10, tests: 100 }, all), { files: 10, tests: 100 });
  const sum = Object.values(REPO_ONLY_TESTS).reduce((a, b) => a + b, 0);
  assert.deepEqual(floorFor({ files: 10, tests: 100 }, []), { files: 10 - all.length, tests: 100 - sum });
});

test('REPO_ONLY_TESTS 의 수가 실제 테스트 수와 같다 — 낡으면 배포본 하한이 틀린다', async () => {
  // (상단 import 를 쓴다)
  const env = runnerEnv(process.env);
  delete env.NODE_TEST_CONTEXT;
  for (const [file, count] of Object.entries(REPO_ONLY_TESTS)) {
    if (!existsSync(join(TEST_DIR, file))) continue; // 배포 zip: 저장소 전용 시험이 없다(12-18)
    const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', join('test', file)], { cwd: REPO_ROOT, env, encoding: 'utf8', timeout: 120000 });
    assert.equal(parseSummary(r.stdout).tests, count, `${file}: REPO_ONLY_TESTS 를 고칠 것`);
  }
});
