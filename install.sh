#!/bin/sh
# install.sh — macOS / Linux 설치. 설치 → 설정 한 줄 → 실행, 세 단계로 끝낸다.
#
#   ./install.sh              물어보면서 설치
#   ./install.sh --yes        전부 승인 (비대화형)
#   ./install.sh --no-hooks   훅 배선을 건너뛴다
#   ./install.sh --skip-test  자체 점검을 건너뛴다 (권하지 않는다)
#
# 의존성은 없다. Node 하나만 있으면 된다 — npm 도 안 쓴다.
# POSIX sh 로 쓴다. bash 전용 문법을 넣지 않는다.

set -eu

MIN_MAJOR=22

ASSUME_YES=0
WANT_HOOKS=1
RUN_TEST=1

for arg in "$@"; do
  case "$arg" in
    --yes|-y) ASSUME_YES=1 ;;
    --no-hooks) WANT_HOOKS=0 ;;
    --skip-test) RUN_TEST=0 ;;
    -h|--help)
      sed -n '2,11p' "$0" | sed 's/^# \{0,1\}//'
      exit 0
      ;;
    *)
      echo "모르는 인자: $arg" >&2
      echo "  --yes  --no-hooks  --skip-test  --help" >&2
      exit 2
      ;;
  esac
done

cd "$(dirname "$0")"
ROOT=$(pwd)

say() { printf '%s\n' "$*"; }
fail() { printf '%s\n' "$*" >&2; exit 1; }

# 물어보기. 비대화형이거나 --yes 면 안 묻는다.
ask() {
  if [ "$ASSUME_YES" -eq 1 ]; then return 0; fi
  if [ ! -t 0 ]; then
    say "  (비대화형이라 건너뛴다. 하려면 --yes)"
    return 1
  fi
  printf '%s [y/N] ' "$1"
  read -r reply || return 1
  case "$reply" in [yY]|[yY][eE][sS]) return 0 ;; *) return 1 ;; esac
}

# ---- 1. Node ----------------------------------------------------------------

say "[1/4] Node 확인"

if ! command -v node >/dev/null 2>&1; then
  fail "Node 를 찾을 수 없다.
  이 프로그램은 Node ${MIN_MAJOR} 이상이 필요하고, 그것 말고는 아무것도 안 쓴다.
  https://nodejs.org 에서 받거나 패키지 매니저로 설치한 뒤 다시 실행할 것."
fi

NODE_VERSION=$(node -p 'process.versions.node' 2>/dev/null || echo '')
[ -n "$NODE_VERSION" ] || fail "node 는 있는데 버전을 못 읽었다. 설치가 온전한지 확인할 것."

if ! node -e "process.exit(Number(process.versions.node.split('.')[0]) >= ${MIN_MAJOR} ? 0 : 1)"; then
  fail "Node 버전이 낮다.
  지금:   v${NODE_VERSION}
  필요:   v${MIN_MAJOR}.0.0 이상

  이 아래 판에서는 돌려 본 적이 없다. 확인한 것은 22(Linux)와 24(Windows)다.
  21 은 지원이 끝난 판이라 거기서 따로 확인하지 않는다. 코드가 쓰는 기능 중 가장 늦게
  들어온 것(테스트 러너의 글롭 인자, 실험 딱지를 뗀 전역 fetch)은 21 이다.
  Node 를 올린 뒤 다시 실행할 것."
fi

say "      v${NODE_VERSION} — 됐다"

# ---- 2. .env ----------------------------------------------------------------

say "[2/4] 환경변수 파일"

if [ -f .env ]; then
  say "      .env 가 이미 있다. 건드리지 않는다."
else
  [ -f .env.example ] || fail ".env.example 이 없다. 받은 파일이 온전한지 확인할 것."
  cp .env.example .env
  say "      .env.example 을 .env 로 복사했다."
fi

# 옛 이름(BANDI_·KOEX_, 09-28 에 SUPERVISOR_ 로 바꿨다)이 환경이나 .env 에 있으면 멈춘다.
# 옛 이름은 아무도 안 읽어서, 그대로 두면 설정·로그 위치가 말없이 기본값으로 돌아간다.
if ! node supervisor/env-names.mjs .env; then
  fail "
  위 이름을 고친 뒤 다시 실행할 것. 새 이름 목록은 .env.example 에 있다."
fi

