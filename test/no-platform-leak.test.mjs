// OS 분기가 platform.mjs 밖으로 새어 나갔는지 본다.
//
// 설계 1.2: OS 차이를 한 파일에 가둬두면 다른 환경 검증이 그 파일 하나 확인으로 끝난다.
// 분기가 흩어지면 Mac 에서 뭐가 다른지 추적이 안 된다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const SUPERVISOR_DIR = fileURLToPath(new URL('../supervisor/', import.meta.url));
const EXEMPT = 'platform.mjs'; // OS 분기를 전담하는 유일한 파일

const PATTERNS = [
  { name: 'process.platform', re: /process\s*\.\s*platform/ },
  { name: 'win32 리터럴', re: /win32/i },
  { name: '프로세스 트리 종료 명령', re: /taskkill/i },
  // C:\... / D:/... 같은 드라이브 문자 경로. http:// 는 앞에 단어 문자가 있어 안 걸린다.
  { name: '드라이브 문자 경로', re: /\b[A-Za-z]:[\\/]/ },
];

function scannedFiles() {
  return readdirSync(SUPERVISOR_DIR)
    .filter((f) => f.endsWith('.mjs') && f !== EXEMPT)
    .sort();
}

function hits(text, re) {
  const found = [];
  text.split(/\r?\n/).forEach((line, i) => {
    if (re.test(line)) found.push(`${i + 1}: ${line.trim()}`);
  });
  return found;
}

test('패턴이 실제로 잡히는지 확인한다 (테스트 자체의 자기 검증)', () => {
  // 이 파일은 스캔 대상이 아니므로 샘플에 온전한 문자열을 써도 된다.
  const samples = [
    'if (process.platform === "x") {}',
    'const lit = "win32";',
    'run("taskkill /pid 1 /T");',
    'const p = "C:/work/x";',
  ];
  PATTERNS.forEach((p, i) => {
    assert.ok(p.re.test(samples[i]), `${p.name} 패턴이 샘플을 못 잡는다`);
  });
});

test('http:// 같은 URL 은 드라이브 문자 경로로 오인하지 않는다', () => {
  const re = PATTERNS.find((p) => p.name === '드라이브 문자 경로').re;
  assert.equal(re.test('http://127.0.0.1:11434/api/chat'), false);
  assert.equal(re.test('https://example.test/x'), false);
  assert.equal(re.test('const cwd = "D:\\\\work"'), true);
});

test('면제 대상 파일은 하나뿐이다', () => {
  const all = readdirSync(SUPERVISOR_DIR).filter((f) => f.endsWith('.mjs'));
  const scanned = scannedFiles();
  assert.equal(all.length - scanned.length, all.includes(EXEMPT) ? 1 : 0);
});

for (const file of scannedFiles()) {
  test(`OS 분기 없음: supervisor/${file}`, () => {
    const text = readFileSync(join(SUPERVISOR_DIR, file), 'utf8');
    for (const { name, re } of PATTERNS) {
      const found = hits(text, re);
      assert.deepEqual(
        found,
        [],
        `supervisor/${file} 에 ${name} 이 있다. platform.mjs 로 옮겨라.\n${found.join('\n')}`,
      );
    }
  });
}
