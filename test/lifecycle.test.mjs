// 프로세스 수명 — 모르면 성공이 아니다 (09-28 외부 감사 N3·N4·N6·N8·N12).
//
// 확인 못 한 종료, 실패한 조회, 출력 없는 exit 0 은 성공으로 치지 않는다. 이전 자식이 끝났는지
// 확인하지 못하면 다음 백엔드를 띄우지 않고 failed 로 멈춘다. quit·신호 뒤에는 어느 상태에서든
// 새 백엔드가 안 뜬다.
//
// 실제 백엔드는 안 띄운다. mock 과 가짜 자식, 임시 폴더만 쓴다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSupervisor, lastRunFrom } from '../supervisor/index.mjs';
import { validate, SCHEMA_VERSION } from '../supervisor/config.mjs';
import { createLogger } from '../supervisor/log.mjs';
import { isWindows } from '../supervisor/platform.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MOCK = join(REPO_ROOT, 'tools', 'mock-backend.mjs');
const INDEX = join(REPO_ROOT, 'supervisor', 'index.mjs');

function backend(id, priority, scenario, extra = [], over = {}) {
  return {
    id,
    kind: 'cli',
    priority,
    spawn: { cmd: process.execPath, args: [MOCK, '--scenario', scenario, ...extra], cwd: REPO_ROOT },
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
    ...over,
  };
}

function config(backends, over = {}) {
  const cfg = {
    schema_version: SCHEMA_VERSION,
    grace_ms: { win32: 3000, default: 1000 },
    first_event_timeout_ms: 15000,
    drain_timeout_ms: 120000,
    backends,
    watchdog: { max_consecutive_denials: 3 },
  };
  validate(cfg);
  return { ...cfg, ...over };
}

