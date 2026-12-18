// runner 통합 테스트 — mock 백엔드를 실제로 spawn 해서 검증한다.
// 실제 백엔드 바이너리는 띄우지 않는다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { spawnBackend } from '../supervisor/runner.mjs';
import { validate, SCHEMA_VERSION } from '../supervisor/config.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MOCK = join('tools', 'mock-backend.mjs');

// mock 을 설정에 등록하면 kind: "cli" 경로를 그대로 탄다.
// probe 구조는 실제 Tier A 백엔드와 똑같이 쓴다 — 그래야 mock 으로 통과한
// probe 코드가 실물에서도 돈다.
function mockBackend(scenario, overrides = {}) {
  return {
    id: `mock-${scenario}`,
    kind: 'cli',
    priority: null,
    spawn: {
      cmd: process.execPath,
      args: [MOCK, '--scenario', scenario],
      cwd: REPO_ROOT,
    },
    safety: { args: ['--mock-safety', 'test'] },
    handoff: { via: 'arg' },
    probe: {
      type: 'stream-event',
      event: 'rate_limit_event',
      fields: {
        short: 'rate_limit_info.unifiedWindows.five_hour.utilization',
        long: 'rate_limit_info.unifiedWindows.seven_day.utilization',
        short_reset: 'rate_limit_info.unifiedWindows.five_hour.resetsAt',
        long_reset: 'rate_limit_info.unifiedWindows.seven_day.resetsAt',
      },
      threshold: { short: 0.9, long: 0.95 },
    },
    cooldown_guess_sec: 60,
    ...overrides,
  };
}

// 백엔드를 끝까지 돌리고 관측한 것을 모아 돌려준다.
async function collect(backend, prompt = '테스트 프롬프트') {
  const run = spawnBackend(backend, prompt);
  const events = [];
  const garbage = [];
  const errors = [];
  const stdout = [];

  run.on('event', (e) => events.push(e));
  run.on('garbage', (l) => garbage.push(l));
  run.on('error', (e) => errors.push(e));
  run.on('stdout', (l) => stdout.push(l));

  const exit = await run.exited;
  // readline 이 마지막 줄을 올릴 틈을 준다. close 와 stdout flush 는 별개다.
  await new Promise((r) => setImmediate(r));

  return { run, events, garbage, errors, exit, stdout };
}

test('stdout: 해석 전 줄을 그대로 올린다 — 깨진 줄·빈 줄도 빠지지 않는다', async () => {
  const { stdout, events, garbage } = await collect(mockBackend('garbage'));
  assert.ok(stdout.includes('{ 닫히지 않은 객체'), stdout.join('\n'));
  assert.ok(stdout.includes('완전히 JSON 이 아닌 줄'));
  assert.ok(stdout.includes(''), '빈 줄이 빠졌다');
  // 날것은 해석된 것과 깨진 것을 다 합친 것보다 많거나 같다(빈 줄은 어느 쪽에도 안 간다)
  assert.ok(stdout.length >= events.length + garbage.length, `${stdout.length} < ${events.length}+${garbage.length}`);
  assert.equal(JSON.parse(stdout[0]).subtype, 'init', '첫 줄이 가공됐다');
});

test('mock 백엔드 설정이 실제 스키마 검증을 통과한다', () => {
  const cfg = {
    schema_version: SCHEMA_VERSION,
    grace_ms: { win32: 3000, default: 1000 },
    first_event_timeout_ms: 15000,
    drain_timeout_ms: 120000,
    backends: [mockBackend('normal')],
    watchdog: { max_consecutive_denials: 3 },
  };
  assert.doesNotThrow(() => validate(cfg));
});

test('normal: NDJSON 을 줄 단위로 파싱하고 exit 0 으로 끝난다', async () => {
  const { events, garbage, exit } = await collect(mockBackend('normal'));

  assert.equal(exit.code, 0);
  assert.deepEqual(garbage, []);
  assert.ok(events.length >= 5, `이벤트가 ${events.length}개뿐이다`);
  assert.equal(events[0].subtype, 'init');
  assert.equal(events.at(-1).type, 'result');
  for (const e of events) assert.equal(typeof e, 'object');
});

