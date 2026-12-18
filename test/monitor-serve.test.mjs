// monitor-serve.test.mjs — 실시간 모니터 서버.
//
// 화면은 눈으로 봐야 알지만 그 밑의 셋은 눈으로 못 본다:
//   - 꼬리잡기가 덧붙은 줄만 넘기는가 (다시 읽거나 빠뜨리면 화면이 거짓말을 한다)
//   - 포트가 막혔을 때 다음 번호로 가는가
//   - /events 가 snapshot 을 먼저 주고 그 뒤 append 를 미는가
// 이 셋이 이 파일의 전부다.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import vm from 'node:vm';
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  DEFAULT_PORT,
  SNAPSHOT_MAX,
  createTail,
  listenWithFallback,
  liveModel,
  parseArgs,
  renderLiveHtml,
  snapshotRecords,
  sseFrame,
  startServer,
  streamNote,
} from '../tools/monitor-serve.mjs';

const THRESHOLD = { short: 0.9, long: 0.95, source: 'x' };

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'monserve-'));
}

function line(record) {
  return `${JSON.stringify(record)}\n`;
}

const TRANSITION = (to, from = 'idle', backend = null) => ({
  ts: '2026-09-20T02:00:00.000Z',
  kind: 'transition',
  from,
  to,
  trigger: 'spawn',
  backend,
  actions: [],
});

const READING = (short, long, backend = 'a') => ({
  ts: '2026-09-20T02:00:01.000Z',
  kind: 'reading',
  backend,
  short,
  long,
});

// ---- parseArgs --------------------------------------------------------------

test('인자가 없으면 기본 포트로 돈다', () => {
  assert.deepEqual(parseArgs([]), { port: DEFAULT_PORT, open: false });
});

test('--open 은 브라우저를 연다는 표시다', () => {
  assert.equal(parseArgs(['--open']).open, true);
});

test('--port 는 띄어쓰기와 등호 둘 다 받는다', () => {
  assert.equal(parseArgs(['--port', '9000']).port, 9000);
  assert.equal(parseArgs(['--port=9000']).port, 9000);
});

test('--port 에 값이 없으면 던진다', () => {
  assert.throws(() => parseArgs(['--port']), /포트 번호가 없다/);
  assert.throws(() => parseArgs(['--port', '--open']), /포트 번호가 없다/);
  assert.throws(() => parseArgs(['--port=']), /포트 번호가 없다/);
});

test('포트 범위를 벗어나면 던진다', () => {
  assert.throws(() => parseArgs(['--port=0']), /범위를 벗어났다/);
  assert.throws(() => parseArgs(['--port=70000']), /범위를 벗어났다/);
});

test('모르는 인자는 던진다 — 조용히 무시하면 오타가 기본값으로 돈다', () => {
  assert.throws(() => parseArgs(['--포트=9000']), /모르는 인자/);
  assert.throws(() => parseArgs(['--out', 'x']), /모르는 인자/);
});

// ---- sseFrame ---------------------------------------------------------------

test('SSE 프레임은 event 줄, data 줄, 빈 줄이다', () => {
  assert.equal(sseFrame('beat', { n: 1 }), 'event: beat\ndata: {"n":1}\n\n');
});

test('data 는 늘 한 줄이다 — 줄바꿈이 섞이면 프레임이 두 쪽 난다', () => {
  const frame = sseFrame('x', { s: 'a\nb' });
  const body = frame.slice(0, -2).split('\n');
  assert.equal(body.length, 2);
  assert.deepEqual(JSON.parse(body[1].slice('data: '.length)), { s: 'a\nb' });
});

// ---- liveModel --------------------------------------------------------------

test('기록이 없으면 idle 이고 도는 중이 아니다', () => {
  const m = liveModel([], THRESHOLD);
  assert.equal(m.state, 'idle');
  assert.equal(m.running, false);
  assert.equal(m.since, null);
  assert.equal(m.recordCount, 0);
});

test('마지막 전이가 지금 상태다', () => {
  const m = liveModel([TRANSITION('running'), TRANSITION('draining', 'running', 'a')], THRESHOLD);
  assert.equal(m.state, 'draining');
  assert.equal(m.backend, 'a');
  assert.equal(m.running, true);
});