function waitFor(sup, target, ms = 20000) {
  return new Promise((resolve, reject) => {
    if (sup.status().state === target) return resolve();
    const t = setTimeout(() => reject(new Error(`${target} 에 못 닿았다. 지금 ${sup.status().state}`)), ms);
    sup.onTransition(({ to }) => {
      if (to === target) {
        clearTimeout(t);
        resolve();
      }
    });
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const triggers = (lg) => lg.records().filter((r) => r.kind === 'transition').map((r) => r.trigger);
const spawns = (lg) => lg.records().filter((r) => r.action === 'spawn_next' && r.backend);

function exists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

/**
 * 가짜 자식. pid 가 없어 runner 는 신호 대신 kill() 을 부르고 끝나길 기다린다.
 * killable: false 면 kill() 을 받아도 안 끝난다 — 끝났는지 확인 못 하는 자식이다.
 */
function fakeSpawn({ out = [], code = null, killable = true, calls = [], exitAfterMs = 0 } = {}) {
  return (cmd, args) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    calls.push(args);
    let closed = false;
    const close = (c, s) => {
      if (closed) return;
      closed = true;
      child.emit('close', c, s);
    };
    child.kill = () => {
      if (killable) setImmediate(() => close(null, 'SIGTERM'));
    };
    setImmediate(() => {
      child.stdout.write(out.map((o) => JSON.stringify({ session_id: 'f', ...o }) + '\n').join(''));
      if (code !== null) {
        setTimeout(() => {
          child.stdout.end();
          child.stdout.once('end', () => setImmediate(() => close(code, null)));
        }, exitAfterMs);
      }
    });
    return child;
  };
}

const INIT = { type: 'system', subtype: 'init' };
const DENIAL = (i) => ({ type: 'system', subtype: 'permission_denied', tool_use_id: `t${i}` });

// ---- N3: 끊은 뒤 확인하고 넘긴다 ----

test('drain 상한: 이전 자식이 사라진 것을 확인한 뒤에 다음을 띄운다', async () => {
  const lg = createLogger({});
  const seen = [];
  const spawnImpl = (cmd, args, opts) => {
    // 다음 자식을 띄우는 순간 앞의 자식이 살아 있는지 본다
    seen.push({ prevAlive: seen.length ? exists(seen.at(-1).pid) : null });
    const c = spawn(cmd, args, opts);
    seen.at(-1).pid = c.pid;
    return c;
  };
  const sup = createSupervisor(
    config([backend('m1', 1, 'normal', ['--exit-delay', '30000']), backend('m2', 2, 'normal')], { drain_timeout_ms: 300 }),
    { logger: lg, spawnImpl },
  );
  const running = waitFor(sup, 'running');
  sup.run('작업'); // idle 대기는 시작한 뒤에 건다 — 지금이 idle 이라 바로 풀린다
  await running;
  await sleep(300);
  const idle = waitFor(sup, 'idle', 30000);
  sup.switch();
  await idle;
  await sup.stop();

  assert.equal(seen.length, 2);
  assert.equal(seen[1].prevAlive, false, '앞의 자식이 살아 있는데 다음을 띄웠다');
  assert.deepEqual(triggers(lg), ['spawn', 'threshold', 'drain_timeout', 'next_ok', 'exit_ok']);
  const made = lg.records().find((r) => r.action === 'make_handoff');
  assert.equal(made.detail.drain_cut.stopped.killed, true);
});

test('정상 인계 전환: 스스로 끝난 턴은 drain 끊김 없이 넘긴다', async () => {
  const lg = createLogger({});
  const sup = createSupervisor(config([backend('m1', 1, 'threshold'), backend('m2', 2, 'normal')]), { logger: lg });
  sup.run('작업');
  await new Promise((resolve) => sup.onTransition(({ to }) => to === 'idle' && resolve()));
  await sup.stop();
  assert.deepEqual(triggers(lg), ['spawn', 'threshold', 'turn_done', 'next_ok', 'exit_ok']);
  const made = lg.records().find((r) => r.action === 'make_handoff');
  assert.equal('drain_cut' in made.detail, false);
});

test('첫 이벤트 대기: 끊었는데 끝났는지 확인 못 하면 다음을 안 띄우고 failed', async () => {
  const lg = createLogger({});
  const calls = [];
  const sup = createSupervisor(
    config([backend('m1', 1, 'hang'), backend('m2', 2, 'normal')], { first_event_timeout_ms: 200, grace_ms: { default: 300 } }),
    { logger: lg, spawnImpl: fakeSpawn({ killable: false, calls }) },
  );
  const failed = waitFor(sup, 'failed');
  sup.run('작업');
  await failed;
  await sup.settle();
  assert.equal(calls.length, 1, '확인 못 했는데 다음을 띄웠다');
  assert.deepEqual(triggers(lg), ['spawn', 'stop_failed']);
  const fail = lg.records().find((r) => r.action === 'log_failure');
  assert.equal(fail.detail.reason, 'first_event_timeout_unconfirmed');
  assert.equal(fail.detail.stopped.killed, null);
  await sup.stop();
});

test('watchdog 끊기: 확인 못 하면 인계·다음 띄우기를 하지 않는다', async () => {
  const lg = createLogger({});
  const calls = [];
  const sup = createSupervisor(config([backend('m1', 1, 'denials'), backend('m2', 2, 'normal')], { grace_ms: { default: 300 } }), {
    logger: lg,
    spawnImpl: fakeSpawn({ out: [INIT, DENIAL(1), DENIAL(2), DENIAL(3)], killable: false, calls }),
  });
  const failed = waitFor(sup, 'failed');
  sup.run('작업');
  await failed;
  await sup.settle();
  assert.equal(calls.length, 1);
  assert.deepEqual(triggers(lg), ['spawn', 'denial_limit', 'stop_failed']);
  const acts = lg.records().filter((r) => r.kind === 'action').map((r) => r.action);
  assert.equal(acts.includes('make_handoff'), false, '끝났는지 모르는데 인계를 만들었다');
  assert.equal(acts.includes('retire'), false);
  await sup.stop();
});

// ---- N4: quit 뒤에는 어느 상태에서든 새 백엔드가 안 뜬다 ----

for (const [label, target, setup] of [
  ['switching', 'switching', () => ({ backends: [backend('m1', 1, 'denials'), backend('m2', 2, 'normal')], spawnImpl: fakeSpawn({ out: [INIT, DENIAL(1), DENIAL(2), DENIAL(3)], code: 1 }) })],
  ['evaluating', 'evaluating', () => ({ backends: [backend('m1', 1, 'crash'), backend('m2', 2, 'normal')], spawnImpl: null })],
  ['cooldown', 'cooldown', () => ({ backends: [backend('m1', 1, 'denials')], spawnImpl: fakeSpawn({ out: [INIT, DENIAL(1), DENIAL(2), DENIAL(3)], code: 1 }) })],
]) {
  test(`${label} 에서 quit 하면 새 백엔드가 안 뜨고 마지막 생존 신호가 남는다`, async () => {
    const lg = createLogger({});
    const { backends, spawnImpl } = setup();
    const sup = createSupervisor(config(backends), { logger: lg, ...(spawnImpl ? { spawnImpl } : {}) });
    let stopping = null;
    sup.onTransition(({ to }) => {
      if (to === target && !stopping) stopping = sup.stop(); // 그 상태에 들어간 바로 그 순간
    });
    sup.run('작업');
    for (let i = 0; i < 200 && !stopping; i += 1) await sleep(50);
    assert.ok(stopping, `${target} 에 못 닿았다`);
    const { stopped } = await stopping;
    await sleep(300); // 늦게 올 것을 기다린다

    assert.equal(spawns(lg).length, 1, `quit 뒤에 다음을 띄웠다: ${triggers(lg).join(',')}`);
    assert.equal(triggers(lg).at(-1) === target || triggers(lg).length >= 1, true);
    const final = lg.records().filter((r) => r.kind === 'heartbeat' && r.final);
    assert.equal(final.length, 1);
    if (stopped) assert.equal(stopped.killed, true, JSON.stringify(stopped));
  });
}

// ---- N8: 첫 이벤트 없이 exit 0 ----

test('첫 이벤트 없이 exit 0 으로 끝나면 완료가 아니다 — 실패 길로 가고 이유가 남는다', async () => {
  const lg = createLogger({});
  // 안전 인자를 -- 로 둔다. node 옵션으로 읽히면 node 가 9 로 끝난다
  const silent = { ...backend('silent', 1, 'normal'), spawn: { cmd: process.execPath, args: ['-e', ''], cwd: REPO_ROOT }, safety: { args: ['--'] } };
  const sup = createSupervisor(config([silent]), { logger: lg });
  const failed = waitFor(sup, 'failed');
  sup.run('작업');
  await failed;
  await sup.settle();
  assert.equal(triggers(lg).includes('exit_ok'), false);
  const fail = lg.records().find((r) => r.action === 'log_failure');
  assert.deepEqual(fail.detail, { reason: 'exit_without_output', code: 0, stderr_tail: null, stderr_file: null });
  await sup.stop();
});

// ---- N12: 기록을 못 쓰면 새 일을 안 시킨다 ----

test('기록 파일을 못 쓰면 시작하지 않고, 자식 없는 running 이 남지 않는다', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-life-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'log.jsonl');
  mkdirSync(file); // 기록 자리가 폴더
  const calls = [];
  const fatal = [];
  const sup = createSupervisor(config([backend('m1', 1, 'normal')]), {
    logger: createLogger({ file }),
    spawnImpl: fakeSpawn({ out: [INIT], code: 0, calls }),
    onFatal: (x) => fatal.push(x.reason),
  });
  assert.throws(() => sup.run('작업'), /기록을 못 써서/);
  assert.equal(sup.status().state, 'idle');
  assert.deepEqual(calls, []);
  assert.deepEqual(fatal, ['log_write_failed']);
  await sup.stop();
});

