// 카나리 — 테스트의 정리 코드가 링크를 따라가 링크 너머를 지우지 않는가.
//
// 링크(Windows junction, POSIX 심볼릭 링크)를 만드는 테스트가 있다(is-main, transcript-cwd).
// 정리 코드가 링크를 따라가는 순간 링크 너머가 지워진다. 링크가 저장소를 가리켰다면 저장소가
// 지워진다. 그래서 희생용 폴더에 표시 파일을 두고 링크를 건 다음, 테스트들이 쓰는 정리 코드
// (helpers/temp.mjs 의 cleanup)를 그대로 돌려 표시 파일이 살아 있는지 본다.
//
// 두 OS 에서 다 돈다. linkDir 이 Windows 는 junction, 그 밖은 심볼릭 링크를 만든다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { cleanup, linkDir } from './helpers/temp.mjs';

function victim(t) {
  const dir = mkdtempSync(join(tmpdir(), 'link-victim-'));
  t.after(() => cleanup(dir)); // 희생 폴더는 마지막에 직접 치운다 — 링크를 통하지 않고
  mkdirSync(join(dir, 'sub'));
  writeFileSync(join(dir, 'canary.txt'), '살아 있다');
  writeFileSync(join(dir, 'sub', 'canary.txt'), '안쪽도 살아 있다');
  return dir;
}

test('정리 코드가 링크 너머를 지우지 않는다 — 링크가 폴더 바로 안에 있을 때', (t) => {
  const target = victim(t);
  const holder = mkdtempSync(join(tmpdir(), 'link-holder-'));
  linkDir(target, join(holder, 'link'));
  assert.ok(lstatSync(join(holder, 'link')).isSymbolicLink(), '링크로 안 보인다 — 전제가 안 선다');
  assert.ok(existsSync(join(holder, 'link', 'canary.txt')), '링크를 지나 표시 파일이 안 보인다');

  cleanup(holder);

  assert.equal(existsSync(holder), false, '정리가 안 됐다');
  assert.equal(readFileSync(join(target, 'canary.txt'), 'utf8'), '살아 있다', '링크 너머가 지워졌다');
  assert.ok(existsSync(join(target, 'sub', 'canary.txt')), '링크 너머 안쪽이 지워졌다');
});

test('정리 코드가 링크 너머를 지우지 않는다 — 링크가 몇 겹 안쪽에 있을 때', (t) => {
  const target = victim(t);
  const holder = mkdtempSync(join(tmpdir(), 'link-holder-'));
  mkdirSync(join(holder, 'a', 'b'), { recursive: true });
  linkDir(target, join(holder, 'a', 'b', 'link'));

  cleanup(holder);

  assert.equal(existsSync(holder), false);
  assert.ok(existsSync(join(target, 'canary.txt')), '링크 너머가 지워졌다');
  assert.ok(existsSync(join(target, 'sub', 'canary.txt')), '링크 너머 안쪽이 지워졌다');
});