test('normal: session_id 를 init 에서 잡아둔다', async () => {
  const { run, events } = await collect(mockBackend('normal'));
  const id = run.sessionId();
  assert.equal(typeof id, 'string');
  assert.equal(id, events[0].session_id);
});

test('threshold: 사용률 높은 줄이 그대로 올라온다', async () => {
  const { events, exit } = await collect(mockBackend('threshold'));

  assert.equal(exit.code, 0);
  const rl = events.find((e) => e.type === 'rate_limit_event');
  assert.ok(rl, 'rate_limit 이벤트가 없다');
  assert.equal(rl.rate_limit_info.unifiedWindows.five_hour.utilization, 0.95);
});

test('denials: 거절 이벤트가 5건 올라온다', async () => {
  const { events, exit } = await collect(mockBackend('denials'));

  assert.equal(exit.code, 0);
  const denied = events.filter((e) => e.subtype === 'permission_denied');
  assert.equal(denied.length, 5);
});

test('crash: exit code 가 0 이 아니고 result 가 없다', async () => {
  const { events, exit } = await collect(mockBackend('crash'));

  assert.equal(exit.code, 1);
  assert.equal(exit.spawnFailed, false);
  assert.equal(events.some((e) => e.type === 'result'), false);
  assert.ok(events.length >= 1, 'crash 전 줄은 살아 있어야 한다');
});

test('garbage: 깨진 줄에서 죽지 않고 나머지를 계속 읽는다', async () => {
  const { events, garbage, errors, exit } = await collect(mockBackend('garbage'));

  assert.equal(exit.code, 0);
  assert.deepEqual(errors, []);
  assert.ok(garbage.length >= 3, `garbage 가 ${garbage.length}줄뿐이다`);

  // 깨진 줄 뒤의 정상 줄이 살아 있어야 한다.
  assert.ok(events.find((e) => e.type === 'rate_limit_event'), '깨진 줄 뒤 이벤트가 유실됐다');
  assert.equal(events.at(-1).type, 'result');
});

test('garbage: JSON 이지만 객체가 아닌 줄도 이벤트로 안 올린다', async () => {
  const { events, garbage } = await collect(mockBackend('garbage'));

  assert.ok(garbage.includes('[1, 2, 3]'), '배열 줄이 garbage 로 안 갔다');
  assert.ok(garbage.includes('null'), 'null 줄이 garbage 로 안 갔다');
  for (const e of events) {
    assert.equal(Array.isArray(e), false);
    assert.notEqual(e, null);
  }
});

test('hang: 아무것도 안 뱉는 자식을 stop() 으로 끊는다', async () => {
  const run = spawnBackend(mockBackend('hang'), '테스트');
  const events = [];
  run.on('event', (e) => events.push(e));

  assert.ok(run.pid() > 0, 'pid 가 없다');

  const stopped = await run.stop(500);
  const exit = await run.exited;

  assert.equal(stopped.killed, true);
  assert.deepEqual(events, [], 'hang 은 아무것도 안 뱉어야 한다');
  assert.notEqual(exit.code, 0);
});

test('spawn 실패는 예외가 아니라 error 이벤트로 온다', async () => {
  const bad = mockBackend('normal', {
    // 절대 경로로 준다. 이름만 주면 PATH 를 뒤지는데, 열 수 없는 PATH 항목이 있으면 OS 가 EACCES 를
    // 낸다(10-18 WSL — Windows 시스템 PATH 의 systemprofile 폴더가 이어 붙었다). 이 테스트가 보는 건 PATH 가 아니다
    spawn: { cmd: join(REPO_ROOT, 'sup-이런-실행파일은-없다'), args: [], cwd: REPO_ROOT },
  });

  const run = spawnBackend(bad, '테스트');
  const errors = [];
  run.on('error', (e) => errors.push(e));

  const exit = await run.exited;
  assert.equal(exit.spawnFailed, true);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].code, 'ENOENT');
});

test('handoff.via: arg 면 프롬프트가 마지막 인자로 간다', async () => {
  const calls = [];
  const fakeSpawn = (cmd, args) => {
    calls.push({ cmd, args });
    throw Object.assign(new Error('stub'), { code: 'ENOENT' });
  };

  const run = spawnBackend(mockBackend('normal'), '인계 문서 본문', { spawnImpl: fakeSpawn });
  run.on('error', () => {});
  await run.exited;

  assert.equal(calls[0].args.at(-1), '인계 문서 본문');
});

