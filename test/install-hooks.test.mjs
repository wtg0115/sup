// tools/install-hooks.mjs — 사용자 설정 파일에 훅을 더하고 걷어낸다 (09-28, 감사 C-1·외부 N2·N10·N11).
//
// 진짜 사용자 설정에 닿지 않게: 설정 파일은 SUPERVISOR_HOOK_SETTINGS 로 임시 파일을 주고,
// HOME·USERPROFILE 도 임시 폴더로 바꾼다. 환경변수 이름을 하나 빠뜨려도 기본값(~/.claude)이
// 임시 폴더를 가리키게 하려는 것이다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { merge, unmerge, isOurs, EVENTS, checkShape } from '../tools/install-hooks.mjs';
import { isWindows } from '../supervisor/platform.mjs';

const REPO = fileURLToPath(new URL('..', import.meta.url));
const TOOL = join(REPO, 'tools', 'install-hooks.mjs');
const OURS = `node "${join(REPO, 'hooks', 'hook.mjs').replace(/\\/g, '/')}"`;
const entry = (command, extra = {}) => ({ ...extra, hooks: [{ type: 'command', command }] });

// ---- EVENTS · isOurs ----

test('거는 이벤트는 셋이다 — 읽는 쪽 없는 StopFailure·Notification·PreCompact 는 뺐다', () => {
  assert.deepEqual(EVENTS.map((e) => e.event), ['PreToolUse', 'PostToolUse', 'PermissionDenied']);
  assert.equal(EVENTS.find((e) => e.event === 'PreToolUse').matcher, 'Bash|PowerShell');
});

test('isOurs 는 구분자·대소문자·따옴표 차이를 흡수하고 남의 명령은 아니라고 한다', () => {
  assert.equal(isOurs(OURS), true);
  assert.equal(isOurs(OURS.replace(/\//g, '\\').toUpperCase()), true);
  assert.equal(isOurs('node other/hook.mjs'), false);
  assert.equal(isOurs(null), false);
  assert.equal(isOurs(42), false);
});

// ---- merge ----

test('merge 는 빈 설정에 세 이벤트를 더하고, 두 번째에는 바꿀 게 없다', () => {
  const json = {};
  const first = merge(json);
  assert.deepEqual(first.added, ['PreToolUse', 'PostToolUse', 'PermissionDenied']);
  assert.deepEqual(first.removed, []);
  const second = merge(json);
  assert.deepEqual(second.added, []);
  assert.deepEqual(second.kept, ['PreToolUse', 'PostToolUse', 'PermissionDenied']);
});

test('merge 는 EVENTS 에 없는 이벤트에 걸린 우리 훅을 걷어내고 알린다 — 남의 훅은 둔다', () => {
  const json = {
    hooks: {
      Notification: [entry(OURS)],
      StopFailure: [entry(OURS), entry('other-notify')],
      PreCompact: [{ matcher: 'auto', hooks: [{ type: 'command', command: OURS }, { type: 'command', command: 'backup' }] }],
    },
  };
  const r = merge(json);
  assert.deepEqual(r.removed.sort(), ['Notification', 'PreCompact', 'StopFailure']);
  assert.equal('Notification' in json.hooks, false, '빈 이벤트를 남겼다');
  assert.deepEqual(json.hooks.StopFailure, [entry('other-notify')]);
  assert.deepEqual(json.hooks.PreCompact, [{ matcher: 'auto', hooks: [{ type: 'command', command: 'backup' }] }]);
});

// ---- unmerge (N2) ----

test('unmerge 는 우리 명령만 빼고 같은 entry 의 이웃 훅과 키는 둔다', () => {
  const json = {
    hooks: {
      PreToolUse: [{ matcher: 'Bash', note: 'keep', hooks: [{ type: 'command', command: OURS }, { type: 'command', command: 'other-guard' }] }],
      PostToolUse: [entry(OURS)],
    },
    model: 'x',
  };
  const r = unmerge(json);
  assert.deepEqual(r.removed.sort(), ['PostToolUse', 'PreToolUse']);
  assert.deepEqual(json.hooks.PreToolUse, [{ matcher: 'Bash', note: 'keep', hooks: [{ type: 'command', command: 'other-guard' }] }]);
  assert.equal('PostToolUse' in json.hooks, false, 'hooks 가 빈 entry·이벤트를 남겼다');
  assert.equal(json.model, 'x');
});

test('unmerge 는 hooks 가 다 비었을 때만 hooks 키를 지운다', () => {
  const json = { hooks: { PreToolUse: [entry(OURS)] } };
  unmerge(json);
  assert.equal('hooks' in json, false);
});

// ---- 자료형 (N11) ----

for (const [label, hooks] of [['배열', []], ['문자열', 'x'], ['null', null], ['숫자', 3]]) {
  test(`hooks 가 ${label}이면 쓰지 않고 멈춘다`, () => {
    const json = { hooks };
    assert.throws(() => checkShape(json), /hooks/);
    assert.throws(() => merge(json), /hooks/);
    assert.deepEqual(json, { hooks }, '멈추기 전에 고쳤다');
  });
}

for (const [label, value] of [['이벤트 값이 문자열', { PreToolUse: 'x' }], ['entry 가 null', { PreToolUse: [null] }], ['entry.hooks 가 문자열', { PreToolUse: [{ hooks: 'x' }] }], ['entry.hooks 안 항목이 숫자', { PreToolUse: [{ hooks: [1] }] }]]) {
  test(`${label}면 쓰지 않고 멈춘다`, () => {
    const json = { hooks: value };
    const before = JSON.stringify(json);
    assert.throws(() => merge(json), /hooks/);
    assert.throws(() => unmerge(json), /hooks/);
    assert.equal(JSON.stringify(json), before);
  });
}

// ---- CLI: 임시 HOME·임시 설정 ----

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sup-install-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, HOME: dir, USERPROFILE: dir, SUPERVISOR_HOOK_SETTINGS: join(dir, 'settings.json') };
  for (const k of Object.keys(env)) if (/^(BANDI|KOEX)_/.test(k)) delete env[k];
  return { dir, env, settings: join(dir, 'settings.json') };
}

const cli = (args, env) =>
  spawnSync(process.execPath, [TOOL, ...args], { env, encoding: 'utf8', timeout: 20000, windowsHide: true });

test('CLI: --check 는 걷어낼 옛 이벤트까지 보여주고 쓰지 않는다', (t) => {
  const sb = sandbox(t);
  writeFileSync(sb.settings, JSON.stringify({ hooks: { StopFailure: [entry(OURS)] } }), 'utf8');
  const r = cli(['--check'], sb.env);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /더할 이벤트: PreToolUse, PostToolUse, PermissionDenied/);
  assert.match(r.stdout, /걷어낼 옛 이벤트: StopFailure/);
  assert.deepEqual(JSON.parse(readFileSync(sb.settings, 'utf8')), { hooks: { StopFailure: [entry(OURS)] } });
});

