// monitor-serve.mjs — supervisor 로그를 실시간으로 밀어 보내는 로컬 서버.
//
// 얼렸다(09-27, KB B19.4). 기능을 더하지 않는다 — 고치는 건 버그와 로그 형식이 바뀐 데 맞추는 것뿐이다.
//
// monitor.mjs 는 스냅샷이다. 정적 HTML 로는 "지금 살아 있다"를 증명하지 못한다 —
// 42% 가 떠 있어도 방금 값인지 세 시간 전 값인지 화면만 봐서는 모른다.
// 계측기로는 그래도 되지만 생존 신호로는 안 된다.
//
// 그래서 목적이 다르다. 셋만 보이면 된다:
//   ① 지금 뭘 하는 중인가   — 상태, 백엔드, 경과 시간이 계속 오른다
//   ② 이벤트가 흘러 들어온다 — 새 줄이 위에서 들어오고 잠깐 강조된다
//   ③ 심장박동              — "마지막 갱신 N초 전". 끊기면 즉시 눈에 띈다
// 나머지(곡선·전환·프리셋)는 기본으로 꺼 둔다. 평소엔 생존만 보면 된다.
//
// supervisor 가 도는 동안만 띄우는 물건이다. 상주 데몬이 아니다.
// 127.0.0.1 에만 붙는다 — 로그에 프롬프트 본문은 없지만 백엔드 이름과 사용률은 있다.
//
// 의존성 0 을 지킨다. http 도 SSE 도 내장이다. WebSocket 을 안 쓰는 이유는
// 단방향이면 충분하고, EventSource 가 끊기면 알아서 다시 붙기 때문이다 —
// 재연결을 직접 짜면 그 코드가 조용히 죽었을 때 화면은 멀쩡해 보인다.

import { createServer } from 'node:http';
import { closeSync, openSync, readSync, statSync, watch } from 'node:fs';
import { basename, dirname } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import process from 'node:process';

import { openInBrowser } from '../supervisor/platform.mjs';
import { isMain } from '../supervisor/is-main.mjs';
import {
  HEARTBEAT_STALE_MS,
  STYLE,
  buildModel,
  collect,
  livenessOf,
  logPath,
  parseLog,
  pickThreshold,
  verdictOf,
} from './monitor.mjs';

export const DEFAULT_PORT = 7391;
export const PORT_TRIES = 10;
export const SNAPSHOT_MAX = 1000;
export const STREAM_MAX = 200; // 화면에 남기는 줄 수

const HOST = '127.0.0.1';
const BEAT_MS = 5000; // 심장박동. 화면의 "N초 전"이 이걸로 되감긴다
const POLL_MS = 1000; // 폴백 폴링 간격
const SAFETY_MS = 3000; // watch 가 조용히 놓쳤는지 대조하는 간격

// ---- 순수 함수 ---------------------------------------------------------------

export function parseArgs(argv) {
  let port = DEFAULT_PORT;
  let open = false;

  const toPort = (raw, arg) => {
    if (!/^\d+$/.test(String(raw ?? ''))) {
      throw new Error(`monitor-serve: ${arg} 에 포트 번호가 없다`);
    }
    const n = Number(raw);
    if (n < 1 || n > 65535) throw new Error(`monitor-serve: 포트 범위를 벗어났다: ${n}`);
    return n;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--open') {
      open = true;
      continue;
    }
    if (arg === '--port') {
      port = toPort(argv[i + 1], '--port');
      i += 1;
      continue;
    }
    if (arg.startsWith('--port=')) {
      port = toPort(arg.slice('--port='.length), '--port');
      continue;
    }
    throw new Error(`monitor-serve: 모르는 인자 ${arg}`);
  }

  return { port, open };
}

/**
 * 화면이 "지금"을 그리는 데 필요한 것만 접는다. 순수 함수.
 *
 * 집계는 monitor.mjs 의 collect 를 그대로 쓴다. 여기서 다시 짜면
 * 스냅샷과 실시간이 같은 로그를 놓고 다른 말을 하게 된다.
 */
export function liveModel(records, configThreshold, { now = Date.now() } = {}) {
  const c = collect(records);
  const last = c.lastTransition;
  // 임계값은 로그의 시작 기록이 이긴다. 설정 파일 값은 그게 없을 때만(09-26)
  const threshold = pickThreshold(c, configThreshold);
  return {
    threshold,
    state: last ? last.to : 'idle',
    since: last ? last.ts : null,
    backend: c.currentBackend ?? c.lastAnyReading?.backend ?? null,
    // running 은 상태 머신의 마지막 전이일 뿐이다. 프로세스 생존은 liveness 가 답한다 —
    // 둘을 섞으면 끝난 run 의 경과 시간이 영원히 올라간다.
    running: c.running,
    liveness: livenessOf(c.lastHeartbeat, now),
    // 화면은 신호의 나이를 스스로 센다. 서버가 밀어줄 때만 갱신하면
    // 서버까지 같이 죽었을 때 마지막으로 밀어준 "살아 있다"가 그대로 굳는다.
    heartbeatAt: c.lastHeartbeat?.ts ?? null,
    heartbeatFinal: c.lastHeartbeat?.final === true,
    mock: c.currentMock,
    mockBackends: c.mockBackends,
    preset: c.preset,
    chain: c.chain,
    switches: c.switches,
    readingRuns: c.runs,
    lastReading: c.lastReading,
    verdict: verdictOf(c.lastReading, threshold, { mock: c.currentMock }),
    recordCount: records.length,
  };
}