test('도중에 기록이 깨지면 다음 백엔드를 안 띄운다', async () => {
  const inner = createLogger({});
  let broken = false;
  const logger = {
    records: () => inner.records(),
    ...Object.fromEntries(
      ['transition', 'reading', 'action', 'heartbeat', 'activity'].map((k) => [
        k,
        (f) => {
          if (broken) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
          return inner[k](f);
        },
      ]),
    ),
  };
  const calls = [];
  const fatal = [];
  const sup = createSupervisor(config([backend('m1', 1, 'normal'), backend('m2', 2, 'normal')]), {
    logger,
    spawnImpl: fakeSpawn({ out: [INIT], code: 1, calls, exitAfterMs: 300 }),
    onFatal: (x) => fatal.push(x.error),
  });
  sup.run('작업');
  for (let i = 0; i < 100 && calls.length === 0; i += 1) await sleep(10);
  broken = true; // 첫 자식이 뜬 뒤 디스크가 찼다. 그 자식이 곧 실패로 끝나 다음 후보를 고를 차례가 온다
  await sleep(800);
  assert.equal(calls.length, 1, '기록이 깨진 뒤에 다음을 띄웠다');
  assert.deepEqual(fatal, ['ENOSPC']);
  await sup.stop();
});

test('자식 출력 원본을 못 남기면 전환은 계속하되 마지막 생존 신호에 남긴다', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-life-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, 'output');
  writeFileSync(out, 'not a dir');
  const lg = createLogger({});
  const sup = createSupervisor(config([backend('m1', 1, 'normal')]), {
    logger: lg,
    outputDir: out,
    spawnImpl: fakeSpawn({ out: [INIT, { type: 'result' }], code: 0 }),
  });
  const idle = waitFor(sup, 'idle');
  sup.run('작업');
  await idle;
  const { outputErrors } = await sup.stop();
  assert.equal(outputErrors.length, 1);
  const final = lg.records().find((r) => r.kind === 'heartbeat' && r.final);
  assert.equal(final.output_errors[0].backend, 'm1');
});

