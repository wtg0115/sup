// platform.mjs — OS 차이를 전담한다. supervisor 안에서 유일하게 OS 를 아는 파일이다.
//
// 분기가 여러 파일에 흩어지면 다른 환경에서 뭐가 다른지 추적이 안 된다.
// 여기 한 파일만 확인하면 macOS 검증이 끝나야 한다.
//
// 실제 차이는 프로세스 종료뿐이다:
//   - POSIX 에는 시그널과 프로세스 그룹이 있다. 유예 종료가 성립한다.
//   - Windows 에는 없다. kill('SIGTERM') 을 불러도 signal 인자가 무시되고
//     강제 즉시 종료가 된다. 그리고 자식의 자식이 함께 안 죽는다 —
//     전환을 반복하면 고아 프로세스가 계속 쌓인다.

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, extname, join, resolve } from 'node:path';
import process from 'node:process';

export const isWindows = process.platform === 'win32';

// 설정이 없을 때의 대비값. 실제 운용값은 설정의 grace_ms 에서 온다.
// Windows 는 생존 확인이 조회 명령이라 회당 300~400ms 가 든다.
// 같은 값으로는 확인 전에 강제 종료로 넘어간다. 둘 다 추측값이다.
export const DEFAULT_GRACE_MS = isWindows ? 3000 : 1000;

// 강제 종료 뒤 사라졌는지 확인하는 상한. 유예가 아니다 — 이미 SIGKILL 을 보냈고,
// 신호가 닿는 데 걸리는 시간만 기다린다. 넘기면 killed: false 로 정직하게 답한다.
const FORCE_CONFIRM_MS = 1000;

/**
 * 설정의 grace_ms 에서 이 OS 에 맞는 값을 고른다.
 * OS 키 문자열을 아는 곳이 여기 한 군데여야 한다.
 *
 * @param {object} graceCfg  {win32: 3000, default: 1000} 형태
 * @returns {{ms: number, source: string}} source 는 어느 키를 썼는지
 */
export function graceMsFor(graceCfg) {
  if (!graceCfg || typeof graceCfg !== 'object') {
    throw new Error('platform: grace_ms 설정이 없다');
  }
  const key = process.platform;
  if (Number.isInteger(graceCfg[key])) return { ms: graceCfg[key], source: key };
  if (Number.isInteger(graceCfg.default)) return { ms: graceCfg.default, source: 'default' };
  throw new Error('platform: grace_ms.default 가 없다');
}

// supervisor 가 받으면 quit 과 같은 길로 끝낼 신호(09-28 외부 감사 N6).
// Windows 의 SIGBREAK 는 Ctrl+Break, SIGHUP 은 콘솔 창 닫기다(Node 가 흉내 낸다 — 창을 닫으면
// 몇 초 뒤 강제로 끝나므로 다 못 끊을 수 있다). Windows 에서 남이 보낸 SIGTERM·SIGKILL 은
// 처리기 없이 바로 끝난다. 그 경우는 다음 시작 때 이전 run 점검(index 의 staleRunProblem)이 받는다.
export const STOP_SIGNALS = Object.freeze(isWindows ? ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] : ['SIGINT', 'SIGTERM', 'SIGHUP']);

// POSIX 에서만 켠다. 프로세스 그룹 리더가 돼야 -pid 로 트리를 잡을 수 있다.
// Windows 에서 켜면 별도 콘솔 창이 뜬다.
export const DETACHED = !isWindows;

/**
 * 자식 프로세스에 넘길 spawn 옵션 중 OS 에 따라 달라지는 것.
 * runner 가 이걸 그대로 펼쳐 쓴다.
 */
export function spawnOptions() {
  return { detached: DETACHED, windowsHide: true };
}

function run(cmd, args) {
  return new Promise((done) => {
    execFile(cmd, args, { windowsHide: true }, (err, stdout = '') => {
      done({ ok: !err, stdout: String(stdout) });
    });
  });
}