test('idle 로 끝나면 그 run 은 끝난 것이다', () => {
  const m = liveModel([TRANSITION('running'), TRANSITION('idle', 'running', 'a')], THRESHOLD);
  assert.equal(m.running, false);
});

test('판정은 마지막 사용률에서 나온다', () => {
  const over = liveModel([READING(0.97, 0.3)], THRESHOLD);
  assert.equal(over.verdict.level, 'over');
  const safe = liveModel([READING(0.2, 0.1)], THRESHOLD);
  assert.equal(safe.verdict.level, 'ok');
});

test('전이에 백엔드가 없으면 마지막 사용률의 백엔드를 쓴다', () => {
  const m = liveModel([READING(0.1, 0.1, 'b'), TRANSITION('running')], THRESHOLD);
  assert.equal(m.backend, 'b');
});

// ---- 생존·출처를 모델에 싣는다 ----
//
// 화면이 "돌고 있다" 와 "판정 안전" 을 띄우려면 그 근거가 모델에 있어야 한다.
// running 은 상태 머신의 마지막 전이일 뿐 프로세스 생존이 아니다(A-1).

const HEARTBEAT = (ts, extra = {}) => ({
  ts,
  kind: 'heartbeat',
  pid: 99,
  state: 'running',
  backend: 'a',
  final: false,
  ...extra,
});

test('liveness 가 모델에 실린다 — running 과 별개다', () => {
  const m = liveModel([TRANSITION('running')], THRESHOLD, { now: Date.parse('2026-09-20T02:00:10.000Z') });
  assert.equal(m.running, true, '상태 머신은 running 이 맞다');
  assert.equal(m.liveness.level, 'unknown', 'heartbeat 없이 살아 있다고 했다');
});

test('최근 heartbeat 가 있으면 live 다', () => {
  const recs = [TRANSITION('running'), HEARTBEAT('2026-09-20T02:00:05.000Z')];
  const m = liveModel(recs, THRESHOLD, { now: Date.parse('2026-09-20T02:00:08.000Z') });
  assert.equal(m.liveness.level, 'live');
});

test('신호가 끊기면 stale 이다 — 화면이 경과 시간을 계속 올리면 안 된다', () => {
  const recs = [TRANSITION('running'), HEARTBEAT('2026-09-20T02:00:05.000Z')];
  const m = liveModel(recs, THRESHOLD, { now: Date.parse('2026-09-21T00:00:00.000Z') });
  assert.equal(m.liveness.level, 'stale');
});

test('final heartbeat 면 끝난 것이다', () => {
  const recs = [TRANSITION('running'), HEARTBEAT('2026-09-20T02:00:05.000Z', { final: true, reason: 'closed' })];
  const m = liveModel(recs, THRESHOLD, { now: Date.parse('2026-09-21T00:00:00.000Z') });
  assert.equal(m.liveness.level, 'stopped');
});

test('mock 백엔드면 판정을 내리지 않는다', () => {
  const recs = [
    TRANSITION('running'),
    { ts: '2026-09-20T02:00:00.500Z', kind: 'action', action: 'spawn_next', backend: 'a', detail: { mock: true } },
    READING(0.2, 0.1),
  ];
  const m = liveModel(recs, THRESHOLD);
  assert.equal(m.mock, true);
  assert.equal(m.verdict.level, 'mock', '모의 기록으로 안전 판정을 냈다');
});

test('실물 백엔드면 평소대로 판정한다', () => {
  const recs = [
    TRANSITION('running'),
    { ts: '2026-09-20T02:00:00.500Z', kind: 'action', action: 'spawn_next', backend: 'a', detail: {} },
    READING(0.2, 0.1),
  ];
  const m = liveModel(recs, THRESHOLD);
  assert.equal(m.mock, false);
  assert.equal(m.verdict.level, 'ok');
});

test('화면 코드가 run 번호를 직접 센다 — 서버는 원시 레코드만 민다', () => {
  const html = renderLiveHtml({ logFile: 'x.jsonl' });
  // append 는 새 줄만 온다. 매번 전체를 다시 접을 수 없으니 경계를 증분으로 센다.
  assert.ok(/state\.run \+= 1/.test(html), '클라이언트가 run 경계를 안 센다');
  assert.ok(/r\[i\]\.run !== run/.test(html), '곡선이 run 경계에서 안 끊긴다');
});

