// suite-reporter.mjs — npm test 가 쓰는 커스텀 리포터. 테스트 하나마다 JSON 한 줄을 낸다.
//
// suite-floor 가 "파일마다 실제로 돌았나", "예상 밖으로 건너뛴 게 있나"를 본다(09-28). 총합만 보면
// 한 파일이 import 에서 죽어도 다른 파일 수에 묻히고, 건너뛴 테스트는 통과로 센다.
// 사람이 보는 출력은 spec 리포터가 따로 낸다. 이 리포터는 파일로만 쓴다.

export default async function* suiteReporter(source) {
  for await (const event of source) {
    if (event.type !== 'test:pass' && event.type !== 'test:fail') continue;
    const d = event.data ?? {};
    yield `${JSON.stringify({
      type: event.type,
      name: d.name ?? null,
      file: d.file ?? null,
      nesting: d.nesting ?? 0,
      skip: d.skip ?? null,
      todo: d.todo ?? null,
    })}\n`;
  }
}