/**
 * tasklist 결과로 생존을 판정한다. 순수 함수.
 *
 * 조회가 실패하면 null(모름)이다. 전에는 실패해도 출력이 비어 "pid 가 없다 = 죽었다"가 됐다
 * (09-28 외부 감사 N7, PATH 에서 tasklist 를 못 찾게 하면 살아 있는 자기 자신이 죽었다고 나왔다).
 * 매칭이 없어도 exit 0 을 주므로 종료 코드만으로는 판정 못 한다. CSV 로 받아 pid 가 따옴표째
 * 들어 있는지 본다 — 안내 문구는 로캘에 따라 바뀌지만 CSV 행 형식은 안 바뀐다.
 *
 * @param {{ok: boolean, stdout: string}} result
 * @returns {boolean|null}
 */
export function aliveFromTasklist(result, pid) {
  if (!result?.ok) return null;
  return String(result.stdout).includes(`"${pid}"`);
}

/**
 * pid 가 아직 살아 있나. 조회를 못 했으면 null 이다 — 모르는 것을 죽었다고 하지 않는다.
 * @param {number} pid
 * @returns {Promise<boolean|null>}
 */
export async function isAlive(pid) {
  if (isWindows) {
    return aliveFromTasklist(await run('tasklist', ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV']), pid);
  }
  return posixAlive(pid);
}

// POSIX 신호 0 은 존재 확인만 한다. 음수면 프로세스 그룹 전체다.
// EPERM 은 살아 있는데 권한이 없는 것이다. 그 밖의 오류는 모름이다.
function posixAlive(target) {
  try {
    process.kill(target, 0);
    return true;
  } catch (e) {
    if (e.code === 'ESRCH') return false;
    if (e.code === 'EPERM') return true;
    return null;
  }
}

/**
 * 끊은 뒤 무엇이 남았나. Windows 는 leader 만 묻는다 — taskkill /T 가 트리를 끊지만 leader 가
 * 사라진 뒤의 자손은 tasklist 로 따라갈 수 없다. POSIX 는 그룹째 묻는다(detached 로 띄워 그룹 리더다).
 * 그룹 조회가 안 되면(리더가 그룹을 안 만들었다) leader 만 본다.
 * 전에는 POSIX 도 leader 만 봐서, SIGTERM 을 무시하는 손자가 남아도 "죽었다"고 했다(외부 감사 N5).
 */
function treeAlive(pid) {
  if (isWindows) return { scope: 'leader', alive: isAlive(pid) };
  const group = posixAlive(-pid);
  if (group === false) {
    // 그룹이 없다. leader 만 남은 경우(그룹 리더가 아니었다)를 따로 본다
    const leader = posixAlive(pid);
    return { scope: leader === false ? 'group' : 'leader', alive: Promise.resolve(leader) };
  }
  return { scope: 'group', alive: Promise.resolve(group) };
}

async function signalTree(pid, force) {
  if (isWindows) {
    const args = ['/pid', String(pid), '/T'];
    if (force) args.push('/F');
    const { ok } = await run('taskkill', args);
    return ok;
  }
  try {
    process.kill(-pid, force ? 'SIGKILL' : 'SIGTERM'); // 음수 pid = 프로세스 그룹
    return true;
  } catch {
    try {
      process.kill(pid, force ? 'SIGKILL' : 'SIGTERM'); // 그룹이 없으면 단독으로
      return true;
    } catch {
      return false;
    }
  }
}

/**
 * 프로세스와 그 자손을 끊는다.
 *
 * 정상 경로에서는 부르지 않는다. 한 번의 호출이 한 턴이고 exit code 로 끝나므로
 * draining 은 "다음 호출을 하지 않는다"로 충분하다. 이 함수가 필요한 건
 * watchdog 이 자식을 끊을 때와, 자식이 아무것도 안 뱉고 매달렸을 때뿐이다.
 *
 * killed 는 확인한 범위(scope) 안에서 사라졌는지다. 조회를 못 했으면 null 이고, 부르는 쪽은
 * true 일 때만 끝났다고 본다 — 모르면 성공이 아니다.
 *
 * leaderExited: leader 가 끝난 것을 이미 봤다. Windows 는 그 pid 에 아무것도 안 보낸다 — 끝난 pid 는
 * 재사용될 수 있어 남의 프로세스를 끊을 수 있고, 자손은 tasklist 로 따라갈 수 없다. POSIX 는 그룹에
 * 남은 자손이 있는지 보고 있으면 끊는다(그룹 id 는 leader 가 끝나도 남은 구성원이 쓰는 동안 재사용 안 된다).
 *
 * @param {number} pid
 * @param {number} graceMs  0 이면 유예 없이 바로 강제 종료
 * @param {{leaderExited?: boolean}} [o]
 * @returns {Promise<{killed: boolean|null, forced: boolean, scope: 'group'|'leader'}>}
 */
export async function killTree(pid, graceMs = DEFAULT_GRACE_MS, { leaderExited = false } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`platform: pid 가 올바르지 않다: ${JSON.stringify(pid)}`);
  }
  if (leaderExited && isWindows) return { killed: true, forced: false, scope: 'leader' };

  if (graceMs > 0) {
    await signalTree(pid, false);
    const deadline = Date.now() + graceMs;
    while (Date.now() < deadline) {
      const { scope, alive } = treeAlive(pid);
      if ((await alive) === false) return { killed: true, forced: false, scope };
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  // 유예 안에 다 안 사라졌다 — SIGTERM 을 무시하는 손자가 남았거나 leader 가 버텼다. 그룹째 강제로 끊는다
  await signalTree(pid, true);
  // POSIX 에서 신호는 비동기로 닿는다. SIGKILL 직후엔 아직 R 상태라 바로 물으면
  // "살아 있다"가 나오고, 수 ms 뒤에 사라진다(09-24 WSL 실측). Windows 는 taskkill 이
  // 끝난 뒤 돌아와서 이 틈이 안 보였다. 짧은 상한 안에서 사라지는지 다시 본다.
  const confirmBy = Date.now() + FORCE_CONFIRM_MS;
  for (;;) {
    const { scope, alive } = treeAlive(pid);
    const a = await alive;
    if (a === false) return { killed: true, forced: true, scope };
    if (Date.now() >= confirmBy) return { killed: a === null ? null : false, forced: true, scope };
    await new Promise((r) => setTimeout(r, 20));
  }
}

// ---- 인자 길이 한도 ------------------------------------------------------------
//
// 인계를 인자로 넘기는 백엔드는 띄우기 전에 명령줄 길이를 잰다. 넘기면 spawn 이 ENAMETOOLONG(Windows)·
// E2BIG(Linux) 로 죽어 전환이 실패한다(09-28 외부 감사 N16, 두 OS 에서 재현). 근거:
//   win32   명령줄 전체 32,767자(UTF-16) — CreateProcess 의 lpCommandLine 상한
//   linux   인자 하나 128KiB(NUL 포함) — execve(2) 의 MAX_ARG_STRLEN. 6만 자 한글은 18만 바이트라 넘는다
//   darwin  인자·환경 합계 1MiB — sys/syslimits.h 의 ARG_MAX, execve(2) 의 E2BIG. 이 기계에서 실측 못 했다
// 그 밖의 POSIX 는 linux 규칙(인자 하나 128KiB)으로 본다. 모르는 OS 에서 더 너그럽게 굴지 않는다.
export const ARG_LIMITS = Object.freeze({
  win32: Object.freeze({ max: 32767, unit: '명령줄 전체 UTF-16 글자', rule: 'cmdline' }),
  linux: Object.freeze({ max: 131072, unit: '인자 하나 바이트', rule: 'per-arg' }),
  darwin: Object.freeze({ max: 1048576, unit: '인자·환경 합계 바이트', rule: 'total' }),
});

// Windows 가 인자를 따옴표로 감쌀 때 늘어나는 최대 길이. 따옴표 둘, 안쪽 " 마다 \ 하나,
// \ 는 최악에 두 배. 정확히 흉내 내지 않고 크게 잡는다 — 모자라면 spawn 이 죽는다.
function winQuotedLen(s) {
  let extra = 2;
  for (const ch of s) if (ch === '"' || ch === '\\') extra += 1;
  return s.length + extra;
}

const POSIX_TOTAL_MARGIN = 16 * 1024; // 포인터 배열·정렬 몫. 크게 잡는다

/**
 * 인자로 넘길 프롬프트를 이 OS 의 길이 한도 안으로 맞춘다. 순수 함수.
 * 넘으면 앞쪽을 잘라 뒤(최근 대화)를 남기고, 잘랐다는 표시를 맨 앞에 붙인다.
 *
 * @param {string} prompt
 * @param {{cmd: string, args: string[], env?: object, platformName?: string}} o  args 는 프롬프트 앞의 인자
 * @returns {{text: string, truncated: boolean, before: number, after: number, limit: number, unit: string}}
 */
export function fitPromptArg(prompt, { cmd, args, env = process.env, platformName = process.platform }) {
  const lim = ARG_LIMITS[platformName] ?? ARG_LIMITS.linux;
  let fits;
  if (lim.rule === 'cmdline') {
    const fixed = [cmd, ...args].reduce((n, a) => n + winQuotedLen(a) + 1, 0) + 1; // 사이 공백과 끝 NUL
    fits = (t) => fixed + winQuotedLen(t) <= lim.max - 16;
  } else if (lim.rule === 'total') {
    const bytes = (s) => Buffer.byteLength(s, 'utf8') + 1;
    const fixed =
      [cmd, ...args].reduce((n, a) => n + bytes(a), 0) +
      Object.entries(env ?? {}).reduce((n, [k, v]) => n + bytes(`${k}=${v}`), 0);
    fits = (t) => fixed + bytes(t) <= lim.max - POSIX_TOTAL_MARGIN;
  } else {
    fits = (t) => Buffer.byteLength(t, 'utf8') + 1 <= lim.max - 64;
  }

  const base = { before: prompt.length, limit: lim.max, unit: lim.unit };
  if (fits(prompt)) return { ...base, text: prompt, truncated: false, after: prompt.length };

  const textFor = (keep) => {
    let start = prompt.length - keep;
    // 서로게이트 쌍을 반으로 쪼개지 않는다
    if (start > 0 && start < prompt.length && /[\uDC00-\uDFFF]/.test(prompt[start])) start += 1;
    const cut = start;
    return `[인계 앞부분 ${cut}자를 잘랐다 — 이 OS 의 명령줄 길이 한도(${lim.unit} ${lim.max}) 때문이다. 아래는 뒤쪽만이다]\n${prompt.slice(start)}`;
  };
  let lo = 0;
  let hi = prompt.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (fits(textFor(mid))) lo = mid;
    else hi = mid - 1;
  }
  const text = textFor(lo);
  if (!fits(text)) {
    // 표시만으로도 넘친다 — 앞의 인자가 이미 한도를 다 썼다. 줄여서 될 일이 아니니 크게 실패한다
    throw new Error(`platform: 프롬프트 앞의 인자만으로 명령줄 길이 한도(${lim.unit} ${lim.max})를 넘는다`);
  }
  return { ...base, text, truncated: true, after: text.length };
}

// ---- 셸 없이 띄울 명령 풀기 ------------------------------------------------------
//
// Windows 에서 패키지 관리자(npm)가 깐 CLI 는 `<이름>.cmd` 셔틀만 있고 .exe 가 없는 경우가 있다.
// 셸 없는 spawn 은 PATH 에서 .exe/.com 만 찾으므로 ENOENT 다(09-26 확인).
//
// 셸로 띄우지 않는다. 인계 문서가 인자로 넘어가는데, cmd.exe 가 그걸 다시 해석하면
// & | % " 에서 명령이 깨지거나 다른 명령이 실행된다. 대신 셔틀을 읽어 안에서 부르는 대상을
// 셸 없이 띄운다 — 실행 파일이면 그대로, 스크립트면 node 로.
//
// 설치 때 경로를 찾아 설정에 적는 방식은 쓰지 않았다. 기계마다 다른 절대 경로가 추적 파일에
// 박히고, 도구를 업데이트하거나 옮기면 조용히 낡는다. 띄울 때마다 푸는 쪽은 설정을 안 건드린다.

// npm cmd-shim 이 만드는 호출 줄: "%dp0%\<상대 경로>" %*  (옛 판은 "%~dp0\...")
const SHIM_CALL = /"%~?dp0%?\\([^"]+)"\s*%\*/g;
const DIRECT_EXT = new Set(['.exe', '.com']);
const SCRIPT_EXT = new Set(['.js', '.mjs', '.cjs']);

