// POSIX 전용 — supervisor 가 자식을 끊을 때 손자까지 죽는가.
//
// 실물 CLI 는 셸과 도구를 자식으로 띄운다. supervisor 쪽에서 보면 손자다.
// 자식만 죽이고 손자를 남기면 전환을 반복할 때마다 고아가 쌓인다(platform.mjs 머리말).
// POSIX 는 자식을 프로세스 그룹 리더로 띄우고(detached) 그룹째 신호를 보내서 막는다.
// 이 파일은 그게 실제로 닿는지를 끊는 경로 넷에서 본다:
//   전환(watchdog)  denial_limit → stop_child
//   전환(drain 상한) threshold → draining 인데 자식이 안 끝남 → drain 타이머가 끊음
//   중단            sup.stop() — CLI 의 quit
//   타임아웃        첫 이벤트가 제때 안 옴
//
// 판정은 손자 pid 가 실제로 사라졌는가다. 신호는 비동기로 닿으므로(platform.mjs 의
// FORCE_CONFIRM_MS) 곧바로 묻지 않고 상한 안에서 기다린다.
//
// Windows 에서는 건너뛴다. 종료가 taskkill /T 라 경로가 다르고 이 파일이 보려는
// 프로세스 그룹이 없다. 등록은 하고 skip 으로 건너뛴다 — 조건부로 등록하면 OS 마다
// 테스트 수가 달라져 집계 하한이 갈린다(tools/suite-floor.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSupervisor } from '../supervisor/index.mjs';
import { validate, SCHEMA_VERSION } from '../supervisor/config.mjs';
import { createLogger } from '../supervisor/log.mjs';
import { isAlive, isWindows } from '../supervisor/platform.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MOCK = join('tools', 'mock-backend.mjs');
const SKIP = isWindows ? 'POSIX 전용 — Windows 는 taskkill /T 경로라 프로세스 그룹이 없다' : false;

// 손자가 사라지길 기다리는 상한. 넘기면 살아남은 것으로 본다.
const GONE_WITHIN_MS = 3000;
// mock 이 시나리오를 늦게 시작하는 시간. 그 사이에 손자가 살아 있는지 본다.
const START_DELAY_MS = 500;

function backend(id, priority, scenario, extraArgs = []) {
  return {
    id,
    kind: 'cli',
    priority,
    spawn: { cmd: process.execPath, args: [MOCK, '--scenario', scenario, ...extraArgs], cwd: REPO_ROOT },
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
  };
}

function config(backends, overrides = {}) {
  const cfg = {
    schema_version: SCHEMA_VERSION,
    grace_ms: { win32: 3000, default: 300 },
    first_event_timeout_ms: 15000,
    drain_timeout_ms: 120000,
    backends,
    watchdog: { max_consecutive_denials: 3 },
    ...overrides,
  };
  validate(cfg);
  return cfg;
}

