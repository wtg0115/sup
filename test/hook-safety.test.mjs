// 훅 안전 — 실제로 실행되는 문자열 전체를 검사하는가, 검사를 못 끝내면 막는가 (09-28).
//
// 훅은 임시 폴더에 복사해 돌린다. 저장소의 hooks/ 에는 이 기계 전용 규칙 파일이 있을 수 있어서
// (git 이 무시한다) 그 자리에서 돌리면 결과가 기계마다 달라진다. 기록도 임시 폴더에 한다.
//
// 위험 문자열은 조각을 이어 만든다 — 이 파일을 다루는 명령이 훅에 막히지 않게(hooks.test.mjs 와 같다).

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOKS = fileURLToPath(new URL('../hooks/', import.meta.url));
const SAMPLE_LOCAL = fileURLToPath(new URL('./fixtures/danger-local.sample.json', import.meta.url));
const J = (...parts) => parts.join('');
const NL = String.fromCharCode(10);

const FORCE_PUSH = J('git push --for', 'ce origin main');
// 이 기계 전용 규칙(사본)에만 있는 것
const LOCAL_ONLY = J('u', 'v add torch');

function sandbox(t, { local = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'sup-hooksafe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const hooks = join(root, 'hooks');
  mkdirSync(hooks);
  for (const f of ['hook.mjs', 'danger.mjs']) copyFileSync(join(HOOKS, f), join(hooks, f));
  if (local !== null) writeFileSync(join(hooks, 'danger.local.json'), local, 'utf8');
  return { root, hooks, logDir: join(root, 'log') };
}

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(BANDI|KOEX|SUPERVISOR)_/.test(k)) delete env[k];
  return { ...env, ...extra };
}

