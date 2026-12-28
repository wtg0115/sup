// Windows PowerShell 5.1 은 BOM 없는 .ps1 을 시스템 ANSI 코드 페이지로 읽는다. 한글이 든 파일이
// 영어 Windows(1252)에서는 문법 오류로 죽고, 한국어 Windows(949)에서도 install.ps1 은 문법 오류가 났다
// (12-28 GitHub Windows runner). 한글이 든 .ps1 은 UTF-8 BOM 으로 둔다.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const SKIP = new Set(['.git', 'node_modules', 'runtime', 'vault', 'logs']);
function ps1Files(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    if (SKIP.has(name)) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...ps1Files(path));
    else if (name.toLowerCase().endsWith('.ps1')) out.push(path);
  }
  return out;
}

test('한글(ASCII 밖 글자)이 든 .ps1 은 UTF-8 BOM 으로 시작한다', () => {
  const files = ps1Files(ROOT);
  assert.ok(files.some((f) => f.endsWith('install.ps1')), 'install.ps1 을 찾아야 한다');
  const missing = files.filter((f) => {
    const b = readFileSync(f);
    return b.some((c) => c > 0x7f) && !(b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf);
  }).map((f) => relative(ROOT, f));
  assert.deepEqual(missing, []);
});