function waitFor(sup, target, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    if (sup.status().state === target) return resolve();
    const timer = setTimeout(
      () => reject(new Error(`${target} 에 못 닿았다. 지금 ${sup.status().state}`)),
      timeoutMs,
    );
    sup.onTransition(({ to }) => {
      if (to === target) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

async function until(check, timeoutMs, what) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await check()) return;
    if (Date.now() >= deadline) throw new Error(`${timeoutMs}ms 안에 안 됐다: ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

/**
 * 손자를 띄우는 첫 백엔드 + 평범한 둘째 백엔드로 supervisor 를 돌리고,
 * drive(끊는 경로까지 기다리기)가 끝난 뒤 손자가 사라졌는지 본다. 살아남았으면 치우고 실패시킨다.
 */
async function grandchildMustDie({ scenario, mockArgs = [], overrides = {}, drive }) {
  const dir = mkdtempSync(join(tmpdir(), 'posix-tree-'));
  const pidFile = join(dir, 'grandchild.pid');
  let gpid = null;
  try {
    // 시나리오를 늦게 시작한다. 안 늦추면 denials 처럼 곧장 끊기는 경로에서 손자가
    // 살아 있는지 확인하기 전에 이미 죽어 있어, 대조가 성립 안 한다(WSL 에서 9/10).
    const first = backend('m1', 1, scenario, [
      '--grandchild-pid-file', pidFile, '--start-delay', String(START_DELAY_MS), ...mockArgs,
    ]);
    const sup = createSupervisor(config([first, backend('m2', 2, 'normal')], overrides), {
      logger: createLogger({}),
    });
    sup.run('작업');

    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '', 10000, '손자 pid 기록');
    gpid = Number(readFileSync(pidFile, 'utf8'));
    assert.ok(Number.isInteger(gpid) && gpid > 0, `손자 pid 가 이상하다: ${gpid}`);
    assert.equal(await isAlive(gpid), true, '손자가 처음부터 없다 — 대조가 성립 안 한다');

    await drive(sup);

    let gone = true;
    try {
      await until(async () => !(await isAlive(gpid)), GONE_WITHIN_MS, '손자 종료');
    } catch {
      gone = false;
    }
    assert.ok(gone, `손자 ${gpid} 가 ${GONE_WITHIN_MS}ms 뒤에도 살아 있다 — 자식만 죽고 손자는 고아가 됐다`);
  } finally {
    // 대조용 사본에서 빨간불이 나도 고아를 남기지 않는다
    if (gpid) {
      try {
        process.kill(gpid, 'SIGKILL');
      } catch {
        // 이미 없다
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
}

test('전환(watchdog): denial_limit 으로 끊긴 자식의 손자도 죽는다', { skip: SKIP }, async () => {
  await grandchildMustDie({
    scenario: 'denials',
    mockArgs: ['--exit-delay', '60000'], // 스스로는 안 끝난다. supervisor 가 끊어야 끝난다
    drive: async (sup) => {
      await waitFor(sup, 'idle');
      await sup.settle();
    },
  });
});

test('전환(drain 상한): 안 끝나는 자식을 끊을 때 손자도 죽는다', { skip: SKIP }, async () => {
  await grandchildMustDie({
    scenario: 'threshold',
    mockArgs: ['--exit-delay', '60000'],
    overrides: { drain_timeout_ms: 500 },
    drive: async (sup) => {
      await waitFor(sup, 'idle');
      await sup.settle();
    },
  });
});

test('중단: sup.stop() 이 끊은 자식의 손자도 죽는다', { skip: SKIP }, async () => {
  await grandchildMustDie({
    scenario: 'hang',
    drive: async (sup) => {
      await waitFor(sup, 'running');
      await sup.stop();
    },
  });
});

test('타임아웃: 첫 이벤트를 안 준 자식의 손자도 죽는다', { skip: SKIP }, async () => {
  await grandchildMustDie({
    scenario: 'hang',
    overrides: { first_event_timeout_ms: 800 },
    drive: async (sup) => {
      await waitFor(sup, 'idle');
      await sup.settle();
    },
  });
});

// ---- SIGTERM 을 무시하는 손자 (09-28 외부 감사 N5) ----
//
// 전에는 leader 만 보고 생존을 판정했다. leader 가 SIGTERM 에 죽으면 "다 끊었다"(forced: false)를
// 돌려주고, SIGTERM 을 무시한 손자는 그대로 남았다. 이제 그룹 전체를 보고 남으면 그룹에 SIGKILL 을 보낸다.

test('killTree: SIGTERM 을 무시하는 손자가 남으면 그룹째 강제로 끊고, 그룹 범위로 확인한다', { skip: SKIP }, async () => {
  const { spawn } = await import('node:child_process');
  const { killTree } = await import('../supervisor/platform.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'posix-term-'));
  const pidFile = join(dir, 'g.pid');
  const leader = spawn(process.execPath, [join(REPO_ROOT, MOCK), '--scenario', 'hang', '--grandchild-pid-file', pidFile, '--grandchild-ignore-term'], {
    detached: true,
    stdio: 'ignore',
  });
  let gpid = null;
  try {
    await until(() => existsSync(pidFile) && readFileSync(pidFile, 'utf8') !== '', 10000, '손자 pid 기록');
    gpid = Number(readFileSync(pidFile, 'utf8'));
    assert.equal(await isAlive(gpid), true);
    // pid 는 띄우자마자 적힌다. 손자가 SIGTERM 처리기를 걸기 전에 신호가 닿으면 그냥 죽어 대조가 안 된다
    await new Promise((r) => setTimeout(r, 800));

    const r = await killTree(leader.pid, 300);
    assert.deepEqual(r, { killed: true, forced: true, scope: 'group' });
    await until(async () => !(await isAlive(gpid)), GONE_WITHIN_MS, '손자 종료');
  } finally {
    for (const p of [gpid, leader.pid]) {
      try {
        if (p) process.kill(p, 'SIGKILL');
      } catch {
        // 이미 없다
      }
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
