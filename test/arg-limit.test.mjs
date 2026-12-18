// 인자로 넘기는 인계의 길이 (09-28 외부 감사 N16).
//
// 인계 본문 상한은 6만 자인데 인자 길이 한도는 그보다 작을 수 있다:
//   Windows  명령줄 전체 32,767자 (CreateProcess 의 lpCommandLine)
//   Linux    인자 하나 128KiB (execve(2) 의 MAX_ARG_STRLEN). 한글은 UTF-8 3바이트라 6만 자면 넘는다
//   macOS    인자·환경 합계 ARG_MAX (sys/syslimits.h 의 1MiB) — 실측 안 함
// 넘으면 spawn 이 ENAMETOOLONG(Windows)·E2BIG(Linux) 로 죽어 전환이 실패한다.
// 그래서 띄우기 전에 재고, 넘으면 앞쪽을 잘랐다는 표시와 함께 줄인다(뒤가 최근 대화다).

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

import { fitPromptArg, ARG_LIMITS } from '../supervisor/platform.mjs';
import { spawnBackend } from '../supervisor/runner.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const HANGUL = '가'.repeat(60000);

test('한도 표는 세 OS 를 다 적는다', () => {
  assert.equal(ARG_LIMITS.win32.max, 32767);
  assert.equal(ARG_LIMITS.linux.max, 131072);
  assert.equal(ARG_LIMITS.darwin.max, 1048576);
});

test('짧은 인계는 그대로다', () => {
  for (const platformName of ['win32', 'linux', 'darwin']) {
    const r = fitPromptArg('짧다', { cmd: 'x', args: ['-p'], env: {}, platformName });
    assert.equal(r.text, '짧다');
    assert.equal(r.truncated, false);
  }
});

test('Windows: 6만 자는 명령줄 한도 안으로 줄이고 앞을 잘랐다고 적는다', () => {
  const r = fitPromptArg(HANGUL + '끝', { cmd: 'C:\\x\\cli.exe', args: ['-p', '--json'], env: {}, platformName: 'win32' });
  assert.equal(r.truncated, true);
  assert.ok(r.text.startsWith('[인계 앞부분'), r.text.slice(0, 80));
  assert.ok(r.text.endsWith('끝'), '뒤(최근 대화)를 지켜야 한다');
  const line = ['C:\\x\\cli.exe', '-p', '--json', r.text].join(' ').length + 10;
  assert.ok(line <= 32767, `${line}자`);
});

test('Linux: 6만 자 한글(18만 바이트)은 인자 하나 128KiB 안으로 줄인다', () => {
  const r = fitPromptArg(HANGUL + '끝', { cmd: 'cli', args: ['-p'], env: {}, platformName: 'linux' });
  assert.equal(r.truncated, true);
  assert.ok(Buffer.byteLength(r.text, 'utf8') < 131072);
  assert.ok(r.text.endsWith('끝'));
  // 글자를 반으로 쪼개지 않았다
  assert.equal(r.text.includes('\uFFFD'), false);
});

test('macOS: 인자·환경 합계 1MiB 를 넘을 때만 줄인다', () => {
  const r = fitPromptArg(HANGUL, { cmd: 'cli', args: ['-p'], env: { A: 'b' }, platformName: 'darwin' });
  assert.equal(r.truncated, false, '18만 바이트는 1MiB 안이다');
  const big = fitPromptArg('a'.repeat(2_000_000), { cmd: 'cli', args: [], env: {}, platformName: 'darwin' });
  assert.equal(big.truncated, true);
});

test('이 OS 에서 실제로 띄운다: 한도를 넘는 인계에서 ENAMETOOLONG·E2BIG 이 안 난다', async () => {
  // 받은 마지막 인자의 앞머리와 길이를 찍고 끝나는 자식
  const child = "const a = process.argv.at(-1); console.log(JSON.stringify({ type: 'probe', head: a.slice(0, 12), len: a.length }));";
  const backend = {
    id: 'argcheck',
    kind: 'cli',
    priority: 1,
    spawn: { cmd: process.execPath, args: ['-e', child], cwd: REPO_ROOT },
    safety: { args: ['--'] },
    handoff: { via: 'arg' },
    probe: null,
  };
  const run = spawnBackend(backend, HANGUL + '끝');
  const errors = [];
  const events = [];
  run.on('error', (e) => errors.push(e.code ?? e.message));
  run.on('event', (e) => events.push(e));
  const exit = await run.exited;
  await new Promise((r) => setImmediate(r));

  assert.deepEqual(errors, []);
  assert.equal(exit.code, 0);
  assert.equal(run.argFit.truncated, process.platform !== 'darwin', JSON.stringify(run.argFit));
  if (run.argFit.truncated) assert.ok(events[0].head.startsWith('[인계 앞부분'), events[0].head);
});
