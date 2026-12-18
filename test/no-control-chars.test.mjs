// 가드 — 텍스트 파일에 탭·줄바꿈 말고 제어 문자가 섞이지 않았나.
//
// 셸을 거쳐 파일을 쓰다가 백슬래시가 줄어 `\b`(백스페이스) 같은 제어 문자가 조용히 들어간 적이
// 두 번 있다(KB C1 "셸이 백슬래시를 먹는다" 넷째 — d3bd195, 09-26). 커밋은 성공했고 화면에서는
// 멀쩡해 보였다. 한 번 훑고 끝내지 않고 상시 테스트로 둔다.
//
// git 으로 파일 목록을 받지 않는다 — 배포본에는 .git 이 없고, 이 테스트는 설치 점검에서도 돈다.
// 저장소 폴더를 직접 훑되 추적하지 않는 것(.git, logs, vault, .env)은 뺀다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

const TEXT_EXT = new Set(['.md', '.mjs', '.js', '.cjs', '.json', '.sh', '.ps1', '.txt', '.example', '.toml', '.yml', '.yaml']);
const TEXT_NAMES = new Set(['.gitattributes', '.gitignore']);
const SKIP_DIRS = new Set(['.git', 'node_modules', 'logs', 'vault', 'runtime']);
const SKIP_FILES = new Set(['.env']);

// 탭(09)·LF(0a)·CR(0d) 말고 C0 제어 문자와 DEL
const CONTROL = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;

/**
 * 일부러 둔 제어 문자. 파일마다 어떤 문자가 몇 개인지까지 정확히 적는다 —
 * 늘거나 다른 문자가 섞이면 예외가 아니라 사고다.
 */
export const ALLOWED = Object.freeze({
  'tools/danger-scan.mjs': {
    chars: { '\u0001': 1 },
    why:
      '정규식 소스에서 문자 클래스 [...] 를 지울 때 쓰는 자리표시자. 정규식 소스에 나올 수 없는 문자라서 ' +
      '골랐다 — 그래야 클래스 안의 ^ 를 앵커로 잘못 세지 않는다. 09-26 전수 검사에서 찾았고 의도된 것이다',
  },
});

export function isText(name) {
  return TEXT_EXT.has(extname(name).toLowerCase()) || TEXT_NAMES.has(name);
}

/** 저장소 안 텍스트 파일의 상대 경로(슬래시). */
export function textFiles(root = REPO_ROOT) {
  const out = [];
  const walk = (dir) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isSymbolicLink()) continue; // 링크 너머는 이 저장소가 아니다
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (!SKIP_DIRS.has(e.name)) walk(p);
      } else if (e.isFile() && !SKIP_FILES.has(e.name) && isText(e.name)) {
        out.push(relative(root, p).split(sep).join('/'));
      }
    }
  };
  walk(root);
  return out.sort();
}

/** 파일 안의 제어 문자를 {문자: 개수} 로. 순수 함수. */
export function controlChars(text) {
  const counts = {};
  for (const m of text.matchAll(CONTROL)) counts[m[0]] = (counts[m[0]] ?? 0) + 1;
  return counts;
}

/** 허용 목록과 대조한 문제들. 순수 함수. */
export function problemsIn(files, read) {
  const problems = [];
  for (const f of files) {
    const found = controlChars(read(f));
    const allowed = ALLOWED[f]?.chars ?? {};
    const keys = new Set([...Object.keys(found), ...Object.keys(allowed)]);
    for (const ch of keys) {
      if ((found[ch] ?? 0) !== (allowed[ch] ?? 0)) {
        const code = ch.charCodeAt(0).toString(16).padStart(2, '0');
        problems.push(`${f}: \\x${code} ${found[ch] ?? 0}개 (허용 ${allowed[ch] ?? 0}개)`);
      }
    }
  }
  return problems;
}

test('추적하는 텍스트 파일에 탭·줄바꿈 말고 제어 문자가 없다', () => {
  const files = textFiles();
  assert.ok(files.length > 50, `훑은 파일이 ${files.length}개뿐이다 — 목록이 이상하다`);
  assert.ok(files.includes('supervisor/index.mjs'), '저장소 코드가 목록에 없다 — 엉뚱한 곳을 훑었다');
  const problems = problemsIn(files, (f) => readFileSync(join(REPO_ROOT, f), 'utf8'));
  assert.deepEqual(problems, [], `제어 문자:\n${problems.join('\n')}`);
});

test('예외로 둔 파일은 실제로 있다 — 없어진 파일의 예외가 남으면 목록이 낡는다', () => {
  const files = new Set(textFiles());
  for (const f of Object.keys(ALLOWED)) assert.ok(files.has(f), `${f} 가 없는데 예외로 남아 있다`);
});

test('problemsIn: 섞인 제어 문자를 잡고, 허용 개수가 달라도 잡는다', () => {
  const texts = {
    'a.md': 'ok\ttab\r\nline',
    'b.md': `path C:${'\b'}in`,
    'tools/danger-scan.mjs': 'x\u0001y\u0001z', // 허용은 1개인데 2개
  };
  const problems = problemsIn(Object.keys(texts), (f) => texts[f]);
  assert.equal(problems.length, 2, problems.join(' / '));
  assert.match(problems[0], /b\.md: \\x08 1개/);
  assert.match(problems[1], /danger-scan\.mjs: \\x01 2개 \(허용 1개\)/);
});
