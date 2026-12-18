// supervisor/ 코드에 백엔드 벤더 이름이 새어 들어왔는지 본다.
//
// 설계 9장: 백엔드 추가가 설정 항목 하나로 끝난다는 걸 기계적으로 보장하는 장치다.
// 벤더 이름은 설정 파일과 테스트 픽스처에만 있어야 한다.
//
// 검사 문자열은 조각으로 나눠 런타임에 이어붙인다. 리터럴로 박으면
// 이 테스트 파일 자신이 검사 대상에 걸린다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const SUPERVISOR_DIR = fileURLToPath(new URL('../supervisor/', import.meta.url));

// 이어붙여야 실제 이름이 된다.
const FRAGMENTS = [
  ['cla', 'ude'],
  ['co', 'dex'],
  ['anthro', 'pic'],
  ['open', 'ai'],
  // 로컬 모델 서버도 벤더 이름이다. api 백엔드가 붙으면서 새기 쉬운 자리가 생겼다.
  ['olla', 'ma'],
];

const FORBIDDEN = FRAGMENTS.map((parts) => parts.join(''));

function sourceFiles() {
  return readdirSync(SUPERVISOR_DIR)
    .filter((f) => f.endsWith('.mjs'))
    .sort();
}

function hits(text, needle) {
  const lines = text.split(/\r?\n/);
  const found = [];
  lines.forEach((line, i) => {
    if (line.toLowerCase().includes(needle)) found.push(`${i + 1}: ${line.trim()}`);
  });
  return found;
}

test('조각 이어붙이기가 실제로 동작한다 (테스트 자체의 자기 검증)', () => {
  assert.equal(FORBIDDEN.length, FRAGMENTS.length);
  for (const name of FORBIDDEN) {
    assert.ok(name.length >= 5, `조각이 덜 붙었다: ${name}`);
  }
  // 이 파일 자신에는 완성된 이름이 리터럴로 없어야 한다.
  const self = readFileSync(fileURLToPath(import.meta.url), 'utf8');
  for (const name of FORBIDDEN) {
    const count = self.toLowerCase().split(name).length - 1;
    assert.equal(count, 0, `테스트 파일 자신에 ${name} 리터럴이 있다`);
  }
});

test('검사할 소스가 실제로 존재한다', () => {
  assert.ok(sourceFiles().length > 0, 'supervisor/*.mjs 가 하나도 없다');
});

for (const file of sourceFiles()) {
  test(`벤더 이름 없음: supervisor/${file}`, () => {
    const text = readFileSync(join(SUPERVISOR_DIR, file), 'utf8');
    for (const name of FORBIDDEN) {
      const found = hits(text, name);
      assert.deepEqual(
        found,
        [],
        `supervisor/${file} 에 벤더 이름이 있다. 설정으로 빼라.\n${found.join('\n')}`,
      );
    }
  });
}
