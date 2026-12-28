# 화면 캡처 fixture

재생 시험이 읽는 실물 기록의 사본이다. 원본은 `runtime/sessions/<run>/`(git 밖)이고 그대로 둔다.
배포 zip 에 안 실린다 — `tools/interactive-supervisor/` 전체가 release zip 밖이다(KB B13·B24).

- 사용자 홈 경로 `C:\Users\<사용자 이름>` 은 `C:\Users\<이름>` 으로 바꿨다. 칸 너비가 같다(한글 셋 = `<이름>`, 6칸).
- `.ansi` 는 중계기가 받은 바이트 그대로다. `.gitattributes` 의 `*.ansi -text` 가 CR 을 지킨다.
- 신호 파일은 `.jsonl` 이 저장소 전체에서 무시돼 `.ndjson` 으로 바꿔 둔다(`test/fixtures` 와 같다). 내용은 같다.
- 화면 크기는 기록에 안 남는다. 시험마다 적은 크기는 [추정]이다(긴 줄이 꺾이는 열).

## 잘라 낸 것 (11-11, Codex 0.167.0)

| 파일 | 원본에서 | 크기 | 무엇 |
|---|---|---|---|
| `20261111-010527-b877e6ac/child-2/trust.ansi` | `pty/output.ansi` 글자 0–2829 | 30×120 | 0.167.0 신뢰 창이 뜨고 닫히기까지 |
| `20261111-010527-b877e6ac/child-2/model-switch.ansi` | `pty/output.ansi` 글자 144588–179300 | 30×120 | 전체 다시 그리기부터 "Approaching rate limits" 창이 닫히기까지 |
| `20261111-010527-b877e6ac/child-2/signals.ndjson` | `signals.jsonl` 전체 | — | Codex 훅·사용량 신호(대화 없음) |
| `20261111-011450-ac42c94e/child-1/model-switch.ansi` | `pty/output.ansi` 글자 140661–161900 | 30×120 | 같은 창, 진짜 기준값 run 의 첫 번째 |

글자 위치는 UTF-8 로 읽은 JS 문자열 기준이다. 잘라 낸 시작점은 거기서부터 다시 그려도 창이 열린 동안 모든 프레임이 원본 재생과 칸 단위로 같은 가장 늦은 프레임이다.

## 통째로 복사한 것 (11-11, B35.5 "켜기 전에 볼 것")

전에는 시험이 `runtime/sessions` 의 원본을 그 자리에서 읽었다 — 다른 기계나 보존 정리 뒤엔 실패가 아니라 건너뛰기가 됐다. 시험이 읽는 파일만 옮겼다.
`.ansi` 는 원본 `child-N/pty/output.ansi`, `signals.ndjson` 은 원본 `child-N/signals.jsonl` 이다. 가린 경로 수는 괄호 안.

| run | 파일 | 읽는 시험 |
|---|---|---|
| `20261019-182850-d8d640a5` | `child-1/output.ansi` | screen-model |
| `20261019-233537-6cbc3f64` | `child-1/output.ansi` | screen-model |
| `20261021-123946-f260a04f` | `child-1/output.ansi` | screen-model |
| `20261021-124438-5cfe8240` | `child-1/output.ansi`, `child-2/output.ansi`(1) | screen-model |
| `20261021-124740-0c66fdc9` | `child-1/output.ansi` | screen-model |
| `20261025-221302-92f6c774` | `child-1/output.ansi`, `child-2/output.ansi`(1) | screen-model, auto-exit-guard |
| `20261025-221451-96f6677b` | `child-2/output.ansi`(1) | screen-model |
| `20261025-221703-d65429e3` | `child-1/output.ansi` | screen-model, auto-exit-guard |
| `20261027-011331-f1308d85` | `child-2/output.ansi`(1), `child-2/signals.ndjson` | screen-model, auto-exit-guard, replay-011331 |

가린 글자에 기대는 시험은 없다 — 가린 사본으로 시험이 원본 때와 같이 다 통과했다. 시험이 보는 건 입력창 상태·길이·창 종류와 relay 가 친 `/exit` 뿐이다.
