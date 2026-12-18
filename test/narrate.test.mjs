// narrate.mjs — 로그 레코드 → 사람이 읽는 한 줄.
//
// 첫 실물 체험(09-26)에서 터미널엔 로그 JSON 만 흘렀다. 여기서 보는 것은
// "상태 이름이 화면에 안 나온다"와 "한 줄에 시각·누가·무엇을"이다.

import test from 'node:test';
import assert from 'node:assert/strict';

import { createNarrator, duration, shortPath, localTime, stateWord, QUIET_MS } from '../supervisor/narrate.mjs';
import { STATES, TRIGGERS, ACTIONS } from '../supervisor/machine.mjs';

// 시각은 UTC 그대로 HH:MM:SS 로 — 기계 시간대와 무관하게 같은 줄이 나와야 한다
const time = (ts) => ts.slice(11, 19);
const T = (s) => `2026-09-26T08:${s}.000Z`;

const CWD = 'C:\\supervisor-trial\\work';

function feed(records, opts = {}) {
  const n = createNarrator({ cwd: CWD, time, ...opts });
  const lines = records.map((r) => n.line(r)).filter((l) => l !== null);
  return { n, lines };
}

// 09-26 체험과 같은 모양의 한 판. 임계값 전환 → 인계 → 다음 백엔드가 두 파일을 만든다.
const TRIAL = [
  { ts: T('37:10'), kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', backend: null, actions: ['spawn_next'] },
  { ts: T('37:10'), kind: 'action', action: 'spawn_next', backend: 'claude-code', detail: { mock: false, handoff: false } },
  { ts: T('37:10'), kind: 'heartbeat', pid: 1, state: 'running', backend: 'claude-code', final: false },
  { ts: T('37:15'), kind: 'reading', backend: 'claude-code', short: 0.03, long: 0.84 },
  { ts: T('37:15'), kind: 'transition', from: 'running', to: 'draining', trigger: 'threshold', backend: 'claude-code', actions: [] },
  { ts: T('37:18'), kind: 'activity', backend: 'claude-code', what: 'read', target: 'C:\\supervisor-trial\\work\\TODO.md' },
  { ts: T('37:20'), kind: 'activity', backend: 'claude-code', what: 'write', target: 'C:\\supervisor-trial\\work\\notes\\hello.md' },
  { ts: T('37:21'), kind: 'reading', backend: 'claude-code', short: 0.03, long: 0.84 },
  { ts: T('37:22'), kind: 'activity', backend: 'claude-code', what: 'edit', target: 'C:\\supervisor-trial\\work\\TODO.md' },
  { ts: T('37:25'), kind: 'activity', backend: 'claude-code', what: 'say', target: '1번 완료: notes/hello.md 를 만들었다' },
  { ts: T('37:30'), kind: 'transition', from: 'draining', to: 'switching', trigger: 'turn_done', backend: 'claude-code', actions: ['make_handoff', 'spawn_next'] },
  { ts: T('37:31'), kind: 'action', action: 'make_handoff', backend: 'claude-code', detail: { extract_ok: true, handoff_file: 'C:\\logs\\handoffs\\r\\1-claude-code-to-codex.md' } },
  { ts: T('37:33'), kind: 'action', action: 'spawn_next', backend: 'codex', detail: { mock: false, handoff: true, output_file: 'C:\\logs\\output\\r\\2-codex.ndjson' } },
  { ts: T('37:40'), kind: 'transition', from: 'switching', to: 'running', trigger: 'next_ok', backend: 'codex', actions: [] },
  { ts: T('37:50'), kind: 'activity', backend: 'codex', what: 'run', target: 'Get-Content -Raw -LiteralPath TODO.md' },
  { ts: T('38:10'), kind: 'activity', backend: 'codex', what: 'write', target: 'C:\\supervisor-trial\\work\\notes\\count.md' },
  { ts: T('38:20'), kind: 'activity', backend: 'codex', what: 'write', target: 'C:\\supervisor-trial\\work\\notes\\summary.md' },
  { ts: T('38:30'), kind: 'transition', from: 'running', to: 'idle', trigger: 'exit_ok', backend: 'codex', actions: [] },
  { ts: T('38:31'), kind: 'heartbeat', pid: 1, state: 'idle', backend: 'codex', final: true, reason: 'stop' },
];

test('체험 한 판을 사람 말로 — 한 줄에 시각·누가·무엇을', () => {
  const { lines } = feed(TRIAL, { peekNext: () => 'codex' });
  assert.deepEqual(lines, [
    '08:37:10  claude-code 로 시작',
    '08:37:15  claude-code  사용량 5시간 3% · 7일 84%',
    '08:37:15  사용량 84% — 지금 일이 끝나면 codex 로 넘긴다',
    '08:37:18  claude-code  TODO.md 읽음',
    '08:37:20  claude-code  notes\\hello.md 만듦',
    '08:37:22  claude-code  TODO.md 고침',
    '08:37:25  claude-code  말: 1번 완료: notes/hello.md 를 만들었다',
    '08:37:30  claude-code  하던 일을 마쳤다',
    '08:37:33  codex 로 넘김 — 인계 문서: C:\\logs\\handoffs\\r\\1-claude-code-to-codex.md',
    '08:37:40  codex  응답 시작',
    '08:37:50  codex  실행: Get-Content -Raw -LiteralPath TODO.md',
    '08:38:10  codex  notes\\count.md 만듦',
    '08:38:20  codex  notes\\summary.md 만듦',
    '08:38:30  codex  일을 끝냈다',
  ]);
});

test('상태·트리거·action 이름이 화면에 안 나온다', () => {
  const { lines } = feed(TRIAL, { peekNext: () => 'codex' });
  const text = lines.join('\n');
  for (const word of [...STATES, ...TRIGGERS, ...ACTIONS]) {
    // 'idle' 같은 짧은 단어가 경로 속에 우연히 섞일 일은 이 고정값에 없다
    assert.equal(text.includes(word), false, `화면에 "${word}" 가 나왔다\n${text}`);
  }
  assert.equal(text.includes('{'), false, 'JSON 이 섞였다');
});

test('끝날 때 요약 — 걸린 시간, 누가 무엇을, 넘긴 횟수, 인계 문서 위치', () => {
  const { n } = feed(TRIAL, { peekNext: () => 'codex' });
  assert.deepEqual(n.summary(), [
    '— 요약 —',
    '걸린 시간  1분 21초',
    'claude-code',
    '  만듦  notes\\hello.md',
    '  고침  TODO.md',
    '  그 밖  읽음 1번 · 말 1번',
    'codex',
    '  만듦  notes\\count.md, notes\\summary.md',
    '  실행  Get-Content -Raw -LiteralPath TODO.md (1번)',
    '넘긴 횟수  1번',
    '인계 문서  C:\\logs\\handoffs\\r\\1-claude-code-to-codex.md',
    '자식 출력  C:\\logs\\output\\r',
  ]);
});

test('같은 사용량은 되풀이하지 않는다 — 요청마다 한 줄이 온다', () => {
  const { lines } = feed(TRIAL, { peekNext: () => 'codex' });
  assert.equal(lines.filter((l) => l.includes('사용량 5시간')).length, 1);
});

test('다음이 없으면 없다고 말한다', () => {
  const { lines } = feed(TRIAL.slice(0, 5), { peekNext: () => null });
  assert.equal(lines.at(-1), '08:37:15  사용량 84% — 지금 일이 끝나면 넘기려는데 넘길 곳이 없다');
});

test('사용량 없이 넘기면(수동 전환) 전환 요청이라고 말한다', () => {
  const recs = [TRIAL[0], TRIAL[1], { ...TRIAL[4], ts: T('37:12') }];
  const { lines } = feed(recs, { peekNext: () => 'codex' });
  assert.equal(lines.at(-1), '08:37:12  전환 요청 — 지금 일이 끝나면 codex 로 넘긴다');
});

test('시작 기록에 임계값이 있으면 넘은 창의 값을 말한다', () => {
  const start = { ...TRIAL[0], settings: { config_file: 'x.json', thresholds: { 'claude-code': { short: 0.01, long: 0.99 } } } };
  const { lines } = feed([start, ...TRIAL.slice(1, 5)], { peekNext: () => 'codex' });
  assert.equal(lines.at(-1), '08:37:15  사용량 3% — 지금 일이 끝나면 codex 로 넘긴다');
});

test('시작 기록이 있으면 실제로 쓰는 설정 파일과 넘기는 기준을 먼저 말한다', () => {
  const start = {
    ...TRIAL[0],
    settings: { config_file: 'C:\\t\\backends.trial.json', thresholds: { 'claude-code': { short: 0.01, long: 0.01 }, codex: null } },
  };
  const { lines } = feed([start, TRIAL[1]]);
  assert.deepEqual(lines, [
    '08:37:10  설정 C:\\t\\backends.trial.json — 넘기는 기준 claude-code 5시간 1% · 7일 1%',
    '08:37:10  claude-code 로 시작',
  ]);
  const none = { ...TRIAL[0], settings: { config_file: null, thresholds: { a: null } } };
  assert.equal(feed([none]).lines[0], '08:37:10  설정 (경로 모름) — 사용량으로 넘기는 기준 없음');
});

test('조용하면 알린다 — 마지막 활동 N 전, 같은 간격으로 한 번씩', () => {
  const beat = (s) => ({ ts: T(s), kind: 'heartbeat', pid: 1, state: 'running', backend: 'codex', final: false });
  const recs = [...TRIAL.slice(0, 16), beat('38:30'), beat('39:05'), beat('39:10'), beat('39:15'), beat('40:10')];
  const { lines } = feed(recs, { peekNext: () => 'codex' });
  const quiet = lines.filter((l) => l.includes('조용하다'));
  assert.deepEqual(quiet, ['08:39:10  codex  조용하다 — 마지막 활동 1분 전', '08:40:10  codex  조용하다 — 마지막 활동 2분 전']);
});

test('활동이 오면 조용함 계산을 다시 시작한다', () => {
  const beat = (s) => ({ ts: T(s), kind: 'heartbeat', pid: 1, state: 'running', backend: 'codex', final: false });
  const act = { ts: T('39:00'), kind: 'activity', backend: 'codex', what: 'run', target: 'ls' };
  const recs = [...TRIAL.slice(0, 16), act, beat('39:30'), beat('39:59')];
  const { lines } = feed(recs, { peekNext: () => 'codex' });
  assert.equal(lines.some((l) => l.includes('조용하다')), false, lines.join('\n'));
});

test('끝난 뒤의 생존 신호로는 조용하다고 안 한다', () => {
  const late = { ts: T('45:00'), kind: 'heartbeat', pid: 1, state: 'idle', backend: 'codex', final: false };
  const { lines } = feed([...TRIAL.slice(0, -1), late], { peekNext: () => 'codex' });
  assert.equal(lines.some((l) => l.includes('조용하다')), false);
});

test('실패는 이유를 사람 말로', () => {
  const recs = [
    { ts: T('37:00'), kind: 'action', action: 'log_failure', backend: 'a', detail: { reason: 'first_event_timeout', ms: 15000 } },
    { ts: T('37:01'), kind: 'action', action: 'log_failure', backend: 'a', detail: { reason: 'exit_code', code: 1 } },
    { ts: T('37:02'), kind: 'action', action: 'log_failure', backend: 'a', detail: { reason: 'spawn_error', error: 'ENOENT' } },
    { ts: T('37:03'), kind: 'action', action: 'log_failure', backend: 'a', detail: { reason: 'drain_timeout', drain_timeout_ms: 120000 } },
    { ts: T('37:04'), kind: 'action', action: 'notify_failed', backend: 'a', detail: {} },
  ];
  assert.deepEqual(feed(recs).lines, [
    '08:37:00  a  15초 안에 첫 응답이 없어 끊었다',
    '08:37:01  a  비정상으로 끝났다 (종료 코드 1)',
    '08:37:02  a  띄우지 못했다 (ENOENT)',
    '08:37:03  a  마무리가 2분 넘게 안 끝나 끊었다',
    '08:37:04  더 넘길 곳이 없어 멈췄다 — 원인을 치운 뒤 reset, 그만두려면 quit — 마지막 실패: a  마무리가 2분 넘게 안 끝나 끊었다',
  ]);
});

test('한도로 물러나면 언제까지 쉬는지, 추정이면 추정이라고', () => {
  const until = Date.parse('2026-09-26T13:50:00.000Z');
  const recs = [
    { ts: T('37:00'), kind: 'action', action: 'retire', backend: 'a', cooldown_source: 'exact', detail: { reason: 'threshold', until } },
    { ts: T('37:01'), kind: 'action', action: 'retire', backend: 'b', cooldown_source: 'guess', detail: { reason: 'manual', until } },
    { ts: T('37:02'), kind: 'action', action: 'retire', backend: 'c', detail: { reason: 'watchdog', until: null, banned: true } },
    { ts: T('37:03'), kind: 'action', action: 'notify_cooldown', backend: 'a', cooldown_source: 'guess', detail: { at: until } },
  ];
  assert.deepEqual(feed(recs).lines, [
    '08:37:00  a  한도 — 13:50 까지 쉰다',
    '08:37:01  b  한도 — 13:50 까지 쉰다 (추정)',
    '08:37:02  c  이번 작업에서는 다시 안 쓴다',
    '08:37:03  넘길 곳이 전부 한도다 — 13:50 에 풀리면 끝낸다 (추정)',
  ]);
});

test('대화 기록 없이 넘긴 인계는 그렇다고 적는다', () => {
  const recs = [
    TRIAL[0],
    TRIAL[1],
    { ...TRIAL[11], detail: { extract_ok: false, handoff_file: 'h.md' } },
    TRIAL[12],
  ];
  assert.equal(feed(recs).lines.at(-1), '08:37:33  codex 로 넘김 — 인계 문서: h.md (대화 기록 없이 넘김)');
});

test('모의 백엔드는 (모의) 를 붙인다', () => {
  const recs = [TRIAL[0], { ...TRIAL[1], detail: { mock: true, handoff: false } }];
  assert.equal(feed(recs).lines.at(-1), '08:37:10  claude-code (모의) 로 시작');
});

test('활동이 없는 백엔드도 요약에 나온다 — 없다고', () => {
  const { n } = feed(TRIAL.slice(0, 2));
  const out = n.summary();
  const at = out.indexOf('claude-code');
  assert.ok(at > 0 && out[at + 1] === '  기록된 활동 없음', out.join('\n'));
});

// 체험 때 궁금했던 건 "codex 가 count.md 와 summary.md 를 만들었나"였다 — 횟수가 아니라 무엇을.
test('요약은 무엇을 했나로 답한다 — 파일은 한 번씩, 명령은 서로 다른 것 몇 개를 잘라서', () => {
  const act = (s, what, target) => ({ ts: T(s), kind: 'activity', backend: 'codex', what, target });
  const long = 'python -c "print(1)" && echo 이것은 아주 긴 명령이라 잘려야 한다 0123456789';
  const { n } = feed([
    TRIAL[0],
    { ...TRIAL[1], backend: 'codex' },
    act('40:01', 'write', 'C:\\supervisor-trial\\work\\notes\\count.md'),
    act('40:02', 'edit', 'C:\\supervisor-trial\\work\\notes\\count.md'), // 만든 뒤 고침 — 만듦에만
    act('40:03', 'edit', 'C:\\supervisor-trial\\work\\TODO.md'),
    act('40:04', 'edit', 'C:\\supervisor-trial\\work\\TODO.md'), // 같은 파일 두 번 — 한 번만
    act('40:05', 'run', 'git status'),
    act('40:06', 'run', 'git status'), // 같은 명령 — 목록엔 한 번, 횟수엔 둘
    act('40:07', 'run', long),
    act('40:08', 'run', 'npm test'),
    act('40:09', 'run', 'git --version'),
  ]);
  const out = n.summary();
  const at = out.indexOf('codex');
  assert.deepEqual(out.slice(at, at + 4), [
    'codex',
    '  만듦  notes\\count.md',
    '  고침  TODO.md',
    '  실행  git status · python -c "print(1)" && echo 이것은 아주 긴 명… · npm test 외 1개 (5번)',
  ]);
});

test('모르는 kind·깨진 레코드는 조용히 넘긴다', () => {
  const n = createNarrator({ time });
  assert.equal(n.line(null), null);
  assert.equal(n.line({ ts: T('37:00'), kind: 'weird' }), null);
});

// ---- 도우미 ----

test('shortPath: 작업 폴더 안만 줄인다 — 구분자·대소문자 무관', () => {
  assert.equal(shortPath('C:\\supervisor-trial\\work\\notes\\a.md', CWD), 'notes\\a.md');
  assert.equal(shortPath('c:/supervisor-trial/work/notes/a.md', CWD), 'notes/a.md');
  assert.equal(shortPath('C:\\supervisor-trial\\workshop\\a.md', CWD), 'C:\\supervisor-trial\\workshop\\a.md', '이름이 겹치는 옆 폴더');
  assert.equal(shortPath('/home/u/p/a.md', '/home/u/p/'), 'a.md');
  assert.equal(shortPath('a.md', null), 'a.md');
});

test('duration: 초·분·시간', () => {
  assert.equal(duration(4_000), '4초');
  assert.equal(duration(60_000), '1분');
  assert.equal(duration(192_000), '3분 12초');
  assert.equal(duration(3_720_000), '1시간 2분');
});

test('localTime: 깨진 시각은 자리만 채운다', () => {
  assert.equal(localTime('nope'), '--:--:--');
  assert.match(localTime(T('37:10')), /^\d\d:\d\d:\d\d$/);
});

test('stateWord: 상태 이름을 다 사람 말로 바꾼다 — 모르는 이름은 그대로', () => {
  for (const s of STATES) {
    const w = stateWord(s);
    assert.notEqual(w, s, `${s} 를 바꿀 말이 없다`);
    assert.equal(STATES.some((x) => w.includes(x)), false, `${s} → "${w}" 에 상태 이름이 남았다`);
  }
  assert.equal(stateWord('weird'), 'weird');
});

test('QUIET_MS 는 1분 — 5분 멈춤 기준 전에 네 번은 보인다', () => {
  assert.equal(QUIET_MS, 60_000);
});

for (const settings of [undefined, { thresholds: {} }]) {
  test(`실패 후 6분 26초 뒤 reset: spawn 전 heartbeat 에 옛 조용함이 안 나온다 (settings ${!!settings})`, () => {
    const ts = ms => new Date(Date.UTC(2026, 9, 4, 11, 33, 22) + ms).toISOString();
    const n = createNarrator({ time });
    const send = (ms, fields) => n.line({ ts: ts(ms), ...fields });
    send(0, { kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn' });
    send(0, { kind: 'action', action: 'spawn_next', backend: 'codex' });
    send(1000, { kind: 'transition', from: 'running', to: 'evaluating', trigger: 'exit_fail' });
    send(1000, { kind: 'transition', from: 'evaluating', to: 'failed', trigger: 'no_backend' });
    send(386000, { kind: 'transition', from: 'failed', to: 'idle', trigger: 'user_reset' });
    send(386001, { kind: 'transition', from: 'idle', to: 'running', trigger: 'spawn', settings });
    const beat = { kind: 'heartbeat', backend: 'codex', state: 'running', final: false };
    assert.equal(send(386002, beat), null, '새 시작 줄보다 옛 조용함이 먼저 나왔다');
    assert.match(send(386020, { kind: 'action', action: 'spawn_next', backend: 'codex' }), /codex 로 시작/);
    assert.equal(send(446019, beat), null);
    assert.match(send(446020, beat), /마지막 활동 1분 전$/);
  });
}

test('실패 후보에서 새 후보로 spawn 할 때도 이전 백엔드의 조용함을 버린다', () => {
  const { n } = feed([
    { ts: T('30:00'), kind: 'action', action: 'spawn_next', backend: 'a' },
    { ts: T('30:01'), kind: 'transition', from: 'running', to: 'evaluating', trigger: 'exit_fail' },
    { ts: T('36:26'), kind: 'transition', from: 'evaluating', to: 'running', trigger: 'spawn' },
  ]);
  assert.equal(n.line({ ts: T('36:26'), kind: 'heartbeat', state: 'running', backend: 'a' }), null);
  n.line({ ts: T('36:27'), kind: 'action', action: 'spawn_next', backend: 'b' });
  assert.equal(n.line({ ts: T('37:26'), kind: 'heartbeat', state: 'running', backend: 'b' }), null);
  assert.match(n.line({ ts: T('37:27'), kind: 'heartbeat', state: 'running', backend: 'b' }), /b.*마지막 활동 1분 전/);
});
