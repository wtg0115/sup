// 훅 스크립트 둘의 경로 인자·환경변수.
//
// 경로는 인자 > 환경변수 > 기존 값 순이다:
//   --project-dir= / SUPERVISOR_TRANSCRIPT_DIR   extract
//
// 09-28 에 hooks/handoff.mjs 와 PreCompact 스냅샷을 걷어내면서 vault 경로(--vault= / BANDI_VAULT)도
// 같이 빠졌다. 그 둘만 vault 에 썼다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HOOKS = fileURLToPath(new URL('../hooks/', import.meta.url));
const SCRIPTS = ['hook.mjs', 'extract.mjs'];

// 경로 환경변수를 걷어낸다. 테스트 기계 설정이 새어 들어오면 기본값 검증이 무의미하다.
function cleanEnv(extra = {}) {
  const env = { ...process.env };
  for (const k of Object.keys(env)) if (/^(BANDI|KOEX|SUPERVISOR)_/.test(k)) delete env[k];
  return { ...env, ...extra };
}

function transcript(dir, text, name = 'session-0001.jsonl') {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  const rec = { type: 'user', timestamp: new Date().toISOString(), message: { content: text } };
  writeFileSync(file, JSON.stringify(rec) + '\n', 'utf8');
  return file;
}

function run(script, { args = [], env, input = '' }) {
  return spawnSync(process.execPath, [script, ...args], {
    input,
    env,
    encoding: 'utf8',
    timeout: 30000,
    windowsHide: true,
  });
}

test('훅 스크립트가 읽는 환경변수는 SUPERVISOR_ 셋이다', () => {
  const used = new Set();
  for (const f of SCRIPTS) {
    for (const m of readFileSync(join(HOOKS, f), 'utf8').matchAll(/process\.env\.(SUPERVISOR_[A-Z_]+)/g)) {
      used.add(m[1]);
    }
  }
  assert.deepEqual([...used].sort(), ['SUPERVISOR_HOOK_DISABLE', 'SUPERVISOR_HOOK_LOG_DIR', 'SUPERVISOR_TRANSCRIPT_DIR']);
});

// ---- hook ----

test('hook: settings.json 과 같은 인자 없는 호출이 그대로 돈다', (t) => {
  const logDir = mkdtempSync(join(tmpdir(), 'sup-hooklog-'));
  t.after(() => rmSync(logDir, { recursive: true, force: true }));

  const payload = JSON.stringify({
    hook_event_name: 'PreToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'node --version' },
    session_id: 's-1',
    tool_use_id: 'tu-1',
    cwd: HOOKS,
  });
  const r = run(join(HOOKS, 'hook.mjs'), { env: cleanEnv({ SUPERVISOR_HOOK_LOG_DIR: logDir }), input: payload });

  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '', '결정을 내렸다 — 통과여야 한다');
  const events = readFileSync(join(logDir, 'events.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(events.at(-1).event, 'attempted');
  assert.equal(events.at(-1).command, 'node --version');
});

test('hook: 걸지 않은 이벤트(옛 PreCompact 등)는 아무것도 안 남기고 통과한다', (t) => {
  const logDir = mkdtempSync(join(tmpdir(), 'sup-hooklog-'));
  t.after(() => rmSync(logDir, { recursive: true, force: true }));

  for (const name of ['PreCompact', 'StopFailure', 'Notification']) {
    const r = run(join(HOOKS, 'hook.mjs'), {
      env: cleanEnv({ SUPERVISOR_HOOK_LOG_DIR: logDir }),
      input: JSON.stringify({ hook_event_name: name, transcript_path: join(logDir, 'none.jsonl') }),
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, '', `${name}: 결정을 내렸다`);
  }
  assert.throws(() => readFileSync(join(logDir, 'events.jsonl'), 'utf8'), /ENOENT/, '기록을 남겼다');
});

// ---- extract ----

test('extract: --project-dir= 인자가 SUPERVISOR_TRANSCRIPT_DIR 보다 먼저다', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'sup-hookpaths-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const argDir = join(root, 'proj-arg');
  const envDir = join(root, 'proj-env');
  transcript(argDir, '인자로 준 폴더의 대화');
  transcript(envDir, '환경변수로 준 폴더의 대화');

  let r = run(join(HOOKS, 'extract.mjs'), { args: ['--hours=1'], env: cleanEnv({ SUPERVISOR_TRANSCRIPT_DIR: envDir }) });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('환경변수로 준 폴더의 대화'));

  r = run(join(HOOKS, 'extract.mjs'), {
    args: ['--hours=1', `--project-dir=${argDir}`],
    env: cleanEnv({ SUPERVISOR_TRANSCRIPT_DIR: envDir }),
  });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes('인자로 준 폴더의 대화'));
  assert.equal(r.stdout.includes('환경변수로 준 폴더의 대화'), false);
});
