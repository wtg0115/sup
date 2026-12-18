import { platform as defaultPlatform } from './platform.mjs';
// Finds runs that are actually alive. `running` alone is not trusted: a run can end without
// its final state write (10-19 18:28 run kept running=true), so the manager must also exist
// and its heartbeat must be fresh.
import { readdirSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';

export function processAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}
export function runLive(state, now = Date.now(), alive = processAlive) {
  const age = now - Date.parse(state?.heartbeat_at);
  return state?.running === true && Number.isFinite(age) && age >= -1000 && age <= 5000 && alive(state.manager_pid);
}
export function liveRuns(sessions, now = Date.now(), alive = processAlive) {
  if (!existsSync(sessions)) return [];
  const runs = [];
  for (const name of readdirSync(sessions).sort().reverse()) {
    let state;
    try { state = JSON.parse(readFileSync(join(sessions, name, 'state.json'), 'utf8')); } catch { continue; }
    if (runLive(state, now, alive)) runs.push({ folder: join(sessions, name), name, state });
  }
  return runs;
}
// One live run is the target. With several, the one started from this folder; otherwise the caller must choose.
export function pickRun(runs, cwd, {platform=defaultPlatform}={}) {
  if (runs.length === 1 && !platform.projectScopedRuns) return { run: runs[0] };
  const here = runs.filter(r => platform.sameProject(r.state.project, cwd)===true);
  if (here.length === 1) return { run: here[0] };
  return { run: null, choices: runs };
}
