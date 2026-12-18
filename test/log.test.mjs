// log.mjs 테스트 — JSONL 형식과 kind 5종.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createLogger, openOutput, KINDS } from '../supervisor/log.mjs';

const FIXED = '2026-09-04T10:22:31.004Z';
const clock = () => FIXED;

test('kind 는 다섯 가지뿐이다', () => {
  assert.deepEqual([...KINDS].sort(), ['action', 'activity', 'heartbeat', 'reading', 'transition']);
});

// ---- heartbeat ----
//
// 세 종류로는 "죽었다"를 못 적는다. 마지막 전이가 running 이면 프로세스가
// 사라져도 로그는 영원히 running 이라고 말한다. 살아 있다는 신호를 주기적으로
// 남기고, 끝날 때 끝났다고 적는 것이 네 번째 kind 가 있는 이유다.

test('heartbeat 는 pid 와 상태를 남긴다', () => {
  const log = createLogger({ clock });
  const rec = log.heartbeat({ pid: 4242, state: 'running', backend: 'b1' });
  assert.deepEqual(rec, {
    ts: FIXED,
    kind: 'heartbeat',
    pid: 4242,
    state: 'running',
    backend: 'b1',
    final: false,
  });
});

test('heartbeat 는 final 로 정상 종료를 적는다', () => {
  const log = createLogger({ clock });
  const rec = log.heartbeat({ pid: 7, state: 'idle', final: true, reason: 'closed' });
  assert.equal(rec.final, true);
  assert.equal(rec.reason, 'closed');
  assert.equal(rec.backend, null);
});

test('heartbeat 에 pid 가 없으면 던진다', () => {
  const log = createLogger({ clock });
  // pid 없는 생존 신호는 생존을 증명하지 못한다. 조용히 넘기면 안 된다.
  assert.throws(() => log.heartbeat({ state: 'running' }), /pid/);
});

test('heartbeat 에 state 가 없으면 던진다', () => {
  const log = createLogger({ clock });
  assert.throws(() => log.heartbeat({ pid: 1 }), /state/);
});

test('transition 은 from/to/trigger/actions 를 남긴다', () => {
  const log = createLogger({ clock });
  const rec = log.transition({
    from: 'running',
    to: 'draining',
    trigger: 'threshold',
    backend: 'b1',
    actions: [],
  });
  assert.deepEqual(rec, {
    ts: FIXED,
    kind: 'transition',
    from: 'running',
    to: 'draining',
    trigger: 'threshold',
    backend: 'b1',
    actions: [],
  });
});

test('transition 에 필수 필드가 빠지면 던진다', () => {
  const log = createLogger({ clock });
  assert.throws(() => log.transition({ from: 'idle', to: 'running' }), /trigger/);
  assert.throws(() => log.transition({ from: 'idle', trigger: 'spawn' }), /trigger/);
});

test('reading 은 probe 반환값을 스네이크 케이스로 편다', () => {
  const log = createLogger({ clock });
  const rec = log.reading({
    backend: 'b1',
    reading: { short: 0.91, long: 0.06, shortReset: 1788359400, longReset: 1788681600 },
  });
  assert.deepEqual(rec, {
    ts: FIXED,
    kind: 'reading',
    backend: 'b1',
    short: 0.91,
    long: 0.06,
    short_reset: 1788359400,
    long_reset: 1788681600,
  });
});

test('reading 이 비면 던진다', () => {
  const log = createLogger({ clock });
  assert.throws(() => log.reading({ backend: 'b1', reading: null }), /reading/);
});

test('action 은 cooldown_source 를 붙일 수 있다', () => {
  const log = createLogger({ clock });
  const guess = log.action({ action: 'spawn_next', backend: 'b2', cooldownSource: 'guess' });
  assert.equal(guess.cooldown_source, 'guess');

  const plain = log.action({ action: 'make_handoff', backend: 'b1' });
  assert.equal('cooldown_source' in plain, false);
});

