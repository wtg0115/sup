// What Start-Interactive.ps1 hands to cli.mjs for each launcher combination (10-25: -Warn sat between the -Threshold if
// and its elseif, so -Warn alone dropped the real thresholds and the run was manual). The real script runs with a stub
// `node` first on PATH that only records its arguments — nothing is spawned, no CLI, no model.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const windows = process.platform === 'win32';
const SCRIPT = fileURLToPath(new URL('./Start-Interactive.ps1', import.meta.url));

function launch(extra) {
  const dir = mkdtempSync(join(tmpdir(), 'launcher-')), log = join(dir, 'calls.jsonl');
  // A node.ps1 stub: PowerShell passes each argument as it is, and `& node` finds it before node.exe further down PATH.
  writeFileSync(join(dir, 'node.ps1'), `$line = ConvertTo-Json -Compress -InputObject @($args | ForEach-Object { [string]$_ })\n`
    + `[System.IO.File]::AppendAllText($env:LAUNCH_LOG, $line + "\`n")\nexit 0\n`);
  const project = mkdtempSync(join(tmpdir(), 'launcher-project-'));
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Project', project, '-NoOverlay',
    '-ClaudeExecutable', 'C:\\x\\claude.exe', '-CodexExecutable', 'C:\\x\\codex.exe', ...extra],
    { encoding: 'utf8', windowsHide: true, timeout: 90000, env: { ...process.env, PATH: dir + ';' + process.env.PATH, LAUNCH_LOG: log } });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  assert.ok(existsSync(log), 'stub node was not called: ' + r.stdout + r.stderr);
  const calls = readFileSync(log, 'utf8').split('\n').filter(Boolean).map(l => [].concat(JSON.parse(l)));
  const of = mode => calls.find(c => c[1] === mode);
  return { preflight: of('preflight'), run: of('run') };
}
const value = (args, name) => { const i = args.indexOf(name); return i < 0 ? undefined : args[i + 1]; };
// The switch line, the warning line and the relay — what decides automatic switching — for one combination.
function shape(extra) {
  const { preflight, run } = launch(extra);
  assert.ok(preflight && run, 'preflight and run were both called');
  return { thresholds: value(run, '--thresholds'), auto: value(run, '--auto-threshold'), warn: value(run, '--warn-threshold'),
    demo: run.includes('--demo'), relay: run.includes('--pty-bridge'), same: value(preflight, '--thresholds') === value(run, '--thresholds'),
    allow: run.includes('--allow-unverified') && preflight.includes('--allow-unverified') ? true : run.includes('--allow-unverified') || preflight.includes('--allow-unverified') ? 'one-only' : false };
}

test('launcher: every combination passes the switch line it should, and -Warn never drops it', { skip: !windows, timeout: 600000 }, () => {
  const none = { thresholds: undefined, auto: undefined, warn: undefined, demo: false, relay: false, same: true, allow: false };
  assert.deepEqual(shape([]), { ...none, thresholds: 'config', relay: true }, 'no options: real thresholds');
  assert.deepEqual(shape(['-Threshold', '0']), { ...none, auto: '0', relay: true }, '-Threshold: the test line only');
  assert.deepEqual(shape(['-Warn', '1']), { ...none, thresholds: 'config', warn: '1', relay: true }, '-Warn: real thresholds and the warning line');
  assert.deepEqual(shape(['-Threshold', '0', '-Warn', '1']), { ...none, auto: '0', warn: '1', relay: true }, 'both');
  assert.deepEqual(shape(['-Manual']), none, '-Manual: no switch line, no relay');
  assert.deepEqual(shape(['-Demo']), { ...none, demo: true }, '-Demo: mock CLIs, manual');
  // 10-27: a test run that lets an unverified CLI version switch, passed to both the check and the run.
  assert.deepEqual(shape(['-Threshold', '0', '-AllowUnverified']), { ...none, auto: '0', relay: true, allow: true }, '-AllowUnverified');
});
