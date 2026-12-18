// spawn-probe.mjs - 임의의 CLI를 비대화형 자식 프로세스로 띄워 제어 가능한지 검증한다.
// 사용: node spawn-probe.mjs [--cwd=<경로>] [--prompt=<문장>] -- <cmd> [args...]
//   예: node spawn-probe.mjs -- claude -p --output-format stream-json --verbose
//   예: node spawn-probe.mjs --cwd=../other-project --prompt="pwd 결과를 알려줘" -- codex exec
//
//   --cwd=<경로>     자식의 작업 디렉터리. 안 주면 이 저장소 루트 (기존 값과 같은 곳)
//   --prompt=<문장>  마지막 인자로 붙일 프롬프트. 안 주면 DEFAULT_PROMPT
//   옵션은 -- 앞에만 둔다. -- 가 없으면 전부 띄울 명령으로 본다 (기존 호출 형태 그대로).
// Node 내장 모듈만 사용. 파일 저장 없음.

import { spawn } from 'node:child_process';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const DEFAULT_CWD = fileURLToPath(new URL('..', import.meta.url));
const DEFAULT_PROMPT = '지금 디렉터리에서 git status를 실행하고 결과를 알려줘';
const HARD_TIMEOUT_MS = 180000;

// ---- 인자 파싱 -------------------------------------------------------------
const argv = process.argv.slice(2);
const sep = argv.indexOf('--');
const options = sep === -1 ? [] : argv.slice(0, sep);
const parts = sep === -1 ? argv : argv.slice(sep + 1);

// 오타 난 옵션을 조용히 무시하면 엉뚱한 디렉터리에서 자식이 돈다.
const unknown = options.filter((a) => !/^--(cwd|prompt)=/.test(a));
if (unknown.length > 0) {
  console.error(`모르는 옵션: ${unknown.join(' ')}`);
  process.exit(2);
}

function option(name, fallback) {
  const prefix = `--${name}=`;
  const hit = options.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : fallback;
}

const CWD = option('cwd', DEFAULT_CWD);
const PROMPT = option('prompt', DEFAULT_PROMPT);

if (parts.length === 0) {
  console.error('usage: node spawn-probe.mjs [--cwd=<경로>] [--prompt=<문장>] -- <command> [args...]');
  process.exit(2);
}

const cmd = parts[0];
const args = [...parts.slice(1), PROMPT]; // 프롬프트를 마지막 인자로

console.log('--- spawn-probe ---');
console.log('cwd    :', CWD);
console.log('command:', cmd);
console.log('args   :', JSON.stringify(args));
console.log('-------------------');

// ---- 실행 ------------------------------------------------------------------
const outChunks = [];
const errChunks = [];
let firstOutputAt = null;
let started = 0;
let timedOut = false;
let spawnError = null;

function markFirst() {
  if (firstOutputAt === null) firstOutputAt = Date.now() - started;
}

function run(useShell) {
  return new Promise((resolve) => {
    started = Date.now();
    let child;
    try {
      child = spawn(cmd, args, {
        cwd: CWD,
        shell: useShell,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: process.env,
      });
    } catch (e) {
      resolve({ fatal: e });
      return;
    }

    // 비대화형: stdin 즉시 EOF
    child.stdin.on('error', () => {});
    child.stdin.end();

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');

    child.stdout.on('data', (d) => {
      markFirst();
      outChunks.push(d);
      process.stdout.write(prefix('stdout', d));
    });
    child.stderr.on('data', (d) => {
      markFirst();
      errChunks.push(d);
      process.stdout.write(prefix('stderr', d));
    });

    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, HARD_TIMEOUT_MS);

    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ fatal: e });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
}

function prefix(tag, text) {
  return text
    .split(/\r?\n/)
    .map((l, i, a) => (i === a.length - 1 && l === '' ? '' : `[${tag}] ${l}\n`))
    .join('');
}

let result = await run(false);

// Windows에서 .cmd/.bat 셰임은 직접 spawn이 ENOENT/EINVAL로 실패한다 -> shell 재시도
if (result.fatal && ['ENOENT', 'EINVAL', 'EACCES'].includes(result.fatal.code)) {
  console.log(`[probe] direct spawn failed (${result.fatal.code}); retrying with shell:true`);
  outChunks.length = 0;
  errChunks.length = 0;
  firstOutputAt = null;
  result = await run(true);
}

if (result.fatal) spawnError = result.fatal;

// ---- 판정 ------------------------------------------------------------------
const stdout = outChunks.join('');
const stderr = errChunks.join('');

// 1) exit code
const exitCode = spawnError ? `spawn error: ${spawnError.code || spawnError.message}` : result.code;

// 2) stdout 첫 줄이 JSON인가
const firstLine = stdout.split(/\r?\n/).find((l) => l.trim() !== '');
let jsonVerdict;
if (firstLine === undefined) {
  jsonVerdict = 'NO (stdout 비어있음)';
} else {
  try {
    const parsed = JSON.parse(firstLine);
    const kind = parsed && typeof parsed === 'object' ? (parsed.type ?? '(no .type)') : typeof parsed;
    jsonVerdict = `YES (첫 줄 파싱 성공, type=${kind})`;
  } catch (e) {
    jsonVerdict = `NO (${e.message}) | 첫 줄: ${JSON.stringify(firstLine.slice(0, 120))}`;
  }
}

// 3) stderr에 TTY / terminal / raw mode 문자열
const ttyRe = /\b(TTY|terminal|raw mode|isatty|not a tty)\b/i;
const ttyHits = stderr.split(/\r?\n/).filter((l) => ttyRe.test(l));
const ttyVerdict = ttyHits.length
  ? `YES (${ttyHits.length}건) | 예: ${JSON.stringify(ttyHits[0].slice(0, 160))}`
  : 'NO';

// 4) 첫 출력까지 걸린 시간
const firstVerdict = firstOutputAt === null ? 'N/A (출력 없음)' : `${firstOutputAt} ms`;

console.log('');
console.log('=== VERDICT ===');
console.log(`exit code                 : ${exitCode}${timedOut ? ' (hard timeout, killed)' : ''}${result.signal ? ` signal=${result.signal}` : ''}`);
console.log(`stdout line-delimited JSON: ${jsonVerdict}`);
console.log(`stderr TTY/terminal/raw   : ${ttyVerdict}`);
console.log(`time to first output      : ${firstVerdict}`);
console.log(`(stdout ${stdout.length} chars / stderr ${stderr.length} chars)`);

process.exit(0);
