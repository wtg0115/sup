// 테스트용 임시 폴더·링크·정리. 링크를 만드는 테스트는 전부 이걸 쓴다.
//
// 한 곳에 모은 이유: 정리 코드가 링크를 따라가면 링크 너머가 지워진다. 링크가 저장소를
// 가리키면 저장소가 지워진다. link-cleanup.test.mjs 가 이 파일의 cleanup 을 그대로 돌려
// 링크 너머가 살아남는지 본다 — 테스트마다 정리 코드를 따로 쓰면 그 확인이 한 곳에만 닿는다.
//
// 링크는 저장소가 아니라 임시 사본을 가리키게 한다(09-26). cleanup 이 안전하다는 확인과
// 별개로, 틀려도 저장소까지는 안 닿게.

import { mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** 임시 폴더를 만들고 테스트가 끝나면 cleanup 으로 지운다. */
export function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => cleanup(dir));
  return dir;
}

/**
 * 임시 폴더를 지운다. Node 의 rm 은 링크를 따라가지 않고 링크 자체만 지운다 —
 * Windows junction 도 lstat 에서 링크로 보인다. link-cleanup.test.mjs 가 그걸 확인한다.
 */
export function cleanup(dir) {
  rmSync(dir, { recursive: true, force: true });
}

/** 폴더 링크. Windows 는 junction(관리자 권한 없이 된다), 그 밖은 심볼릭 링크. */
export function linkDir(target, link) {
  symlinkSync(target, link, 'junction');
}
