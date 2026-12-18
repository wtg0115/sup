// 작업 디렉터리가 심볼릭 링크일 때 기록 폴더를 찾는가.
//
// 기록 폴더 이름은 작업 디렉터리를 슬러그로 바꾼 것이다(platform.projectSlug). supervisor 는
// 설정의 spawn.cwd 로 이름을 만든다. 그런데 링크를 cwd 로 준 자식이 보는 process.cwd() 는
// 링크를 따라간 실제 경로다 — 09-25 WSL 에서 확인: spawn cwd /tmp/x/link 인 자식의
// process.cwd() 는 /tmp/x/real. 자식이 그걸로 기록 폴더를 만들면 두 이름이 갈려
// 인계가 빈 문서로 나간다. macOS 는 /tmp·/var 자체가 링크라 더 흔하다.
//
// (실물 CLI 가 링크를 따라간 실제 경로로 폴더를 만든다는 것은 09-26 Windows 에서 확인했다 —
// junction 안에서 한 번 돌리니 기록 폴더가 실제 경로 이름으로 생겼다. KB B8.12.3.)
//
// Windows 에서도 돈다 — 링크 대신 junction 을 쓴다(관리자 권한 없이 된다).

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createSupervisor } from '../supervisor/index.mjs';
import { validate, SCHEMA_VERSION } from '../supervisor/config.mjs';
import { createLogger } from '../supervisor/log.mjs';
import { projectSlug } from '../supervisor/platform.mjs';
import { linkDir, tempDir } from './helpers/temp.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
// 절대 경로로 부른다. 상대 경로면 Windows junction 에서 mock 의 main 가드가 어긋나
// 아무것도 안 하고 끝난다(argv[1] 은 junction 경로, import.meta.url 은 실제 경로).
// 그건 이 파일이 보려는 것과 별개의 결함이다.
const MOCK = join(REPO_ROOT, 'tools', 'mock-backend.mjs');

