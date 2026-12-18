// suite-floor.mjs — npm test 의 겉껍데기. 집계가 하한에 미달이면 실패시킨다.
//
// 왜 있나 (09-20):
//   `api-runner.test.mjs` 가 파일 단위로 한 번 죽었다. 개별 테스트 실패는 하나도
//   안 났고, 그 파일의 17개가 집계에서 빠진 채 총합만 543 → 527 로 줄었다.
//   이후 3회 연속 543/543, 단독 실행도 17/17. 재현 안 됐고 원인 미상이다(KB B14.6).
//
//   문제는 원인이 아니라 보이는 방식이다. 총합이 줄어도 목록은 "전부 통과"로 보인다.
//   덜 돈 것과 다 통과한 것이 같은 화면을 낸다 — 이 프로젝트에서 반복된 실패 유형이다
//   (권한 규칙 5개가 아무것과도 매칭 안 되는 채 몇 주 방치, KB B7.2).
//
//   그래서 파는 대신 하한을 박는다. 파일 수와 총 테스트 수가 실측값보다 적으면 실패다.
//   원인은 몰라도 다시 났을 때는 알아챈다.
//
// 집계 줄을 못 찾으면 그것도 실패다. 판정 못 한 것을 통과로 넘기면 이 도구 자체가
// 조용한 실패가 된다.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import process from 'node:process';
import { isMain } from '../supervisor/is-main.mjs';

const TEST_DIR = fileURLToPath(new URL('../test/', import.meta.url));
const TEST_GLOB = 'test/*.test.mjs';
// 테스트마다 한 줄을 남기는 리포터. 파일별로 돌았는지·건너뛰었는지를 여기서 센다
const REPORTER = pathToFileURL(fileURLToPath(new URL('./suite-reporter.mjs', import.meta.url))).href;

/**
 * 이 기계(Windows, Node 24)에서 실측한 값이다.
 *
 * 테스트를 더하면 같이 올린다. 내리는 것은 테스트를 실제로 지웠을 때만이고,
 * 그때는 왜 지웠는지가 커밋 메시지에 있어야 한다.
 *
 * OS 전용 테스트 (09-24): `posix-tree.test.mjs` 4개는 Windows 에서 건너뛴다.
 * 건너뛴 수를 여기서 판정하지 않는 대신 `posix-sentinel.test.mjs` 가 막는다(09-25) —
 * Windows 가 아닌데 하나라도 건너뛰면 그 테스트가 빨개진다.
 * **하한은 두 OS 에서 같은 수를 센다.** 조건부로 등록하지 않고 `skip` 으로 건너뛰므로
 * 러너의 `tests` 가 양쪽에서 같다(skip 도 tests 에 들어간다). OS 마다 하한을 따로 두면
 * 이 파일이 OS 를 알아야 하고, 한쪽 하한이 뒤처져도 다른 쪽에선 안 보인다.
 * 대신 건너뛴 수를 통과 줄에 적는다 — 판정에는 안 쓴다. 조용히 빠지는 게 아니라
 * 눈에 보이게 빠지게 하는 것까지다.
 */
export const FLOOR = Object.freeze({ files: 42, tests: 928 });

/**
 * test/ 안의 테스트 파일 수. npm test 가 넘기는 glob 과 같은 규칙이어야 한다.
 * test/ 가 통째로 없으면 0 이다 — 던지면 받는 사람은 ENOENT 스택만 보고 이유를 못 읽는다.
 */
export function countTestFiles(dir = TEST_DIR) {
  let names;
  try {
    names = readdirSync(dir);
  } catch (e) {
    if (e.code === 'ENOENT') return 0;
    throw e;
  }
  return names.filter((f) => f.endsWith('.test.mjs')).length;
}

// ANSI CSI 시퀀스(색·굵기 등). ESC 는 이스케이프로 적는다 — 소스에 날것으로 박으면
// 편집할 때 조용히 사라진다(KB C1, BOM 리터럴 사례).
const ANSI_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

/** 색 코드를 지운다. 순수 함수. */
export function stripAnsi(s) {
  return String(s ?? '').replace(ANSI_RE, '');
}

