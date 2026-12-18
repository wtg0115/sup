// platform.mjs 테스트 — OS 분기를 가둬둔 파일. 여기가 통과하면
// 다른 환경 검증이 이 파일 하나 확인으로 끝나야 한다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isWindows,
  isAlive,
  killTree,
  openCommandFor,
  parseCmdShim,
  resolveCommand,
  transcriptDir,
  projectSlug,
  spawnOptions,
  DEFAULT_GRACE_MS,
  DETACHED,
} from '../supervisor/platform.mjs';
import { tempDir } from './helpers/temp.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const MOCK = join('tools', 'mock-backend.mjs');

test('OS 판정과 파생 기본값이 서로 어긋나지 않는다', () => {
  assert.equal(typeof isWindows, 'boolean');
  assert.equal(DETACHED, !isWindows); // 프로세스 그룹은 POSIX 에만 있다
  assert.ok(DEFAULT_GRACE_MS > 0);
  if (isWindows) {
    // 생존 확인이 조회 명령이라 회당 수백 ms 다. 유예가 짧으면 확인 전에 강제 종료로 넘어간다.
    assert.ok(DEFAULT_GRACE_MS >= 2000, 'Windows 유예가 너무 짧다');
  }
});

test('spawnOptions 는 OS 에 맞는 값을 준다', () => {
  const o = spawnOptions();
  assert.equal(o.detached, DETACHED);
  assert.equal(o.windowsHide, true);
});

// ---- transcriptDir ----

test('transcriptDir 는 홈 기준 절대 경로를 준다', () => {
  const p = transcriptDir(join('.somewhere', 'projects'));
  assert.ok(isAbsolute(p));
  assert.ok(p.startsWith(homedir()));
});

test('transcriptDir 는 벤더 경로를 인자로 받는다 — 코드에 박지 않는다', () => {
  const a = transcriptDir('.one/projects');
  const b = transcriptDir('.two/projects');
  assert.notEqual(a, b);
});

test('transcriptDir 에 빈 값을 주면 던진다', () => {
  assert.throws(() => transcriptDir(''), /상대 경로/);
  assert.throws(() => transcriptDir('   '), /상대 경로/);
  assert.throws(() => transcriptDir(undefined), /상대 경로/);
});

// ---- isAlive ----

test('isAlive: 자기 자신은 살아 있다', async () => {
  assert.equal(await isAlive(process.pid), true);
});

test('isAlive: 있을 리 없는 pid 는 죽어 있다', async () => {
  assert.equal(await isAlive(0x7ffffff0), false);
});

// ---- killTree ----

test('killTree: 잘못된 pid 면 던진다', async () => {
  await assert.rejects(() => killTree(0), /pid/);
  await assert.rejects(() => killTree(-1), /pid/);
  await assert.rejects(() => killTree('123'), /pid/);
});

test('killTree: 매달린 자식을 끊고 죽었음을 확인한다', async () => {
  const child = spawn(process.execPath, [MOCK, '--scenario', 'hang'], {
    cwd: REPO_ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...spawnOptions(),
  });
  await new Promise((r) => child.once('spawn', r));

  assert.equal(await isAlive(child.pid), true);

  const res = await killTree(child.pid, 300);
  assert.equal(res.killed, true);
  assert.equal(await isAlive(child.pid), false);
});

test('killTree: graceMs 0 이면 유예 없이 바로 강제 종료한다', async () => {
  const child = spawn(process.execPath, [MOCK, '--scenario', 'hang'], {
    cwd: REPO_ROOT,
    stdio: ['pipe', 'pipe', 'pipe'],
    ...spawnOptions(),
  });
  await new Promise((r) => child.once('spawn', r));

  const res = await killTree(child.pid, 0);
  assert.equal(res.forced, true);
  assert.equal(res.killed, true);
});

test('killTree: 이미 죽은 pid 에도 예외 없이 답한다', async () => {
  const res = await killTree(0x7ffffff0, 0);
  assert.equal(res.killed, true);
});

// ---- projectSlug ----
//
// 기대값은 추측이 아니라 이 기계의 실제 기록 폴더에서 역산한 것이다.

