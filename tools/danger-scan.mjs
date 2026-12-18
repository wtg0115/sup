// DANGER 목록 점검 도구.
//
// 09-18: 소스 텍스트 파싱에서 import 로 바꿨다. 정규식 리터럴만 잘라내는 방식이라
// 일부 규칙이 new RegExp 로 조립되자 그대로 깨졌다. 표현 방식이 바뀌면 깨지는 구조였다.
// 모듈을 직접 읽으면 source·flags 를 정확히 볼 수 있다. danger 는 부작용이 없어
// import 해도 안전하다(그 파일 머리 주석 참조).

import { DANGER } from "../hooks/danger.mjs";

const BS = String.fromCharCode(92);

console.log("DANGER 정규식 개수:", DANGER.length);
console.log();

let nCaret = 0;
let nA = 0;
DANGER.forEach((d, i) => {
  const src = d.re.source;
  // 문자 클래스 안의 ^ 는 부정이지 앵커가 아니다. 지우고 센다.
  const stripped = src.replace(/\[(?:\\.|[^\]])*\]/g, "");
  const caret = stripped.includes("^");
  const slashA = src.includes(BS + "A");
  if (caret) nCaret++;
  if (slashA) nA++;
  const tag = caret ? "[^앵커]" : slashA ? `[${BS}A]  ` : "      ";
  console.log(`${String(i + 1).padStart(2)}. ${tag}  /${src}/${d.re.flags}`);
});

console.log();
console.log(`^ 앵커(문자클래스 밖): ${nCaret}개`);
console.log(`${BS}A 사용: ${nA}개`);
console.log();

console.log("검증 — g·y 플래그가 없어야 test() 가 lastIndex 상태를 안 갖는다:");
let stateful = 0;
DANGER.forEach((d, i) => {
  const bad = d.re.global || d.re.sticky;
  if (bad) stateful++;
  console.log(
    `${String(i + 1).padStart(2)}. sticky=${d.re.sticky} global=${d.re.global} ignoreCase=${d.re.ignoreCase}${bad ? "   <<< 상태를 갖는다" : ""}`,
  );
});
console.log();
console.log(stateful === 0 ? "상태를 갖는 정규식 없음." : `상태를 갖는 정규식 ${stateful}개 — 고칠 것.`);

console.log();
console.log("검증 — why 가 비어 있지 않은가:");
const noWhy = DANGER.map((d, i) => (d.why && d.why.trim() ? null : i + 1)).filter(Boolean);
console.log(noWhy.length === 0 ? "전부 있음." : `why 가 빈 규칙: ${noWhy.join(", ")}`);
