// interactive-floor.mjs — npm run test:interactive. 대화형 도구(tools/interactive-*) 테스트의 하한 가드.
//
// core 의 npm test 와 따로 둔다(KB B24). 12-24 부터 배포 zip 에도 실린다(실험·미리보기 시험 빼고). PTY·오버레이 시험은 Windows C# 빌드가 먼저다.
// 집계 판정은 suite-floor 의 것을 그대로 쓴다 — 덜 돈 것과 다 통과한 것이 같은 화면을 내지 않게.
// 테스트마다 시간 상한을 둔다. 10-19 전에는 PTY 시험이 상한 없이 20회 중 2회 멈췄다(KB B24).
// tools/interactive-* 를 고치면 이것도 돌린다.

import { spawn, spawnSync } from 'node:child_process';
import { readdirSync, statSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';
import { parseSummary, checkFloors, runnerEnv } from './suite-floor.mjs';
import { isMain } from '../supervisor/is-main.mjs';

// handoff-preview: 인계 문서가 handoff-doc.mjs 를 같이 쓴다(10-21) — 그 시험도 여기서 돈다
const DIRS = ['interactive-supervisor', 'interactive-spike', 'handoff-preview', 'interactive-supervisor/pty-posix'].map(d => fileURLToPath(new URL(`./${d}/`, import.meta.url)));
/** 이 기계(Windows, Node 24)에서 실측(처음 10-19, 마지막 11-12). 테스트를 더하면 같이 올린다. */
export const FLOOR = Object.freeze({ files: 91, tests: 853 });
export const TEST_TIMEOUT_MS = 120_000;

/** 저장소에만 두는 시험 폴더(release-zip 이 안 싣는다)의 파일·시험 수. 배포본에서는 그만큼 하한을 내린다(12-24) */
export const REPO_ONLY_DIRS = Object.freeze({ 'interactive-spike': { files: 2, tests: 38 }, 'handoff-preview': { files: 2, tests: 25 } });
export function floorFor(floor, dirs = DIRS) {
  let { files, tests } = floor;
  for (const [name, n] of Object.entries(REPO_ONLY_DIRS)) {
    if (dirs.some(d => existsSync(d) && d.replace(/[\\/]+$/, '').endsWith(name))) continue;
    files -= n.files; tests -= n.tests;
  }
  return { files, tests };
}
export function testFiles(dirs = DIRS) {
  return dirs.filter(d => existsSync(d)).flatMap(d => readdirSync(d).filter(n => n.endsWith('.test.mjs')).map(n => join(d, n)));
}
// The PTY tests run the built relay. A relay older than its source would test old code.
function freshRelay() {
  if (process.platform !== 'win32') return;
  const dir = DIRS[0], exe = process.env.SUPERVISOR_PTY_EXE || join(dir, 'runtime', 'bin', 'SupervisorPty.exe'), src = join(dir, 'PtyConsole.cs');
  if (existsSync(exe) && statSync(exe).mtimeMs >= statSync(src).mtimeMs) return;
  if(process.env.SUPERVISOR_PTY_EXE)throw new Error('interactive-floor: 지정한 PTY 빌드가 없거나 source보다 오래됐어.');
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(dir, 'Build-Pty.ps1')], { stdio: 'inherit', windowsHide: true });
  if (r.status !== 0) throw new Error('interactive-floor: SupervisorPty 빌드 실패');
}
async function main() {
  freshRelay();
  const files = testFiles();
  const { code, out } = await new Promise(done => {
    // PTY integration tests assert real elapsed time. Run files in order so C# builds and other
    // PTY files do not compete with those intervals. Keep the assertions and timeouts unchanged.
    const child = spawn(process.execPath, ['--test', '--test-concurrency=1', `--test-timeout=${TEST_TIMEOUT_MS}`, ...files], { stdio: ['inherit', 'pipe', 'pipe'], env: runnerEnv(process.env), windowsHide: true });
    let out = '';
    for (const s of [child.stdout, child.stderr]) { s.setEncoding('utf8'); s.on('data', d => { out += d; (s === child.stdout ? process.stdout : process.stderr).write(d); }); }
    child.once('close', code => done({ code: code ?? 1, out }));
  });
  const floor = floorFor(FLOOR), summary = parseSummary(out), problems = checkFloors({ files: files.length, summary, floor, code });
  if (problems.length) { process.stderr.write(`interactive-floor: ${problems.join(' / ')}\n`); return 1; }
  process.stdout.write(`interactive-floor: ${files.length} 파일 / ${summary.tests} 테스트 — 하한 ${floor.files} / ${floor.tests} 통과\n`);
  return 0;
}
if (isMain(import.meta.url)) process.exitCode = await main();