test('실측 3쌍을 그대로 재현한다', () => {
  const B = String.fromCharCode(92); // 백슬래시
  // 셋 다 ~/.claude/projects 에 실제로 있는 폴더 이름이다.
  // C--automation 은 09-18 저장소 분리 이후 실제로 쓰는 값이라, 공식이 맞는지
  // 실사용 경로로 확인된다. (넷째 실측 쌍은 다른 프로젝트 폴더라 배포본에서 뺐다 — 09-28)
  assert.equal(projectSlug(`C:${B}automation`), 'C--automation');
  assert.equal(projectSlug(`C:${B}Users${B}김민준`), 'C--Users----');
  assert.equal(projectSlug(`E:${B}`), 'E--');
});

test('실물 대조 (09-26): 한글 세 글자 사용자 폴더 아래 임시 폴더 — 한 글자가 하이픈 하나', () => {
  // junction 안에서 실물 CLI(2.1.281)를 한 번 돌려 생긴 기록 폴더 이름 그대로다(KB B8.12.3).
  // 다르면 한글이 들어간 작업 디렉터리에서 인계가 비고 있었다는 뜻이다.
  const B = String.fromCharCode(92);
  const cwd = ['C:', 'Users', '김민준', 'AppData', 'Local', 'Temp', 'svjcheck', 'svjreal'].join(B);
  assert.equal(projectSlug(cwd), 'C--Users-----AppData-Local-Temp-svjcheck-svjreal');
});

test('영숫자가 아닌 문자는 예외 없이 하이픈 하나가 된다', () => {
  const B = String.fromCharCode(92);
  assert.equal(projectSlug(`C:${B}my_app.v2`), 'C--my-app-v2');
  assert.equal(projectSlug(`C:${B}emg-glove`), 'C--emg-glove');
  assert.equal(projectSlug('/home/u/proj'), '-home-u-proj');
  assert.equal(projectSlug('a b'), 'a-b');
});

test('연속된 구분자를 접지 않고 끝의 구분자도 안 뗀다', () => {
  const B = String.fromCharCode(92);
  assert.equal(projectSlug(`E:${B}`), 'E--', '끝 구분자를 뗐다');
  assert.equal(projectSlug('a//b'), 'a--b', '연속 구분자를 접었다');
});

test('200자를 넘으면 잘라내고 원본 경로의 해시를 붙인다', () => {
  const long = 'C:/' + 'a'.repeat(250);
  const s = projectSlug(long);
  assert.equal(s.length > 200, true);
  assert.equal(s.slice(0, 200), long.replace(/[^a-zA-Z0-9]/g, '-').slice(0, 200));
  assert.match(s.slice(200), /^-[0-9a-z]+$/);
});

test('200자 이하면 해시를 안 붙인다', () => {
  const s = projectSlug('C:/' + 'a'.repeat(150));
  assert.equal(s.length, 153);
  assert.equal(s.includes('--'), true);
});

test('경로가 다르면 잘린 뒤에도 슬러그가 갈린다', () => {
  const a = projectSlug('C:/' + 'a'.repeat(250) + '/one');
  const b = projectSlug('C:/' + 'a'.repeat(250) + '/two');
  assert.notEqual(a, b, '해시가 충돌을 못 막았다');
});

test('빈 경로면 던진다', () => {
  assert.throws(() => projectSlug(''), /경로/);
  assert.throws(() => projectSlug(undefined), /경로/);
});

test('실제 기록 폴더와 대조한다', async () => {
  const { homedir } = await import('node:os');
  const { readdirSync, statSync, readFileSync } = await import('node:fs');

  const base = join(homedir(), '.claude', 'projects');
  let checked = 0;
  let dirs = [];
  try {
    dirs = readdirSync(base).filter((d) => statSync(join(base, d)).isDirectory());
  } catch {
    return; // 다른 기계에는 없을 수 있다. 없으면 건너뛴다
  }

  for (const d of dirs) {
    const files = readdirSync(join(base, d)).filter((f) => f.endsWith('.jsonl'));
    for (const f of files.slice(0, 2)) {
      for (const line of readFileSync(join(base, d, f), 'utf8').split('\n').slice(0, 3)) {
        if (!line.trim()) continue;
        let rec;
        try { rec = JSON.parse(line); } catch { continue; }
        if (!rec.cwd) continue;
        assert.equal(projectSlug(rec.cwd), d, `${rec.cwd} 의 슬러그가 안 맞는다`);
        checked += 1;
      }
    }
  }
  assert.ok(checked > 0, '대조할 기록을 하나도 못 찾았다');
});