// ---- N6: supervisor 자신이 끝날 때 ----

function cliBox(t, scenarioArgs) {
  const dir = mkdtempSync(join(tmpdir(), 'sup-life-cli-'));
  const cfgFile = join(dir, 'backends.json');
  writeFileSync(cfgFile, JSON.stringify(config([backend('m1', 1, 'normal', scenarioArgs)])), 'utf8');
  const log = join(dir, 'sup.jsonl');
  const env = { ...process.env, SUPERVISOR_CONFIG: cfgFile, SUPERVISOR_LOG: log, HOME: dir, USERPROFILE: dir };
  for (const k of Object.keys(env)) if (/^(BANDI|KOEX)_/.test(k)) delete env[k];
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, cfgFile, log, env };
}

function records(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

async function untilTrue(fn, ms, what) {
  const end = Date.now() + ms;
  while (!fn()) {
    if (Date.now() > end) throw new Error(`${what} 에 못 닿았다`);
    await sleep(50);
  }
}

test('SIGTERM 을 받으면 quit 과 같이 자식을 끊고 마지막 생존 신호를 남긴다', { skip: isWindows && 'Windows 에서 SIGTERM 을 보내면 처리기 없이 강제 종료다 — 아래 재시작 점검이 그 경로를 본다' }, async (t) => {
  const box = cliBox(t, ['--exit-delay', '60000']);
  const sup = spawn(process.execPath, [INDEX, 'run', '--allow-no-git', '--raw', '작업'], { env: box.env, cwd: box.dir, stdio: ['pipe', 'ignore', 'ignore'] });
  const exited = new Promise((r) => sup.once('close', (code) => r(code)));
  await untilTrue(() => records(box.log).some((r) => r.action === 'spawn_next' && r.detail?.pid), 15000, '자식 띄우기');
  const childPid = records(box.log).find((r) => r.action === 'spawn_next').detail.pid;
  sup.kill('SIGTERM');
  const code = await exited;
  assert.equal(code, 3);
  const final = records(box.log).find((r) => r.kind === 'heartbeat' && r.final);
  assert.equal(final.reason, 'signal:SIGTERM');
  assert.equal(final.stopped.killed, true);
  assert.equal(exists(childPid), false, '자식이 남았다');
});

test('강제 종료 뒤 다시 시작: 자식이 남았으면(POSIX) 멈추고, 같이 끝났으면(Windows job object) 그냥 시작한다', async (t) => {
  const box = cliBox(t, ['--exit-delay', '60000']);
  const first = spawn(process.execPath, [INDEX, 'run', '--allow-no-git', '--raw', '작업'], { env: box.env, cwd: box.dir, stdio: ['pipe', 'ignore', 'ignore'] });
  const firstExit = new Promise((r) => first.once('close', r));
  await untilTrue(() => records(box.log).some((r) => r.action === 'spawn_next' && r.detail?.pid), 15000, '자식 띄우기');
  const childPid = records(box.log).find((r) => r.action === 'spawn_next').detail.pid;
  t.after(() => {
    try {
      process.kill(childPid, 'SIGKILL');
    } catch {
      // 이미 없다
    }
  });

  // 자식이 시나리오 출력을 다 낸 뒤에 죽인다. 쓰는 중에 파이프가 끊기면 자식이 EPIPE 로 같이 죽어 대조가 안 된다
  await untilTrue(() => records(box.log).some((r) => r.kind === 'reading'), 15000, '자식 출력');
  await sleep(500);

  // 처리기가 못 도는 종료: Windows 는 process.kill 이 강제 종료, POSIX 는 SIGKILL
  first.kill('SIGKILL');
  await firstExit;
  await sleep(500);
  assert.equal(lastRunFrom(records(box.log)).clean, false, '강제 종료인데 깨끗이 끝났다고 남았다');

  // 짧은 작업으로 바꿔 다시 시작해 본다
  writeFileSync(box.cfgFile, JSON.stringify(config([backend('m1', 1, 'normal')])), 'utf8');
  const again = () => spawnSync(process.execPath, [INDEX, 'run', '--allow-no-git', '작업'], { env: box.env, cwd: box.dir, input: '', encoding: 'utf8', timeout: 30000 });

  if (isWindows) {
    // libuv 가 자식을 job object(닫히면 같이 끝남)에 넣는다. supervisor 가 강제로 죽으면 자식 트리도 끝난다(09-28 실측).
    // 이전 run 은 깨끗하지 않지만 남은 프로세스가 없으니 시작한다
    assert.equal(exists(childPid), false, 'Windows 에서 자식이 남았다 — job object 전제가 깨졌다');
    const r = again();
    assert.equal(r.status, 0, r.stderr);
    return;
  }

  assert.equal(exists(childPid), true, '대조가 성립 안 한다 — 자식이 같이 죽었다');
  const refused = again();
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, new RegExp(`pid ${childPid} \\(자식\\)`));
  process.kill(childPid, 'SIGKILL');
  await sleep(300);
  const ok = again();
  assert.equal(ok.status, 0, ok.stderr);
});