/**
 * 흐름 패널의 설명 줄. 순수 함수.
 *
 * 라벨은 "지금까지 69개" 인데 목록은 67줄이었다 — 라벨이 모델의 `recordCount`(전 kind)를
 * 읽고 목록은 heartbeat 를 걸러냈다. 화면 두 곳이 서로 다른 기준을 읽으면 둘 다
 * 그럴듯해서 어느 쪽이 틀렸는지 안 보인다(B17.2 와 같은 계열).
 *
 * 그래서 세는 자리를 하나로 모은다. 이 함수를 서버도 쓰고 브라우저도 쓴다 —
 * 아래 CLIENT 가 이 함수의 소스를 그대로 넣는다.
 *
 * snapshot 이 앞부분을 잘라 왔으면(`truncated`) total 은 처음부터 센 수가 아니다.
 * 그때는 "지금까지"라고 하지 않고 기준을 숫자 옆에 적는다. heartbeat 를 뺀 것은
 * 여기 적지 않는다 — 걸러낸 것과 잘린 것을 한 문장에 섞으면 무엇이 빠졌는지 다시 흐려진다.
 *
 * 바깥 상수를 참조하지 말 것. 브라우저는 이 소스 문자열만 받는다.
 *
 * @param {number} total  흘러 들어온 줄 수 (heartbeat 제외)
 * @param {number} shown  지금 목록에 남아 있는 줄 수
 * @param {boolean} [truncated]  snapshot 이 오래된 사건을 잘라 보냈는가
 */
export function streamNote(total, shown, truncated) {
  const count = shown >= total ? total + '개' : total + '개 중 최근 ' + shown + '개';
  if (truncated) return '새 줄이 위로 들어온다. 받은 것 ' + count + '. 로그 앞부분은 잘려서 안 받았다.';
  return '새 줄이 위로 들어온다. 지금까지 ' + count + '.';
}

/**
 * snapshot 에 실을 줄. 순수 함수.
 *
 * heartbeat 는 최신 하나만 남긴다. 10초마다 한 줄이라 그대로 두면 약 2시간 47분 뒤
 * SNAPSHOT_MAX 가 전부 heartbeat 로 찬다. 화면은 heartbeat 를 흐름에 안 넣고 생존도
 * `model.heartbeatAt`(전체 로그로 계산)으로 보므로, 그 줄들은 예산만 먹고 사건을 밀어냈다 —
 * "지금까지 N개"가 작게 나온 원인이다.
 *
 * 그래도 사건만으로 넘치면 오래된 것부터 자른다. 그때 `truncated` 는 **사건이** 잘렸는지다.
 */
export function snapshotRecords(records, max = SNAPSHOT_MAX) {
  const lastBeat = records.findLastIndex((r) => r.kind === 'heartbeat');
  const slim = records.filter((r, i) => r.kind !== 'heartbeat' || i === lastBeat);
  const kept = slim.slice(-max);
  const events = (list) => list.filter((r) => r.kind !== 'heartbeat').length;
  return { records: kept, truncated: events(kept) < events(slim) };
}