test('heartbeat 은 흐름에 쌓이지 않는다 — 10초마다 한 줄이면 볼 게 밀린다', () => {
  const html = renderLiveHtml({ logFile: 'x.jsonl' });
  assert.ok(/r\.kind === 'heartbeat'\) return;/.test(html), 'heartbeat 을 흐름에 넣고 있다');
});

test('화면 코드가 생존 신호를 직접 읽는다 — running 으로 경과를 올리지 않는다', () => {
  const html = renderLiveHtml({ logFile: 'x.jsonl' });
  // 서버가 밀어준 판정을 그대로 쓰면 서버까지 죽었을 때 그 값이 굳는다.
  assert.ok(html.includes('heartbeatAt'), '클라이언트가 신호의 나이를 스스로 안 센다');
  assert.ok(!/m\.running \? '경과 '/.test(html), 'running 으로 경과 시간을 올린다');
});

// ---- createTail -------------------------------------------------------------

function tailOn(file, opts = {}) {
  const got = [];
  const modes = [];
  const tail = createTail({
    file,
    onRecords: (recs) => got.push(...recs),
    onMode: (mode, why) => modes.push({ mode, why }),
    ...opts,
  });
  return { tail, got, modes };
}

test('이미 쌓여 있는 줄을 먼저 읽는다', () => {
  const dir = tempDir();
  const file = join(dir, 'supervisor.jsonl');
  writeFileSync(file, line(TRANSITION('running')) + line(READING(0.1, 0.2)));

  const { tail, got } = tailOn(file);
  try {
    tail.start();
    assert.equal(got.length, 2);
    assert.equal(got[1].kind, 'reading');
  } finally {
    tail.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('덧붙은 줄만 넘긴다 — 다시 읽으면 화면에 같은 줄이 두 번 뜬다', () => {
  const dir = tempDir();
  const file = join(dir, 'supervisor.jsonl');
  writeFileSync(file, line(TRANSITION('running')));

  const { tail, got } = tailOn(file);
  try {
    tail.start();
    assert.equal(got.length, 1);
    appendFileSync(file, line(READING(0.3, 0.4)));
    tail.pump();
    assert.equal(got.length, 2);
    tail.pump(); // 바뀐 게 없으면 아무것도 안 넘긴다
    assert.equal(got.length, 2);
  } finally {
    tail.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('줄이 덜 찬 상태에서는 넘기지 않는다', () => {
  const dir = tempDir();
  const file = join(dir, 'supervisor.jsonl');
  writeFileSync(file, '{"kind":"reading","short":0.1'); // 개행이 아직 없다

  const { tail, got } = tailOn(file);
  try {
    tail.start();
    assert.equal(got.length, 0);
    appendFileSync(file, ',"long":0.2,"ts":"t"}\n');
    tail.pump();
    assert.deepEqual(got, [{ kind: 'reading', short: 0.1, long: 0.2, ts: 't' }]);
  } finally {
    tail.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('파일이 잘리면 처음부터 다시 읽는다', () => {
  const dir = tempDir();
  const file = join(dir, 'supervisor.jsonl');
  writeFileSync(file, line(TRANSITION('running')) + line(TRANSITION('idle', 'running')));

  const { tail, got } = tailOn(file);
  try {
    tail.start();
    assert.equal(got.length, 2);
    writeFileSync(file, line(READING(0.5, 0.6))); // 더 짧아졌다
    tail.pump();
    assert.equal(got.length, 3);
    assert.equal(got[2].kind, 'reading');
  } finally {
    tail.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('깨진 줄은 건너뛴다 — 로그 한 줄 때문에 화면이 멈추지 않는다', () => {
  const dir = tempDir();
  const file = join(dir, 'supervisor.jsonl');
  writeFileSync(file, '{ 망가짐\n' + line(READING(0.1, 0.2)));

  const { tail, got } = tailOn(file);
  try {
    tail.start();
    assert.equal(got.length, 1);
  } finally {
    tail.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('로그 파일이 아직 없어도 죽지 않는다', () => {
  const dir = tempDir();
  const file = join(dir, 'supervisor.jsonl');

  const { tail, got } = tailOn(file);
  try {
    assert.doesNotThrow(() => tail.start());
    assert.equal(got.length, 0);
    writeFileSync(file, line(READING(0.1, 0.2)));
    tail.pump();
    assert.equal(got.length, 1);
  } finally {
    tail.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('watch 를 못 걸면 폴링으로 내려가고 그 사실을 알린다', () => {
  // 디렉터리가 없으면 watch 가 던진다. 그때 조용히 멈추면 화면이 영영 안 바뀐다
  const { tail, modes } = tailOn(join(tempDir(), '없는칸', 'supervisor.jsonl'));
  try {
    const mode = tail.start();
    assert.equal(mode, 'poll');
    assert.equal(modes[0].mode, 'poll');
    assert.match(modes[0].why, /watch/);
  } finally {
    tail.close();
  }
});

// ---- 포트 ---------------------------------------------------------------------

test('포트가 막혀 있으면 다음 번호로 간다', async () => {
  const blocker = http.createServer(() => {});
  const taken = await listenWithFallback(blocker, '127.0.0.1', 0);
  const next = http.createServer(() => {});
  try {
    const got = await listenWithFallback(next, '127.0.0.1', taken, 10);
    // taken + 1 로 못 박지 않는다. 스위트는 파일을 병렬로 돌려 다른 테스트의 소켓이
    // 그 번호를 잡을 수 있다(09-25 설치 점검에서 한 번 떨어졌다). 계약은 "막힌 번호를
    // 건너뛰고 시도 범위 안에서 뜬다"다. 시도 범위도 넓게 준다 — Windows 는 임시 포트를
    // 차례로 나눠 줘서 바로 뒤 두 번호가 다른 테스트 몫인 일이 있었다(09-28, 범위 3 에서 떨어짐).
    assert.notEqual(got, taken, '막힌 번호에 떴다고 한다');
    assert.ok(got > taken && got <= taken + 9, `시도 범위 밖이다: ${taken} → ${got}`);
  } finally {
    await new Promise((d) => next.close(() => d()));
    await new Promise((d) => blocker.close(() => d()));
  }
});

test('시도 범위가 전부 막히면 던진다 — 조용히 안 뜨면 빈 화면만 본다', async () => {
  const blocker = http.createServer(() => {});
  const taken = await listenWithFallback(blocker, '127.0.0.1', 0);
  const next = http.createServer(() => {});
  try {
    await assert.rejects(
      () => listenWithFallback(next, '127.0.0.1', taken, 1),
      /전부 쓰이고 있다/,
    );
  } finally {
    await new Promise((d) => blocker.close(() => d()));
  }
});

// ---- 화면 ---------------------------------------------------------------------

test('화면은 외부 파일을 참조하지 않는다', () => {
  const html = renderLiveHtml({ logFile: 'C:/x/logs/supervisor.jsonl' });
  assert.equal(/<script src=/.test(html), false);
  assert.equal(/<link /.test(html), false);
  assert.match(html, /supervisor\.jsonl/);
});

test('화면에 로그가 한 줄도 박혀 있지 않다 — 데이터는 전부 /events 에서 온다', () => {
  const html = renderLiveHtml({ logFile: 'x' });
  assert.match(html, /new EventSource\('\/events'\)/);
});

test('기본으로 켜지는 판은 생존 셋뿐이다', () => {
  const html = renderLiveHtml({ logFile: 'x' });
  const panels = JSON.parse(/var PANELS = (\[.*?\]\]);/s.exec(html)[1]);
  const on = panels.filter((p) => p[2]).map((p) => p[0]);
  assert.deepEqual(on, ['now', 'stream', 'beat']);
});

// ---- 서버 ---------------------------------------------------------------------

function get(port, path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path }, (res) => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', (d) => {
        body += d;
      });
      res.on('end', () => resolve({ code: res.statusCode, type: res.headers['content-type'], body }));
    });
    req.on('error', reject);
  });
}

function request(port, path, method) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method }, (res) => {
      res.resume();
      res.on('end', () => resolve({ code: res.statusCode }));
    });
    req.on('error', reject);
    req.end();
  });
}

/** /events 에 붙어 프레임을 모은다. wait 는 index 이후에 온 것만 본다. */
function connect(port) {
  return new Promise((resolve, reject) => {
    const frames = [];
    const waiters = [];

    const req = http.get({ host: '127.0.0.1', port, path: '/events' }, (res) => {
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk;
        let i = buf.indexOf('\n\n');
        while (i !== -1) {
          const raw = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const ev = /^event: (.+)$/m.exec(raw);
          const data = /^data: (.*)$/m.exec(raw);
          if (ev) {
            frames.push({ event: ev[1], data: data ? JSON.parse(data[1]) : null });
            for (const w of waiters.splice(0)) w();
          }
          i = buf.indexOf('\n\n');
        }
      });

      resolve({
        frames,
        wait(event, after = 0, ms = 5000) {
          const find = () => frames.slice(after).find((f) => f.event === event);
          const hit = find();
          if (hit) return Promise.resolve(hit);
          return new Promise((done, fail) => {
            const timer = setTimeout(() => fail(new Error(`${event} 프레임이 안 왔다`)), ms);
            const poke = () => {
              const f = find();
              if (!f) {
                waiters.push(poke);
                return;
              }
              clearTimeout(timer);
              done(f);
            };
            waiters.push(poke);
          });
        },
        close() {
          req.destroy();
        },
      });
    });
    req.on('error', reject);
  });
}

async function withServer(fn, opts = {}) {
  const dir = tempDir();
  const logFile = join(dir, 'supervisor.jsonl');
  writeFileSync(logFile, opts.seed ?? '');
  const live = await startServer({ logFile, port: 0, beatMs: 80, safetyMs: 60, pollMs: 40 });
  try {
    await fn({ live, logFile });
  } finally {
    await live.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('liveModel: 임계값은 로그의 시작 기록이 이긴다 — 없으면 받은 설정 값 (09-26)', () => {
  const start = { ...TRANSITION('running'), settings: { config_file: 'x.json', thresholds: { a: { short: 0.01, long: 0.02 } } } };
  const fromLog = liveModel([start, READING(0.03, 0.01, 'a')], THRESHOLD);
  assert.deepEqual([fromLog.threshold.short, fromLog.threshold.from], [0.01, 'log']);
  // 판정도 그 값으로 한다 — 3% 는 90% 기준으론 안전이지만 실제 기준 1% 로는 넘었다
  assert.equal(fromLog.verdict.level, 'over');

  const old = liveModel([TRANSITION('running')], THRESHOLD);
  assert.equal(old.threshold.short, THRESHOLD.short);
  assert.equal(old.threshold.from, 'config');
});

test('/events 의 snapshot 은 로그의 시작 기록이 말하는 임계값을 준다', async () => {
  const start = { ...TRANSITION('running'), settings: { config_file: 'x.json', thresholds: { a: { short: 0.01, long: 0.02 } } } };
  await withServer(
    async ({ live }) => {
      const c = await connect(live.port);
      try {
        const snap = await c.wait('snapshot');
        assert.equal(snap.data.threshold.short, 0.01, '설정 파일 값을 줬다');
        assert.equal(snap.data.model.threshold.from, 'log');
      } finally {
        c.close();
      }
    },
    { seed: line(start) },
  );
});

test('/ 는 HTML 을 준다', async () => {
  await withServer(async ({ live }) => {
    const res = await get(live.port, '/');
    assert.equal(res.code, 200);
    assert.match(res.type, /text\/html/);
    assert.match(res.body, /supervisor 실시간/);
  });
});

test('없는 경로는 404 다', async () => {
  await withServer(async ({ live }) => {
    assert.equal((await get(live.port, '/nope')).code, 404);
  });
});

test('GET 이 아니면 405 다 — 이 화면은 읽기 전용이다', async () => {
  await withServer(async ({ live }) => {
    assert.equal((await request(live.port, '/', 'POST')).code, 405);
  });
});

test('/events 는 snapshot 을 먼저 준다', async () => {
  await withServer(
    async ({ live }) => {
      const c = await connect(live.port);
      try {
        const snap = await c.wait('snapshot');
        assert.equal(snap.data.records.length, 2);
        assert.equal(snap.data.model.state, 'running');
        assert.equal(typeof snap.data.threshold.short, 'number');
        assert.ok(['watch', 'poll'].includes(snap.data.mode));
      } finally {
        c.close();
      }
    },
    { seed: line(TRANSITION('running')) + line(READING(0.4, 0.2)) },
  );
});

test('로그에 붙은 줄이 append 로 밀려 온다', async () => {
  await withServer(async ({ live, logFile }) => {
    const c = await connect(live.port);
    try {
      await c.wait('snapshot');
      const after = c.frames.length;
      appendFileSync(logFile, line(TRANSITION('running')));
      const frame = await c.wait('append', after);
      assert.equal(frame.data.records.length, 1);
      assert.equal(frame.data.records[0].to, 'running');
      assert.equal(frame.data.model.state, 'running');
    } finally {
      c.close();
    }
  });
});

test('아무 일이 없어도 심장박동은 온다 — 이게 생존 신호다', async () => {
  await withServer(async ({ live }) => {
    const c = await connect(live.port);
    try {
      await c.wait('beat');
      assert.ok(true);
    } finally {
      c.close();
    }
  });
});

test('로그가 비어 있어도 화면이 뜬다', async () => {
  await withServer(async ({ live }) => {
    const c = await connect(live.port);
    try {
      const snap = await c.wait('snapshot');
      assert.deepEqual(snap.data.records, []);
      assert.equal(snap.data.model.state, 'idle');
      assert.equal(snap.data.model.running, false);
    } finally {
      c.close();
    }
  });
});

test('붙은 쪽이 끊으면 목록에서 빠진다', async () => {
  await withServer(async ({ live }) => {
    const c = await connect(live.port);
    await c.wait('snapshot');
    assert.equal(live.clientCount(), 1);
    c.close();
    await new Promise((d) => setTimeout(d, 200));
    assert.equal(live.clientCount(), 0);
  });
});

// ---- 흐름의 개수와 줄 수가 같은 기준을 읽는다 ----
//
// 라벨은 "지금까지 69개" 인데 보이는 줄은 67개였다. 차이 둘이 heartbeat 다 —
// 라벨은 모델의 recordCount(전 kind)를 읽고 목록은 heartbeat 를 걸러냈다.
// A-2 와 같은 계열이다: 화면 두 곳이 서로 다른 기준을 읽으면 둘 다 그럴듯하다.

test('streamNote: 다 보이면 개수 하나만 말한다', () => {
  const note = streamNote(67, 67);
  assert.ok(note.includes('67'), note);
  assert.ok(!note.includes('최근'), '다 보이는데 잘렸다고 한다');
});

test('streamNote: 잘렸으면 잘렸다고 말한다', () => {
  const note = streamNote(500, 200);
  assert.ok(note.includes('500'), note);
  assert.ok(note.includes('200'), note);
});

test('흐름의 개수는 heartbeat 를 안 센다 — 목록이 안 세는 것과 같은 기준이다', () => {
  const html = renderLiveHtml({ logFile: 'x.jsonl' });
  assert.ok(!/stream-count'\)\.textContent = String\(m\.recordCount\)/.test(html),
    '라벨이 전 kind 를 세는 recordCount 를 그대로 쓴다');
  assert.ok(/streamNote\(/.test(html), '라벨과 목록이 한 함수를 안 쓴다');
});

// 브라우저는 streamNote 의 소스 문자열만 받는다(CLIENT 의 `${streamNote.toString()}`).
// 바깥 상수나 import 를 참조하면 서버 테스트는 통과하고 브라우저에서만 ReferenceError 가
// 난다. 빈 컨텍스트에서 소스만 다시 컴파일해 두 갈래를 다 불러 본다.
test('streamNote: 소스만 옮겨도 돈다 — 바깥 참조가 없다', () => {
  const isolated = vm.runInNewContext(`(${streamNote.toString()})`, Object.create(null));
  assert.equal(isolated(67, 67), streamNote(67, 67));
  assert.equal(isolated(500, 200), streamNote(500, 200));
  assert.equal(isolated(900, 200, true), streamNote(900, 200, true));
  assert.equal(isolated(90, 90, true), streamNote(90, 90, true));
});

// ---- snapshot 이 heartbeat 로 예산을 먹는다 ----
//
// snapshot 은 마지막 SNAPSHOT_MAX 줄만 싣는데 heartbeat 까지 셌다. heartbeat 는 10초마다
// 한 줄이라 약 2시간 47분이면 1,000줄이 전부 heartbeat 가 된다. 화면은 heartbeat 를
// 흐름에 안 넣고 생존은 model.heartbeatAt 으로 보므로, 그 줄들은 예산만 먹고 쓰이지 않는다.
// 그 사이 사건이 잘려 "지금까지 N개"가 작게 나왔다.

function heartbeatFlood(n) {
  const start = Date.parse('2026-09-20T02:00:10.000Z');
  return Array.from({ length: n }, (_, i) => HEARTBEAT(new Date(start + i * 10_000).toISOString()));
}

test('snapshotRecords: heartbeat 가 1,000줄 넘어도 사건은 하나도 안 잘린다', () => {
  const events = [TRANSITION('running'), READING(0.4, 0.2), READING(0.5, 0.3)];
  const beats = heartbeatFlood(SNAPSHOT_MAX + 200);
  const snap = snapshotRecords([...events, ...beats]);
  const kinds = snap.records.map((r) => r.kind);
  assert.equal(kinds.filter((k) => k !== 'heartbeat').length, events.length, '사건이 잘렸다');
  assert.equal(snap.truncated, false, '사건은 다 있는데 잘렸다고 한다');
});

test('snapshotRecords: heartbeat 는 최신 하나만 남긴다', () => {
  const beats = heartbeatFlood(50);
  const snap = snapshotRecords([TRANSITION('running'), ...beats]);
  const kept = snap.records.filter((r) => r.kind === 'heartbeat');
  assert.equal(kept.length, 1);
  assert.equal(kept[0].ts, beats.at(-1).ts);
});

test('snapshotRecords: 사건만으로 넘치면 오래된 것부터 자르고 잘렸다고 말한다', () => {
  const events = Array.from({ length: 30 }, (_, i) => READING(i / 100, 0));
  const snap = snapshotRecords([...events, ...heartbeatFlood(5)], 10);
  assert.equal(snap.truncated, true);
  assert.equal(snap.records.filter((r) => r.kind !== 'heartbeat').length, 9);
  assert.equal(snap.records.at(-1).kind, 'heartbeat', '최신 heartbeat 가 예산 밖으로 밀렸다');
  assert.equal(snap.records.at(-2).short, 0.29, '최신 사건이 아니라 옛것을 남겼다');
});

test('snapshot: 합성 로그 — heartbeat 1,200줄 앞의 사건이 화면까지 온다', async () => {
  const events = [TRANSITION('running'), READING(0.4, 0.2)];
  const seed = [...events, ...heartbeatFlood(1200), READING(0.5, 0.3)].map(line).join('');
  await withServer(
    async ({ live }) => {
      const c = await connect(live.port);
      try {
        const snap = await c.wait('snapshot');
        const recs = snap.data.records;
        assert.equal(recs.filter((r) => r.kind !== 'heartbeat').length, 3, '앞의 사건이 잘렸다');
        assert.equal(recs.filter((r) => r.kind === 'heartbeat').length, 1);
        assert.equal(snap.data.truncated, false);
        assert.equal(snap.data.model.heartbeatAt, recs.find((r) => r.kind === 'heartbeat').ts);
      } finally {
        c.close();
      }
    },
    { seed },
  );
});

// 잘렸을 때 숫자 옆에 기준을 적는다. heartbeat 를 뺀 것(걸러낸 것)은 문장에 안 넣는다 —
// 잘린 것과 한 문장에 섞으면 "무엇이 빠졌나"가 다시 흐려진다.
test('streamNote: 서버가 앞부분을 잘라 보냈으면 숫자가 처음부터 센 게 아니라고 적는다', () => {
  const note = streamNote(900, 200, true);
  assert.ok(note.includes('900') && note.includes('200'), note);
  assert.match(note, /잘/);
  assert.doesNotMatch(note, /지금까지/, '잘렸는데 처음부터 센 것처럼 말한다');
  assert.doesNotMatch(note, /heartbeat|걸러|심장/, '걸러낸 것을 같은 문장에 섞었다');
  assert.doesNotMatch(streamNote(67, 67), /잘/, '안 잘렸는데 잘렸다고 한다');
  assert.doesNotMatch(streamNote(67, 67, false), /잘/);
});

test('화면이 snapshot 의 truncated 를 streamNote 에 넘긴다', () => {
  const html = renderLiveHtml({ logFile: 'x.jsonl' });
  assert.match(html, /state\.truncated = !!d\.truncated/);
  assert.match(html, /streamNote\(state\.streamTotal, list\.children\.length, state\.truncated\)/);
});