// ---- 셸 없이 띄울 명령 풀기 (Windows 의 .cmd 셔틀) ----
//
// 09-26: Windows 에서 패키지 관리자가 깐 CLI 는 `<이름>.cmd` 셔틀만 있고 .exe 가 없다. 셸 없는
// spawn 은 .exe/.com 만 찾아 ENOENT 다. 셸로 띄우면 인계 문서(인자)를 cmd.exe 가 다시 해석해
// & | % " 에서 명령이 깨지거나 다른 명령이 돈다. 그래서 셔틀을 읽어 안의 대상을 셸 없이 띄운다.

const SHIM_EXE = [
  '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0',
  '"%dp0%\\node_modules\\@scope\\tool\\bin\\tool.exe"   %*',
].join('\r\n');
const SHIM_NODE = [
  '@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0',
  '', 'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@scope\\other\\bin\\other.js" %*',
].join('\r\n');

test('parseCmdShim: 실행 파일을 가리키는 셔틀과 스크립트를 가리키는 셔틀을 읽는다', () => {
  assert.deepEqual(parseCmdShim(SHIM_EXE), { target: 'node_modules\\@scope\\tool\\bin\\tool.exe', run: 'direct' });
  assert.deepEqual(parseCmdShim(SHIM_NODE), { target: 'node_modules\\@scope\\other\\bin\\other.js', run: 'node' });
});

test('parseCmdShim: 모르는 모양이면 null — 짐작해서 띄우지 않는다', () => {
  assert.equal(parseCmdShim('@echo off\r\ncall something.bat %*'), null);
  assert.equal(parseCmdShim('"%dp0%\\x\\thing.ps1" %*'), null, '.ps1 은 셸이 필요하다');
  assert.equal(parseCmdShim(''), null);
});

function shimDir(t, name, shimText, targetRel, targetBody) {
  const dir = tempDir(t, 'shim-');
  writeFileSync(join(dir, `${name}.cmd`), shimText);
  const target = join(dir, ...targetRel.split('\\'));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, targetBody);
  return { dir, target };
}

test('resolveCommand: .cmd 셔틀뿐이면 안의 스크립트를 node 로, 셸 없이 띄운다', (t) => {
  const { dir, target } = shimDir(t, 'other', SHIM_NODE, 'node_modules\\@scope\\other\\bin\\other.js', '');
  const r = resolveCommand('other', ['exec', '--json'], { platformName: 'win32', env: { PATH: dir }, execPath: 'NODE' });
  assert.deepEqual(r, { cmd: 'NODE', args: [target, 'exec', '--json'], via: 'cmd-shim' });
});

test('resolveCommand: 셔틀이 실행 파일을 가리키면 그 파일을 바로 띄운다', (t) => {
  const { dir, target } = shimDir(t, 'tool', SHIM_EXE, 'node_modules\\@scope\\tool\\bin\\tool.exe', '');
  const r = resolveCommand('tool', ['-p'], { platformName: 'win32', env: { PATH: dir } });
  assert.deepEqual(r, { cmd: target, args: ['-p'], via: 'cmd-shim' });
});

test('resolveCommand: PATH 어딘가에 .exe 가 있으면 손대지 않는다 — spawn 이 그걸 찾는다', (t) => {
  const shims = shimDir(t, 'tool', SHIM_EXE, 'node_modules\\@scope\\tool\\bin\\tool.exe', '');
  const exeDir = tempDir(t, 'exe-');
  writeFileSync(join(exeDir, 'tool.exe'), '');
  const env = { PATH: [shims.dir, exeDir].join(delimiter) };
  assert.deepEqual(resolveCommand('tool', ['-p'], { platformName: 'win32', env }), { cmd: 'tool', args: ['-p'], via: 'as-is' });
});

test('resolveCommand: Windows 가 아니거나, 경로·확장자가 붙었거나, 셔틀을 못 읽으면 그대로 둔다', (t) => {
  const { dir } = shimDir(t, 'other', SHIM_NODE, 'node_modules\\@scope\\other\\bin\\other.js', '');
  const env = { PATH: dir };
  assert.equal(resolveCommand('other', [], { platformName: 'linux', env }).via, 'as-is');
  assert.equal(resolveCommand('other.cmd', [], { platformName: 'win32', env }).via, 'as-is');
  assert.equal(resolveCommand(join(dir, 'other'), [], { platformName: 'win32', env }).via, 'as-is');
  assert.equal(resolveCommand('nothing-here', [], { platformName: 'win32', env }).via, 'as-is');
  // 셔틀은 있는데 가리키는 대상이 없으면 짐작하지 않는다
  const broken = tempDir(t, 'shim-broken-');
  writeFileSync(join(broken, 'gone.cmd'), SHIM_NODE);
  assert.equal(resolveCommand('gone', [], { platformName: 'win32', env: { PATH: broken } }).via, 'as-is');
});

