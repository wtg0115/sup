// 9단계: api-runner.mjs — kind: "api" 경로.
//
// 실제 모델 서버를 전제로 하지 않는다. 테스트마다 로컬 mock HTTP 서버를 띄우고,
// 서버가 안 떠 있는 경우는 닫힌 포트로 재현한다 — 로컬 모델 서버를 안 켠 것과 같은 경로다.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { startApiBackend } from '../supervisor/api-runner.mjs';
import { createSupervisor } from '../supervisor/index.mjs';
import { validate, SCHEMA_VERSION } from '../supervisor/config.mjs';
import { createLogger } from '../supervisor/log.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MOCK = join('tools', 'mock-backend.mjs');

// ---- mock HTTP 서버 ----

const line = (obj) => JSON.stringify(obj) + '\n';

const REPLY = [
  { model: 'mock-model', message: { role: 'assistant', content: '이어서' }, done: false },
  { model: 'mock-model', message: { role: 'assistant', content: ' 진행한다.' }, done: false },
  { model: 'mock-model', message: { role: 'assistant', content: '' }, done: true },
];

function streamReply(lines = REPLY) {
  return (req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    for (const l of lines) res.write(typeof l === 'string' ? l + '\n' : line(l));
    res.end();
  };
}

async function mockApi(t, handler = streamReply()) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {
        // 그대로 둔다. 테스트가 body 가 null 인 걸 보고 잡는다
      }
      requests.push({ method: req.method, contentType: req.headers['content-type'], body });
      handler(req, res, body);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(
    () =>
      new Promise((r) => {
        server.closeAllConnections();
        server.close(() => r());
      }),
  );
  return { endpoint: `http://127.0.0.1:${server.address().port}/api/chat`, requests };
}

// 아무도 안 듣는 포트. 한 번 열었다 닫아서 얻는다.
async function closedEndpoint() {
  const server = http.createServer();
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  await new Promise((r) => server.close(r));
  return `http://127.0.0.1:${port}/api/chat`;
}

function apiBackend(id, priority, endpoint, overrides = {}) {
  return {
    id,
    kind: 'api',
    priority,
    endpoint,
    model: 'mock-model',
    handoff: { via: 'messages' },
    probe: null,
    cooldown_guess_sec: 60,
    ...overrides,
  };
}

function collect(run) {
  const seen = { events: [], garbage: [], exit: [], error: [] };
  run.on('event', (e) => seen.events.push(e));
  run.on('garbage', (l) => seen.garbage.push(l));
  run.on('exit', (x) => seen.exit.push(x));
  run.on('error', (e) => seen.error.push(e));
  return seen;
}

async function until(fn, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!fn()) {
    if (Date.now() > deadline) throw new Error('조건에 못 닿았다');
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ---- api-runner 단독 ----

test('요청은 model · messages · stream 세 키이고 프롬프트가 messages[0] 이 된다', async (t) => {
  const api = await mockApi(t);
  const run = startApiBackend(apiBackend('a', null, api.endpoint), '첫 작업 지시');
  collect(run);
  await run.exited;

  assert.equal(api.requests.length, 1);
  const { method, contentType, body } = api.requests[0];
  assert.equal(method, 'POST');
  assert.match(contentType, /application\/json/);
  assert.deepEqual(body, {
    model: 'mock-model',
    messages: [{ role: 'user', content: '첫 작업 지시' }],
    stream: true,
  });
});

test('본문 한 줄이 event 하나가 되고, 끝까지 읽으면 exit code 0 이 한 번 난다', async (t) => {
  const api = await mockApi(t);
  const run = startApiBackend(apiBackend('a', null, api.endpoint), 'x');
  const seen = collect(run);
  const res = await run.exited;

  assert.deepEqual(seen.events, REPLY);
  assert.deepEqual(seen.exit, [{ code: 0, signal: null, status: 200 }]);
  assert.deepEqual(seen.error, []);
  assert.equal(res.spawnFailed, false);
});

test('줄이 청크 경계에서 잘려도 한 줄로 읽는다 — 한글 바이트 중간이어도', async (t) => {
  const first = Buffer.from(line(REPLY[0]), 'utf8');
  const cut = first.indexOf(Buffer.from('이', 'utf8')) + 1; // 3바이트 문자의 한가운데

  const api = await mockApi(t, (req, res) => {
    res.writeHead(200);
    res.write(first.subarray(0, cut));
    setTimeout(() => {
      res.write(first.subarray(cut));
      res.end(line(REPLY[2]));
    }, 50);
  });

  const run = startApiBackend(apiBackend('a', null, api.endpoint), 'x');
  const seen = collect(run);
  await run.exited;

  assert.equal(seen.events.length, 2);
  assert.equal(seen.events[0].message.content, '이어서');
  assert.deepEqual(seen.garbage, []);
});

test('깨진 줄은 garbage 로 올리고 계속 읽는다', async (t) => {
  const api = await mockApi(t, streamReply(['{ 닫히지 않은 객체', '[1, 2]', 'null', REPLY[2]]));
  const run = startApiBackend(apiBackend('a', null, api.endpoint), 'x');
  const seen = collect(run);
  await run.exited;

  assert.equal(seen.garbage.length, 3);
  assert.equal(seen.events.length, 1);
  assert.equal(seen.exit[0].code, 0);
});

test('stdout: 본문 줄을 해석 전 그대로 올린다 — runner 와 같은 자리', async (t) => {
  const api = await mockApi(t, streamReply(['{ 닫히지 않은 객체', 'null', REPLY[2]]));
  const run = startApiBackend(apiBackend('a', null, api.endpoint), 'x');
  const raw = [];
  run.on('stdout', (l) => raw.push(l));
  collect(run);
  await run.exited;

  assert.deepEqual(raw.filter((l) => l !== ''), ['{ 닫히지 않은 객체', 'null', JSON.stringify(REPLY[2])]);
});

test('2xx 가 아니면 exit code 1 과 status 를 싣는다 — error 가 아니다', async (t) => {
  const api = await mockApi(t, (req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'model not found' }));
  });
  const run = startApiBackend(apiBackend('a', null, api.endpoint), 'x');
  const seen = collect(run);
  await run.exited;

  assert.deepEqual(seen.exit, [{ code: 1, signal: null, status: 404 }]);
  assert.deepEqual(seen.error, []);
  assert.deepEqual(seen.events, [], '거절 응답 본문을 이벤트로 올렸다');
});