/** SSE 한 프레임. 순수 함수. JSON 은 줄바꿈을 안 내므로 data 는 한 줄이다. */
export function sseFrame(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

// ---- 로그 꼬리잡기 -----------------------------------------------------------

/**
 * 파일 끝에 붙는 줄만 읽어 넘긴다.
 *
 * fs.watch 가 플랫폼마다 다르게 논다. 파일을 직접 걸면 재생성에 끊기므로
 * 디렉터리를 걸고, watch 를 못 걸면 폴링으로 내린다.
 *
 * 더 나쁜 경우는 watch 가 걸리기는 했는데 이벤트가 안 오는 것이다 — 화면은
 * 멀쩡한데 아무것도 안 들어온다. 그래서 watch 모드에서도 주기적으로 크기를
 * 대조하고, 놓친 게 잡히면 그때 폴링으로 내리고 그 사실을 알린다.
 *
 * @param {object} o {file, onRecords, onMode, pollMs, safetyMs}
 */
export function createTail({ file, onRecords, onMode, pollMs = POLL_MS, safetyMs = SAFETY_MS }) {
  let offset = 0;
  let mode = 'watch';
  let decoder = new StringDecoder('utf8');
  let carry = '';
  let watcher = null;
  let timer = null;
  let busy = false;
  let closed = false;

  function setMode(next, why) {
    if (mode === next) return;
    mode = next;
    if (onMode) onMode(mode, why ?? null);
  }

  function sizeOf() {
    try {
      return statSync(file).size;
    } catch {
      return null; // 아직 없는 것도 정상값이다. 만들어지면 watch 가 알려준다
    }
  }

  function pump() {
    if (busy || closed) return;
    busy = true;
    try {
      const size = sizeOf();
      if (size === null) return;
      if (size < offset) {
        // 잘렸거나 새로 만들어졌다. 처음부터 다시 읽는다
        offset = 0;
        carry = '';
        decoder = new StringDecoder('utf8');
      }
      if (size === offset) return;

      let fd;
      try {
        fd = openSync(file, 'r');
      } catch {
        return;
      }
      let text = '';
      try {
        const buf = Buffer.allocUnsafe(size - offset);
        const n = readSync(fd, buf, 0, buf.length, offset);
        offset += n;
        // 멀티바이트가 읽기 경계에서 잘릴 수 있다. decoder 가 그 조각을 들고 있는다
        text = decoder.write(buf.subarray(0, n));
      } finally {
        closeSync(fd);
      }

      carry += text;
      const nl = carry.lastIndexOf('\n');
      if (nl === -1) return; // 아직 한 줄도 안 찼다. 다음 번에 마저 읽는다
      const whole = carry.slice(0, nl);
      carry = carry.slice(nl + 1);
      const recs = parseLog(whole);
      if (recs.length > 0) onRecords(recs);
    } finally {
      busy = false;
    }
  }

  function startPolling(why) {
    setMode('poll', why);
    if (timer) clearInterval(timer);
    timer = setInterval(pump, pollMs);
    timer.unref?.();
  }

  function start() {
    pump(); // 이미 쌓여 있는 것부터 읽는다

    try {
      watcher = watch(dirname(file), { persistent: true }, (_event, name) => {
        if (name && basename(file) !== String(name)) return;
        pump();
      });
      watcher.on('error', () => {
        watcher = null;
        startPolling('watch 가 오류를 냈다');
      });
      timer = setInterval(() => {
        const size = sizeOf();
        if (size !== null && size > offset) {
          startPolling('watch 가 변경을 놓쳤다');
          pump();
        }
      }, safetyMs);
      timer.unref?.();
    } catch (e) {
      startPolling(`watch 를 못 걸었다 — ${e.message}`);
    }

    return mode;
  }

  function close() {
    closed = true;
    if (watcher) {
      try {
        watcher.close();
      } catch {
        // 이미 닫혔으면 그만이다
      }
      watcher = null;
    }
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    start,
    close,
    pump,
    get mode() {
      return mode;
    },
    get offset() {
      return offset;
    },
  };
}

// ---- 서버 --------------------------------------------------------------------

/**
 * 포트가 막혀 있으면 다음 번호로. 끝까지 막히면 던진다 —
 * 조용히 안 뜨면 브라우저에서 빈 화면만 보게 된다.
 */
export function listenWithFallback(server, host, startPort, tries = PORT_TRIES) {
  return new Promise((resolve, reject) => {
    let attempt = 0;

    const tryOnce = () => {
      const port = startPort + attempt;
      const onError = (e) => {
        if (e.code === 'EADDRINUSE' && attempt < tries - 1) {
          attempt += 1;
          setImmediate(tryOnce);
          return;
        }
        if (e.code === 'EADDRINUSE') {
          reject(
            new Error(
              `monitor-serve: ${startPort}..${startPort + tries - 1} 가 전부 쓰이고 있다. ` +
                '--port 로 다른 번호를 주거나 쓰고 있는 쪽을 끊어라',
            ),
          );
          return;
        }
        reject(new Error(`monitor-serve: ${host}:${port} 에 못 붙었다 — ${e.message}`));
      };

      server.once('error', onError);
      server.listen(port, host, () => {
        server.removeListener('error', onError);
        // 0 을 주면 커널이 고른다. 요청한 번호가 아니라 실제로 붙은 번호를 돌려준다
        resolve(server.address().port);
      });
    };

    tryOnce();
  });
}

function send(res, code, type, body) {
  res.writeHead(code, {
    'Content-Type': type,
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

/**
 * 서버를 띄운다.
 *
 * @param {object} opts {logFile, port, host, tries, beatMs}
 * @returns {Promise<object>}
 */
export async function startServer(opts = {}) {
  const logFile = opts.logFile ?? logPath();
  const host = opts.host ?? HOST;
  const beatMs = opts.beatMs ?? BEAT_MS;

  // 프리셋은 설정에서 온다. 시작할 때 한 번만 읽는다.
  // 임계값은 로그의 시작 기록이 말한다(liveModel). 설정 파일 값은 그게 없는 구버전 로그용이다 —
  // 09-26 체험에서 설정 파일의 90% 를 그렸는데 실제 판단은 1% 였다.
  const base = buildModel({ logFile });
  const threshold = base.configThreshold;

  const records = [];
  const clients = new Set();
  let mode = 'watch';
  let modeNote = null;

  const page = renderLiveHtml({ logFile });

  function broadcast(event, data) {
    const frame = sseFrame(event, data);
    for (const res of clients) {
      try {
        res.write(frame);
      } catch {
        clients.delete(res);
      }
    }
  }

  function snapshot() {
    const { records: kept, truncated } = snapshotRecords(records);
    const model = liveModel(records, threshold);
    return {
      ts: new Date().toISOString(),
      mode,
      modeNote,
      logFile,
      threshold: model.threshold,
      presets: base.presets,
      presetsError: base.presetsError,
      streamMax: STREAM_MAX,
      records: kept,
      truncated,
      model,
    };
  }

  const tail = createTail({
    file: logFile,
    // 테스트가 간격을 줄여 잡는다. 안 주면 상수값으로 돈다
    pollMs: opts.pollMs,
    safetyMs: opts.safetyMs,
    onRecords(recs) {
      records.push(...recs);
      broadcast('append', {
        ts: new Date().toISOString(),
        records: recs,
        model: liveModel(records, threshold),
      });
    },
    onMode(next, why) {
      mode = next;
      modeNote = why;
      broadcast('mode', { mode, note: modeNote });
    },
  });
  mode = tail.start();

  const server = createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];

    if (req.method !== 'GET') {
      send(res, 405, 'text/plain; charset=utf-8', 'GET 만 받는다\n');
      return;
    }
    if (path === '/') {
      send(res, 200, 'text/html; charset=utf-8', page);
      return;
    }
    if (path === '/events') {
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
      });
      res.write('retry: 2000\n\n');
      res.write(sseFrame('snapshot', snapshot()));
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return;
    }
    send(res, 404, 'text/plain; charset=utf-8', `없는 경로다: ${path}\n`);
  });

  const beat = setInterval(() => {
    broadcast('beat', { ts: new Date().toISOString(), clients: clients.size });
  }, beatMs);
  beat.unref?.();

  let port;
  try {
    port = await listenWithFallback(
      server,
      host,
      opts.port ?? DEFAULT_PORT,
      opts.tries ?? PORT_TRIES,
    );
  } catch (e) {
    clearInterval(beat);
    tail.close();
    throw e;
  }

  async function close() {
    clearInterval(beat);
    tail.close();
    for (const res of clients) {
      try {
        res.end();
      } catch {
        // 이미 끊긴 쪽은 그만이다
      }
    }
    clients.clear();
    server.closeAllConnections?.();
    await new Promise((done) => server.close(() => done()));
  }

  return {
    port,
    url: `http://${host}:${port}/`,
    logFile,
    get mode() {
      return mode;
    },
    clientCount: () => clients.size,
    close,
    server,
  };
}

