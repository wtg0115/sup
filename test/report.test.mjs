// report.mjs — 훅 기록을 목록으로 뽑는다. 로컬 모델 설명 경로는 09-28 에 뺐다.
//
// 임시 기록 폴더와 임시 출력 파일로만 돌린다. 실제 ~/.claude/ko-log 에 안 쓴다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPORT = fileURLToPath(new URL('../hooks/report.mjs', import.meta.url));

function runReport(t, events) {
  const dir = mkdtempSync(join(tmpdir(), 'sup-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'events.jsonl'), events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
  const out = join(dir, 'report.md');
  const r = spawnSync(process.execPath, [REPORT, '--days', '1', '--out', out], {
    env: { ...process.env, SUPERVISOR_HOOK_LOG_DIR: dir, HOME: dir, USERPROFILE: dir },
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
  });
  return { r, text: r.status === 0 ? readFileSync(out, 'utf8') : '' };
}

const ts = () => new Date().toISOString();
const ev = (event, command, extra = {}) => ({ ts: ts(), session: 's1', id: null, tool: 'Bash', command, event, ...extra });

test('머리 줄은 호출 단위로 센다 — 한 명령이 실행도 되고 차단도 되면 따로 센다', (t) => {
  const { r, text } = runReport(t, [
    ev('attempted', 'rm -rf build', { id: 'a1' }),
    ev('executed', 'rm -rf build', { id: 'a1' }),
    ev('blocked_by_rule', 'rm -rf build', { id: 'a2', reason: 'x' }),
  ]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(text.includes('> 호출 2번: 실행 1 / 시도만 0 / 차단 1 · 고유 명령 1개'), text.split('\n').slice(0, 6).join('\n'));
});

test('id 없는 기록은 같은 세션·명령의 시도와 실행을 한 호출로 묶는다', (t) => {
  const { r, text } = runReport(t, [
    ev('attempted', 'npm run build'),
    ev('executed', 'npm run build'),
    ev('attempted', 'npm run build'),
  ]);
  assert.equal(r.status, 0, r.stderr);
  // 두 번 시도했고 그중 한 번만 실행 기록이 있다. 전에는 anon-N 이 매 줄 새 호출이라 3번으로 셌다
  assert.ok(text.includes('> 호출 2번: 실행 1 / 시도만 1 / 차단 0 · 고유 명령 1개'), text.split('\n').slice(0, 6).join('\n'));
});

test('로컬 모델을 부르지 않는다 — 설명 없이 목록만 쓴다', (t) => {
  const { r, text } = runReport(t, [ev('attempted', 'ls -la', { id: 'b1' }), ev('executed', 'ls -la', { id: 'b1' })]);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(text.includes('`ls -la`'));
  assert.equal(/Ollama|모델|설명 생성/.test(text + r.stderr), false, text + r.stderr);
});

test('JSON 이지만 레코드가 아닌 줄은 건너뛴다 (09-28 외부 감사 N14)', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const good = JSON.stringify(ev('executed', 'npm test', { id: 'z1' }));
  writeFileSync(join(dir, 'events.jsonl'), ['null', '42', '[1]', '"x"', good].join('\n') + '\n', 'utf8');
  const out = join(dir, 'report.md');
  const r = spawnSync(process.execPath, [REPORT, '--days', '1', '--out', out], {
    env: { ...process.env, SUPERVISOR_HOOK_LOG_DIR: dir, HOME: dir, USERPROFILE: dir },
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(readFileSync(out, 'utf8').includes('> 호출 1번: 실행 1'));
});
