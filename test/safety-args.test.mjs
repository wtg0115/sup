// 가드 — 자식 명령줄의 인자는 전부 설정에서 온다 (09-28, 감사 A2-2·A2-3).
//
// 전에는 runner 가 --permission-mode·--allowed-tools 를 직접 붙였다. 한 도구 전용 플래그라
// 다른 CLI 에 값을 넣으면 "unexpected argument" 로 전환 순간 죽었고, 그래서 그 백엔드에는 필수 키에
// null 말고 넣을 값이 없었다. 업체 이름 가드는 이걸 못 잡았다 — 이름이 아니라 플래그 모양이었다.
//
// 이제 안전 인자는 백엔드마다 safety.args 로 설정에 둔다. 여기서는 가짜 spawn 으로 실제로 붙는
// 인자를 받아 [spawn.args, safety.args, (via 가 arg 면) 프롬프트] 와 정확히 같은지 본다.
// 하나라도 설정에서 오지 않은 인자가 끼면 실패한다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { spawnBackend } from '../supervisor/runner.mjs';
import { load } from '../supervisor/config.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REAL = load(join(REPO_ROOT, 'config', 'backends.json'), { PROJECT_ROOT: REPO_ROOT });

// pid 를 주지 않는다 — stop() 이 남의 프로세스를 끊지 않게
function fakeSpawn(calls) {
  return (cmd, args) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    const rec = { cmd, args, stdin: '' };
    child.stdin.on('data', (d) => (rec.stdin += d));
    calls.push(rec);
    setImmediate(() => {
      child.stdout.end();
      child.stderr.end();
      setImmediate(() => child.emit('close', 0, null));
    });
    return child;
  };
}

for (const backend of REAL.backends.filter((b) => b.kind === 'cli')) {
  test(`${backend.id}: 자식 인자는 spawn.args + safety.args (+ 프롬프트) 뿐이다`, async () => {
    const calls = [];
    const prompt = '인계 본문 — 설정 밖 인자 검사';
    // 셔틀 풀기를 끄려고 경로가 붙은 명령으로 바꾼다. 인자 목록만 본다
    const run = spawnBackend({ ...backend, spawn: { ...backend.spawn, cmd: process.execPath } }, prompt, {
      spawnImpl: fakeSpawn(calls),
    });
    await run.exited;

    const expected = [...backend.spawn.args, ...backend.safety.args, ...(backend.handoff.via === 'arg' ? [prompt] : [])];
    assert.deepEqual(calls[0].args, expected);
    if (backend.handoff.via === 'stdin') assert.equal(calls[0].stdin, prompt);
  });
}

test('기본 설정의 cli 백엔드는 전부 안전 인자를 가진다', () => {
  for (const b of REAL.backends.filter((x) => x.kind === 'cli')) {
    assert.ok(Array.isArray(b.safety.args) && b.safety.args.length > 0, b.id);
  }
});

test('runner 는 안전 인자를 설정에서 받은 그대로 붙인다 — 지어내지 않는다', async () => {
  const calls = [];
  const backend = {
    id: 'x',
    kind: 'cli',
    priority: 1,
    spawn: { cmd: process.execPath, args: ['a'], cwd: REPO_ROOT },
    safety: { args: ['--mode', 'strict', '--allow', 'Read'] },
    handoff: { via: 'arg' },
    probe: null,
  };
  const run = spawnBackend(backend, 'p', { spawnImpl: fakeSpawn(calls) });
  await run.exited;
  assert.deepEqual(calls[0].args, ['a', '--mode', 'strict', '--allow', 'Read', 'p']);
});