// ---- 화면 --------------------------------------------------------------------

const LIVE_STYLE = `
    /* ---- 심장박동 ---- */

    .beat {
      display: flex;
      align-items: center;
      gap: 10px;
      padding: 10px 14px;
      margin-bottom: 20px;
      border: 1px solid var(--rule);
      border-radius: 4px;
      background: var(--panel);
      font-size: 13px;
      font-family: var(--mono);
    }
    .dot {
      width: 9px;
      height: 9px;
      border-radius: 50%;
      background: var(--muted);
      flex: none;
    }
    .live-ok .dot { background: var(--long); animation: pulse 2s ease-in-out infinite; }
    .live-stale .dot { background: var(--est); }
    .live-lost .dot { background: var(--thr); animation: blink 0.8s steps(2) infinite; }
    .live-stale .beat { border-color: var(--est); }
    .live-lost .beat { border-color: var(--thr); color: var(--thr); }
    /* 끊기면 화면 전체가 달라져야 한다. 점 하나만 바뀌면 못 알아챈다 */
    .live-lost main { opacity: 0.55; }
    body.live-lost { background: var(--danger); }
    .beat-src { margin-left: auto; color: var(--muted); font-size: 11px; }

    @keyframes pulse { 0%, 100% { opacity: 1; } 50% { opacity: 0.25; } }
    @keyframes blink { 0% { opacity: 1; } 100% { opacity: 0.2; } }

    /* ---- 고르기 ---- */

    .toggles {
      display: flex;
      flex-wrap: wrap;
      gap: 6px 16px;
      margin-bottom: 20px;
      font-size: 12px;
      color: var(--muted);
    }
    .toggles label { display: inline-flex; align-items: center; gap: 5px; cursor: pointer; }

    /* ---- 흐름 ---- */

    .stream {
      list-style: none;
      margin: 0;
      padding: 0;
      max-height: 420px;
      overflow-y: auto;
    }
    .stream li {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px 12px;
      padding: 5px 6px;
      font-size: 13px;
      border-bottom: 1px solid var(--grid);
      border-radius: 3px;
      background: transparent;
      transition: background-color 1.2s ease-out;
    }
    /* 새로 들어온 줄만 잠깐 밝았다 가라앉는다 */
    .stream li.fresh { background: var(--danger); transition: none; }

    .elapsed { font-variant-numeric: tabular-nums; }
    .tip { animation: pulse 2s ease-in-out infinite; }
`;

const PANELS = [
  ['now', '① 지금', true],
  ['stream', '② 흐름', true],
  ['beat', '③ 심장박동', true],
  ['chart', '④ 사용률 곡선', false],
  ['switch', '⑤ 전환', false],
  ['preset', '⑥ 프리셋', false],
];

function escHtml(v) {
  return String(v).replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}

