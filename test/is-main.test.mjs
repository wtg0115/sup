// 링크를 지나는 경로로 불러도 CLI 의 main() 이 도는가.
//
// 09-25: main 가드가 `import.meta.url === pathToFileURL(argv[1])` 였다. Node 는 main 모듈의
// 링크를 풀어 import.meta.url 을 실제 경로로 만들고 argv[1] 은 안 푼다. 둘이 갈리면 main() 이
// 안 돌고 아무 출력 없이 exit 0 이다.
//   Windows junction  — 폴더 안 상대 경로로 불러도, 절대 경로로 불러도 났다
//   Linux 심볼릭 링크  — 링크를 지나는 절대 경로로 부르면 났다(폴더 안 상대 경로는 괜찮았다)
// suite-floor 가 그러면 npm test 가 테스트를 하나도 안 돌리고 초록불이고, install-hooks 가
// 그러면 설치가 훅을 안 건 채 "통과"로 끝난다 — junction 경로의 install.ps1 에서 실제로 봤다.
//
// Windows 는 junction(관리자 권한 없이 된다), 그 밖은 심볼릭 링크로 본다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { isMain } from '../supervisor/is-main.mjs';
import { linkDir, tempDir } from './helpers/temp.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

// 링크는 저장소가 아니라 supervisor/ 의 임시 사본을 가리킨다(09-26). status 는 그 폴더만 쓴다.
// 정리가 링크를 따라가도 저장소까지는 안 닿게 — 정리 자체는 link-cleanup.test.mjs 가 본다.
function linkedRepo(t) {
  const dir = tempDir(t, 'is-main-');
  const copy = join(dir, 'copy');
  cpSync(join(REPO_ROOT, 'supervisor'), join(copy, 'supervisor'), { recursive: true });
  const link = join(dir, 'link');
  linkDir(copy, link);
  return { dir, link };
}

test('isMain: argv[1] 이 링크를 지나도 같은 파일이면 참이다', (t) => {
  const dir = tempDir(t, 'is-main-unit-');
  const real = join(dir, 'real');
  mkdirSync(real);
  const file = join(real, 'cli.mjs');
  writeFileSync(file, '');
  const link = join(dir, 'link');
  linkDir(real, link);

  assert.equal(isMain(pathToFileURL(file).href, join(link, 'cli.mjs')), true, '링크 경로를 다른 파일로 봤다');
  assert.equal(isMain(pathToFileURL(file).href, file), true);
});

test('isMain: 다른 파일이거나 argv[1] 이 없으면 거짓이다', (t) => {
  const dir = tempDir(t, 'is-main-unit-');
  const a = join(dir, 'a.mjs');
  const b = join(dir, 'b.mjs');
  writeFileSync(a, '');
  writeFileSync(b, '');
  assert.equal(isMain(pathToFileURL(a).href, b), false);
  assert.equal(isMain(pathToFileURL(a).href, undefined), false);
  assert.equal(isMain(pathToFileURL(a).href, join(dir, 'no-such.mjs')), false, '없는 경로에서 던졌다');
});

test('링크를 지나는 절대 경로로 부른 CLI 가 실제로 돈다 — 조용히 exit 0 이 아니다', (t) => {
  const { dir, link } = linkedRepo(t);
  const r = spawnSync(process.execPath, [join(link, 'supervisor', 'index.mjs'), 'status'], {
    cwd: dir,
    env: { ...process.env, SUPERVISOR_LOG: join(dir, 'none.jsonl') },
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"running"/, `status 가 아무것도 안 냈다 (stdout ${JSON.stringify(r.stdout)})`);
});

test('링크 폴더 안에서 상대 경로로 부른 CLI 도 돈다', (t) => {
  const { dir, link } = linkedRepo(t);
  const r = spawnSync(process.execPath, [join('supervisor', 'index.mjs'), 'status'], {
    cwd: link,
    env: { ...process.env, SUPERVISOR_LOG: join(dir, 'none.jsonl') },
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /"running"/, `status 가 아무것도 안 냈다 (stdout ${JSON.stringify(r.stdout)})`);
});