test('서버가 안 떠 있으면 error 다 — spawn 실패와 같은 자리', async () => {
  const run = startApiBackend(apiBackend('a', null, await closedEndpoint()), 'x');
  const seen = collect(run);
  const res = await run.exited;

  assert.equal(seen.error.length, 1);
  assert.equal(seen.error[0].code, 'ECONNREFUSED');
  assert.deepEqual(seen.exit, []);
  assert.equal(res.spawnFailed, true);
});

test('stop() 은 매달린 요청을 끊고 exit 를 한 번만 낸다', async (t) => {
  let serverSawClose = false;
  const api = await mockApi(t, (req, res) => {
    res.writeHead(200);
    res.write(line(REPLY[0])); // 끝내지 않는다
    res.on('close', () => {
      serverSawClose = true;
    });
  });

  const run = startApiBackend(apiBackend('a', null, api.endpoint), 'x');
  const seen = collect(run);
  await new Promise((r) => run.once('event', r));

  assert.deepEqual(await run.stop(1000), { killed: true, forced: true });
  assert.deepEqual(seen.exit, [{ code: null, signal: 'abort', status: null }]);
  assert.deepEqual(seen.error, [], 'abort 를 실패로 올렸다');

  await until(() => serverSawClose);
  assert.deepEqual(await run.stop(1000), { killed: false, forced: false }, '두 번째 stop 이 뭔가를 했다');
  assert.equal(seen.exit.length, 1);
});

test('끝난 뒤 stop() 은 아무것도 안 한다', async (t) => {
  const api = await mockApi(t);
  const run = startApiBackend(apiBackend('a', null, api.endpoint), 'x');
  const seen = collect(run);
  await run.exited;

  assert.deepEqual(await run.stop(1000), { killed: false, forced: false });
  assert.equal(seen.exit.length, 1);
});

test('kind 가 api 가 아니면 던진다', () => {
  assert.throws(() => startApiBackend({ ...apiBackend('a', null, 'http://x'), kind: 'cli' }, 'x'), /api 백엔드가 아니다/);
  assert.throws(() => startApiBackend(null, 'x'), /api 백엔드가 아니다/);
});

test('handoff.via 가 messages 가 아니면 던진다', () => {
  for (const via of ['arg', 'stdin']) {
    assert.throws(
      () => startApiBackend(apiBackend('a', null, 'http://x', { handoff: { via } }), 'x'),
      /handoff\.via/,
    );
  }
});

test('prompt 가 문자열이 아니면 던진다', () => {
  assert.throws(() => startApiBackend(apiBackend('a', null, 'http://x'), null), /prompt/);
});

test('pid 와 sessionId 는 null 이다 — 프로세스도 세션도 없는 게 정상', async (t) => {
  const api = await mockApi(t);
  const run = startApiBackend(apiBackend('a', null, api.endpoint), 'x');
  collect(run);
  assert.equal(run.pid(), null);
  assert.equal(run.sessionId(), null);
  await run.exited;
  assert.equal(run.sessionId(), null);
});

// ---- index 결선 ----

function cliBackend(id, priority, scenario, overrides = {}) {
  const { exitDelayMs, ...rest } = overrides;
  const args = [MOCK, '--scenario', scenario];
  if (exitDelayMs) args.push('--exit-delay', String(exitDelayMs));
  return {
    id,
    kind: 'cli',
    priority,
    spawn: { cmd: process.execPath, args, cwd: REPO_ROOT },
    safety: { args: ['--mock-safety', 'test'] },
    handoff: { via: 'arg' },
    probe: null,
    cooldown_guess_sec: 60,
    ...rest,
  };
}