/**
 * .cmd 셔틀이 부르는 대상. 순수 함수. 모르는 모양이면 null — 짐작해서 띄우지 않는다.
 * @returns {{target: string, run: 'direct'|'node'}|null} target 은 셔틀 폴더 기준 상대 경로
 */
export function parseCmdShim(text) {
  const calls = [...String(text ?? '').matchAll(SHIM_CALL)];
  if (calls.length === 0) return null;
  const target = calls.at(-1)[1];
  const ext = extname(target).toLowerCase();
  if (DIRECT_EXT.has(ext)) return { target, run: 'direct' };
  if (SCRIPT_EXT.has(ext)) return { target, run: 'node' };
  return null;
}

/**
 * 셸 없이 띄울 명령과 인자. Windows 에서 .exe 없이 .cmd 셔틀뿐인 명령만 푼다. 나머지는 그대로.
 *
 * @param {string} cmd
 * @param {string[]} args
 * @param {object} [o]  테스트용 — platformName, env, execPath
 * @returns {{cmd: string, args: string[], via: 'as-is'|'cmd-shim'}}
 */
export function resolveCommand(cmd, args, o = {}) {
  const platformName = o.platformName ?? process.platform;
  const env = o.env ?? process.env;
  const execPath = o.execPath ?? process.execPath;
  const asIs = { cmd, args: [...args], via: 'as-is' };

  if (platformName !== 'win32') return asIs;
  // 경로나 확장자가 붙은 것은 사람이 정한 것이다. 건드리지 않는다
  if (typeof cmd !== 'string' || /[\\/]/.test(cmd) || extname(cmd) !== '') return asIs;

  const dirs = String(env.PATH ?? env.Path ?? '').split(delimiter).filter(Boolean);
  // spawn 이 찾을 실행 파일이 PATH 어딘가에 있으면 그게 뜬다. 셔틀보다 뒤에 있어도 그렇다
  if (dirs.some((d) => [...DIRECT_EXT].some((e) => existsSync(join(d, cmd + e))))) return asIs;

  for (const dir of dirs) {
    const shim = join(dir, `${cmd}.cmd`);
    if (!existsSync(shim)) continue;
    let parsed;
    try {
      parsed = parseCmdShim(readFileSync(shim, 'utf8'));
    } catch {
      return asIs;
    }
    if (!parsed) return asIs;
    const target = join(dir, ...parsed.target.split(/[\\/]/));
    if (!existsSync(target)) return asIs;
    return parsed.run === 'direct'
      ? { cmd: target, args: [...args], via: 'cmd-shim' }
      : { cmd: execPath, args: [target, ...args], via: 'cmd-shim' };
  }
  return asIs;
}