test('cooldown_source 가 exact/guess 가 아니면 던진다 — 추정치를 실측으로 착각하면 안 된다', () => {
  const log = createLogger({ clock });
  assert.throws(() => log.action({ action: 'x', cooldownSource: 'maybe' }), /cooldown_source/);
});

test('action 이름이 없으면 던진다', () => {
  const log = createLogger({ clock });
  assert.throws(() => log.action({ backend: 'b1' }), /action/);
});

test('파일에 JSONL 로 한 줄씩 쌓인다', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const file = join(dir, 'nested', 'supervisor.jsonl'); // 없는 디렉터리도 만들어야 한다
  const log = createLogger({ file, clock });

  log.transition({ from: 'idle', to: 'running', trigger: 'spawn', actions: ['spawn_next'] });
  log.reading({ backend: 'b1', reading: { short: 0.3, long: 0.05 } });
  log.action({ action: 'spawn_next', backend: 'b1' });

  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 3);
  const parsed = lines.map((l) => JSON.parse(l));
  assert.deepEqual(parsed.map((p) => p.kind), ['transition', 'reading', 'action']);
  for (const p of parsed) assert.equal(p.ts, FIXED);
});

test('reset 이 없는 reading 은 null 로 채운다', () => {
  const log = createLogger({ clock });
  const rec = log.reading({ backend: 'b1', reading: { short: 0.3, long: 0.05 } });
  assert.equal(rec.short_reset, null);
  assert.equal(rec.long_reset, null);
});

test('records() 는 사본을 준다', () => {
  const log = createLogger({ clock });
  log.action({ action: 'log_failure' });
  const a = log.records();
  a.push('오염');
  assert.equal(log.records().length, 1);
});

// ---- activity ----
//
// 자식이 무엇을 했나. supervisor 사건이 아니라서 앞의 넷에 못 싣는다.

test('activity 는 백엔드·무엇·대상만 남긴다', () => {
  const log = createLogger({ clock });
  const rec = log.activity({ backend: 'b1', what: 'write', target: 'notes/a.md' });
  assert.deepEqual(rec, { ts: FIXED, kind: 'activity', backend: 'b1', what: 'write', target: 'notes/a.md' });
});

test('activity 에 what/target 이 빠지면 던진다', () => {
  const log = createLogger({ clock });
  assert.throws(() => log.activity({ backend: 'b1', target: 'x' }), /activity/);
  assert.throws(() => log.activity({ backend: 'b1', what: 'run' }), /activity/);
});

// ---- 자식의 날것 출력 ----

test('openOutput: stdout 은 받은 줄 그대로, stderr 는 따로. 없는 폴더도 만든다', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-out-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const out = openOutput(join(dir, 'run-1'), '1-b1');
  out.stdout('{"type":"a"}');
  out.stdout('깨진 줄 그대로');
  out.stderr('경고 한 줄');

  assert.equal(out.file, join(dir, 'run-1', '1-b1.ndjson'));
  assert.equal(readFileSync(out.file, 'utf8'), '{"type":"a"}\n깨진 줄 그대로\n');
  assert.equal(readFileSync(join(dir, 'run-1', '1-b1.stderr.txt'), 'utf8'), '경고 한 줄\n');
  assert.equal(out.error(), null);
});

test('openOutput: stderr 가 없으면 stderr 파일도 안 만든다', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-out-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = openOutput(dir, '1-b1');
  out.stdout('x');
  assert.equal(existsSync(join(dir, '1-b1.stderr.txt')), false);
});

test('openOutput: 못 쓰면 던지지 않고 error 에 남긴다 — 기록 때문에 전환이 멈추면 안 된다', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-out-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // 폴더 자리에 파일이 있으면 mkdir 이 실패한다
  const blocker = join(dir, 'blocked');
  createLogger({ file: blocker }).action({ action: 'x' });
  const out = openOutput(blocker, '1-b1');
  assert.doesNotThrow(() => out.stdout('x'));
  assert.notEqual(out.error(), null);
});