// 브라우저에서 도는 쪽. 템플릿 리터럴을 안 쓰는 이유는 이 문자열 자체가
// 템플릿 리터럴이라서다 — 백틱 하나가 섞이면 파일 절반이 문자열이 된다.
const CLIENT = `
(function () {
  'use strict';

  var PANELS = ${JSON.stringify(PANELS)};
  var PANEL_KEY = 'supervisor.monitor.panels';
  var STALE_MS = 12000; // 심장박동이 5초다. 두 번 넘게 조용하면 이상한 것이다
  var FRESH_MS = 600;

  var STATE_LABEL = {
    idle: '대기 중', running: '돌고 있다', draining: '마무리 중',
    switching: '전환 중', cooldown: '한도 대기', evaluating: '판단 중', failed: '멈춤'
  };
  var HB_STALE_MS = ${JSON.stringify(HEARTBEAT_STALE_MS)};
  // 서버와 같은 함수다. 세는 자리가 둘이 되면 두 숫자가 갈린다.
  var streamNote = ${streamNote.toString()};
  var LIVE_LABEL = {
    live: '살아 있다', stale: '응답 없음', stopped: '끝났다', unknown: '생존 신호 없음'
  };
  var TRIG_CLASS = { threshold: 'thr', denial_limit: 'watch', exit_fail: 'crash' };
  var REASON_CLASS = { threshold: 'thr', watchdog: 'watch', crash: 'crash' };
  var KIND_LABEL = { transition: '전이', reading: '사용률', action: 'action' };

  var state = {
    threshold: { short: 0.9, long: 0.95 },
    presets: null, presetsError: null,
    readings: [], run: 0, streamTotal: 0, truncated: false, model: null,
    mode: null, modeNote: null,
    streamMax: 200, lastSeen: 0, link: 'connecting'
  };

  function $(id) { return document.getElementById(id); }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = String(text);
    return n;
  }

  function pct(v, d) {
    if (typeof v !== 'number') return '—';
    return (v * 100).toFixed(d === undefined ? 1 : d) + '%';
  }

  function clock(ts) {
    var d = new Date(ts);
    if (isNaN(d.getTime())) return String(ts);
    return d.toTimeString().slice(0, 8);
  }

  function dur(ms) {
    var s = Math.max(0, Math.floor(ms / 1000));
    if (s < 60) return s + '초';
    var m = Math.floor(s / 60);
    if (m < 60) return m + '분 ' + (s % 60) + '초';
    return Math.floor(m / 60) + '시간 ' + (m % 60) + '분';
  }

  // ---- 고르기 ----

  function loadPanels() {
    var on = {};
    PANELS.forEach(function (p) { on[p[0]] = p[2]; });
    try {
      var raw = localStorage.getItem(PANEL_KEY);
      if (raw) {
        var saved = JSON.parse(raw);
        PANELS.forEach(function (p) {
          if (typeof saved[p[0]] === 'boolean') on[p[0]] = saved[p[0]];
        });
      }
    } catch (e) { /* 저장이 막혀 있으면 기본값으로 간다 */ }
    return on;
  }

  var panels = loadPanels();

  function applyPanels() {
    PANELS.forEach(function (p) {
      var node = $('p-' + p[0]);
      if (node) node.hidden = !panels[p[0]];
      var box = document.querySelector('[data-panel="' + p[0] + '"]');
      if (box) box.checked = !!panels[p[0]];
    });
    try { localStorage.setItem(PANEL_KEY, JSON.stringify(panels)); } catch (e) {}
  }

  $('toggles').addEventListener('change', function (ev) {
    var key = ev.target.getAttribute('data-panel');
    if (!key) return;
    panels[key] = !!ev.target.checked;
    applyPanels();
  });

  // ---- ① 지금 ----

  // 생존 판정은 화면이 직접 한다. 서버가 밀어준 값을 그대로 쓰면 서버까지
  // 같이 죽었을 때 마지막 "살아 있다" 가 굳는다 — 그게 A-1 의 모양이다.
  function liveNow() {
    var m = state.model;
    if (!m || !m.heartbeatAt) return { level: 'unknown', ageMs: null };
    var age = Date.now() - Date.parse(m.heartbeatAt);
    if (m.heartbeatFinal) return { level: 'stopped', ageMs: age };
    if (!(age <= HB_STALE_MS)) return { level: 'stale', ageMs: age };
    return { level: 'live', ageMs: age };
  }

  function metric(label, value, limit) {
    var wrap = el('span', 'metric');
    wrap.appendChild(el('span', 'metric-label', label));
    var cls = 'metric-value';
    if (typeof value === 'number') {
      if (value >= limit) cls += ' over';
      else if (value >= limit - 0.1) cls += ' warn';
    }
    wrap.appendChild(el('span', cls, pct(value)));
    wrap.appendChild(el('span', 'metric-of', '/ ' + pct(limit, 0)));
    return wrap;
  }

  function renderNow() {
    var m = state.model;
    if (!m) return;

    $('p-now').className = 'head verdict-' + (m.verdict ? m.verdict.level : 'none');

    // 크게 찍는 한 줄은 상태 머신이 아니라 생존이다. 상태는 아래 줄로 내린다 —
    // 마지막 전이가 running 이라고 프로세스가 사는 건 아니다.
    var lv = liveNow();
    $('now-state').textContent = lv.level === 'live'
      ? (STATE_LABEL[m.state] || m.state)
      : LIVE_LABEL[lv.level];

    var where = m.state + ' · ' + (m.backend || '백엔드 없음') +
      (m.preset ? ' · ' + m.preset : '') +
      ' · 판정 ' + (m.verdict ? m.verdict.label : '—');
    if (m.mock) where += ' · 모의 백엔드';
    $('now-where').textContent = where;

    var box = $('now-metrics');
    box.textContent = '';
    if (!m.lastReading) {
      box.appendChild(el('span', 'muted', '사용률 기록 없음'));
    } else {
      box.appendChild(metric('5시간', m.lastReading.short, state.threshold.short));
      box.appendChild(metric('7일', m.lastReading.long, state.threshold.long));
    }

    updatePresetNote();
  }

  // 경과 시간은 서버가 밀어줄 때만 바뀌면 안 된다. 계속 올라야 살아 있어 보인다.
  //
  // 단, 무엇의 경과인지가 중요하다. 예전엔 running 이면 무조건 "경과" 를 올렸고,
  // 그래서 끝난 run 이 22시간째 도는 것처럼 보였다. 생존 신호가 기준이다.
  function tickNow() {
    var sub = $('now-sub');
    var m = state.model;
    if (!m || !m.since) { sub.textContent = '아직 기록이 없다'; return; }

    var lv = liveNow();
    sub.className = 'headroom elapsed';

    if (lv.level === 'live') {
      sub.textContent = '경과 ' + dur(Date.now() - Date.parse(m.since));
      return;
    }
    if (lv.level === 'stopped') {
      sub.textContent = '끝난 지 ' + dur(Date.now() - Date.parse(m.since));
      return;
    }
    if (lv.level === 'stale') {
      sub.textContent = '마지막 신호 ' + dur(lv.ageMs) + ' 전 — 도는지 알 수 없다';
      return;
    }
    sub.textContent = '생존 신호 없음 — 도는지 알 수 없다';
  }

  // ---- ② 흐름 ----

  function describe(r) {
    if (r.kind === 'transition') {
      return { text: r.from + ' → ' + r.to, chip: r.trigger, cls: TRIG_CLASS[r.trigger] || 'plain' };
    }
    if (r.kind === 'reading') {
      return { text: '5시간 ' + pct(r.short) + ' · 7일 ' + pct(r.long), chip: '사용률', cls: 'plain' };
    }
    return { text: r.action, chip: KIND_LABEL[r.kind] || r.kind, cls: 'plain' };
  }

  // run 번호는 화면이 직접 센다. 서버는 원시 레코드를 그대로 밀고,
  // append 는 새 줄만 온다 — 매번 전체를 다시 접을 수가 없다.
  // 경계 규칙은 monitor.mjs 의 collect 와 같아야 한다: idle → running.
  function pushRecords(recs, fresh) {
    var list = $('stream');
    recs.forEach(function (r) {
      if (r.kind === 'transition' && r.from === 'idle' && r.to === 'running' &&
          state.readings.length > 0) {
        state.run += 1;
      }
      // heartbeat 는 사건이 아니라 상태다. 흐름에 넣으면 10초마다 한 줄씩
      // 쌓여 정작 봐야 할 줄을 밀어낸다. 생존은 ① 과 ③ 이 말한다.
      if (r.kind === 'heartbeat') return;
      state.streamTotal += 1;

      var d = describe(r);
      var li = el('li', fresh ? 'fresh' : null);
      li.appendChild(el('span', 't', clock(r.ts)));
      li.appendChild(el('span', 'chip chip-' + d.cls, d.chip));
      li.appendChild(el('span', null, d.text));
      // 백엔드 이름 옆에 출처를 붙인다. 이름만 보고는 실물인지 모의인지 모른다.
      var mocks = (state.model && state.model.mockBackends) || [];
      var isMock = r.backend && mocks.indexOf(r.backend) !== -1;
      li.appendChild(el('span', 'muted', (r.backend || '—') + (isMock ? ' (모의)' : '')));
      list.insertBefore(li, list.firstChild);
      if (fresh) setTimeout(function () { li.classList.remove('fresh'); }, FRESH_MS);
      if (r.kind === 'reading') {
        state.readings.push({ ts: r.ts, backend: r.backend, short: r.short, long: r.long, run: state.run });
      }
    });
    while (list.children.length > state.streamMax) list.removeChild(list.lastChild);
    $('stream-empty').hidden = list.children.length > 0;
    $('stream-note').textContent = streamNote(state.streamTotal, list.children.length, state.truncated);
  }

  // ---- ③ 심장박동 ----

  function setLink(kind) {
    state.link = kind;
    document.body.className = 'live-' + kind;
  }

  function seen() {
    state.lastSeen = Date.now();
    if (state.link !== 'ok') setLink('ok');
  }

  function tickBeat() {
    var t = $('beat-text');
    if (state.lastSeen === 0) { t.textContent = '연결 중…'; return; }
    var age = Date.now() - state.lastSeen;
    if (state.link !== 'lost') setLink(age > STALE_MS ? 'stale' : 'ok');
    var word = state.link === 'lost' ? '연결 끊김 — 다시 붙는 중'
      : state.link === 'stale' ? '신호가 끊겼다'
      : '살아 있다';
    t.textContent = word + ' · 마지막 갱신 ' + dur(age) + ' 전';
  }

  function renderMode() {
    $('beat-mode').textContent = state.mode === 'poll'
      ? '폴링 폴백' + (state.modeNote ? ' — ' + state.modeNote : '')
      : 'fs.watch';
  }

  // ---- ④ 곡선 ----

  function drawChart() {
    var host = $('chart');
    var note = $('chart-note');
    var r = state.readings;
    var n = r.length;

    if (n === 0) {
      host.textContent = '';
      host.appendChild(el('p', 'empty', '아직 reading 이 없다.'));
      note.textContent = 'supervisor 가 한 번 돌면 곡선이 자란다.';
      return;
    }

    var W = 900, H = 260, L = 46, R = 14, T = 14, B = 26;
    function x(i) { return n === 1 ? L + (W - L - R) / 2 : L + (i * (W - L - R)) / (n - 1); }
    // y 축은 0..1 로 고정한다. 자동 축척이면 임계선이 갱신마다 움직여서
    // 곡선이 오르는 건지 축이 내리는 건지 구분이 안 된다.
    function y(v) { return T + (1 - v) * (H - T - B); }

    var svg = '<svg class="chart" viewBox="0 0 ' + W + ' ' + H + '" role="img">';
    svg += '<rect class="danger" x="' + L + '" y="' + y(1).toFixed(1) + '" width="' +
      (W - L - R) + '" height="' + (y(state.threshold.short) - y(1)).toFixed(1) + '"/>';

    [0, 0.25, 0.5, 0.75, 1].forEach(function (v) {
      var yy = y(v).toFixed(1);
      svg += '<line class="grid" x1="' + L + '" y1="' + yy + '" x2="' + (W - R) + '" y2="' + yy + '"/>';
      svg += '<text class="axis" x="' + (L - 8) + '" y="' + (y(v) + 4).toFixed(1) +
        '" text-anchor="end">' + (v * 100) + '%</text>';
    });

    function thr(v, label) {
      var yy = y(v).toFixed(1);
      return '<line class="thr" x1="' + L + '" y1="' + yy + '" x2="' + (W - R) + '" y2="' + yy + '"/>' +
        '<text class="thr-label" x="' + (W - R) + '" y="' + (y(v) - 5).toFixed(1) +
        '" text-anchor="end">' + label + '</text>';
    }
    svg += thr(state.threshold.short, '5시간 ' + pct(state.threshold.short, 0));
    svg += thr(state.threshold.long, '7일 ' + pct(state.threshold.long, 0));

    // run 이 바뀌면 붓을 뗀다. 안 떼면 12시간 떨어진 두 run 이 한 곡선으로
    // 이어져 없던 추세가 보인다 — 실제로 그렇게 보였다.
    function path(key, cls) {
      var d = '', pen = false, run = null;
      for (var i = 0; i < n; i += 1) {
        var v = r[i][key];
        if (typeof v !== 'number') { pen = false; continue; }
        if (r[i].run !== run) { pen = false; run = r[i].run; }
        d += (pen ? 'L' : 'M') + x(i).toFixed(1) + ' ' + y(v).toFixed(1) + ' ';
        pen = true;
      }
      return d === '' ? '' : '<path class="' + cls + '" d="' + d.trim() + '"/>';
    }
    svg += path('short', 'line-short') + path('long', 'line-long');

    // 마지막 점만 뛴다. 곡선이 자라고 있다는 표시다.
    function tip(key, cls) {
      for (var i = n - 1; i >= 0; i -= 1) {
        var v = r[i][key];
        if (typeof v === 'number') {
          return '<circle class="' + cls + ' tip" cx="' + x(i).toFixed(1) +
            '" cy="' + y(v).toFixed(1) + '" r="4"/>';
        }
      }
      return '';
    }
    svg += tip('short', 'line-short-dot') + tip('long', 'line-long-dot');
    svg += '</svg>';

    host.innerHTML = svg; // 숫자와 고정 문자열만 들어간다

    // x 축은 시각이 아니라 순서다. 그래서 "언제부터 언제까지" 만 적으면
    // 그 사이가 균등하게 흐른 것처럼 읽힌다. run 수를 같이 적는다.
    var runs = 1;
    for (var k = 1; k < n; k += 1) if (r[k].run !== r[k - 1].run) runs += 1;
    note.textContent = 'reading ' + n + '개 · run ' + runs + '개 · ' +
      clock(r[0].ts) + ' ~ ' + clock(r[n - 1].ts) +
      (runs > 1 ? ' · x 축은 시각이 아니라 순서다. run 마다 끊어 그린다' : '');
  }

  // ---- ⑤ 전환 ----

  function drawSwitches() {
    var body = $('switches');
    body.textContent = '';
    var sw = (state.model && state.model.switches) || [];
    $('switch-empty').hidden = sw.length > 0;

    sw.forEach(function (s) {
      var tr = el('tr');
      tr.appendChild(el('td', 't', clock(s.ts)));
      tr.appendChild(el('td', 'hop', s.from + ' → ' + s.to));

      var reason = s.reason || '알 수 없음';
      var td = el('td');
      td.appendChild(el('span', 'chip chip-' + (REASON_CLASS[reason] || 'plain'), reason));
      tr.appendChild(td);

      var mark = el('td');
      if (s.cooldownSource === 'guess') mark.appendChild(el('span', 'est', '추정'));
      else if (s.cooldownSource === 'exact') mark.appendChild(el('span', 'exact', '실측'));
      else mark.appendChild(el('span', 'muted', 'cooldown 없음'));
      tr.appendChild(mark);

      body.appendChild(tr);
    });
  }

  // ---- ⑥ 프리셋 ----

  function updatePresetNote() {
    var note = $('preset-note');
    if (state.presetsError) {
      note.textContent = '프리셋 파일을 못 읽었다 — ' + state.presetsError;
      return;
    }
    if (!state.presets) {
      note.textContent = 'config/presets.json 이 없다. 지금은 priority 순으로 돈다.';
      return;
    }
    var m = state.model;
    note.textContent = (m && m.preset)
      ? '마지막 run 은 ' + m.preset + ' 로 돌았다' +
        (m.chain ? ' (' + m.chain.join(' → ') + ')' : '') +
        '. 실행은 사람이 터미널에서 한다.'
      : '프리셋 없이 priority 순으로 돌았다. 실행은 사람이 터미널에서 한다.';
  }

  function copy(cmd) {
    function shout() {
      var note = $('copied');
      note.textContent = '복사했다 — ' + cmd;
      note.hidden = false;
    }
    function legacy() {
      var ta = document.createElement('textarea');
      ta.value = cmd;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand('copy'); } catch (e) { /* 그래도 명령은 화면에 남는다 */ }
      ta.remove();
      shout();
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(cmd).then(shout, legacy);
    } else {
      legacy();
    }
  }

  function drawPresets() {
    var host = $('presets');
    host.textContent = '';
    if (!state.presets) return;

    state.presets.presets.forEach(function (p) {
      var cmd = 'node supervisor/index.mjs run --preset ' + p.id + ' "작업 내용"';
      var card = el('button', 'card');
      card.type = 'button';

      var top = el('span', 'card-top');
      top.appendChild(el('span', 'card-name', p.name));
      if (p.id === state.presets.default) top.appendChild(el('span', 'tag', '기본'));
      card.appendChild(top);

      card.appendChild(el('code', 'card-id', p.id));
      card.appendChild(el('span', 'card-desc', p.description || ''));
      card.appendChild(el('span', 'card-chain', p.chain.join(' → ')));
      card.appendChild(el('span', 'card-copy', '클릭하면 실행 명령 복사'));
      card.addEventListener('click', function () { copy(cmd); });
      host.appendChild(card);
    });
  }

  // ---- 붙기 ----

  function renderAll() {
    renderNow();
    drawChart();
    drawSwitches();
    renderMode();
    tickNow();
  }

  var es = new EventSource('/events');

  es.addEventListener('open', function () { seen(); });
  es.addEventListener('error', function () { setLink('lost'); });

  es.addEventListener('snapshot', function (ev) {
    var d = JSON.parse(ev.data);
    state.threshold = d.threshold;
    state.presets = d.presets;
    state.presetsError = d.presetsError;
    state.mode = d.mode;
    state.modeNote = d.modeNote;
    state.streamMax = d.streamMax || 200;
    state.model = d.model;
    state.readings = [];
    state.run = 0;
    state.streamTotal = 0;
    // 앞부분이 잘린 snapshot 이면 streamTotal 은 처음부터 센 수가 아니다
    state.truncated = !!d.truncated;
    $('stream').textContent = '';
    seen();
    pushRecords(d.records, false);
    drawPresets();
    renderAll();
  });

  es.addEventListener('append', function (ev) {
    var d = JSON.parse(ev.data);
    state.model = d.model;
    // 새 run 이 시작하면 임계값이 바뀔 수 있다 — 로그의 시작 기록이 말하는 값을 따른다
    if (d.model && d.model.threshold) state.threshold = d.model.threshold;
    seen();
    pushRecords(d.records, true);
    renderAll();
  });

  es.addEventListener('beat', function () { seen(); });

  es.addEventListener('mode', function (ev) {
    var d = JSON.parse(ev.data);
    state.mode = d.mode;
    state.modeNote = d.note;
    seen();
    renderMode();
  });

  applyPanels();
  renderMode();
  setInterval(function () { tickBeat(); tickNow(); }, 250);
})();
`;

