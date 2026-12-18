// 코드 경로가 kind 로만 갈리는지 본다.
//
// KB B8.4 규칙 5: 코드에 백엔드 id 로 분기하는 곳을 하나도 만들지 않는다.
// 9절 grep 테스트는 벤더 이름이 새는지를 본다. 이 파일은 그 이름을 몰라도 걸리는
// 형태 — id 를 문자열과 비교하거나 id 로 표를 찾는 코드 — 를 본다.
// api-runner 를 붙이면서 "이 id 면 fetch" 같은 분기가 생기면 여기서 걸려야 한다.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

import { STARTERS, starterFor, createSupervisor } from '../supervisor/index.mjs';
import { KINDS, load, validate, SCHEMA_VERSION } from '../supervisor/config.mjs';
import { createLogger } from '../supervisor/log.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const SUPERVISOR_DIR = join(REPO_ROOT, 'supervisor');
const CONFIG = join(REPO_ROOT, 'config', 'backends.json');
const MOCK = join('tools', 'mock-backend.mjs');

// ---- 정적 가드 ----

// 속성 접근 사슬 끝의 id. backend.id, state.backend?.id, id 전부.
const ID = String.raw`(?:[\w$]+\??\.)*id`;

const PATTERNS = [
  { name: 'id 를 문자열 리터럴과 비교', re: new RegExp(String.raw`\bid\b\s*[!=]==?\s*['"\`]`) },
  { name: '문자열 리터럴을 id 와 비교', re: new RegExp(String.raw`['"\`]\s*[!=]==?\s*${ID}\b`) },
  { name: 'id 로 switch', re: new RegExp(String.raw`switch\s*\(\s*${ID}\s*\)`) },
  { name: 'id 로 표 조회', re: new RegExp(String.raw`[\w$\]).]\s*\[\s*${ID}\s*\]`) },
  {
    name: 'id 문자열 검사',
    re: /\bid\s*\??\.\s*(?:startsWith|endsWith|includes|match|indexOf|localeCompare)\s*\(/,
  },
  {
    name: '리터럴 목록에 id 가 있나',
    re: new RegExp(String.raw`\[\s*['"\`][^\]]*\]\s*\.\s*includes\s*\(\s*${ID}\s*\)`),
  },
  { name: '정규식으로 id 검사', re: new RegExp(String.raw`\/[^/\n]+\/[a-z]*\s*\.\s*test\s*\(\s*${ID}\s*\)`) },
];

function hits(text, re) {
  const found = [];
  text.split(/\r?\n/).forEach((l, i) => {
    if (re.test(l)) found.push(`${i + 1}: ${l.trim()}`);
  });
  return found;
}

function matched(sample) {
  return PATTERNS.filter((p) => p.re.test(sample)).map((p) => p.name);
}

test('id 분기 패턴이 실제로 잡힌다 (테스트 자체의 자기 검증)', () => {
  const caught = [
    "run = candidate.id === 'local' ? startApiBackend(c, p) : spawnBackend(c, p);",
    "if ('x' !== b.id) {}",
    'switch (backend.id) {',
    'const start = STARTERS[backend.id];',
    "if (b.id.startsWith('x')) {}",
    "if (['a', 'b'].includes(b.id)) {}",
    'const { id } = b; if (id == "x") {}',
    'if (/^x/.test(state.backend?.id)) {}',
  ];
  for (const s of caught) assert.notDeepEqual(matched(s), [], `못 잡았다: ${s}`);
});

test('정당한 id 사용은 안 잡는다 (자기 검증)', () => {
  const fine = [
    '.filter((b) => !exclude.includes(b.id))',
    'if (!state.banned.includes(backend.id)) state.banned.push(backend.id);',
    'state.tried = outgoing ? [outgoing.id] : [];',
    'backend: candidate.id,',
    'return STARTERS[kind];',
    'const dupId = ids.find((id, i) => ids.indexOf(id) !== i);',
    "if (b.kind === 'api') {}",
  ];
  for (const s of fine) assert.deepEqual(matched(s), [], `잘못 잡았다: ${s}`);
});

const sources = readdirSync(SUPERVISOR_DIR).filter((f) => f.endsWith('.mjs')).sort();

test('검사할 소스에 두 runner 가 다 있다', () => {
  assert.ok(sources.includes('runner.mjs'));
  assert.ok(sources.includes('api-runner.mjs'));
  assert.ok(sources.includes('index.mjs'));
});

for (const file of sources) {
  test(`id 분기 없음: supervisor/${file}`, () => {
    const text = readFileSync(join(SUPERVISOR_DIR, file), 'utf8');
    for (const { name, re } of PATTERNS) {
      const found = hits(text, re);
      assert.deepEqual(found, [], `supervisor/${file} 에 ${name} 이 있다. kind 로 갈라라.\n${found.join('\n')}`);
    }
  });
}

test('index 는 runner 를 직접 부르지 않는다 — starterFor 표를 거친다', () => {
  const text = readFileSync(join(SUPERVISOR_DIR, 'index.mjs'), 'utf8');
  assert.deepEqual(hits(text, /\b(?:spawnBackend|startApiBackend)\s*\(/), []);
  assert.ok(hits(text, /\bstarterFor\s*\(/).length >= 2, 'starterFor 를 안 쓴다');
});

// ---- runner 표 ----

test('runner 표의 kind 가 설정 스키마의 kind 와 같다', () => {
  assert.deepEqual(Object.keys(STARTERS).sort(), [...KINDS].sort());
});

test('모르는 kind 는 던진다 — 조용히 건너뛰지 않는다', () => {
  assert.throws(() => starterFor({ id: 'x', kind: 'grpc' }), /kind/);
  assert.throws(() => starterFor({ id: 'x' }), /kind/);
  assert.throws(() => starterFor({ id: 'x', kind: 'toString' }), /kind/, '프로토타입 키를 runner 로 봤다');
});

// 기본 설정에는 cli 둘만 있다. api 는 예시 파일(config/examples/local-api.json)에서 붙인다 —
// 확장성 증명은 이 고정값이 맡는다(KB B8.7, 09-28).
function configWithExample() {
  const cfg = load(CONFIG, { PROJECT_ROOT: REPO_ROOT });
  const example = JSON.parse(readFileSync(join(REPO_ROOT, 'config', 'examples', 'local-api.json'), 'utf8')).backend;
  return validate({ ...cfg, backends: [...cfg.backends, { ...example, model: 'mock-model' }] });
}

test('기본 설정 + 예시 로컬 백엔드 셋이 kind 대로 runner 를 받는다', () => {
  const cfg = configWithExample();

  // 셋의 모양: cli+probe / cli+probe없음 / api
  const shapes = cfg.backends.map((b) => `${b.kind}${b.probe ? '+probe' : ''}`).sort();
  assert.deepEqual(shapes, ['api', 'cli', 'cli+probe']);

  for (const b of cfg.backends) assert.equal(starterFor(b), STARTERS[b.kind]);
});

test('id 를 서로 바꿔 끼워도 고르는 runner 가 안 바뀐다', () => {
  const cfg = configWithExample();
  const ids = cfg.backends.map((b) => b.id);

  for (let shift = 1; shift < ids.length; shift += 1) {
    cfg.backends.forEach((b, i) => {
      const renamed = { ...b, id: ids[(i + shift) % ids.length] };
      assert.equal(starterFor(renamed), starterFor(b), `${b.id} → ${renamed.id} 로 이름만 바꿨는데 경로가 달라졌다`);
    });
  }
});

// ---- 셋이 설정만으로 한 run 안에서 이어진다 ----

const PROBE = {
  type: 'stream-event',
  event: 'rate_limit_event',
  fields: {
    short: 'rate_limit_info.unifiedWindows.five_hour.utilization',
    long: 'rate_limit_info.unifiedWindows.seven_day.utilization',
    short_reset: 'rate_limit_info.unifiedWindows.five_hour.resetsAt',
    long_reset: 'rate_limit_info.unifiedWindows.seven_day.resetsAt',
  },
  threshold: { short: 0.9, long: 0.95 },
};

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
    ...rest,
  };
}

// 인자와 stdin 으로 넘어간 것을 둘 다 잡는다.
function spySpawn(calls) {
  return (cmd, args, opts) => {
    const child = spawn(cmd, args, opts);
    const rec = { cmd, args, stdin: '' };
    calls.push(rec);
    const write = child.stdin.write.bind(child.stdin);
    child.stdin.write = (chunk, ...rest) => {
      rec.stdin += String(chunk);
      return write(chunk, ...rest);
    };
    return child;
  };
}

async function mockApi(t) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      raw += c;
    });
    req.on('end', () => {
      requests.push(JSON.parse(raw));
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.write(JSON.stringify({ message: { role: 'assistant', content: '이어받았다.' }, done: false }) + '\n');
      res.end(JSON.stringify({ done: true }) + '\n');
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

function waitUntil(sup, pred, timeoutMs = 20000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      const s = sup.status();
      reject(new Error(`조건에 못 닿았다. 지금 ${s.state} / ${s.backend}`));
    }, timeoutMs);
    sup.onTransition((tr) => {
      if (pred(tr)) {
        clearTimeout(timer);
        resolve();
      }
    });
  });
}