function cfgWith(backends) {
  const cfg = {
    schema_version: SCHEMA_VERSION,
    grace_ms: { win32: 3000, default: 1000 },
    first_event_timeout_ms: 15000,
    drain_timeout_ms: 120000,
    backends,
    watchdog: { max_consecutive_denials: 3 },
  };
  validate(cfg);
  return cfg;
}

function waitFor(sup, target, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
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

const seq = (logger) =>
  logger.records().filter((r) => r.kind === 'transition').map((r) => `${r.from}→${r.to}`);

test('api 백엔드 하나로 run 이 끝까지 돈다 — running → idle', async (t) => {
  const api = await mockApi(t);
  const logger = createLogger({});
  const sup = createSupervisor(cfgWith([apiBackend('chat', 1, api.endpoint)]), { logger });

  const idle = waitFor(sup, 'idle');
  sup.run('작업 지시');
  await idle;
  await sup.settle();

  assert.deepEqual(seq(logger), ['idle→running', 'running→idle']);
  assert.equal(api.requests[0].body.messages[0].content, '작업 지시');
  // probe 가 null 이라 사용률 기록이 없는 게 정상이다
  assert.equal(logger.records().filter((r) => r.kind === 'reading').length, 0);

  await sup.stop();
});

test('cli → api 전환: 인계 문서가 messages[0] 으로 들어간다', async (t) => {
  const api = await mockApi(t);
  const logger = createLogger({});
  const cfg = cfgWith([
    cliBackend('cli-a', 1, 'normal', { exitDelayMs: 1200 }),
    apiBackend('api-b', 2, api.endpoint),
  ]);
  const sup = createSupervisor(cfg, { logger });

  const running = waitFor(sup, 'running');
  sup.run('원래 작업 지시');
  await running;

  const idle = waitFor(sup, 'idle');
  assert.equal(sup.switch(), true);
  await idle;
  await sup.settle();

  assert.deepEqual(seq(logger), [
    'idle→running',
    'running→draining',
    'draining→switching',
    'switching→running',
    'running→idle',
  ]);

  assert.equal(api.requests.length, 1);
  const { messages } = api.requests[0].body;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].role, 'user');

  const doc = messages[0].content;
  assert.notEqual(doc, '원래 작업 지시', '인계 문서 대신 원래 프롬프트가 갔다');
  assert.ok(doc.includes('이전 세션이 중단되어'), '인계 머리말이 없다');
  assert.ok(doc.includes('직전 백엔드: cli-a / 이어받는 쪽: api-b'), doc.slice(0, 200));
  assert.ok(doc.includes('사용자가 직접 전환을 지시했다'));

  await sup.stop();
});

test('api 서버가 안 떠 있으면 evaluating 을 거쳐 다음 후보로 간다', async () => {
  const logger = createLogger({});
  const cfg = cfgWith([
    apiBackend('api-down', 1, await closedEndpoint()),
    cliBackend('cli-b', 2, 'normal'),
  ]);
  const sup = createSupervisor(cfg, { logger });

  const idle = waitFor(sup, 'idle');
  sup.run('작업');
  await idle;
  await sup.settle();

  const states = logger.records().filter((r) => r.kind === 'transition').map((r) => r.to);
  assert.deepEqual(states, ['running', 'evaluating', 'running', 'idle']);

  const failure = logger.records().find((r) => r.action === 'log_failure' && r.detail?.error);
  assert.equal(failure.backend, 'api-down');
  assert.equal(failure.detail.error, 'ECONNREFUSED');
  assert.equal(sup.status().backend, 'cli-b');

  await sup.stop();
});

test('후보가 api 하나뿐이고 서버가 거절하면 failed 로 끝난다', async (t) => {
  const api = await mockApi(t, (req, res) => {
    res.writeHead(500);
    res.end();
  });
  const logger = createLogger({});
  const sup = createSupervisor(cfgWith([apiBackend('chat', 1, api.endpoint)]), { logger });

  const failed = waitFor(sup, 'failed');
  sup.run('작업');
  await failed;
  await sup.settle();

  assert.deepEqual(seq(logger), ['idle→running', 'running→evaluating', 'evaluating→failed']);
  await sup.stop();
});

test('api 가 첫 줄을 제때 안 주면 요청을 끊고 실패로 본다', async (t) => {
  let serverSawClose = false;
  const api = await mockApi(t, (req, res) => {
    res.writeHead(200);
    res.flushHeaders(); // 헤더만 주고 본문은 안 준다
    res.on('close', () => {
      serverSawClose = true;
    });
  });

  const logger = createLogger({});
  const cfg = cfgWith([apiBackend('slow-api', 1, api.endpoint)]);
  cfg.first_event_timeout_ms = 300; // 검증 통과 뒤에 줄인다

  const sup = createSupervisor(cfg, { logger });
  const failed = waitFor(sup, 'failed');
  sup.run('작업');
  await failed;
  await sup.settle();

  const timeout = logger.records().find((r) => r.detail?.reason === 'first_event_timeout');
  assert.equal(timeout.backend, 'slow-api');
  await until(() => serverSawClose);

  await sup.stop();
});