# 필수 항목이 비어 있는지 본다. 주석 줄은 빼고 KEY= 로 끝나는 줄만.
MISSING=$(grep -E '^[A-Za-z_][A-Za-z0-9_]*=$' .env 2>/dev/null | sed 's/=$//' || true)
if [ -n "$MISSING" ]; then
  say ""
  say "      아직 채워야 할 것:"
  for key in $MISSING; do say "        ${key}"; done
  say ""
  say "      ${ROOT}/.env 를 열어 값을 넣을 것."
  say ""
  say "      빈 값(KEY=)으로 두면 '없음' 이 아니라 빈 문자열로 읽히는 자리가 있다."
  say "      안 쓸 항목은 값을 넣지 말고 앞에 # 를 붙여 주석으로 둘 것."
else
  say "      채워야 할 필수 항목은 없다."
fi

# ---- 3. 훅 -------------------------------------------------------------------

say "[3/4] 훅 배선"

# node 의 종료 코드를 본다. 전에는 `node … | sed` 라 sed 의 코드를 봤고(POSIX sh 에는 pipefail 이
# 없다), 설정 파일을 못 읽어 EISDIR 이 두 번 나도 "끝났다."로 끝났다(09-28 외부 감사 N10).
# 출력은 파일로 받아 들여쓰기만 해서 보여준다.
HOOK_OUT=$(mktemp 2>/dev/null || echo "/tmp/supervisor-install-hooks.$$")
run_hooks() {
  if node tools/install-hooks.mjs "$@" >"$HOOK_OUT" 2>&1; then code=0; else code=$?; fi
  sed 's/^/        /' "$HOOK_OUT"
  return $code
}

if [ "$WANT_HOOKS" -eq 0 ]; then
  say "      건너뛴다 (--no-hooks)."
else
  say "      위험한 셸 명령을 자식이 실행하기 전에 막는 층이다."
  say "      사용자 설정 파일에 항목을 더한다. 무엇이 바뀔지 먼저 보여준다:"
  say ""
  if ! run_hooks --check; then
    rm -f "$HOOK_OUT"
    fail "
  훅 배선을 확인하지 못했다. 위 메시지를 볼 것 — 설정 파일은 건드리지 않았다.
  훅 없이 설치하려면 --no-hooks."
  fi
  say ""
  say "      기존 파일은 덮어쓰지 않는다. 읽어서 병합하고, 쓰기 전에 백업한다."
  say "      남이 걸어둔 훅과 다른 설정은 그대로 둔다."
  if ask "      훅을 걸까?"; then
    if ! run_hooks; then
      rm -f "$HOOK_OUT"
      fail "
  훅 배선에 실패했다. 위 메시지를 볼 것."
    fi
  else
    say "      건너뛴다. 나중에 하려면:  node tools/install-hooks.mjs"
  fi
  rm -f "$HOOK_OUT"
fi

# ---- 4. 자체 점검 -------------------------------------------------------------

say "[4/4] 자체 점검"

if [ "$RUN_TEST" -eq 0 ]; then
  say "      건너뛴다 (--skip-test). 나중에:  npm test"
else
  say "      테스트를 돌린다. 1 분쯤 걸린다."
  # npm 없이 부르되 러너를 직접 부르지 않고 하한 가드를 거친다. 직접 부르면 test/ 가
  # 통째로 빠져도 "0개 통과"로 초록불이다 — 09-25 에 test/ 없는 zip 에서 그대로 "통과"라고 했다.
  if node tools/suite-floor.mjs >/tmp/supervisor-install-test.$$ 2>&1; then
    # 요약 줄만 추린다. 앞머리 기호가 멀티바이트라 한 글자로 세면 안 맞는다.
    grep -E '(tests|pass|fail|todo) [0-9]+$|^suite-floor:' /tmp/supervisor-install-test.$$ | sed 's/^/        /' || true
    rm -f /tmp/supervisor-install-test.$$
    say "      통과. 자식 프로세스를 띄우고 끊는 경로까지 확인됐다."
  else
    tail -n 30 /tmp/supervisor-install-test.$$ >&2
    rm -f /tmp/supervisor-install-test.$$
    fail "
  테스트가 실패했다. 위 출력이 어디서 깨졌는지 보여준다.
  이 상태로는 쓰지 말 것 — 설치가 온전하지 않다."
  fi
fi

# ---- 끝 ----------------------------------------------------------------------

say ""
say "끝났다."
say ""
say "  1. ${ROOT}/.env 를 채운다"
say "  2. config/backends.json 에 쓸 백엔드를 적는다"
say "  3. node --env-file=.env supervisor/index.mjs run \"<프롬프트>\""
say ""
say "자세한 건 README.md 를 볼 것."