/**
 * 자식 러너의 환경. 순수 함수.
 *
 * 09-23: 부모 셸에 FORCE_COLOR=3 이 걸려 있으면 파이프로 받는데도 집계 줄에 색이
 * 붙어 못 읽었다. 파싱 쪽에서 벗기는 게 방어고, 여기서 끄는 게 예방이다. 둘 중
 * 하나가 빠져도 다른 하나가 막는다. FORCE_COLOR 가 NO_COLOR 보다 우선이라 둘 다 둔다.
 */
export function runnerEnv(env) {
  return { ...env, FORCE_COLOR: '0', NO_COLOR: '1' };
}

/**
 * 집계를 못 찾았을 때 실제로 읽은 마지막 줄들. 순수 함수.
 *
 * 한 줄씩 JSON 문자열로 적는다 — 색 코드 같은 제어 문자가 화면에서 먹히면
 * "줄은 있는데 왜 못 읽었나"가 안 보인다. 09-23 에는 코드를 읽고서야 알았다.
 */
export function unparsedTail(text, n = 8) {
  const lines = String(text ?? '').split(/\r?\n/);
  while (lines.length > 0 && lines.at(-1) === '') lines.pop();
  return lines.slice(-n).map((l) => JSON.stringify(l));
}

/**
 * 러너의 집계 줄을 읽는다. 순수 함수.
 *
 * 리포터에 따라 머리글자가 다르다 — spec 은 `ℹ tests 543`, tap 은 `# tests 543`.
 * 어느 쪽이 기본인지는 stdout 이 TTY 인지에 달렸으므로 둘 다 읽는다.
 * 같은 줄이 여러 번 나오면 마지막 것이 전체 집계다. 색 코드는 먼저 벗긴다.
 *
 * @returns {{tests: number, pass: number, fail: number, skipped: number|null, cancelled: number|null}|null}
 *          못 찾으면 null
 */
export function parseSummary(text) {
  const plain = stripAnsi(text);
  const pick = (key) => {
    const re = new RegExp(String.raw`^[^\dA-Za-z]*${key} (\d+)$`, 'gm');
    const found = [...plain.matchAll(re)];
    return found.length === 0 ? null : Number(found.at(-1)[1]);
  };

  const tests = pick('tests');
  const pass = pick('pass');
  const fail = pick('fail');
  if (tests === null || pass === null || fail === null) return null;
  // 건너뛴 수는 판정에 안 쓰고 보여주기만 한다(FLOOR 주석). 줄이 없으면 null — 0 이 아니다.
  // 시간 초과는 fail 이 아니라 cancelled 로 잡힌다(09-27). 이건 판정에 쓴다.
  return { tests, pass, fail, skipped: pick('skipped'), cancelled: pick('cancelled') };
}

/**
 * 하한 검사. 순수 함수. 문제를 문장 배열로 돌려준다 — 빈 배열이면 통과다.
 *
 * code 는 러너의 종료 코드다. 집계가 다 멀쩡해도 러너가 실패로 끝났으면 실패다 —
 * 이 가드가 모르는 종류의 실패를 "통과"로 찍지 않는다(09-27, cancelled 가 그랬다).
 */
export function checkFloors({ files, summary, floor = FLOOR, code = 0 }) {
  const problems = [];

  if (files < floor.files) {
    problems.push(
      `테스트 파일이 ${files}개다. 하한은 ${floor.files}개 — 파일이 수집되지 않았다`,
    );
  }

  if (summary === null) {
    problems.push('러너의 집계 줄을 못 찾았다. 판정 못 한 것을 통과로 넘기지 않는다');
    return problems;
  }

  if (summary.tests < floor.tests) {
    problems.push(
      `테스트가 ${summary.tests}개 돌았다. 하한은 ${floor.tests}개 — ` +
        `${floor.tests - summary.tests}개가 집계에서 빠졌다. 파일 하나가 통째로 죽은 것일 수 있다`,
    );
  }

  if (summary.fail > 0) {
    problems.push(`실패 ${summary.fail}개`);
  }

  if (summary.cancelled > 0) {
    problems.push(`시간 초과·취소 ${summary.cancelled}개 — fail 에는 안 잡히지만 실패다`);
  }

  if (problems.length === 0 && code !== 0) {
    problems.push(`러너가 종료 코드 ${code} 로 끝났다 — 집계에 안 잡힌 실패가 있다`);
  }

  return problems;
}

