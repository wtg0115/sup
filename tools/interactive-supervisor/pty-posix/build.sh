#!/bin/sh
set -eu
pty_src=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
pty_system=$(uname -s)
case "$pty_system" in
    Linux) pty_flags='-D_POSIX_C_SOURCE=200809L -D_DEFAULT_SOURCE -D_GNU_SOURCE'; pty_libs='-lutil' ;;
    Darwin) pty_flags='-D_DARWIN_C_SOURCE'; pty_libs='' ;;
    *) printf '%s\n' 'PTY: unsupported OS' >&2; exit 1 ;;
esac
command -v cc >/dev/null 2>&1 || { printf '%s\n' 'PTY: cc 필요' >&2; exit 1; }
pty_identity=$(cc --version)
pty_arch=$(uname -m)
case "$pty_arch" in ''|*[!A-Za-z0-9_-]*) printf '%s\n' 'PTY: invalid architecture' >&2; exit 1 ;; esac
umask 077
pty_requested=${SUP_PTY_CACHE_ROOT:-/tmp/pty-posix}
case "$pty_requested" in /*) ;; *) printf '%s\n' 'PTY: absolute build root required' >&2; exit 1 ;; esac
pty_tmp=$(realpath /tmp)
pty_parent=$(realpath "$(dirname -- "$pty_requested")")
case "$pty_parent" in "$pty_tmp"|"$pty_tmp"/*) ;; *) printf '%s\n' 'PTY: unsafe build root' >&2; exit 1 ;; esac
pty_name=${pty_requested##*/}
case "$pty_name" in ''|.|..) printf '%s\n' 'PTY: unsafe build root' >&2; exit 1 ;; esac
pty_root="$pty_parent/$pty_name"
[ ! -L "$pty_root" ] || { printf '%s\n' 'PTY: unsafe build root' >&2; exit 1; }
mkdir -p "$pty_root"
pty_root=$(realpath "$pty_root")
pty_stat() {
    case "$pty_system" in
        Linux) stat -c '%u:%a:%i:%d' -- "$1" ;;
        Darwin) stat -f '%u:%Lp:%i:%d' "$1" ;;
    esac
}
case "$(pty_stat "$pty_root")" in "$(id -u):700:"*) ;; *) printf '%s\n' 'PTY: build root must be owned 0700' >&2; exit 1 ;; esac
set -- "$pty_src/relay.h" "$pty_src/main.c" "$pty_src/platform.c" "$pty_src/ipc.c" "$pty_src/json.c" "$pty_src/files.c" "$pty_src/input.c" "$pty_src/output.c" "$pty_src/control.c" "$pty_src/build.sh"
pty_material=$(cat -- "$@" && printf '%s\n' "$pty_identity")
pty_digest=$(printf '%s\n' "$pty_material" | cksum)
pty_crc=${pty_digest%% *}
pty_size=${pty_digest#* }
pty_final="$pty_root/SupervisorPtyPosix-$pty_system-$pty_arch-$pty_crc-$pty_size.bin"
if [ -f "$pty_final" ] && [ ! -L "$pty_final" ] && [ -x "$pty_final" ]; then printf '%s\n' "$pty_final"; exit 0; fi
pty_job=''; pty_lock=''; pty_job_id=''; pty_lock_id=''
pty_cleanup() {
    # Only these exclusively created directories belong to this invocation.
    if [ -n "$pty_job" ] && [ -d "$pty_job" ]; then
        pty_resolved=$(realpath "$pty_job") || return 1
        case "$pty_resolved" in "$pty_root"/build-*) ;; *) printf '%s\n' 'PTY: unsafe cleanup path' >&2; return 1 ;; esac
        [ "$(pty_stat "$pty_resolved")" = "$pty_job_id" ] || return 1
        rm -rf -- "$pty_resolved"
    fi
    if [ -n "$pty_lock" ] && [ -d "$pty_lock" ]; then
        pty_resolved=$(realpath "$pty_lock") || return 1
        case "$pty_resolved" in "$pty_root"/*.lock) ;; *) printf '%s\n' 'PTY: unsafe cleanup path' >&2; return 1 ;; esac
        [ "$(pty_stat "$pty_resolved")" = "$pty_lock_id" ] || return 1
        rmdir -- "$pty_resolved"
    fi
}
trap pty_cleanup EXIT
trap 'exit 1' HUP INT TERM
pty_candidate_lock="$pty_final.lock"
mkdir -- "$pty_candidate_lock" || { printf '%s\n' 'PTY: build already active or unsafe target' >&2; exit 1; }
pty_lock=$pty_candidate_lock; pty_lock_id=$(pty_stat "$pty_lock")
if [ -e "$pty_final" ] || [ -L "$pty_final" ]; then
    [ -f "$pty_final" ] && [ ! -L "$pty_final" ] && [ -x "$pty_final" ] || exit 1
    printf '%s\n' "$pty_final"; exit 0
fi
pty_job=$(mktemp -d "$pty_root/build-XXXXXX"); pty_job_id=$(pty_stat "$pty_job")
TMPDIR=$pty_job; export TMPDIR
# Feature/link flags are fixed above, never executable text from launch JSON.
cc -std=c11 -Wall -Wextra -Werror $pty_flags \
    "$pty_src/main.c" "$pty_src/platform.c" "$pty_src/ipc.c" "$pty_src/json.c" "$pty_src/files.c" \
    "$pty_src/input.c" "$pty_src/output.c" "$pty_src/control.c" \
    $pty_libs -o "$pty_job/relay.bin"
mv -- "$pty_job/relay.bin" "$pty_final"
printf '%s\n' "$pty_final"