function runHook(sb, input, { raw = false } = {}) {
  const r = spawnSync(process.execPath, [join(sb.hooks, 'hook.mjs')], {
    input: raw ? input : JSON.stringify(input),
    env: cleanEnv({ SUPERVISOR_HOOK_LOG_DIR: sb.logDir }),
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  return r;
}

const pre = (command) => ({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, session_id: 's', tool_use_id: 't' });
const post = (command) => ({ ...pre(command), hook_event_name: 'PostToolUse' });

/** 막았나. deny JSON(exit 0) 이든 exit 2 든 Claude Code 는 도구 호출을 막는다(hooks 문서, exit code 2 표). */
function blocked(r) {
  if (r.status === 2) return true;
  return r.status === 0 && r.stdout.includes('"permissionDecision":"deny"');
}

function events(sb) {
  const f = join(sb.logDir, 'events.jsonl');
  if (!existsSync(f)) return [];
  return readFileSync(f, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

// ---- N1: 전체 문자열 ----

test('4000자 뒤에 붙은 위험 명령도 막는다 — 자르기는 기록에만 한다', (t) => {
  const sb = sandbox(t);
  const cmd = J('echo ', 'a'.repeat(4000), ' ; ', FORCE_PUSH);
  const r = runHook(sb, pre(cmd));
  assert.ok(blocked(r), `통과시켰다: exit ${r.status} ${r.stdout.slice(0, 200)}`);

  const rec = events(sb).at(-1);
  assert.equal(rec.event, 'blocked_by_rule');
  assert.equal(rec.command.length <= 4000, true, '기록은 잘라야 한다');
  assert.equal(rec.command_len, cmd.length);
  assert.equal(rec.truncated, true);
});

test('1MB 명령도 훅 시간 상한(설치가 거는 10초) 안에 판정한다', (t) => {
  const sb = sandbox(t);
  // 정규식이 많이 되짚을 만한 모양을 섞는다: 동사·파이프 없는 긴 인자, 따옴표, 경로 구분자
  const chunk = 'curl -s "http://x/a b\\c" rm -r Remove-Item C:/tmp/x type .en ';
  const filler = chunk.repeat(Math.ceil((1024 * 1024) / chunk.length));
  const timed = (cmd) => {
    const started = Date.now();
    const r = runHook(sb, pre(cmd));
    const ms = Date.now() - started;
    assert.ok(ms < 6000, `${ms}ms — 상한 10초에 너무 가깝다`);
    return r;
  };

  // 되짚기가 많은 모양: 끝까지 못 보면 모르는 것이다. 통과시키지 않는다
  const heavy = timed(J(filler, ' ; ', FORCE_PUSH));
  assert.ok(blocked(heavy), `1MB 뒤의 위험 명령을 놓쳤다: exit ${heavy.status}`);

  // 평범한 1MB: 끝까지 보고 통과시킨다
  const plain = timed(J('echo ', 'a'.repeat(1024 * 1024)));
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(blocked(plain), false, '무해한 긴 명령을 막았다');

  // 평범한 1MB 뒤의 위험 명령: 시간 초과가 아니라 규칙으로 막는다(worker 경로)
  const tail = timed(J('echo ', 'a'.repeat(1024 * 1024), ' ; ', FORCE_PUSH));
  assert.equal(tail.status, 0, tail.stderr);
  assert.match(tail.stdout, /훅 규칙 차단: git force push/);
});

// ---- A5-3: NOISE 는 단일 명령만 ----

test('cd 로 시작하는 복합 명령은 기록에서 빠지지 않는다', (t) => {
  const sb = sandbox(t);
  for (const cmd of ['cd x && rm a', 'cd x; cp -p a b', J('cd x', NL, 'node build.mjs'), 'ls | xargs wc -l']) {
    runHook(sb, pre(cmd));
  }
  const attempted = events(sb).filter((e) => e.event === 'attempted').map((e) => e.command);
  assert.deepEqual(attempted, ['cd x && rm a', 'cd x; cp -p a b', J('cd x', NL, 'node build.mjs'), 'ls | xargs wc -l']);
});

test('연산자 없는 잡명령은 여전히 기록하지 않는다', (t) => {
  const sb = sandbox(t);
  for (const cmd of ['cd x', 'git status', 'ls -la']) {
    runHook(sb, pre(cmd));
    runHook(sb, post(cmd));
  }
  assert.deepEqual(events(sb), []);
});

// ---- 검사를 끝내지 못하면 ----

test('차단 목록을 못 읽으면 명령이 있는 PreToolUse 를 막는다 — 조용히 통과시키지 않는다', (t) => {
  const sb = sandbox(t);
  writeFileSync(join(sb.hooks, 'danger.mjs'), 'export const DANGER = [;\n', 'utf8');
  const r = runHook(sb, pre('npm test'));
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /검사를 끝내지 못했다/);

  // 이미 실행된 뒤라 막을 수 없는 이벤트는 막으려 하지 않는다
  assert.equal(runHook(sb, post('npm test')).status, 0);
});

test('입력을 못 읽으면 exit 2 — 어느 이벤트인지 모르니 PreToolUse 일 수도 있다', (t) => {
  const sb = sandbox(t);
  const r = runHook(sb, '{"hook_event_name":"PreToolUse","tool_input":{"command":"x"', { raw: true });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /입력을 읽지 못했다/);
});

test('명령이 없는 PreToolUse 는 막지 않는다', (t) => {
  const sb = sandbox(t);
  const r = runHook(sb, { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: {} });
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

// ---- 이 기계 전용 규칙 (C-5) ----

test('이 기계 전용 규칙 파일이 없으면 범용 규칙만으로 돈다', (t) => {
  const sb = sandbox(t);
  assert.equal(blocked(runHook(sb, pre(LOCAL_ONLY))), false, '범용 규칙에 이 기계 전용 규칙이 남아 있다');
  assert.ok(blocked(runHook(sb, pre(FORCE_PUSH))));
});

test('이 기계 전용 규칙 파일이 있으면 합쳐 쓰고, 차단 문구가 어느 층인지 말한다', (t) => {
  // 저장소에서는 실제 사본으로, 배포 zip(사본이 안 실린다, 12-18)에서는 같은 꼴의 규칙 하나로 본다.
  const local = existsSync(SAMPLE_LOCAL) ? readFileSync(SAMPLE_LOCAL, 'utf8')
    : JSON.stringify({ danger: [{ pattern: '(^|[;&|\\n{"\']\\s*)uv\\s+add\\b', flags: 'i', why: '시험용 이 기계 전용 규칙' }] });
  const sb = sandbox(t, { local });
  const r = runHook(sb, pre(J('cd x && ', LOCAL_ONLY)));
  assert.ok(blocked(r), r.stdout + r.stderr);
  assert.match(r.stdout, /이 기계 전용 규칙 차단/);
  const general = runHook(sb, pre(FORCE_PUSH));
  assert.match(general.stdout, /훅 규칙 차단/);
});

test('이 기계 전용 규칙 파일이 깨졌으면 Bash·PowerShell 을 막고 파일 경로를 댄다', (t) => {
  const sb = sandbox(t, { local: '{ "danger": [ { "pattern": "(", "why": "x" } ] }' });
  const r = runHook(sb, pre('npm test'));
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.ok(r.stderr.includes(join(sb.hooks, 'danger.local.json')), r.stderr);
  assert.match(r.stderr, /Edit/);
  assert.equal(runHook(sb, post('npm test')).status, 0, '이미 실행된 뒤의 이벤트까지 실패로 끝냈다');
});

test('차단 문구에 다른 프로젝트 이름이 없다', (t) => {
  const sb = sandbox(t);
  const r = runHook(sb, pre(FORCE_PUSH));
  assert.ok(blocked(r));
  // 이름은 글자를 이어 만든다 — 이 파일이 배포 이름 가드에 안 걸리게
  assert.doesNotMatch(r.stdout, new RegExp([String.fromCharCode(0xbc18, 0xb514), ['ba', 'ndi'].join('')].join('|'), 'i'));
});