/**
 * 한 장짜리 실시간 화면. 외부 파일을 참조하지 않는다.
 * 데이터는 전부 /events 에서 온다 — 이 HTML 자체에는 로그가 한 줄도 안 들어간다.
 */
export function renderLiveHtml({ logFile }) {
  const toggles = PANELS.map(
    ([key, label]) =>
      `<label><input type="checkbox" data-panel="${escHtml(key)}" /> ${escHtml(label)}</label>`,
  ).join('\n      ');

  return `<!doctype html>
<html lang="ko">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>supervisor 실시간</title>
  <style>${STYLE}${LIVE_STYLE}  </style>
</head>
<body>
<main>
  <header class="head" id="p-now">
    <div class="head-main">
      <p class="ask">지금</p>
      <p class="verdict" id="now-state">연결 중</p>
      <p class="headroom" id="now-sub">—</p>
    </div>
    <div class="head-side">
      <div class="metrics" id="now-metrics"></div>
      <p class="state" id="now-where"></p>
    </div>
  </header>

  <div class="beat" id="p-beat">
    <span class="dot"></span>
    <span id="beat-text">연결 중…</span>
    <span class="beat-src" id="beat-mode"></span>
  </div>

  <nav class="toggles" id="toggles">
      ${toggles}
  </nav>

  <section class="panel" id="p-stream">
    <h2>② 흐름</h2>
    <p class="note" id="stream-note">새 줄이 위로 들어온다.</p>
    <ol class="stream" id="stream"></ol>
    <p class="empty" id="stream-empty">아직 아무것도 안 들어왔다.</p>
  </section>

  <section class="panel" id="p-chart">
    <h2>④ 사용률</h2>
    <p class="note" id="chart-note">—</p>
    <div id="chart"></div>
    <div class="legend">
      <span><i class="sw sw-short"></i>5시간 창</span>
      <span><i class="sw sw-long"></i>7일 창</span>
      <span><i class="sw sw-thr"></i>임계선 — 판단 기준</span>
    </div>
  </section>

  <section class="panel" id="p-switch">
    <h2>⑤ 전환</h2>
    <p class="note">
      cooldown 해제 시각이 <span class="est">추정</span>이면 실제로는 더 이르거나 늦다.
      <span class="exact">실측</span>만 그대로 믿는다.
    </p>
    <table class="grid-table">
      <thead><tr><th>언제</th><th>어디서 어디로</th><th>사유</th><th>cooldown</th></tr></thead>
      <tbody id="switches"></tbody>
    </table>
    <p class="empty" id="switch-empty">전환이 아직 없다.</p>
  </section>

  <section class="panel" id="p-preset">
    <h2>⑥ 프리셋</h2>
    <p class="note" id="preset-note">—</p>
    <div class="cards" id="presets"></div>
    <p class="copied" id="copied" hidden></p>
  </section>

  <footer>
    로그 <code>${escHtml(logFile)}</code> · 스냅샷은
    <code>node tools/monitor.mjs</code> 가 따로 만든다
  </footer>
</main>
<script>${CLIENT}</script>
</body>
</html>
`;
}

