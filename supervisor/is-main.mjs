// is-main.mjs — 이 모듈이 `node <파일>` 로 직접 실행됐나. CLI 파일들의 main 가드가 여기 하나를 쓴다.
//
// 전에는 파일마다 `import.meta.url === pathToFileURL(process.argv[1]).href` 를 적었다.
// Node 는 main 모듈의 링크를 풀어 import.meta.url 을 실제 경로로 만들지만 argv[1] 은 안 푼다.
// 둘이 갈리면 main() 이 안 돌고 아무 출력 없이 exit 0 이다(09-25 실측, KB B8.12.4):
//   Windows junction  — 폴더 안 상대 경로로 불러도, 절대 경로로 불러도
//   Linux·macOS 링크  — 링크를 지나는 절대 경로로 부르면. macOS 는 /tmp·/var 자체가 링크다
// suite-floor 에서 나면 npm test 가 테스트를 안 돌리고 초록불, install-hooks 에서 나면
// 설치가 훅을 안 건 채 "통과"다. 그래서 양쪽을 다 realpath 로 풀어 비교한다.

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * @param {string} metaUrl  부르는 모듈의 import.meta.url
 * @param {string} [argv1]  기본값은 process.argv[1]
 * @returns {boolean} 경로를 못 풀면 거짓 — 던지지 않는다
 */
export function isMain(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(metaUrl));
  } catch {
    return false;
  }
}