test('resolveCommand: 풀린 명령이 실제로 돌고, 인자의 & | % " 가 그대로 닿는다 — 셸을 안 거친다', (t) => {
  const { dir } = shimDir(
    t, 'echoargs', SHIM_NODE.replace('@scope\\other\\bin\\other.js', 'echo\\argv.js'),
    'node_modules\\echo\\argv.js', 'process.stdout.write(JSON.stringify(process.argv.slice(2)));',
  );
  const tricky = '인계 & echo 뚫림 | "따옴표" %PATH% ^';
  const r = resolveCommand('echoargs', [tricky], { platformName: 'win32', env: { PATH: dir } });
  assert.equal(r.via, 'cmd-shim');
  const out = spawnSync(r.cmd, r.args, { encoding: 'utf8' });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), [tricky], '인자가 다시 해석됐다');
});

// ---- 브라우저 열기 ----
//
// 실행과 가르기를 나눠 뒀으므로 세 OS 분기를 다 이 기계에서 본다.
// 실제로 띄우는 쪽은 테스트하지 않는다 — 창이 열리는 것이 곧 부작용이다.

test('openCommandFor: OS 마다 다른 명령을 준다', () => {
  assert.deepEqual(openCommandFor('C:/x/monitor.html', 'win32'), {
    cmd: 'cmd',
    args: ['/c', 'start', '', 'C:/x/monitor.html'],
  });
  assert.deepEqual(openCommandFor('/x/monitor.html', 'darwin'), {
    cmd: 'open',
    args: ['/x/monitor.html'],
  });
  assert.deepEqual(openCommandFor('/x/monitor.html', 'linux'), {
    cmd: 'xdg-open',
    args: ['/x/monitor.html'],
  });
});

test('openCommandFor: Windows 는 창 제목 자리를 비워 둔다 — 안 비우면 창이 안 열린다', () => {
  const { args } = openCommandFor('C:/경로 에 공백/monitor.html', 'win32');
  assert.equal(args[2], '');
  assert.equal(args.at(-1), 'C:/경로 에 공백/monitor.html');
});

test('openCommandFor: 기본값은 지금 OS 다', () => {
  const here = openCommandFor('x.html');
  assert.deepEqual(here, openCommandFor('x.html', process.platform));
});

test('openCommandFor: 열 대상이 없으면 던진다', () => {
  assert.throws(() => openCommandFor(''), /열 대상/);
  assert.throws(() => openCommandFor(null), /열 대상/);
});

// ---- 모르면 죽었다고 하지 않는다 (09-28 외부 감사 N7) ----

test('aliveFromTasklist: 조회 실패는 모름(null)이다 — 빈 출력을 "없다"로 읽지 않는다', async () => {
  const { aliveFromTasklist } = await import('../supervisor/platform.mjs');
  assert.equal(aliveFromTasklist({ ok: false, stdout: '' }, 123), null);
  assert.equal(aliveFromTasklist({ ok: true, stdout: 'INFO: No tasks are running' }, 123), false);
  assert.equal(aliveFromTasklist({ ok: true, stdout: '"node.exe","123","Console","1","10,000 K"' }, 123), true);
});

test('isAlive: 조회 도구를 못 찾는 환경에서 살아 있는 자신을 "죽었다"고 하지 않는다', () => {
  const code = `import(${JSON.stringify(new URL('../supervisor/platform.mjs', import.meta.url).href)}).then(async (p) => {
    process.env.PATH = ''; process.env.Path = '';
    process.stdout.write(JSON.stringify(await p.isAlive(process.pid)));
  })`;
  const r = spawnSync(process.execPath, ['-e', code], { env: { SystemRoot: process.env.SystemRoot ?? '' }, encoding: 'utf8', windowsHide: true });
  assert.equal(r.status, 0, r.stderr);
  assert.notEqual(JSON.parse(r.stdout), false);
});
