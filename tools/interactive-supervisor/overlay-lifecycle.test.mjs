// The overlay must not outlive its run (10-19: three overlays of finished runs were still open).
// Builds the real WPF overlay into a temp folder and watches the process; no CLI or model is involved.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const windows = process.platform === 'win32';
let exe = null;
function build() {
  if (exe) return exe;
  if (process.env.SUPERVISOR_OVERLAY_EXE) return (exe = process.env.SUPERVISOR_OVERLAY_EXE); // negative control: another build
  const dir = mkdtempSync(join(tmpdir(), 'overlay-build-'));
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', fileURLToPath(new URL('./Build-Overlay.ps1', import.meta.url)), '-OutputDirectory', dir, '-OutputName', 'overlay.exe'],
    { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.equal(r.status, 0, r.stderr || r.stdout);
  return (exe = join(dir, 'overlay.exe'));
}
function runFolder(state) {
  const run = mkdtempSync(join(tmpdir(), 'overlay-run-'));
  mkdirSync(join(run, 'commands')); mkdirSync(join(run, 'receipts'));
  if (state) writeFileSync(join(run, 'state.json'), JSON.stringify({ heartbeat_at: new Date().toISOString(), running: true, backend: 'a', ...state }));
  return run;
}
async function exitsWithin(child, ms) {
  const closed = new Promise(r => child.once('exit', () => r(true)));
  return Promise.race([closed, sleep(ms).then(() => false)]);
}
const open = (run, owner) => spawn(build(), [run, join(run, 'layout.json'), ...(owner ? [String(owner)] : [])], { stdio: 'ignore', windowsHide: true });

test('overlay closes when its launcher exits, when switching is turned off, and when the run ends', { skip: !windows, timeout: 90000 }, async t => {
  const results = {};
  // Launcher alive and run live: stays open (control).
  const keeper = spawn(process.execPath, ['-e', 'setTimeout(()=>{},20000)'], { stdio: 'ignore' });
  t.after(() => keeper.kill());
  const control = open(runFolder({}), keeper.pid); t.after(() => control.kill());
  // Launcher exits after 1.5 s, while the run still claims running=true (the 10-19 stale state).
  const short = spawn(process.execPath, ['-e', 'setTimeout(()=>{},1500)'], { stdio: 'ignore' });
  const orphan = open(runFolder({}), short.pid); t.after(() => orphan.kill());
  const off = open(runFolder({ overlay_close: true }), keeper.pid); t.after(() => off.kill());
  const ended = open(runFolder({ running: false }), keeper.pid); t.after(() => ended.kill());
  const gone = open(runFolder({}), 999999); t.after(() => gone.kill());
  [results.orphan, results.off, results.ended, results.gone, results.control] =
    await Promise.all([exitsWithin(orphan, 8000), exitsWithin(off, 8000), exitsWithin(ended, 8000), exitsWithin(gone, 8000), exitsWithin(control, 8000)]);
  assert.deepEqual(results, { orphan: true, off: true, ended: true, gone: true, control: false });
});
