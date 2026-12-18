// suite-floor 가 시간 초과를 실패로 치는지 보는 고정값이다. `*.test.mjs` 가 아니라
// npm test 의 glob 에는 안 걸린다. suite-floor.test.mjs 가 이 파일만 따로 돌린다.
//
// 시간 초과는 러너 집계에서 fail 이 아니라 cancelled 로 잡힌다. fail 만 세면 초록으로 읽는다(09-27).

import test from 'node:test';

test('끝나지 않는 테스트 — 시간 초과로 취소된다', { timeout: 200 }, () => new Promise(() => {}));