function backend(id, priority, scenario, cwd, handoff = { via: 'arg' }) {
  return {
    id,
    kind: 'cli',
    priority,
    spawn: { cmd: process.execPath, args: [MOCK, '--scenario', scenario], cwd },
    safety: { args: ['--mock-safety', 'test'] },
    handoff,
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

/**
 * m1(threshold) → m2 로 한 번 전환시키고 로그와 m2 가 받은 인계를 돌려준다.
 * folder 가 있으면 기록을 그 이름의 폴더 아래 둔다. null 이면 기록을 안 둔다.
 */
async function switchOnce(t, { cwd, folder, root, handoffDir = null }) {
  const sessionId = `tc-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  const transcripts = join(root, 'projects');
  mkdirSync(transcripts, { recursive: true });
  if (folder !== null) {
    mkdirSync(join(transcripts, folder), { recursive: true });
    writeFileSync(
      join(transcripts, folder, `${sessionId}.jsonl`),
      JSON.stringify({ type: 'user', timestamp: new Date().toISOString(), message: { content: '이어받을 대화' } }) + '\n',
      'utf8',
    );
  }

  const before = process.env.MOCK_SESSION_ID;
  process.env.MOCK_SESSION_ID = sessionId;
  t.after(() => {
    if (before === undefined) delete process.env.MOCK_SESSION_ID;
    else process.env.MOCK_SESSION_ID = before;
  });

  const cfg = {
    schema_version: SCHEMA_VERSION,
    grace_ms: { win32: 3000, default: 1000 },
    first_event_timeout_ms: 15000,
    drain_timeout_ms: 120000,
    backends: [
      backend('m1', 1, 'threshold', cwd, { via: 'arg', transcript_rel: transcripts }),
      backend('m2', 2, 'normal', REPO_ROOT),
    ],
    watchdog: { max_consecutive_denials: 3 },
  };
  validate(cfg);

  const logger = createLogger({});
  const calls = [];
  const { spawn } = await import('node:child_process');
  const sup = createSupervisor(cfg, {
    logger,
    ...(handoffDir ? { handoffDir } : {}),
    spawnImpl: (cmd, args, opts) => {
      calls.push(args);
      return spawn(cmd, args, opts);
    },
  });

  const idle = waitFor(sup, 'idle');
  sup.run('작업');
  await idle;
  await sup.settle();

  const made = logger.records().find((r) => r.action === 'make_handoff');
  assert.ok(made, '전환이 안 일어나 인계를 안 만들었다');
  // 어떻게 찾았는지는 make_handoff 줄에 실린다(09-26). 정상 전환에 log_failure 는 없어야 한다
  const failures = logger.records().filter((r) => r.action === 'log_failure');
  const lookup = made.detail.transcript_lookup ?? null;
  const scan = lookup?.via === 'scan' ? lookup : undefined;
  return { made, prompt: calls[1].at(-1), failures, lookup, scan, transcripts };
}

function tempRoot(t) {
  return tempDir(t, 'transcript-cwd-');
}

test('작업 디렉터리가 링크여도 실제 경로 쪽 기록 폴더에서 인계를 찾는다', async (t) => {
  const root = tempRoot(t);
  // 작업 디렉터리로 줄 링크. 너머는 아무 폴더나 된다 — 저장소가 아니라 빈 임시 폴더로 둔다(09-26).
  // mock 은 절대 경로로 부르므로 cwd 가 저장소일 필요가 없다.
  const target = join(root, 'target');
  mkdirSync(target);
  const link = join(root, 'link');
  linkDir(target, link);
  const real = realpathSync(link);
  assert.notEqual(projectSlug(link), projectSlug(real), '링크와 실제 경로의 폴더 이름이 같다 — 전제가 안 선다');

  // 자식이 기록을 남기는 자리: 실제 경로의 폴더 이름 아래(09-26 Windows 실물이 그랬다)
  const r = await switchOnce(t, { cwd: link, folder: projectSlug(real), root });
  assert.equal(r.made.detail.extract_ok, true, `인계가 기록을 못 찾았다: ${JSON.stringify(r.made.detail)}`);
  assert.ok(r.prompt.includes('이어받을 대화'), '인계 본문에 기록이 없다');
  assert.equal(r.scan, undefined, '이름으로 찾을 수 있었는데 스캔했다고 한다');
});

// 폴더 이름 규칙은 실물 CLI 의 것을 흉내 낸 것이다. 규칙이 바뀌면 이름으로는 못 찾는다.
// 마지막 단계로 session id 로 뒤진다. 찾았으면 로그에 남긴다 — 조용히 메우면
// 규칙이 어긋났다는 사실이 묻힌다. 남기는 자리는 make_handoff 줄의 transcript_lookup 이다(09-26).
test('폴더 이름이 규칙과 달라도 session id 로 찾고, 스캔으로 찾았다고 로그에 남긴다', async (t) => {
  const root = tempRoot(t);
  const r = await switchOnce(t, { cwd: REPO_ROOT, folder: 'named-by-a-future-rule', root });
  assert.equal(r.made.detail.extract_ok, true, `스캔으로도 못 찾았다: ${JSON.stringify(r.made.detail)}`);
  assert.ok(r.prompt.includes('이어받을 대화'));
  assert.ok(r.scan, '스캔으로 찾았는데 로그에 안 남겼다');
  assert.match(r.scan.found, /named-by-a-future-rule/);
  assert.ok(r.scan.expected.some((d) => d.endsWith(projectSlug(REPO_ROOT))), '어디를 기대했는지 안 남겼다');
  assert.ok(!r.prompt.includes('!!!'), '찾았는데 못 찾았다고 한다');
  assert.deepEqual(r.failures, [], '정상 전환인데 log_failure 가 찍혔다');
});

test('어디에도 없으면 인계 첫 줄에 !!! 로 적고 로그에 남긴다', async (t) => {
  const root = tempRoot(t);
  const r = await switchOnce(t, { cwd: REPO_ROOT, folder: null, root });
  assert.equal(r.made.detail.extract_ok, false);
  assert.match(r.prompt.split('\n')[0], /^!!! 대화 기록을 못 찾았다/);
  assert.equal(r.made.detail.transcript_missing, true);
  assert.equal(r.lookup?.via, 'missing', '어디를 찾아봤는지 안 남겼다');
  assert.ok(r.lookup.dirs.length > 0);
  assert.deepEqual(r.failures, [], '실패는 make_handoff 줄에 있다 — 선언 밖의 줄이 섞였다');
});

// ---- 인계 문서를 파일로 남긴다 (09-26) ----
//
// 전에는 만들어서 바로 다음 백엔드에 넘기고 사라졌다. "인계가 말이 되는지"를 사람이 읽을 수가
// 없었다. run 마다 폴더를 만들어 남기고, 로그의 make_handoff 줄에 경로와 크기를 싣는다.

test('인계 문서를 run 별 폴더에 파일로 남기고 로그에 경로와 크기를 적는다', async (t) => {
  const { existsSync, readFileSync, readdirSync } = await import('node:fs');
  const root = tempRoot(t);
  const handoffDir = join(root, 'handoffs');
  const r = await switchOnce(t, { cwd: REPO_ROOT, folder: projectSlug(REPO_ROOT), root, handoffDir });

  const file = r.made.detail.handoff_file;
  assert.ok(file, `경로가 로그에 없다: ${JSON.stringify(r.made.detail)}`);
  assert.ok(existsSync(file), `로그의 경로에 파일이 없다: ${file}`);
  assert.equal(readFileSync(file, 'utf8'), r.prompt, '파일이 다음 백엔드가 받은 것과 다르다');
  assert.equal(r.made.detail.handoff_bytes, Buffer.byteLength(r.prompt, 'utf8'));

  // run 별 폴더 하나, 그 안에 <순번>-<보낸 쪽>-to-<받는 쪽>.md
  const runs = readdirSync(handoffDir);
  assert.equal(runs.length, 1, `run 폴더가 하나가 아니다: ${runs.join(', ')}`);
  assert.deepEqual(readdirSync(join(handoffDir, runs[0])), ['1-m1-to-m2.md']);
});

test('인계를 남길 곳이 없으면 파일을 안 만들고 로그에 null 로 적는다 — 전환은 그대로', async (t) => {
  const root = tempRoot(t);
  const r = await switchOnce(t, { cwd: REPO_ROOT, folder: projectSlug(REPO_ROOT), root });
  assert.equal(r.made.detail.handoff_file, null);
  assert.ok(r.prompt.includes('이어받을 대화'), '전환이 막혔다');
});