/**
 * 저장소에만 두는 테스트 파일과 그 테스트 수. 배포 zip 에 안 실리므로(tools/release-zip.mjs 의 REPO_ONLY)
 * 받는 쪽 설치 점검에는 없다. 없으면 그 몫만큼 하한을 내린다 — 있는데 덜 돈 것은 그대로 잡는다.
 * 수가 낡으면 test/suite-floor.test.mjs 가 잡는다.
 */
export const REPO_ONLY_TESTS = Object.freeze({
  'danger-local.test.mjs': 26,
  'release-zip.test.mjs': 10,
  'zip-names.test.mjs': 2,
});

/** 있는 저장소 전용 파일에 맞춘 하한. 순수 함수 */
export function floorFor(floor, presentRepoOnly) {
  let files = floor.files;
  let tests = floor.tests;
  for (const [name, count] of Object.entries(REPO_ONLY_TESTS)) {
    if (presentRepoOnly.includes(name)) continue;
    files -= 1;
    tests -= count;
  }
  return { files, tests };
}

/**
 * 건너뛰어도 되는 테스트. OS 마다 따로 둔다. 여기 없는 건너뜀은 실패다(09-28).
 * POSIX 전용 테스트는 Windows 에서만 건너뛸 수 있다. 그 밖의 OS 는 하나도 건너뛰면 안 된다.
 * name 이 '*' 면 그 파일 전부다.
 */
export const SKIP_ALLOW = Object.freeze({
  win32: Object.freeze([
    { file: 'posix-tree.test.mjs', name: '*', why: '프로세스 그룹 종료는 POSIX 경로다' },
    { file: 'install-hooks.test.mjs', name: 'install.sh: 훅 배선이 실패하면 "끝났다" 없이 실패로 끝난다', why: 'POSIX 셸 스크립트다' },
    { file: 'lifecycle.test.mjs', name: 'SIGTERM 을 받으면 quit 과 같이 자식을 끊고 마지막 생존 신호를 남긴다', why: 'Windows 에서 SIGTERM 은 강제 종료다' },
  ]),
});

const base = (p) => String(p ?? '').split(/[\\/]/).pop();

/**
 * 파일마다 실제로 돌았나, 예상 밖 건너뜀이 있나. 순수 함수. 문제를 문장 배열로.
 *
 * @param {object} o
 * @param {object[]} o.events      리포터 줄({type, file, name, nesting, skip})
 * @param {string[]} o.testFiles   test/ 의 *.test.mjs 이름들
 * @param {string} o.platformName
 */
export function checkRuns({ events, testFiles, platformName }) {
  const problems = [];
  const allow = SKIP_ALLOW[platformName] ?? [];
  const byFile = new Map(testFiles.map((f) => [f, { ran: 0, loadFail: false }]));

  for (const e of events) {
    const file = base(e.file);
    const slot = byFile.get(file);
    if (!slot) continue; // 부분 실행이 아닌데 모르는 파일 — 집계가 따로 잡는다
    // import 에서 죽은 파일은 파일 이름으로 된 실패 하나만 남는다
    if (e.type === 'test:fail' && e.nesting === 0 && base(e.name) === file) {
      slot.loadFail = true;
      continue;
    }
    if (e.skip !== null && e.skip !== undefined && e.skip !== false) {
      const ok = allow.some((a) => a.file === file && (a.name === '*' || a.name === e.name));
      if (!ok) problems.push(`예상 밖 건너뜀: ${file} — ${e.name} (${typeof e.skip === 'string' ? e.skip : '이유 없음'})`);
      continue;
    }
    slot.ran += 1;
  }

  for (const [file, slot] of byFile) {
    if (slot.loadFail) problems.push(`${file} 를 불러오지 못했다 — 그 파일의 테스트가 통째로 빠졌다`);
    else if (slot.ran === 0 && !allow.some((a) => a.file === file && a.name === '*')) {
      problems.push(`${file} 의 테스트가 하나도 안 돌았다`);
    }
  }
  return problems;
}

/**
 * 인자를 가른다. 순수 함수.
 *
 * --floor-tests / --floor-files 는 이 가드가 실제로 걸리는지 확인할 때 쓴다.
 * 있는데 죽은 가드가 제일 나쁘다(KB B8.7).
 */
export function parseArgs(argv) {
  const files = [];
  const floor = {};

  for (const arg of argv) {
    const m = /^--floor-(tests|files)=(\d+)$/.exec(arg);
    if (m) {
      floor[m[1]] = Number(m[2]);
      continue;
    }
    if (arg.startsWith('--floor-')) throw new Error(`suite-floor: 값이 없거나 틀렸다: ${arg}`);
    files.push(arg);
  }

  return { files, floor };
}

