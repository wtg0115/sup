// 감시 — POSIX 전용 테스트가 켜져야 할 곳에서 실제로 켜졌는가. 이 파일은 절대 건너뛰지 않는다.
//
// posix-tree.test.mjs 는 Windows 에서 skip 으로 건너뛴다. 건너뛴 수는 suite-floor 가 보여주기만
// 하고 판정에는 안 쓴다(하한을 OS 에 묶지 않으려고). 그러면 Linux·Mac 에서 skip 조건이
// 실수로 참이 돼도 초록불이다 — 제일 중요한 손자 종료 테스트가 조용히 빠진다.
//
// 그래서 그 파일을 자식 러너로 한 번 더 돌려 집계를 본다. 조건식을 봐서는 안 된다 —
// 테스트 하나에 skip: true 를 박거나 조건을 바꾸는 것까지 잡으려면 결과를 봐야 한다.
//   Windows 가 아니면: 건너뜀 0, 전부 통과
//   Windows 면:        전부 건너뜀 (거꾸로 Windows 에서 돌기 시작해도 이상한 것이다)
//
// 판정은 OS 를 보지만 suite-floor 는 여전히 OS 를 모른다. OS 를 아는 곳이 이 파일 하나다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { isWindows } from '../supervisor/platform.mjs';
import { parseSummary, runnerEnv } from '../tools/suite-floor.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const WATCHED = 'test/posix-tree.test.mjs';

test('POSIX 전용 테스트는 Windows 가 아니면 켜져 있고, Windows 면 건너뛴다', () => {
  // 러너 안에서 러너를 또 띄우면 node:test 가 막는다(NODE_TEST_CONTEXT). 자식에서만 지운다.
  const env = runnerEnv(process.env);
  delete env.NODE_TEST_CONTEXT;

  const r = spawnSync(process.execPath, ['--test', '--test-reporter=tap', WATCHED], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 120000,
    windowsHide: true,
  });
  const summary = parseSummary(`${r.stdout}\n${r.stderr}`);
  assert.ok(summary, `집계를 못 읽었다:\n${String(r.stdout).slice(-600)}`);
  assert.ok(summary.tests > 0, `${WATCHED} 에 테스트가 없다`);
  assert.notEqual(summary.skipped, null, 'skipped 집계가 없다 — 판정 불가');

  if (isWindows) {
    assert.equal(summary.skipped, summary.tests, `Windows 에서 POSIX 전용이 돌았다: ${JSON.stringify(summary)}`);
  } else {
    assert.equal(
      summary.skipped,
      0,
      `Windows 가 아닌데 POSIX 전용 ${summary.skipped}개가 건너뛰어졌다 — 손자 종료 테스트가 조용히 빠진다`,
    );
    assert.equal(summary.pass, summary.tests, `POSIX 전용이 다 통과하지 않았다: ${JSON.stringify(summary)}`);
  }
});