/**
 * 파일이나 URL 을 기본 브라우저로 여는 명령. 순수 함수.
 *
 * 실행과 가르기를 나눠 둔다 — 붙여 두면 확인하는 방법이 실제로 브라우저를
 * 띄우는 것뿐이고, 그러면 macOS 경로가 이 기계에서 영영 검증되지 않는다.
 *
 * @param {string} target  파일 경로 또는 URL
 * @param {string} platformName  기본값은 지금 OS
 * @returns {{cmd: string, args: string[]}}
 */
export function openCommandFor(target, platformName = process.platform) {
  if (typeof target !== 'string' || target.trim() === '') {
    throw new Error('platform: 열 대상이 없다');
  }
  if (platformName === 'win32') {
    // start 는 셸 내장이라 실행 파일이 아니다. 첫 인자 자리는 창 제목이라
    // 빈 문자열을 넣는다 — 안 넣으면 경로가 제목으로 먹히고 창이 안 열린다.
    return { cmd: 'cmd', args: ['/c', 'start', '', target] };
  }
  if (platformName === 'darwin') return { cmd: 'open', args: [target] };
  return { cmd: 'xdg-open', args: [target] };
}

/**
 * 기본 브라우저로 연다. 실패해도 던지지 않는다 —
 * 파일은 이미 만들어졌고 경로를 알려주면 사람이 직접 열 수 있다.
 *
 * @returns {Promise<{ok: boolean}>}
 */
