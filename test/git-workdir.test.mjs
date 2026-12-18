// CLI 검사도 mock만 실행한다. 저장소 안 임시 폴더로 돌릴 때는 바깥 .git만 숨겨 독립 루트를 흉내 낸다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { parseRunArgs } from '../supervisor/index.mjs';

const INDEX = fileURLToPath(new URL('../supervisor/index.mjs', import.meta.url));
const MOCK = fileURLToPath(new URL('../tools/mock-backend.mjs', import.meta.url));
function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), 'git-workdir-'));
  const work = join(dir, 'work'); mkdirSync(work);
  const log = join(dir, 'run.jsonl');
  const cfg = join(dir, 'backends.json');
  writeFileSync(cfg, JSON.stringify({ schema_version: '0.2', grace_ms: { default: 1000 },
    first_event_timeout_ms: 15000, drain_timeout_ms: 1000, watchdog: { max_consecutive_denials: 3 },
    backends: [{ id: 'mock', kind: 'cli', priority: 1,
      spawn: { cmd: process.execPath, args: [MOCK, '--scenario', 'normal'], cwd: work },
      safety: { args: ['--mock-safety', 'test'] }, handoff: { via: 'arg' }, probe: null, cooldown_guess_sec: 60 }] }));
  // .git 이 없는 폴더를 저장소 내부에서도 재현한다. 임시 루트 안의 stat은 실제 fs 그대로다.
  const preload = join(dir, 'isolate-root.mjs');
  writeFileSync(preload, `import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { resolve, relative, basename } from 'node:path';
const stat = fs.statSync;
fs.statSync = (p, ...args) => {
  const rel = relative(${JSON.stringify(dir)}, resolve(p));
  if (basename(p) === '.git' && (rel === '..' || rel.startsWith('..'))) {
    throw Object.assign(new Error('isolated root'), { code: 'ENOENT' });
  }
  return stat(p, ...args);
};
syncBuiltinESMExports();
`);
  const env = { ...process.env, SUPERVISOR_CONFIG: cfg, SUPERVISOR_LOG: log, PROJECT_ROOT: work,
    SUPERVISOR_PRESETS: join(dir, 'no-presets.json'), PATH: '' };
  return { dir, work, log, env, run: (args = [], cwd = work) => spawnSync(process.execPath,
    ['--import', pathToFileURL(preload).href, INDEX, 'run', ...args, '테스트'], { cwd, env, input: '', encoding: 'utf8', timeout: 20000 }) };
}

test('git 없음: 아무 자식·기록도 만들기 전에 이유와 고치는 법을 내고 exit 2', () => {
  const b = sandbox(); const r = b.run();
  assert.equal(r.status, 2, r.stderr);
  for (const text of ['git 저장소', '되돌릴', '일을 거부', 'git init', '첫 커밋', '--allow-no-git']) assert.ok(r.stderr.includes(text), r.stderr);
  assert.equal(existsSync(b.log), false, '시작 기록이 생겼다');
  assert.equal(existsSync(join(b.dir, 'output')), false, '자식 출력이 생겼다');
});

test('--allow-no-git 는 프롬프트에서 빠지고 기본값은 false', () => {
  assert.equal(parseRunArgs(['작업']).allowNoGit, false);
  for (const args of [['--allow-no-git', '작업'], ['작업', '--allow-no-git']]) {
    assert.equal(parseRunArgs(args).allowNoGit, true);
    assert.equal(parseRunArgs(args).prompt, '작업');
  }
});

test('--allow-no-git: 저장소 없이 mock 작업 완료', () => {
  const b = sandbox(); const r = b.run(['--allow-no-git']);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /mock.*로 시작/);
  assert.equal(existsSync(b.log), true);
});

for (const marker of ['directory', 'file', 'ancestor']) {
  test(`.git ${marker}: git 실행 파일 없이 mock 시작`, () => {
    const b = sandbox();
    const markerPath = join(marker === 'ancestor' ? b.dir : b.work, '.git');
    if (marker === 'file') writeFileSync(markerPath, 'gitdir: ../metadata\n');
    else mkdirSync(markerPath);
    const r = b.run();
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /mock.*로 시작/);
  });
}

test('설치 저장소에서 실행해도 git 없는 PROJECT_ROOT 를 검사한다', () => {
  const b = sandbox(); const r = b.run([], resolve(INDEX, '../..'));
  assert.equal(r.status, 2, r.stderr);
  assert.ok(r.stderr.includes(b.work), r.stderr);
  assert.equal(existsSync(b.log), false);
});

test('PROJECT_ROOT 가 git이어도 설정의 별도 spawn.cwd 가 git 없으면 시작하지 않는다', () => {
  const b = sandbox();
  const project = join(b.dir, 'project'); mkdirSync(project); mkdirSync(join(project, '.git'));
  b.env.PROJECT_ROOT = project;
  const r = b.run([], project);
  assert.equal(r.status, 2, r.stderr);
  assert.ok(r.stderr.includes(b.work), r.stderr);
  assert.equal(existsSync(b.log), false);
});
