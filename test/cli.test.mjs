// supervisor/index.mjs 를 명령줄로 부른다. 설정이 깨졌을 때와 failed 에 닿았을 때
// 무엇이 보이고 무엇을 기다리는지, 끝나야 할 때 실제로 끝나는지 본다.
//
// 실제 설정 대신 임시 설정을 쓴다. 백엔드는 닫힌 포트를 가리키는 api 이거나
// 없는 실행 파일이거나 mock 이라 밖으로 나가는 게 없다.
//
// 프로세스를 띄우는 테스트에는 시간 상한을 건다. 안 끝나는 회귀가 나면
// 스위트 전체가 멈추지 않고 그 테스트만 실패하게.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const INDEX = fileURLToPath(new URL('../supervisor/index.mjs', import.meta.url));
const MOCK = fileURLToPath(new URL('../tools/mock-backend.mjs', import.meta.url));

const CLOSED_API = {
  id: 'local-api',
  kind: 'api',
  priority: 1,
  endpoint: 'http://127.0.0.1:9/api/chat',
  model: '${LOCAL_MODEL}',
  handoff: { via: 'messages' },
  probe: null,
  cooldown_guess_sec: 60,
};

function cliBackend(id, spawnCfg) {
  return {
    id,
    kind: 'cli',
    priority: 1,
    spawn: { args: [], cwd: tmpdir(), ...spawnCfg },
    safety: { args: ['--mock-safety', 'test'] },
    handoff: { via: 'arg' },
    probe: null,
    cooldown_guess_sec: 60,
  };
}

function sandbox(t, backends = [CLOSED_API]) {
  const dir = mkdtempSync(join(tmpdir(), 'sup-cli-'));
  // 자식을 먼저 끝내고 지운다. t.after 는 등록 순서대로 돌고 하나가 던지면 뒤의 것을 건너뛴다.
  // 지우기가 먼저면 Windows 에선 자식이 cwd 로 잡은 폴더라 EPERM 으로 던지고, kill 이 안 돌아
  // failed 에서 기다리는 supervisor 가 남는다 — 실패한 테스트가 빨간불 대신 스위트를 멈췄다(09-27).
  const children = [];
  t.after(async () => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill();
        await child.exited;
      }
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const cfgFile = join(dir, 'backends.json');
  writeFileSync(
    cfgFile,
    JSON.stringify({
      schema_version: '0.2',
      grace_ms: { default: 1000 },
      first_event_timeout_ms: 5000,
      drain_timeout_ms: 1000,
      watchdog: { max_consecutive_denials: 3 },
      backends,
    }),
    'utf8',
  );

  const log = join(dir, 'sup.jsonl');
  const env = { ...process.env, SUPERVISOR_CONFIG: cfgFile, SUPERVISOR_LOG: log };
  delete env.LOCAL_MODEL;
  return { env, log, dir, children };
}

