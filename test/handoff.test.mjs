// handoff.mjs 테스트 — 인계 문서 구성과 extract 실패 처리.
//
// 핵심: extract 가 실패해도 던지지 않는다. 인계가 안 된다고 전환까지 막으면
// 한도에 걸린 백엔드에 계속 매달리게 된다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, isAbsolute } from 'node:path';

import { build, findSessionFile, runExtract, sessionFileFor, REASONS } from '../supervisor/handoff.mjs';
import { createLogger } from '../supervisor/log.mjs';

// extract 를 흉내낸다. 실제 스크립트 대신 이걸 부르게 한다.
function fakeExec(stdout, err = null) {
  return (cmd, args, opts, cb) => cb(err, stdout, '');
}

function tempSession(t, content = '{}') {
  const dir = mkdtempSync(join(tmpdir(), 'sup-handoff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'session.jsonl');
  writeFileSync(file, content, 'utf8');
  return file;
}

// ---- findSessionFile ----
//
// 기록 폴더 이름은 실물 CLI 의 규칙(projectSlug)을 흉내 낸 것이다. 그 규칙이 바뀌거나
// 우리 계산이 어긋나면 이름으로는 못 찾는다. 마지막 단계로 session id 로 뒤진다 —
// 세션 파일 이름은 규칙과 무관하게 <session id>.jsonl 이다.

function projectsRoot(t) {
  const root = mkdtempSync(join(tmpdir(), 'sup-projects-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function place(root, folder, sessionId) {
  mkdirSync(join(root, folder), { recursive: true });
  const file = join(root, folder, `${sessionId}.jsonl`);
  writeFileSync(file, '{}\n', 'utf8');
  return file;
}

test('findSessionFile: 이름이 맞으면 이름으로 찾는다', (t) => {
  const root = projectsRoot(t);
  const file = place(root, 'C--repo', 'sid-1');
  place(root, 'other', 'sid-1'); // 같은 id 가 다른 데 있어도 이름이 먼저다
  const r = findSessionFile(root, ['C--repo'], 'sid-1');
  assert.equal(r.file, file);
  assert.equal(r.via, 'name');
});

test('findSessionFile: 이름이 어긋나면 session id 로 뒤져 찾고 스캔으로 찾았다고 말한다', (t) => {
  const root = projectsRoot(t);
  const file = place(root, 'named-by-a-future-rule', 'sid-2');
  const r = findSessionFile(root, ['C--repo', 'C--repo-real'], 'sid-2');
  assert.equal(r.file, file);
  assert.equal(r.via, 'scan', '조용히 메웠다 — 규칙이 어긋난 사실이 묻힌다');
  assert.deepEqual(r.tried, [join(root, 'C--repo'), join(root, 'C--repo-real')]);
});

test('findSessionFile: 어디에도 없으면 null — 다른 세션 파일을 집지 않는다', (t) => {
  const root = projectsRoot(t);
  place(root, 'C--repo', 'someone-else');
  const r = findSessionFile(root, ['C--repo'], 'sid-3');
  assert.equal(r.file, null);
  assert.equal(r.via, null);
});

test('findSessionFile: 기록 뿌리 폴더가 없어도 던지지 않는다', () => {
  const r = findSessionFile(join(tmpdir(), 'no-such-projects-root'), ['x'], 'sid');
  assert.equal(r.file, null);
});

// ---- sessionFileFor ----

test('세션 id 로 기록 파일 경로를 만든다', () => {
  const p = sessionFileFor('/base/projects', 'abc-123');
  assert.ok(isAbsolute(p) || p.includes('projects'));
  assert.ok(p.endsWith(`abc-123.jsonl`));
});

test('디렉터리나 세션 id 가 없으면 null', () => {
  assert.equal(sessionFileFor(null, 'abc'), null);
  assert.equal(sessionFileFor('/base', null), null);
});

// ---- runExtract ----

test('extract 는 세션 파일을 직접 지정해 부른다 — --hours 를 쓰지 않는다', async (t) => {
  const file = tempSession(t);
  let seen = null;
  const exec = (cmd, args, opts, cb) => {
    seen = args;
    cb(null, '대화 원본', '');
  };

  await runExtract(file, { execImpl: exec, script: '/x/extract.mjs' });
  assert.deepEqual(seen, ['/x/extract.mjs', file]);
  assert.equal(seen.some((a) => String(a).includes('--hours')), false);
  assert.equal(seen.some((a) => String(a).includes('--today')), false);
});

test('세션 파일이 없으면 실패로 답하고 던지지 않는다', async () => {
  const r = await runExtract(join(tmpdir(), 'sup-없는-세션.jsonl'));
  assert.equal(r.ok, false);
  assert.equal(r.error, 'session_file_missing');
});

test('세션 파일 경로가 null 이면 실패로 답한다', async () => {
  const r = await runExtract(null);
  assert.equal(r.ok, false);
  assert.equal(r.error, 'no_session_file');
});

test('extract 가 빈 출력을 내면 실패로 본다', async (t) => {
  const file = tempSession(t);
  const r = await runExtract(file, { execImpl: fakeExec('   \n  ') });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'empty');
});

test('extract 가 에러로 끝나도 던지지 않는다', async (t) => {
  const file = tempSession(t);
  const err = Object.assign(new Error('죽음'), { code: 'ETIMEDOUT' });
  const r = await runExtract(file, { execImpl: fakeExec('', err) });
  assert.equal(r.ok, false);
  assert.equal(r.error, 'ETIMEDOUT');
});

// ---- build ----

test('머리말·본문·꼬리말 세 덩어리로 만든다', async (t) => {
  const file = tempSession(t);
  const body = '[09/10 12:00] 사용자: 이거 해줘\n\n[09/10 12:01] CC: 알겠다';
  const { prompt, extract } = await build({
    sessionFile: file,
    from: 'first',
    to: 'second',
    reason: { kind: 'manual' },
    execImpl: fakeExec(body),
  });

  assert.equal(extract.ok, true);
  assert.ok(prompt.includes('이전 세션이 중단되어'), '머리말이 없다');
  assert.ok(prompt.includes(body), '본문이 원본 그대로 안 들어갔다');
  assert.ok(prompt.includes('이어서 진행해라'), '꼬리말이 없다');
  assert.ok(prompt.indexOf('이전 세션') < prompt.indexOf(body), '순서가 틀렸다');
  assert.ok(prompt.indexOf(body) < prompt.indexOf('이어서 진행해라'), '순서가 틀렸다');
});

test('본문을 요약하지 않는다 — 원본이 그대로 들어간다', async (t) => {
  const file = tempSession(t);
  const body = Array.from({ length: 40 }, (_, i) => `[09/10] CC: 줄 ${i}`).join('\n\n');
  const { prompt } = await build({
    sessionFile: file,
    from: 'a',
    to: 'b',
    reason: { kind: 'manual' },
    execImpl: fakeExec(body),
  });
  assert.ok(prompt.includes(body));
});

test('직전 백엔드와 이어받는 쪽을 머리말에 적는다', async (t) => {
  const file = tempSession(t);
  const { prompt } = await build({
    sessionFile: file,
    from: 'primary',
    to: 'secondary',
    reason: { kind: 'manual' },
    execImpl: fakeExec('본문'),
  });
  assert.ok(prompt.includes('primary'));
  assert.ok(prompt.includes('secondary'));
});

test('threshold 사유는 어느 창이 몇에서 걸렸는지 적는다', async (t) => {
  const file = tempSession(t);
  const { prompt } = await build({
    sessionFile: file,
    from: 'a',
    to: 'b',
    reason: { kind: 'threshold', window: 'short', utilization: 0.91 },
    execImpl: fakeExec('본문'),
  });
  assert.ok(prompt.includes('사용량 한도'));
  assert.ok(prompt.includes('short'));
  assert.ok(prompt.includes('0.91'));
});

test('watchdog 사유면 같은 벽에 다시 박지 말라고 명시한다', async (t) => {
  const file = tempSession(t);
  const { prompt } = await build({
    sessionFile: file,
    from: 'a',
    to: 'b',
    reason: { kind: 'watchdog', count: 3 },
    execImpl: fakeExec('본문'),
  });

  assert.ok(prompt.includes('권한'), '거절 사실이 안 들어갔다');
  assert.ok(prompt.includes('3회'), '횟수가 안 들어갔다');
  assert.ok(prompt.includes('같은 명령을 다시 시도하지 마라'), '재시도 금지 지시가 없다');
  assert.ok(prompt.includes('권한 설정 파일을 고치려 하지 마라'), '설정 수정 금지 지시가 없다');
});

test('watchdog 이 아닌 사유에는 그 경고가 안 붙는다', async (t) => {
  const file = tempSession(t);
  const { prompt } = await build({
    sessionFile: file,
    from: 'a',
    to: 'b',
    reason: { kind: 'threshold', window: 'short', utilization: 0.91 },
    execImpl: fakeExec('본문'),
  });
  assert.equal(prompt.includes('같은 명령을 다시 시도하지 마라'), false);
});

test('crash 사유는 exit code 를 적는다', async (t) => {
  const file = tempSession(t);
  const { prompt } = await build({
    sessionFile: file,
    from: 'a',
    to: 'b',
    reason: { kind: 'crash', code: 137 },
    execImpl: fakeExec('본문'),
  });
  assert.ok(prompt.includes('비정상 종료'));
  assert.ok(prompt.includes('137'));
});

test('extract 가 실패해도 문서는 나온다 — 전환을 막지 않는다', async () => {
  const { prompt, extract } = await build({
    sessionFile: null,
    from: 'a',
    to: 'b',
    reason: { kind: 'manual' },
  });

  assert.equal(extract.ok, false);
  assert.ok(prompt.length > 0);
  assert.ok(prompt.includes('가져오지 못했다'), '본문 부재를 안 알린다');
  assert.ok(prompt.includes('사용자에게 먼저 물어라'));
});

test('extract 실패를 로그에 남긴다', async () => {
  const logger = createLogger({});
  await build({ sessionFile: null, from: 'a', to: 'b', reason: { kind: 'manual' }, log: logger });

  const rec = logger.records().find((r) => r.action === 'make_handoff');
  assert.ok(rec, 'make_handoff 로그가 없다');
  assert.equal(rec.detail.extract_ok, false);
  assert.equal(rec.detail.extract_error, 'no_session_file');
  assert.equal(rec.detail.reason, 'manual');
});

// 빈 인계가 조용히 나가는 게 최악이다. 받는 쪽은 "이전 대화가 없었다"와 "못 찾았다"를
// 구분 못 한다. 꼬리말 한 줄로는 묻힌다 — 첫 줄에 크게 적고, 어디를 찾았는지 적고,
// 로그에도 따로 남긴다(09-25, 링크 cwd 에서 기록을 놓친 경로).

test('기록을 못 찾으면 인계 첫 줄에 크게 적는다', async () => {
  const { prompt } = await build({
    sessionFile: join(tmpdir(), 'no-such-dir', 'missing.jsonl'),
    from: 'a',
    to: 'b',
    reason: { kind: 'manual' },
  });
  const first = prompt.split('\n')[0];
  assert.match(first, /대화 기록을 못 찾았다/, `첫 줄이 아니다: ${first}`);
  assert.match(first, /^!{3}/, '크게 적지 않았다');
  assert.ok(prompt.includes('missing.jsonl'), '어디를 찾았는지 안 적었다');
});

test('기록 경로를 아예 못 만들었어도 첫 줄에 적는다', async () => {
  const { prompt } = await build({ sessionFile: null, from: 'a', to: 'b', reason: { kind: 'manual' } });
  assert.match(prompt.split('\n')[0], /대화 기록을 못 찾았다/);
});

// 정정 (09-26): 전에는 log_failure 를 따로 남겼다. 전이가 선언하지 않은 action 줄이 되고 정상 전환에
// 실패가 찍혀서, make_handoff 줄 하나에 transcript_missing 으로 싣는다. 첫 줄 !!! 는 그대로다.
test('기록을 못 찾으면 make_handoff 줄에 transcript_missing 으로 싣고 다른 줄은 안 남긴다', async () => {
  const logger = createLogger({});
  const missing = join(tmpdir(), 'no-such-dir', 'missing.jsonl');
  await build({ sessionFile: missing, from: 'a', to: 'b', reason: { kind: 'manual' }, log: logger });

  const recs = logger.records();
  assert.deepEqual(recs.map((r) => r.action), ['make_handoff'], '선언 밖의 줄이 섞였다');
  const [rec] = recs;
  assert.equal(rec.backend, 'a');
  assert.equal(rec.detail.transcript_missing, true);
  assert.equal(rec.detail.session_file, missing);
  assert.equal(rec.detail.extract_error, 'session_file_missing');
});

test('기록을 찾았으면 그 경고가 안 붙는다', async (t) => {
  const file = tempSession(t);
  const logger = createLogger({});
  const { prompt } = await build({
    sessionFile: file,
    from: 'a',
    to: 'b',
    reason: { kind: 'manual' },
    log: logger,
    execImpl: fakeExec('대화 본문'),
  });
  assert.ok(!prompt.includes('못 찾았다'));
  assert.equal(logger.records().filter((r) => r.detail?.transcript_missing).length, 0);
});

test('성공도 글자 수와 함께 로그에 남는다', async (t) => {
  const file = tempSession(t);
  const logger = createLogger({});
  await build({
    sessionFile: file,
    from: 'a',
    to: 'b',
    reason: { kind: 'manual' },
    log: logger,
    execImpl: fakeExec('열두글자짜리본문임'),
  });

  const rec = logger.records().find((r) => r.action === 'make_handoff');
  assert.equal(rec.detail.extract_ok, true);
  assert.equal(rec.detail.extract_chars, '열두글자짜리본문임'.length);
  assert.equal(rec.detail.truncated, false);
});

test('본문이 너무 길면 뒤쪽(최근)을 남기고 자른다', async (t) => {
  const file = tempSession(t);
  const body = 'A'.repeat(70000) + '최근대화';
  const { prompt, extract } = await build({
    sessionFile: file,
    from: 'a',
    to: 'b',
    reason: { kind: 'manual' },
    execImpl: fakeExec(body),
  });

  assert.equal(extract.truncated, true);
  assert.ok(prompt.includes('최근대화'), '최근 대화가 잘려나갔다');
  assert.ok(prompt.length < body.length);
});

test('모르는 사유면 던진다', async () => {
  await assert.rejects(
    () => build({ sessionFile: null, from: 'a', to: 'b', reason: { kind: 'nope' } }),
    /전환 사유/,
  );
});

test('사유 목록은 넷이다', () => {
  assert.deepEqual([...REASONS].sort(), ['crash', 'manual', 'threshold', 'watchdog']);
});

// ---- 머리말은 사실대로 말한다 (09-28) ----
//
// 전에는 "아래는 그 세션의 대화 기록 원본이다. 요약이 아니라 원본이므로" 라고 했다. 사실이 아니다 —
// extract 는 응답을 앞 300자, 요청을 앞 500자에서 자르고, 도구 호출·결과·thinking 을 버리고,
// 4줄 이상 이어진 표를 한 줄로 접는다. 받는 쪽이 이걸 원본으로 믿으면 빠진 것을 없었던 것으로 본다.

function fakeExecWithStats(stdout, stats) {
  return (cmd, args, opts, cb) => cb(null, stdout, `\n--- 파일 1개 / 턴 2개 / 10자 ---\nextract-stats ${JSON.stringify(stats)}\n`);
}

test('머리말: 원본이라고 하지 않고, 무엇이 빠졌는지 개수로 말하고, 파일을 직접 보라고 한다', async (t) => {
  const file = tempSession(t);
  const stats = { clippedUser: 1, clippedAssistant: 2, toolUse: 3, toolResult: 4, thinking: 5, tables: 6 };
  const { prompt } = await build({ sessionFile: file, from: 'a', to: 'b', reason: { kind: 'manual' }, execImpl: fakeExecWithStats('[09/10 12:00] 사용자: 해줘', stats) });
  assert.equal(/원본이다|원본이므로/.test(prompt), false, prompt.slice(0, 300));
  assert.match(prompt, /규칙으로 추린 기록/);
  assert.match(prompt, /응답 2개를 앞 300자에서/);
  assert.match(prompt, /요청 1개를 앞 500자에서/);
  assert.match(prompt, /도구 호출 3개/);
  assert.match(prompt, /도구 결과 4개/);
  assert.match(prompt, /생각 과정 5개/);
  assert.match(prompt, /표 6개/);
  assert.match(prompt, /파일 상태는.*직접 열어 확인/);
});

test('머리말: 개수를 못 받았으면 모른다고 한다 — 0 으로 지어내지 않는다', async (t) => {
  const file = tempSession(t);
  const { prompt } = await build({ sessionFile: file, from: 'a', to: 'b', reason: { kind: 'manual' }, execImpl: fakeExec('본문') });
  assert.match(prompt, /빠진 개수는 모른다/);
});

test('머리말: 6만 자 상한으로 앞을 잘랐으면 얼마나 잘랐는지 따로 말한다', async (t) => {
  const file = tempSession(t);
  const body = 'a'.repeat(70000) + '최근대화';
  const { prompt } = await build({ sessionFile: file, from: 'a', to: 'b', reason: { kind: 'manual' }, execImpl: fakeExec(body) });
  assert.match(prompt, /길이 상한\(60000자\) 때문에 앞쪽 10004자를 잘랐다/);
});

test('머리말: drain 상한에 끊고 넘겼으면 마지막 턴이 끊겼다고 말한다', async (t) => {
  const file = tempSession(t);
  const { prompt } = await build({
    sessionFile: file,
    from: 'a',
    to: 'b',
    reason: { kind: 'threshold', window: 'short', utilization: 0.95 },
    drainCut: { drain_timeout_ms: 120000, stopped: { killed: true } },
    execImpl: fakeExec('본문'),
  });
  assert.match(prompt, /마지막 턴은 끝나기 전에 끊겼다/);
  assert.match(prompt, /2분/);
});

// ---- extract: 배열로 온 요청 안의 text (09-28) ----

test('extract: 배열로 온 사용자 요청의 text 는 남기고, 도구 결과·스킬 본문·메타는 버리고, 뺀 개수를 낸다', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const lines = [
    { type: 'user', timestamp: '2026-09-10T03:00:00Z', message: { content: [{ type: 'text', text: '첫 지시: 그림을 보고 고쳐라' }, { type: 'image', source: {} }] } },
    { type: 'user', timestamp: '2026-09-10T03:00:01Z', message: { content: [{ type: 'tool_result', content: '결과' }] } },
    { type: 'user', timestamp: '2026-09-10T03:00:02Z', isMeta: true, message: { content: [{ type: 'text', text: '메타 주입' }] } },
    { type: 'user', timestamp: '2026-09-10T03:00:03Z', message: { content: [{ type: 'text', text: 'Base directory for this skill: x' }] } },
    { type: 'assistant', timestamp: '2026-09-10T03:00:04Z', message: { content: [{ type: 'thinking', thinking: 'x' }, { type: 'tool_use', name: 'Write', input: {} }, { type: 'text', text: '고쳤다' }] } },
  ];
  const file = tempSession(t, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../hooks/extract.mjs', import.meta.url)), file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /사용자: 첫 지시: 그림을 보고 고쳐라/);
  assert.match(r.stdout, /CC: 고쳤다/);
  assert.doesNotMatch(r.stdout, /메타 주입|Base directory|결과/);
  const stats = JSON.parse(/extract-stats (\{.*\})/.exec(r.stderr)[1]);
  assert.equal(stats.toolUse, 1);
  assert.equal(stats.toolResult, 1);
  assert.equal(stats.thinking, 1);
});

// 10-21: 백그라운드 작업 완료 알림(<task-notification>)이 "사용자:" 로 나가 받는 쪽이 사람 지시로 읽을 수 있었다
test('extract: <task-notification> 턴은 사용자가 아니라 백그라운드 알림으로 낸다', async (t) => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const lines = [
    { type: 'user', timestamp: '2026-10-21T03:00:00Z', message: { content: '진짜 지시' } },
    { type: 'user', timestamp: '2026-10-21T03:00:05Z', message: { content: '<task-notification>bg done</task-notification>' } },
    { type: 'assistant', timestamp: '2026-10-21T03:00:06Z', message: { content: [{ type: 'text', text: '이어서 한다' }] } },
  ];
  const file = tempSession(t, lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
  const r = spawnSync(process.execPath, [fileURLToPath(new URL('../hooks/extract.mjs', import.meta.url)), file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /사용자: 진짜 지시/);
  assert.match(r.stdout, /백그라운드 알림: <task-notification>bg done/);
  assert.doesNotMatch(r.stdout, /사용자: <task-notification>/);
  assert.equal(JSON.parse(/extract-stats (\{.*\})/.exec(r.stderr)[1]).backgroundNotices, 1);
});

test('build: 백그라운드 알림이 있으면 머리말이 사람 지시가 아니라고 말한다. 없으면 그 줄이 없다', async (t) => {
  const exec = (stats) => (cmd, args, opts, cb) => cb(null, '본문', `extract-stats ${JSON.stringify(stats)}\n`);
  const base = { clippedUser: 0, clippedAssistant: 0, toolUse: 0, toolResult: 0, thinking: 0, tables: 0 };
  const file = tempSession(t);
  const withNotice = await build({ sessionFile: file, from: 'a', to: 'b', reason: { kind: 'manual' }, execImpl: exec({ ...base, backgroundNotices: 2 }) });
  assert.match(withNotice.prompt, /"백그라운드 알림" 2개는 작업이 끝나 깨운 알림이다/);
  const without = await build({ sessionFile: file, from: 'a', to: 'b', reason: { kind: 'manual' }, execImpl: exec({ ...base, backgroundNotices: 0 }) });
  assert.doesNotMatch(without.prompt, /백그라운드 알림/);
});

test('머리말이 말하는 자르기 폭이 extract 의 실제 값과 같다', async () => {
  const { readFileSync } = await import('node:fs');
  const { ASSISTANT_CLIP, USER_CLIP, TABLE_RUN_MIN } = await import('../supervisor/handoff.mjs');
  const src = readFileSync(new URL('../hooks/extract.mjs', import.meta.url), 'utf8');
  const val = (name) => Number(new RegExp(`const ${name} = (\\d+);`).exec(src)[1]);
  assert.deepEqual([val('ASSISTANT_CLIP'), val('USER_CLIP'), val('TABLE_RUN_MIN')], [ASSISTANT_CLIP, USER_CLIP, TABLE_RUN_MIN]);
});