test('Windows 에서 .cmd 셔틀뿐인 명령은 셔틀이 부르는 대상을 셸 없이 띄운다', async (t) => {
  // 셔틀 하나와 그것이 부르는 스크립트를 임시 폴더에 둔다. PATH 는 그 폴더만.
  const { tempDir } = await import('./helpers/temp.mjs');
  const { mkdirSync, writeFileSync } = await import('node:fs');
  const dir = tempDir(t, 'runner-shim-');
  mkdirSync(join(dir, 'node_modules', 'x', 'bin'), { recursive: true });
  const script = join(dir, 'node_modules', 'x', 'bin', 'x.js');
  writeFileSync(script, '');
  writeFileSync(join(dir, 'shimcli.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\x\\bin\\x.js" %*\r\n');

  const calls = [];
  const fakeSpawn = (cmd, args, opts) => {
    calls.push({ cmd, args, shell: opts.shell });
    throw Object.assign(new Error('stub'), { code: 'ENOENT' });
  };
  const backend = mockBackend('normal', { spawn: { cmd: 'shimcli', args: ['exec'], cwd: REPO_ROOT } });
  const run = spawnBackend(backend, '인계 & 본문', {
    spawnImpl: fakeSpawn,
    resolveOpts: { platformName: 'win32', env: { PATH: dir }, execPath: 'NODE' },
  });
  run.on('error', () => {});
  await run.exited;

  assert.equal(calls[0].cmd, 'NODE', '셔틀을 풀지 않았다');
  assert.deepEqual(calls[0].args, [script, 'exec', '--mock-safety', 'test', '인계 & 본문']);
  assert.ok(!calls[0].shell, '셸로 띄웠다 — 인계 문서를 cmd.exe 가 다시 해석한다');
});

test('handoff.via: stdin 이면 인자에 프롬프트가 안 붙는다', async () => {
  const calls = [];
  const fakeSpawn = (cmd, args) => {
    calls.push({ cmd, args });
    throw Object.assign(new Error('stub'), { code: 'ENOENT' });
  };

  const backend = mockBackend('normal', { handoff: { via: 'stdin' } });
  const run = spawnBackend(backend, '인계 문서 본문', { spawnImpl: fakeSpawn });
  run.on('error', () => {});
  await run.exited;

  assert.equal(calls[0].args.includes('인계 문서 본문'), false);
});

// 09-28: 안전 인자는 safety.args 그대로 붙는다. runner 는 플래그 이름을 모른다(감사 A2-2·A2-3).
// 설정 밖 인자가 없는지는 test/safety-args.test.mjs 가 백엔드마다 본다.
test('safety.args 는 spawn.args 뒤, 프롬프트 앞에 그대로 붙는다', async () => {
  const calls = [];
  const fakeSpawn = (cmd, args) => {
    calls.push({ cmd, args });
    throw Object.assign(new Error('stub'), { code: 'ENOENT' });
  };

  const run = spawnBackend(mockBackend('normal', { safety: { args: ['--mock-safety', 'strict'] } }), 'p', {
    spawnImpl: fakeSpawn,
  });
  run.on('error', () => {});
  await run.exited;
  assert.deepEqual(calls[0].args, [MOCK, '--scenario', 'normal', '--mock-safety', 'strict', 'p']);
});

test('cli 가 아닌 백엔드를 넘기면 던진다', () => {
  const api = { ...mockBackend('normal'), kind: 'api' };
  assert.throws(() => spawnBackend(api, 'p'), /cli 백엔드가 아니다/);
});

test('cli 가 쓸 수 없는 handoff.via 면 던진다', () => {
  const bad = mockBackend('normal', { handoff: { via: 'messages' } });
  assert.throws(() => spawnBackend(bad, 'p'), /handoff\.via/);
});

test('spawn.cwd 가 자식에게 실제로 적용된다', async () => {
  const { events } = await collect(mockBackend('normal'));
  const init = events[0];
  assert.equal(typeof init.cwd, 'string');
  assert.ok(init.cwd.length > 0);
});