test('CLI: 설치 뒤 --check 는 바꿀 게 없다고 한다', (t) => {
  const sb = sandbox(t);
  assert.equal(cli([], sb.env).status, 0);
  const r = cli(['--check'], sb.env);
  assert.equal(r.status, 0);
  assert.match(r.stdout, /바꿀 게 없다/);
  assert.equal(existsSync(join(sb.dir, '.claude')), false, 'HOME 아래 기본 설정 자리에 썼다');
});

test('CLI: 설정 자리가 폴더면 실패 코드로 끝난다 — --check 도', (t) => {
  const sb = sandbox(t);
  mkdirSync(sb.settings);
  for (const args of [['--check'], []]) {
    const r = cli(args, sb.env);
    assert.notEqual(r.status, 0, `${args.join(' ')}: 실패인데 0`);
    assert.match(r.stderr, /EISDIR|읽을 수 없다/);
  }
});

test('CLI: hooks 가 배열인 설정은 쓰지 않고 실패한다', (t) => {
  const sb = sandbox(t);
  writeFileSync(sb.settings, '{"hooks": []}', 'utf8');
  const r = cli([], sb.env);
  assert.notEqual(r.status, 0);
  assert.equal(readFileSync(sb.settings, 'utf8'), '{"hooks": []}');
  assert.equal(readdirSync(sb.dir).some((f) => f.includes('.bak-')), false, '멈춘다면서 백업을 만들었다');
});

// ---- install.sh: 훅 배선이 실패하면 설치도 실패 (N10) ----

test('install.sh: 훅 배선이 실패하면 "끝났다" 없이 실패로 끝난다', { skip: isWindows && 'POSIX 셸 전용' }, (t) => {
  const sb = sandbox(t);
  const inst = join(sb.dir, 'inst');
  for (const p of ['install.sh', '.env.example', 'tools/install-hooks.mjs', 'hooks/hook.mjs', 'hooks/danger.mjs', 'supervisor/is-main.mjs', 'supervisor/env-names.mjs']) {
    cpSync(join(REPO, p), join(inst, p));
  }
  mkdirSync(sb.settings); // 설정 자리가 폴더 — 외부 감사가 본 EISDIR 모양
  const r = spawnSync('sh', [join(inst, 'install.sh'), '--yes', '--skip-test'], { env: sb.env, encoding: 'utf8', timeout: 60000 });
  assert.notEqual(r.status, 0, r.stdout);
  assert.match(r.stdout + r.stderr, /EISDIR/);
  assert.doesNotMatch(r.stdout, /^끝났다\.$/m);
});