function runner(args, eventsFile) {
  return new Promise((done) => {
    // 사람이 보는 출력은 spec 그대로, 테스트별 줄은 따로 파일로
    const report = eventsFile
      ? ['--test-reporter=spec', '--test-reporter-destination=stdout', `--test-reporter=${REPORTER}`, `--test-reporter-destination=${eventsFile}`]
      : [];
    const child = spawn(process.execPath, ['--test', ...report, ...args], {
      stdio: ['inherit', 'pipe', 'pipe'],
      env: runnerEnv(process.env),
      windowsHide: true,
    });

    let out = '';
    // 그대로 흘려보내면서 모은다. 사람이 보는 출력이 달라지면 안 된다.
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      out += d;
      process.stdout.write(d);
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => {
      out += d;
      process.stderr.write(d);
    });

    child.once('close', (code) => done({ code: code ?? 1, out }));
  });
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 2;
  }

  const partial = args.files.length > 0;
  const explicitFloor = Object.keys(args.floor).length > 0;
  const tmp = mkdtempSync(join(tmpdir(), 'suite-floor-'));
  const eventsFile = join(tmp, 'events.jsonl');
  let code;
  let out;
  let events = [];
  try {
    ({ code, out } = await runner(partial ? args.files : [TEST_GLOB], partial ? null : eventsFile));
    if (existsSync(eventsFile)) {
      for (const line of readFileSync(eventsFile, 'utf8').split('\n')) {
        if (line.trim() === '') continue;
        try {
          events.push(JSON.parse(line));
        } catch {
          // 깨진 줄은 건너뛴다 — 빠진 파일은 아래 checkRuns 가 잡는다
        }
      }
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }

  // 일부 파일만 돌린 것은 전체 집계가 아니다. 하한을 보면 매번 거짓 실패가 난다.
  // 단 하한을 명시해 부른 것은 이 가드를 확인하려는 것이므로 본다.
  if (partial && !explicitFloor) {
    process.stderr.write('suite-floor: 일부 파일만 돌렸다 — 하한은 안 본다\n');
    return code;
  }

  const testFiles = readdirSync(TEST_DIR).filter((n) => n.endsWith('.test.mjs'));
  const floor = { ...floorFor(FLOOR, testFiles.filter((n) => Object.hasOwn(REPO_ONLY_TESTS, n))), ...args.floor };
  const summary = parseSummary(out);
  const problems = [
    ...checkFloors({ files: countTestFiles(), summary, floor, code }),
    ...(explicitFloor ? [] : checkRuns({ events, testFiles, platformName: process.platform })),
  ];

  if (problems.length > 0) {
    process.stderr.write(`\nsuite-floor: 하한 미달\n`);
    for (const p of problems) process.stderr.write(`  - ${p}\n`);
    if (summary === null) {
      process.stderr.write('  실제로 읽은 마지막 줄:\n');
      for (const l of unparsedTail(out)) process.stderr.write(`    ${l}\n`);
    }
    // 수가 모자랄 때만 하한 얘기를 한다. 시간 초과에 "FLOOR 를 내려라"는 엉뚱한 길을 가리킨다.
    const short = summary === null || summary.tests < floor.tests || countTestFiles() < floor.files;
    if (short) {
      process.stderr.write(
        '테스트를 의도적으로 줄였다면 tools/suite-floor.mjs 의 FLOOR 를 같이 내린다.\n',
      );
    }
    return 1;
  }

  const skipped = summary.skipped ? ` (그중 건너뜀 ${summary.skipped})` : '';
  // 취소 수는 0 이어도 적는다 — 봤다는 것이 보이게. 그 줄이 없는 러너면 안 적는다.
  const cancelled = summary.cancelled === null ? '' : ` · 취소 ${summary.cancelled}`;
  process.stderr.write(
    `suite-floor: ${countTestFiles()} 파일 / ${summary.tests} 테스트${skipped}${cancelled} — 하한 ${floor.files} / ${floor.tests} 통과\n`,
  );
  return code;
}

// 링크를 지나는 경로로 불려도 돌게 realpath 로 대조한다(is-main.mjs).
if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
