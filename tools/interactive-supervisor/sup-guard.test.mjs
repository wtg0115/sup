// 11-11 003813·015528: `sup quit.` and a bare `sup` in the home folder started runs there (015528: Codex on the whole home
// folder). A home folder or a drive root never starts; a one-word sup command with punctuation is not taken as a task.
// Nothing is spawned but node with the CLI's own checks, and powershell with a stub `node` that only records.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { projectProblem } from './cli.mjs';

const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url)), SUP = fileURLToPath(new URL('./sup.ps1', import.meta.url));

test('the home folder and a drive root are no project; a folder under home is', () => {
  const home = mkdtempSync(join(tmpdir(), 'sup-home-'));
  assert.match(projectProblem(home, home), /홈 폴더야/);
  assert.match(projectProblem(home.toUpperCase(), home), /홈 폴더야/, 'case does not matter');
  assert.match(projectProblem(home + '\\', home), /홈 폴더야/, 'a trailing separator neither');
  assert.match(projectProblem(parse(home).root, home), /드라이브 루트야/);
  mkdirSync(join(home, 'work'));
  assert.equal(projectProblem(join(home, 'work'), home), null);
  assert.equal(projectProblem(join(home, 'work'), null), null);
});

test('preflight and run stop in the home folder (bare sup and -Project alike)', () => {
  const home = mkdtempSync(join(tmpdir(), 'sup-home-')), presets = join(home, 'presets.json');
  const env = { ...process.env, USERPROFILE: home, HOME: home };
  const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, cwd: home });
  spawnSync(process.execPath, [CLI, 'init', '--presets', presets], { encoding: 'utf8' });
  for (const mode of ['preflight', 'run']) {
    const r = cli(mode, '--project', home, '--presets', presets, '--demo', ...(mode === 'run' ? ['--run', join(home, 'run')] : []));
    assert.equal(r.status, 1, mode); assert.match(r.stderr, /작업 폴더가 홈 폴더야/, mode);
  }
  assert.equal(existsSync(join(home, 'run')), false, 'no run folder');
  // control: a project under home goes through the check
  mkdirSync(join(home, 'work'));
  const ok = cli('preflight', '--project', join(home, 'work'), '--presets', presets, '--demo');
  assert.equal(ok.status, 0, ok.stderr);
});

// sup.ps1 with a stub `node` first on PATH: a typo stops before anything is called.
function sup(...args) {
  const dir = mkdtempSync(join(tmpdir(), 'sup-guard-')), log = join(dir, 'calls.txt');
  writeFileSync(join(dir, 'node.ps1'), `[System.IO.File]::AppendAllText($env:SUP_LOG, ($args -join ' ') + "\`n")\nexit 0\n`);
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SUP, ...args],
    { encoding: 'utf8', windowsHide: true, timeout: 60000, cwd: dir, env: { ...process.env, PATH: dir + ';' + process.env.PATH, SUP_LOG: log } });
  return { status: r.status, out: r.stdout + r.stderr, called: existsSync(log) };
}
test('a one-word sup command with case or punctuation around it does not start a run and says which command it meant',
  { skip: process.platform !== 'win32', timeout: 240000 }, () => {
  for (const [typed, meant] of [['quit.', 'quit'], ['Status?', 'status'], ['"off"', 'off'], ['…away!', 'away']]) {
    const r = sup(typed);
    assert.notEqual(r.status, 0, typed); assert.equal(r.called, false, typed + ': nothing called');
    assert.match(r.out, new RegExp('sup ' + meant + ' 을\\(를\\) 뜻한 것 같아'), typed);
  }
  // controls: more than one word, or not a command, is an instruction — it passes the guard (here it stops on the next check)
  assert.match(sup('quit now', '-Prompt', 'x').out, /sup-claude/);
  assert.match(sup('quiet.', '-Prompt', 'x').out, /sup-codex/);
  // and the command itself still runs as a command
  assert.equal(sup('status').called, true);
});