test('백엔드 셋(cli+probe / cli+probe없음 / api)이 설정만으로 한 run 안에서 이어진다', async (t) => {
  const api = await mockApi(t);
  const calls = [];
  const logger = createLogger({});

  const cfg = {
    schema_version: SCHEMA_VERSION,
    grace_ms: { win32: 3000, default: 1000 },
    first_event_timeout_ms: 15000,
    drain_timeout_ms: 120000,
    watchdog: { max_consecutive_denials: 3 },
    backends: [
      // 선제 전환: 사용률 0.95 를 보고 스스로 넘긴다
      cliBackend('probe-cli', 1, 'threshold', { handoff: { via: 'arg' }, probe: PROBE }),
      // 사후 감지: probe 가 없다. 인계는 stdin 으로 받는다
      cliBackend('plain-cli', 2, 'normal', {
        exitDelayMs: 1500,
        handoff: { via: 'stdin' },
        probe: null,
        cooldown_guess_sec: 60,
      }),
      // 요청마다 새로: 프로세스가 없다. 인계는 messages 로 받는다
      {
        id: 'chat-api',
        kind: 'api',
        priority: 3,
        endpoint: api.endpoint,
        model: 'mock-model',
        handoff: { via: 'messages' },
        probe: null,
        cooldown_guess_sec: 60,
      },
    ],
  };
  validate(cfg);

  const sup = createSupervisor(cfg, { logger, spawnImpl: spySpawn(calls) });

  const plainRunning = waitUntil(sup, (tr) => tr.to === 'running' && sup.status().backend === 'plain-cli');
  sup.run('원래 작업 지시');
  await plainRunning;

  // probe 가 없는 백엔드는 스스로 안 넘긴다. 수동으로 넘긴다.
  const idle = waitFor(sup, 'idle');
  assert.equal(sup.switch(), true);
  await idle;
  await sup.settle();

  const transitions = logger.records().filter((r) => r.kind === 'transition');
  assert.deepEqual(
    transitions.map((r) => r.trigger),
    ['spawn', 'threshold', 'turn_done', 'next_ok', 'threshold', 'turn_done', 'next_ok', 'exit_ok'],
  );
  assert.equal(transitions.at(-1).backend, 'chat-api');

  // cli 둘은 spawn 으로, api 는 요청으로 갔다.
  assert.equal(calls.length, 2);
  assert.equal(calls[0].args.at(-1), '원래 작업 지시', 'via arg 인데 인자로 안 갔다');
  assert.equal(calls[0].stdin, '');
  assert.equal(calls[1].args.includes('원래 작업 지시'), false);
  assert.ok(calls[1].stdin.includes('직전 백엔드: probe-cli / 이어받는 쪽: plain-cli'), calls[1].stdin.slice(0, 200));
  assert.ok(calls[1].stdin.includes('사용량 한도에 근접했다 (short 0.95)'));

  assert.equal(api.requests.length, 1);
  const doc = api.requests[0].messages[0].content;
  assert.ok(doc.includes('직전 백엔드: plain-cli / 이어받는 쪽: chat-api'), doc.slice(0, 200));
  assert.ok(doc.includes('사용자가 직접 전환을 지시했다'));

  // 물러난 백엔드 처리도 설정(probe 유무)만으로 갈린다.
  const byId = Object.fromEntries(sup.backends().map((b) => [b.id, b]));
  assert.equal(byId['probe-cli'].cooldownSource, 'exact');
  assert.equal(byId['plain-cli'].cooldownSource, 'guess');
  assert.equal(byId['chat-api'].cooldownSource, null);

  // 사용률은 probe 가 있는 쪽에서만 나온다.
  const readings = logger.records().filter((r) => r.kind === 'reading');
  assert.ok(readings.length > 0);
  assert.deepEqual([...new Set(readings.map((r) => r.backend))], ['probe-cli']);

  await sup.stop();
});

function waitFor(sup, target, timeoutMs = 20000) {
  return waitUntil(sup, ({ to }) => to === target, timeoutMs);
}
