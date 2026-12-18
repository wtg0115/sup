// 10-04 체험: stderr 만 내고 실패한 자식의 원인을 화면과 기록에서 찾는다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createSupervisor } from '../supervisor/index.mjs';
import { createLogger } from '../supervisor/log.mjs';
import { createNarrator } from '../supervisor/narrate.mjs';
import * as activity from '../supervisor/activity.mjs';

const MOCK = fileURLToPath(new URL('../tools/mock-backend.mjs', import.meta.url));
const REASON = 'Not inside a trusted directory and --skip-git-repo-check was not specified.';
const backend = (id, cwd) => ({
  id, kind: 'cli', priority: 1, mock: true,
  spawn: { cmd: process.execPath, args: [MOCK, '--scenario', 'stderr-fail'], cwd },
  safety: { args: ['--mock-safety', 'test'] }, handoff: { via: 'arg' }, probe: null,
});

async function runFailure(t, { outputs, withSink = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'trial-failure-'));
  const lines = [];
  const narrator = createNarrator();
  const logger = createLogger({ onRecord: r => { const s = narrator.line(r); if (s) lines.push(s); } });
  let n = 0;
  const spawnImpl = outputs ? () => {
    const c = new EventEmitter(); // pid 없음: 다른 프로세스를 끊지 않는다.
    c.stdin = new PassThrough(); c.stdout = new PassThrough(); c.stderr = new PassThrough();
    const { out = '', err = '', code = 1 } = outputs[n++];
    setImmediate(() => {
      c.stdout.end(out); c.stderr.end(err);
      setImmediate(() => c.emit('close', code, null));
    });
    return c;
  } : undefined;
  const cfg = {
    backends: (outputs ?? [null]).map((_, i) => backend(`mock-${i}`, dir)),
    grace_ms: { default: 1000 }, first_event_timeout_ms: 15000,
    drain_timeout_ms: 1000, watchdog: { max_consecutive_denials: 3 },
  };
  const sup = createSupervisor(cfg, { logger, spawnImpl, outputDir: withSink ? join(dir, 'output') : null,
    notifyStream: { isTTY: false, write() {} } });
  t.after(() => sup.stop());
  const done = new Promise(resolve => sup.onTransition(({ to }) => { if (to === 'failed') resolve(); }));
  sup.run('테스트');
  await done;
  await sup.settle();
  return { lines, failures: logger.records().filter(r => r.action === 'log_failure'), dir };
}

test('stderr-fail mock: stdout 없이 stderr 한 줄과 exit 1', () => {
  const r = spawnSync(process.execPath, [MOCK, '--scenario', 'stderr-fail'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr.trim(), REASON);
});

test('stderr 마지막 줄은 제어문자 제거 → 활동과 같은 비밀값 가림 → 240자 상한', () => {
  const raw = '\u001b[31mAPI_KEY=super-secret-value\u001b[0m\t\u0007\u202e 이유 ' + '가'.repeat(300);
  const result = activity.stderrTail(raw);
  assert.ok(result.length <= 240);
  assert.match(result, /API_KEY=\*\*\*/);
  assert.doesNotMatch(result, /super-secret|[\p{Cc}\p{Cf}]/u);
  assert.ok(result.endsWith('…'));
  assert.equal(activity.stderrTail('Bearer abcdefghijklmnop'), activity.maskSecrets('Bearer abcdefghijklmnop'));
});

test('mock 실패: 화면·log_failure·마지막 멈춤 줄에 이유와 stderr 경로', { timeout: 20000 }, async t => {
  const { lines, failures } = await runFailure(t);
  const d = failures[0].detail;
  assert.equal(d.reason, 'exit_without_output');
  assert.equal(d.code, 1);
  assert.equal(d.stderr_tail, REASON);
  assert.equal(readFileSync(d.stderr_file, 'utf8').trim(), REASON);
  assert.equal(existsSync(d.stderr_file.replace('.stderr.txt', '.ndjson')), false);
  const failed = lines.find(l => l.includes('아무 응답 없이'));
  assert.ok(failed.includes(d.stderr_file), failed);
  assert.ok(failed.endsWith(REASON), failed);
  assert.ok(lines.find(l => l.includes('더 넘길 곳이 없어')).includes(REASON));
});

for (const [label, out, code, reason] of [
  ['stdout 없는 exit 0', '', 0, 'exit_without_output'],
  ['이벤트 뒤 exit 1', '{"type":"init"}\n', 1, 'exit_code'],
]) {
  test(`${label}: 마지막 유효 stderr 를 가려서 남긴다`, { timeout: 10000 }, async t => {
    const { failures, lines } = await runFailure(t, { outputs: [{ out, code,
      err: '첫 오류\n\u001b[31m마지막 오류 API_KEY=hidden-value\u001b[0m\u0007\n\n' }] });
    const d = failures[0].detail;
    assert.equal(d.reason, reason);
    assert.equal(d.stderr_tail, '마지막 오류 API_KEY=***');
    assert.doesNotMatch(JSON.stringify(failures) + lines.join('\n'), /hidden-value|첫 오류/);
  });
}

test('출력 파일을 안 남겨도 stderr 이유는 남고, 다음 자식에 앞 stderr 가 섞이지 않는다', { timeout: 10000 }, async t => {
  const { failures, lines } = await runFailure(t, { withSink: false,
    outputs: [{ err: '첫 자식 이유\n' }, { err: '' }] });
  assert.equal(failures[0].detail.stderr_tail, '첫 자식 이유');
  assert.equal(failures[0].detail.stderr_file, null);
  assert.equal(failures[1].detail.stderr_tail, null);
  const last = lines.find(l => l.includes('더 넘길 곳이 없어'));
  assert.match(last, /아무 응답 없이/);
  assert.doesNotMatch(last, /첫 자식 이유/);
});