export async function openInBrowser(target) {
  const { cmd, args } = openCommandFor(target);
  const { ok } = await run(cmd, args);
  return { ok };
}

// 작업 디렉터리를 기록 폴더 이름으로 바꾸는 규칙.
//
// 공식은 설치된 바이너리에 박힌 변환 함수를 읽어 옮긴 것이다. 이 기계의 기록 폴더
// 3개를 원래 경로와 대조해 교차 확인했다:
//   C:\automation     → C--automation
//   C:\Users\<한글이름> → C--Users----
//   E:\               → E--
// 영숫자가 아닌 문자는 전부 하이픈 하나로 바뀐다. 드라이브 콜론, 백슬래시,
// 슬래시, 한글, 공백, 마침표, 밑줄, 하이픈까지 예외가 없다. 연속된 것을 접지도 않고
// 끝의 구분자를 떼지도 않는다 — E:\ 가 E-- 로 끝나는 게 그 증거다.
//
// 검증 범위:
//   치환 규칙        실측 검증됨. 단 위의 짧은 경로 3쌍뿐이다
//   200자 초과 분기  미검증. 자르기와 해시 붙이기는 바이너리에서 읽은 공식을 옮겼을 뿐
//                    실제 기록 폴더와 대조한 적이 없다. 테스트도 모양(잘린 길이,
//                    해시 형식, 충돌 여부)만 보고 실제 폴더 이름과는 못 맞춰 봤다.
//                    긴 작업 경로에서 인계가 비면 여기부터 의심할 것
const SLUG_MAX = 200;