// ---- CLI ---------------------------------------------------------------------

function usage() {
  return [
    'node tools/monitor-serve.mjs                서버 시작',
    'node tools/monitor-serve.mjs --open         시작 후 기본 브라우저로 열기',
    `node tools/monitor-serve.mjs --port 9000    포트 지정 (기본 ${DEFAULT_PORT})`,
  ].join('\n');
}

async function main(argv) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (e) {
    process.stderr.write(`${e.message}\n${usage()}\n`);
    return 2;
  }

  let live;
  try {
    live = await startServer({ port: args.port });
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 1;
  }

  process.stdout.write(`${live.url}\n`);
  if (live.port !== args.port) {
    process.stderr.write(`monitor-serve: ${args.port} 가 쓰이고 있어 ${live.port} 로 붙었다\n`);
  }
  if (live.mode === 'poll') {
    process.stderr.write('monitor-serve: fs.watch 를 못 써서 폴링으로 돈다\n');
  }
  process.stderr.write(`monitor-serve: 로그 ${live.logFile} · Ctrl+C 로 끝낸다\n`);

  if (args.open) {
    const { ok } = await openInBrowser(live.url);
    if (!ok) process.stderr.write('monitor-serve: 브라우저를 못 띄웠다. 위 주소를 직접 열면 된다\n');
  }

  const stop = () => {
    live.close().then(() => {
      process.exit(0);
    });
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  return null; // 계속 돈다. 끝내는 것은 시그널이다
}

// 링크를 지나는 경로로 불려도 돌게 realpath 로 대조한다(is-main.mjs).
if (isMain(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    if (code !== null) process.exitCode = code;
  });
}
