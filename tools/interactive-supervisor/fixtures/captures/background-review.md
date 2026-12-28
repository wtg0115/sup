# Codex 백그라운드 재검토 — 11-12

원본 `runtime/sessions`의 아래 세 run, 기존 model-switch·trust fixture,
각 child의 binding이 가리키는 rollout을 읽었다. 모델은 실행하지 않았다.
화면 크기 30×120은 기존 재생 시험과 같은 **[추정]**이다. offset은 UTF-8로 읽은 JS 문자열 위치다.

| run / child | 표지가 나타남 → 사라짐 | rollout 명령 완료 |
|---|---|---|
| 20261111-010527-b877e6ac / child-2 | 13500 → 14319, 23688 → 24898 | 9개, completed |
| 20261111-011255-d12a07a0 / child-2 | 10145 → 10513, 23795 → 24897 | 5개, completed |
| 20261111-011450-ac42c94e / child-1 | 390874 → 391558 | 44개, completed·failed |

표지는 `Working` 또는 `Reviewing approval request` 줄의
`1 background terminal running · /ps to view · /stop to close`였다.
처음 두 run은 표지가 사라진 프레임에서도 입력창을 empty로 읽는 순간이 있다.
따라서 입력창이 비고 표지가 없다는 것만으로 작업 수 0을 증명하지 못한다.
011450의 500034~505846에는 `/ps`·`/stop` 명령 목록도 있다. 이것은 작업 수 표지가 아니다.

세 rollout 모두 `event_msg/item_completed`의 `CommandExecution`은 있지만
`event_msg/item_started`나 별도의 명령 시작·백그라운드 수 이벤트가 없다.
완료 기록만 세면 아직 완료 줄을 쓰지 않은 명령을 놓친다.
기존 model-switch fixture는 모델 선택 창을 검증하는 재료이며, 백그라운드 0개를 보증하지 않는다.

**판정: 자동 전환을 열지 않는다.** 현재 background-unread 가드를 유지한다.
이 결론은 기존 가드의 동작을 바꾸지 않으므로 새 실패 시험을 꾸미지 않는다.
모델·추론 이름 독립 시험은 기존 동작을 고정하는 양성 대조다.

다음 실물은 사용자가 한다: 신뢰한 시험 폴더에서 긴 명령을 백그라운드로 남기고 턴을 끝낸다.
`/ps`로 실제 작업 수를 확인하며 상태 줄과 output.ansi, rollout, 화면 크기(rows/cols)를 함께 보존한다.
두 작업 중 하나만 끝난 2→1, 모두 끝난 1→0, 작업 없는 턴, 화면 크기 변경과 선택 창을 대조한다.
종료를 미리 확인한 타이머 작업으로 쓰고 `/stop`은 이번에 자동으로 보내지 않는다.
현재 기본 설정에서는 진짜 전환이 일어나면 안 된다(background-unread).