// h = h * 31 + charCode 를 32비트로 자르는 고전적 문자열 해시.
// 200자 초과 분기에서만 쓰인다 — 위 검증 범위대로 실물 대조 전이다.
function slugHash(input) {
  let h = 0;
  for (let i = 0; i < input.length; i += 1) {
    h = ((h << 5) - h + input.charCodeAt(i)) | 0;
  }
  return Math.abs(h).toString(36);
}

/**
 * 작업 디렉터리에 대응하는 기록 폴더 이름.
 *
 * 경로 형태가 OS 마다 다르므로(구분자, 드라이브 문자) 여기 산다.
 *
 * @param {string} cwdPath  자식에게 준 작업 디렉터리. 있는 그대로 넣는다
 * @returns {string}
 */
export function projectSlug(cwdPath) {
  if (typeof cwdPath !== 'string' || cwdPath.trim() === '') {
    throw new Error('platform: projectSlug 에 넘길 경로가 없다');
  }
  const slug = cwdPath.replace(/[^a-zA-Z0-9]/g, '-');
  // 너무 길면 잘라내고 원본 경로의 해시를 붙여 충돌을 막는다.
  return slug.length <= SLUG_MAX ? slug : `${slug.slice(0, SLUG_MAX)}-${slugHash(cwdPath)}`;
}

/**
 * 사용자 홈 아래의 transcript 디렉터리를 해석한다.
 *
 * 벤더 고유 경로 조각은 인자로 받는다. 여기 박아두면 supervisor 코드가
 * 특정 백엔드를 아는 게 되고, 백엔드 추가가 설정 항목 하나로 안 끝난다.
 * 홈 디렉터리 해석 자체는 os.homedir() 이 양쪽 OS 를 이미 흡수한다.
 *
 * @param {string} relative  홈 기준 상대 경로 (설정에서 온다)
 * @returns {string} 절대 경로
 */
export function transcriptDir(relative) {
  if (typeof relative !== 'string' || relative.trim() === '') {
    throw new Error('platform: transcriptDir 에 넘길 상대 경로가 없다');
  }
  return resolve(homedir(), relative);
}
