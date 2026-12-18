// 환경변수 옛 이름(BANDI_·KOEX_) — 09-28 에 SUPERVISOR_ 로 바꿨다.
//
// supervisor·설치 스크립트는 옛 이름을 보면 새 이름을 알려 주며 멈춘다. 훅은 멈추지 않고 한 번만 남긴다.
// 실제 사용자 설정·기록 폴더에 안 닿게 전부 임시 폴더와 임시 HOME 으로 돌린다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { RENAMED, findOldNames, namesInEnvFile, describe, renamedTo } from '../supervisor/env-names.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const INDEX = join(REPO, 'supervisor', 'index.mjs');
const HOOK = join(REPO, 'hooks', 'hook.mjs');

function box(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sup-envnames-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: dir, USERPROFILE: dir };
  for (const k of Object.keys(env)) if (/^(BANDI|KOEX|SUPERVISOR)_/.test(k)) delete env[k];
  return { dir, env };
}

test('옛 이름마다 새 이름이 SUPERVISOR_ 로 시작한다. 표에 없는 옛 접두는 없어진 기능(null)이다', () => {
  for (const [oldName, newName] of Object.entries(RENAMED)) {
    assert.match(oldName, /^(BANDI|KOEX)_/);
    assert.match(newName, /^SUPERVISOR_/, oldName);
  }
  assert.equal(renamedTo('BANDI_VAULT'), null);
  assert.equal(renamedTo('KOEX_TIMEOUT_MS'), null);
  assert.equal(renamedTo('SUPERVISOR_LOG'), undefined);
  assert.equal(renamedTo('PATH'), undefined);
  const targets = Object.values(RENAMED).filter(Boolean);
  assert.equal(new Set(targets).size, targets.length, '두 옛 이름이 같은 새 이름을 가리킨다');
});

test('.env 에서 켜진 줄만 읽는다 — 주석으로 꺼 둔 옛 이름은 안 걸린다', () => {
  assert.deepEqual(namesInEnvFile('# BANDI_BACKENDS=\nexport KOEX_LOG_DIR=/x\n  SUPERVISOR_LOG = y\n'), [
    'KOEX_LOG_DIR',
    'SUPERVISOR_LOG',
  ]);
});

test('환경과 .env 양쪽에서 찾고, 새 이름과 위치를 같이 댄다', () => {
  const found = findOldNames({
    env: { BANDI_SUPERVISOR_LOG: 'x', PATH: 'y' },
    files: [{ file: 'a/.env', text: 'BANDI_VAULT=v\nSUPERVISOR_CONFIG=c\n' }],
  });
  assert.deepEqual(found, [
    { name: 'BANDI_SUPERVISOR_LOG', to: 'SUPERVISOR_LOG', where: '환경변수' },
    { name: 'BANDI_VAULT', to: null, where: 'a/.env' },
  ]);
  const text = describe(found);
  assert.ok(text.includes('SUPERVISOR_LOG 로 바꾼다'), text);
  assert.ok(text.includes('없어진 기능'), text);
});

test('supervisor 는 환경에 옛 이름이 있으면 설정을 읽기 전에 exit 2 로 멈춘다', (t) => {
  const { dir, env } = box(t);
  const r = spawnSync(process.execPath, [INDEX, 'run', '작업'], {
    cwd: dir,
    env: { ...env, BANDI_BACKENDS: join(dir, 'nope.json') },
    encoding: 'utf8',
    timeout: 20000,
    windowsHide: true,
  });
  assert.equal(r.status, 2, r.stderr);
  assert.ok(r.stderr.includes('BANDI_BACKENDS  → SUPERVISOR_CONFIG 로 바꾼다'), r.stderr);
  assert.equal(r.stderr.includes('nope.json'), false, '옛 이름의 값으로 설정을 읽으려 했다');
});

test('supervisor 는 명령을 친 폴더의 .env 에 옛 이름이 있어도 멈춘다 — status 도', (t) => {
  const { dir, env } = box(t);
  writeFileSync(join(dir, '.env'), '# 설명\nKOEX_LOG_DIR=/tmp/x\n', 'utf8');
  const r = spawnSync(process.execPath, [INDEX, 'status'], { cwd: dir, env, encoding: 'utf8', timeout: 20000, windowsHide: true });
  assert.equal(r.status, 2, r.stderr);
  assert.ok(r.stderr.includes('KOEX_LOG_DIR  → SUPERVISOR_HOOK_LOG_DIR 로 바꾼다'), r.stderr);
  assert.ok(r.stderr.includes(join(dir, '.env')), r.stderr);
});

test('훅은 옛 이름을 봐도 멈추지 않고, 같은 목록이면 한 번만 남긴다', (t) => {
  const { dir, env } = box(t);
  const run = (extra) =>
    spawnSync(process.execPath, [HOOK], {
      env: { ...env, SUPERVISOR_HOOK_LOG_DIR: dir, ...extra },
      input: JSON.stringify({ hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' } }),
      encoding: 'utf8',
      timeout: 20000,
      windowsHide: true,
    });

  for (let i = 0; i < 3; i += 1) assert.equal(run({ KOEX_DISABLE: '1' }).status, 0);
  const rec = () =>
    readFileSync(join(dir, 'events.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l))
      .filter((r) => r.kind === 'old_env_names');
  assert.equal(rec().length, 1, '매번 쌓였다');
  assert.deepEqual(rec()[0].names, ['KOEX_DISABLE']);

  // 옛 이름의 끄기 스위치는 안 읽는다 — 기록이 계속 남는다
  const executed = readFileSync(join(dir, 'events.jsonl'), 'utf8').split('\n').filter((l) => l.includes('"executed"'));
  assert.equal(executed.length, 3, 'KOEX_DISABLE 를 읽어 훅을 껐다');

  // 목록이 바뀌면 한 번 더 남긴다
  run({ KOEX_DISABLE: '1', BANDI_VAULT: 'v' });
  assert.equal(rec().length, 2);
});