function cli(args, env) {
  return spawnSync(process.execPath, [INDEX, ...(args[0] === 'run' ? ['run', '--allow-no-git', ...args.slice(1)] : args)], {
    env,
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
}

// stdin 을 파이프로 열어둔 채 띄운다. 터미널에 띄워둔 것과 같은 조건이다.
function startCli(t, args, { env, dir, children }) {
  const child = spawn(process.execPath, [INDEX, ...(args[0] === 'run' ? ['run', '--allow-no-git', ...args.slice(1)] : args)], {
    cwd: dir,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  // 흘려보내지 않고 모은다. stdin 명령이 낸 출력을 봐야 하는 테스트가 있다.
  // 붙이는 것만으로 flowing 이 되므로 따로 resume 하지 않는다.
  child.out = '';
  child.err = '';
  child.stdout.on('data', (d) => { child.out += d; });
  child.stderr.on('data', (d) => { child.err += d; });
  child.exited = new Promise((r) => child.once('close', (code) => r(code)));
  children.push(child); // 끝내는 건 sandbox 의 정리가 지우기 전에 한다
  return child;
}

function transitions(log) {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l))
    .filter((r) => r.kind === 'transition');
}

async function until(fn, what, timeoutMs = 20000) {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error(`${what} 에 못 닿았다`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

test('환경변수가 없으면 run 은 그 이름과 자리를 한 줄로 대고 exit 2 로 끝난다', (t) => {
  const r = cli(['run', '작업'], sandbox(t).env);

  assert.equal(r.status, 2, r.stderr);
  assert.equal(r.stdout, '');
  assert.ok(r.stderr.includes('LOCAL_MODEL (backends[0](local-api).model)'), r.stderr);
  assert.ok(r.stderr.includes('.env.example'), r.stderr);
  assert.doesNotMatch(r.stderr, /\n\s+at /, '스택이 찍혔다 — 원인 한 줄이면 된다');
});

test('status 는 설정을 안 읽는다 — 설정이 깨져 있어도 로그를 조회한다', (t) => {
  const r = cli(['status'], sandbox(t).env);

  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(r.stdout);
  assert.equal(s.running, false);
  assert.equal(s.reason, 'no_log');
});

test('명령이 없으면 설정을 안 읽고 사용법을 낸다', (t) => {
  const r = cli([], sandbox(t).env);

  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes('index.mjs run'), r.stderr);
  assert.equal(r.stderr.includes('LOCAL_MODEL'), false, '사용법 대신 설정 오류가 나왔다');
});

test('작업이 끝나면 stdin 이 열려 있어도 exit 0 으로 끝난다', { timeout: 30000 }, async (t) => {
  const box = sandbox(t, [
    cliBackend('mock-cli', { cmd: process.execPath, args: [MOCK, '--scenario', 'normal'] }),
  ]);
  const child = startCli(t, ['run', '작업'], box);

  // stdin 은 닫지 않는다.
  assert.equal(await child.exited, 0, '작업이 끝났는데 프로세스가 안 끝났거나 실패로 끝났다');
  assert.equal(transitions(box.log).at(-1).to, 'idle');
});

test('failed 에서 끝내지 않고 기다린다 — reset 이면 같은 작업을 다시 하고, quit 이면 exit 1', { timeout: 30000 }, async (t) => {
  // 없는 실행 파일이라 spawn 이 ENOENT 로 바로 실패하고, 후보가 하나뿐이라 failed 로 간다.
  const box = sandbox(t, [cliBackend('missing-cli', { cmd: 'sup-없는-실행파일' })]);
  const child = startCli(t, ['run', '작업'], box);
  const failedCount = () => transitions(box.log).filter((r) => r.to === 'failed').length;

  await until(() => failedCount() === 1, '첫 failed');
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(child.exitCode, null, 'failed 에 닿자마자 프로세스가 끝났다 — terminal 로 취급했다');

  child.stdin.write('reset\n');
  await until(() => failedCount() === 2, 'reset 뒤 두 번째 failed');

  const triggers = transitions(box.log).map((r) => r.trigger);
  assert.ok(triggers.includes('user_reset'), `user_reset 이 안 났다: ${triggers.join(',')}`);
  assert.equal(triggers.filter((x) => x === 'spawn').length, 2, '같은 작업을 다시 시작하지 않았다');

  // stdin 은 닫지 않고 quit 한 줄만 보낸다.
  child.stdin.write('quit\n');
  assert.equal(await child.exited, 1, 'quit 을 쳤는데 안 끝났거나 exit 1 이 아니다');
});

// ---- stdin 명령 ----
//
// 명령이 넷뿐이라 별도 IPC 없이 stdin 한 줄로 받는다. 넷 다 실제로 자식을 띄워
// 확인한다 — 분기만 보면 "명령은 받았는데 아무 일도 안 하는" 회귀를 못 잡는다.

test('run 에 프롬프트가 없으면 설정을 안 읽고 사용법과 함께 exit 2', (t) => {
  const r = cli(['run'], sandbox(t).env);

  assert.equal(r.status, 2);
  assert.ok(r.stderr.includes('프롬프트가 없다'), r.stderr);
  assert.ok(r.stderr.includes('index.mjs run'), '사용법이 안 붙었다');
  assert.equal(r.stderr.includes('LOCAL_MODEL'), false, '프롬프트를 보기 전에 설정을 읽었다');
});

test('switch 는 도는 자식을 두고 다음 백엔드로 넘긴다', { timeout: 30000 }, async (t) => {
  // 첫 백엔드는 이벤트를 뱉고도 안 죽는다. 그 사이에 switch 를 친다.
  const box = sandbox(t, [
    { ...cliBackend('first-cli', {
      cmd: process.execPath,
      args: [MOCK, '--scenario', 'normal', '--exit-delay', '20000'],
    }), priority: 1 },
    { ...cliBackend('second-cli', {
      cmd: process.execPath,
      args: [MOCK, '--scenario', 'normal'],
    }), priority: 2 },
  ]);
  const child = startCli(t, ['run', '작업'], box);

  await until(() => transitions(box.log).some((r) => r.to === 'running'), 'running 진입');
  child.stdin.write('switch\n');

  await until(
    () => transitions(box.log).some((r) => r.backend === 'second-cli'),
    'switch 뒤 두 번째 백엔드',
  );

  // 수동 전환은 전용 트리거를 만들지 않고 threshold 를 재사용한다 — 한도로 넘어가는 것과
  // 같은 경로다. 사유만 manual 로 남겨 인계 머리말과 cooldown 기록을 가른다.
  const triggers = transitions(box.log).map((r) => r.trigger);
  assert.ok(triggers.includes('threshold'), `전환 트리거가 안 났다: ${triggers.join(',')}`);

  const order = transitions(box.log).map((r) => r.backend);
  assert.ok(
    order.indexOf('second-cli') > order.indexOf('first-cli'),
    `두 번째 백엔드가 첫 번째보다 먼저다: ${order.join(',')}`,
  );
  assert.equal(await child.exited, 0, '전환한 작업이 끝났는데 exit 0 이 아니다');
});

test('running 이 아닐 때 switch 하면 거부하고 상태를 안 바꾼다', { timeout: 30000 }, async (t) => {
  const box = sandbox(t, [cliBackend('missing-cli', { cmd: 'sup-없는-실행파일' })]);
  const child = startCli(t, ['run', '작업'], box);

  await until(() => transitions(box.log).some((r) => r.to === 'failed'), 'failed 진입');
  const before = transitions(box.log).length;

  child.stdin.write('switch\n');
  await until(() => child.err.includes('넘길 수 없다'), 'switch 거부 안내');

  assert.ok(child.err.includes('멈춰 있다'), `어느 상태라서 못 하는지 안 보여준다: ${child.err}`);
  assert.equal(/\bfailed\b/.test(child.err), false, `상태 이름이 화면에 나왔다: ${child.err}`);
  assert.equal(transitions(box.log).length, before, '거부했는데 전이가 났다');

  child.stdin.write('quit\n');
  assert.equal(await child.exited, 1);
});

test('status 는 도는 중에도 한 줄 JSON 으로 답하고 상태를 안 바꾼다', { timeout: 30000 }, async (t) => {
  const box = sandbox(t, [
    cliBackend('mock-cli', {
      cmd: process.execPath,
      args: [MOCK, '--scenario', 'normal', '--exit-delay', '20000'],
    }),
  ]);
  const child = startCli(t, ['run', '작업'], box);

  await until(() => transitions(box.log).some((r) => r.to === 'running'), 'running 진입');
  const before = transitions(box.log).length;

  child.stdin.write('status\n');
  await until(() => child.out.includes('\n'), 'status 응답');

  // 도는 중의 status 는 로그를 읽는 `status` 하위명령과 모양이 다르다.
  // 이쪽은 supervisor 가 들고 있는 상태 그대로다.
  const line = child.out.trim().split('\n').at(-1);
  const s = JSON.parse(line);
  assert.equal(s.state, 'running', `조회인데 running 이 아니다: ${line}`);
  assert.equal(s.backend, 'mock-cli');
  assert.deepEqual(s.tried, ['mock-cli']);
  assert.equal(transitions(box.log).length, before, 'status 가 전이를 일으켰다');

  child.stdin.write('quit\n');
  await child.exited;
});

test('모르는 명령은 한 줄로 되묻고 빈 줄은 무시한다 — 둘 다 상태를 안 바꾼다', { timeout: 30000 }, async (t) => {
  const box = sandbox(t, [
    cliBackend('mock-cli', {
      cmd: process.execPath,
      args: [MOCK, '--scenario', 'normal', '--exit-delay', '20000'],
    }),
  ]);
  const child = startCli(t, ['run', '작업'], box);

  await until(() => transitions(box.log).some((r) => r.to === 'running'), 'running 진입');
  const before = transitions(box.log).length;

  child.stdin.write('\n');
  child.stdin.write('   \n');
  child.stdin.write('sitch\n'); // switch 오타
  await until(() => child.err.includes('모르는 명령'), '모르는 명령 안내');

  const complaints = child.err.split('\n').filter((l) => l.includes('모르는 명령'));
  assert.equal(complaints.length, 1, `빈 줄에도 되물었다: ${JSON.stringify(complaints)}`);
  assert.ok(complaints[0].includes('sitch'), `무엇이 틀렸는지 안 보여준다: ${complaints[0]}`);
  assert.equal(transitions(box.log).length, before, '모르는 명령이 전이를 일으켰다');

  child.stdin.write('quit\n');
  await child.exited;
});

test('failed 가 아닌 상태에서 quit 하면 exit 3 이다 — 끝낸 것도 실패한 것도 아니다', { timeout: 30000 }, async (t) => {
  const box = sandbox(t, [
    cliBackend('mock-cli', {
      cmd: process.execPath,
      args: [MOCK, '--scenario', 'normal', '--exit-delay', '20000'],
    }),
  ]);
  const child = startCli(t, ['run', '작업'], box);

  await until(() => transitions(box.log).some((r) => r.to === 'running'), 'running 진입');
  child.stdin.write('quit\n');

  // 도는 자식이 있어도 끝나야 한다. stdin 핸들이 이벤트 루프를 붙잡던 회귀가 있었다.
  assert.equal(await child.exited, 3, 'quit 했는데 안 끝났거나 사람이 멈춘 코드가 아니다');
  assert.notEqual(transitions(box.log).at(-1).to, 'failed');
});

// ---- stdin 이 닫히면 (09-27) ----
//
// 닫힌 stdin 은 "더 이상 명령을 못 받는다"이지 "그만둬라"가 아니다. 전에는 quit 과 똑같이
// 끝내서, stdin 없이 띄우면 아무 일도 안 하고 exit 0 이었다 — 한 일이 없는데 성공이다.

function startClosed(t, args, box) {
  const child = startCli(t, args, box);
  child.stdin.end();
  return child;
}

test('stdin 이 처음부터 닫혀 있어도 일은 끝까지 하고 exit 0 — 명령을 못 받는다고 한 줄 알린다', { timeout: 30000 }, async (t) => {
  const box = sandbox(t, HOT_THEN_NORMAL);
  const child = startClosed(t, ['run', '작업'], box);

  assert.equal(await child.exited, 0, child.err);
  const recs = readFileSync(box.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(recs.some((r) => r.kind === 'transition' && r.trigger === 'turn_done'), '전환까지 안 갔다');
  assert.ok(
    recs.some((r) => r.kind === 'activity' && r.backend === 'second-cli' && r.target === 'echo hello'),
    '이어받은 백엔드가 일을 안 했다',
  );
  assert.equal(transitions(box.log).at(-1).to, 'idle');
  assert.match(child.err, /^\d\d:\d\d:\d\d {2}이제 명령\(quit·switch\)을 받을 수 없다 — 일은 끝까지 한다$/m);
});

test('stdin 이 닫혔는데 failed 면 reset 해줄 사람이 없으니 exit 1', { timeout: 30000 }, async (t) => {
  const box = sandbox(t, [cliBackend('missing-cli', { cmd: 'sup-없는-실행파일' })]);
  const child = startClosed(t, ['run', '작업'], box);

  assert.equal(await child.exited, 1, child.err);
  assert.equal(transitions(box.log).at(-1).to, 'failed');
});

// 한도 창의 reset 시각을 못 읽게 필드를 없는 경로로 둔다. 그러면 cooldown_guess_sec 로 쉰다.
function hotAlone({ guessSec }) {
  const b = {
    ...cliBackend('only-cli', { cmd: process.execPath, args: [MOCK, '--scenario', 'threshold'] }),
    probe: {
      ...HOT_THEN_NORMAL[0].probe,
      fields: { ...HOT_THEN_NORMAL[0].probe.fields, short_reset: 'no.such', long_reset: 'no.such' },
    },
  };
  if (guessSec === null) delete b.cooldown_guess_sec;
  else b.cooldown_guess_sec = guessSec;
  return [b];
}

test('stdin 이 닫혀도 한도 대기는 계속 기다리고, 풀리면 이어 하지 않은 채 exit 4', { timeout: 30000 }, async (t) => {
  const box = sandbox(t, hotAlone({ guessSec: 3 }));
  const child = startCli(t, ['run', '작업'], box);

  await until(() => transitions(box.log).some((r) => r.to === 'cooldown'), '한도 대기 진입');
  child.stdin.end(); // 대기 중에 닫는다

  assert.equal(await child.exited, 4, child.err);
  const triggers = transitions(box.log).map((r) => r.trigger);
  assert.ok(triggers.includes('no_backend'), `한도 대기에 안 들어갔다: ${triggers.join(',')}`);
  assert.equal(triggers.at(-1), 'reset_time', '한도가 풀려서 끝난 게 아니다');
  assert.match(child.err, /^\d\d:\d\d:\d\d {2}이제 명령\(quit·switch\)을 받을 수 없다 — 한도가 풀릴 때까지 기다린다$/m);
});

test('한도 대기가 풀리면 stdin 이 열려 있어도 exit 4 — 작업 완료(0)로 끝내지 않는다', { timeout: 30000 }, async (t) => {
  const box = sandbox(t, hotAlone({ guessSec: 2 }));
  const child = startCli(t, ['run', '작업'], box);

  assert.equal(await child.exited, 4, child.err);
  assert.equal(transitions(box.log).at(-1).trigger, 'reset_time');
});

test('stdin 이 닫혔는데 깨울 시각을 모르는 한도 대기면 기다릴 게 없으니 exit 1', { timeout: 30000 }, async (t) => {
  const box = sandbox(t, hotAlone({ guessSec: null }));
  const child = startClosed(t, ['run', '작업'], box);

  assert.equal(await child.exited, 1, child.err);
  assert.equal(transitions(box.log).at(-1).to, 'cooldown');
});

// ---- --preset ----
//
// 프리셋 파일은 설정 파일의 형제로 찾는다. 샌드박스에 안 두면 프리셋이 없는
// 설치와 같은 조건이고, 그때 기존 동작이 그대로인지도 여기서 본다.

function writePresets(dir, body) {
  writeFileSync(join(dir, 'presets.json'), JSON.stringify(body), 'utf8');
}

const TWO_CLI = [
  { ...cliBackend('first-cli', { cmd: process.execPath, args: [MOCK, '--scenario', 'normal'] }), priority: 1 },
  { ...cliBackend('second-cli', { cmd: process.execPath, args: [MOCK, '--scenario', 'normal'] }), priority: 2 },
];

function presetFile(presets, dflt) {
  return { schema_version: '0.1', default: dflt, presets };
}

const REVERSED = presetFile(
  [
    { id: 'forward', name: '정순', chain: ['first-cli', 'second-cli'] },
    { id: 'reversed', name: '역순', chain: ['second-cli', 'first-cli'] },
  ],
  'reversed',
);

function spawns(log) {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l))
    .filter((r) => r.kind === 'action' && r.action === 'spawn_next');
}

test('--preset 없으면 presets.json 의 default 를 쓴다', { timeout: 30000 }, async (t) => {
  const box = sandbox(t, TWO_CLI);
  writePresets(box.dir, REVERSED);

  const child = startCli(t, ['run', '작업'], box);
  assert.equal(await child.exited, 0, child.err);

  // default 가 역순이라 priority 2 인 쪽이 먼저 떠야 한다.
  assert.equal(spawns(box.log)[0].backend, 'second-cli', child.err);
  assert.equal(spawns(box.log)[0].detail.preset, 'reversed');
  assert.ok(child.err.includes('second-cli → first-cli'), '어느 체인으로 도는지 안 알려준다');
});

test('--preset 으로 지정한 체인이 default 를 이긴다', { timeout: 30000 }, async (t) => {
  const box = sandbox(t, TWO_CLI);
  writePresets(box.dir, REVERSED);

  const child = startCli(t, ['run', '--preset', 'forward', '작업'], box);
  assert.equal(await child.exited, 0, child.err);

  assert.equal(spawns(box.log)[0].backend, 'first-cli', child.err);
  assert.equal(spawns(box.log)[0].detail.preset, 'forward');
});

test('presets.json 이 없으면 기존 동작 그대로 priority 순이다', { timeout: 30000 }, async (t) => {
  const box = sandbox(t, TWO_CLI);
  // presets.json 을 안 쓴다.

  const child = startCli(t, ['run', '작업'], box);
  assert.equal(await child.exited, 0, child.err);

  assert.equal(spawns(box.log)[0].backend, 'first-cli', child.err);
  assert.equal(spawns(box.log)[0].detail.preset, null);
  assert.equal(child.err.includes('프리셋'), false, '프리셋을 안 쓰는데 뭔가 찍혔다');
});

test('없는 프리셋을 지정하면 있는 목록과 함께 exit 2', (t) => {
  const box = sandbox(t, TWO_CLI);
  writePresets(box.dir, REVERSED);

  const r = cli(['run', '--preset', 'nope', '작업'], box.env);
  assert.equal(r.status, 2, r.stderr);
  assert.ok(r.stderr.includes('nope'), r.stderr);
  assert.ok(r.stderr.includes('forward'), '있는 목록을 안 보여준다');
  assert.doesNotMatch(r.stderr, /\n\s+at /, '스택이 찍혔다 — 원인 한 줄이면 된다');
});

test('프리셋 파일이 없는데 지정하면 exit 2 — 다른 순서로 조용히 돌지 않는다', (t) => {
  const box = sandbox(t, TWO_CLI);

  const r = cli(['run', '--preset', 'forward', '작업'], box.env);
  assert.equal(r.status, 2, r.stderr);
  assert.ok(r.stderr.includes('forward'), r.stderr);
});

test('체인이 설정에 없는 백엔드를 가리키면 exit 2', (t) => {
  const box = sandbox(t, TWO_CLI);
  writePresets(box.dir, presetFile([{ id: 'x', name: 'x', chain: ['no-such'] }], 'x'));

  const r = cli(['run', '작업'], box.env);
  assert.equal(r.status, 2, r.stderr);
  assert.ok(r.stderr.includes('no-such'), r.stderr);
});

test('--preset 에 값이 없으면 사용법과 함께 exit 2', (t) => {
  const box = sandbox(t, TWO_CLI);
  writePresets(box.dir, REVERSED);

  const r = cli(['run', '--preset'], box.env);
  assert.equal(r.status, 2, r.stderr);
  assert.ok(r.stderr.includes('--preset'), r.stderr);
  assert.ok(r.stderr.includes('index.mjs run'), '사용법이 안 붙었다');
});

// ---- 터미널은 사람 말, JSON 은 로그 파일에만 (09-26) ----
//
// 첫 실물 체험에서 터미널엔 로그 JSON 만 흘러 돌아가는지조차 안 보였다.

const HOT_THEN_NORMAL = [
  {
    ...cliBackend('first-cli', { cmd: process.execPath, args: [MOCK, '--scenario', 'threshold'] }),
    priority: 1,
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
  },
  {
    ...cliBackend('second-cli', { cmd: process.execPath, args: [MOCK, '--scenario', 'normal'] }),
    priority: 2,
    activity: {
      type: 'stream-event',
      rules: [
        { event: 'assistant', each: 'message.content', match: { type: 'tool_use', name: 'Bash' }, what: 'run', target: 'input.command' },
        { event: 'assistant', each: 'message.content', match: { type: 'text' }, what: 'say', target: 'text' },
      ],
    },
  },
];

test('터미널엔 사람이 읽는 줄만 — JSON 은 로그 파일에만 있고 끝에 요약이 붙는다', { timeout: 30000 }, async (t) => {
  const box = sandbox(t, HOT_THEN_NORMAL);
  const child = startCli(t, ['run', '작업'], box);
  assert.equal(await child.exited, 0, child.err);

  const lines = child.err.split('\n').filter((l) => l.trim() !== '');
  const json = lines.filter((l) => l.trimStart().startsWith('{'));
  assert.deepEqual(json, [], `터미널에 JSON 이 나왔다:\n${json.join('\n')}`);

  const text = child.err;
  assert.match(text, /^\d\d:\d\d:\d\d {2}first-cli 로 시작$/m);
  assert.match(text, /사용량 95% — 지금 일이 끝나면 second-cli 로 넘긴다/);
  assert.match(text, /second-cli 로 넘김 — 인계 문서: /);
  assert.match(text, /\d\d:\d\d:\d\d {2}second-cli {2}실행: echo hello/);
  assert.match(text, /second-cli {2}일을 끝냈다/);
  assert.match(text, /— 요약 —\n걸린 시간 {2}\d/);
  assert.match(text, /넘긴 횟수 {2}1번/);
  assert.match(text, /\nsecond-cli\n {2}실행 {2}echo hello \(1번\)\n/, '요약이 무엇을 실행했는지 안 말한다');
  for (const word of ['draining', 'switching', 'turn_done', 'next_ok', 'spawn_next', 'make_handoff']) {
    assert.equal(text.includes(word), false, `상태·action 이름 "${word}" 가 화면에 나왔다\n${text}`);
  }

  // 로그 파일은 그대로 JSON 이다
  const recs = readFileSync(box.log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.ok(recs.some((r) => r.kind === 'activity' && r.target === 'echo hello'), '로그에 활동이 없다');

  // 실제로 읽은 설정 파일과 기준이 로그와 화면 첫 줄에 있다
  const start = recs.find((r) => r.kind === 'transition');
  assert.equal(start.settings.config_file, box.env.SUPERVISOR_CONFIG);
  assert.deepEqual(start.settings.thresholds['first-cli'], { short: 0.9, long: 0.95 });
  assert.ok(text.includes(`설정 ${box.env.SUPERVISOR_CONFIG} — 넘기는 기준 first-cli 5시간 90% · 7일 95%`), text);
});

test('--raw 면 터미널에 로그 JSON 줄을 그대로 낸다 — 요약은 없다', { timeout: 30000 }, async (t) => {
  const box = sandbox(t, HOT_THEN_NORMAL);
  const child = startCli(t, ['run', '--raw', '작업'], box);
  assert.equal(await child.exited, 0, child.err);

  const json = child.err
    .split('\n')
    .filter((l) => l.startsWith('{'))
    .map((l) => JSON.parse(l));
  assert.ok(json.some((r) => r.kind === 'transition' && r.to === 'draining'), '전이 JSON 이 안 나왔다');
  assert.equal(child.err.includes('— 요약 —'), false);
  assert.equal(/\d\d:\d\d:\d\d {2}first-cli 로 시작/.test(child.err), false, 'raw 인데 사람 말이 섞였다');
});

test('후보가 하나도 없으면 아무것도 안 띄우고 exit 2 — 처리 안 된 예외로 죽지 않는다(N9)', (t) => {
  const backend = { ...cliBackend('mock-cli', { cmd: process.execPath, args: [MOCK, '--scenario', 'normal'] }), priority: null };
  const r = cli(['run', '작업'], sandbox(t, [backend]).env);
  assert.equal(r.status, 2, r.stderr);
  assert.match(r.stderr, /후보가 하나도 없다/);
  assert.doesNotMatch(r.stderr, /\n\s+at /, '스택이 찍혔다');
});