test('이전 run 이 깨끗이 안 끝났고 그 pid 가 살아 있으면 멈춘다 — 재사용 경고, 허락하면 시작, 죽었으면 그냥 시작', async (t) => {
  const box = cliBox(t, []);
  // 이전 run 의 자식 자리에 지금 살아 있는 프로세스를 둔다. 같은 번호가 남의 것일 수 있다는 경우와 같은 모양이다
  const sleeper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1 << 30)'], { stdio: 'ignore' });
  t.after(() => sleeper.kill('SIGKILL'));
  const prev = [
    { ts: 't0', kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', backend: 'm1', actions: ['spawn_next'] },
    { ts: 't1', kind: 'action', action: 'spawn_next', backend: 'm1', detail: { pid: sleeper.pid } },
    { ts: 't2', kind: 'heartbeat', pid: 999999999, state: 'running', backend: 'm1', final: false },
  ];
  writeFileSync(box.log, prev.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  const run = (extra = []) =>
    spawnSync(process.execPath, [INDEX, 'run', '--allow-no-git', ...extra, '작업'], { env: box.env, cwd: box.dir, input: '', encoding: 'utf8', timeout: 30000 });

  const refused = run();
  assert.equal(refused.status, 2, refused.stderr);
  assert.match(refused.stderr, new RegExp(`pid ${sleeper.pid} \\(자식\\) — 살아 있다`));
  assert.match(refused.stderr, /재사용/);
  assert.match(refused.stderr, /자동으로 죽이지 않는다/);
  assert.equal(exists(sleeper.pid), true, '멈춘다면서 죽였다');

  const allowed = run(['--allow-stale-pid', String(sleeper.pid)]);
  assert.equal(allowed.status, 0, allowed.stderr);

  // 방금 run 은 깨끗이 끝났다 — 다시 막지 않는다
  const clean = run();
  assert.equal(clean.status, 0, clean.stderr);
});
