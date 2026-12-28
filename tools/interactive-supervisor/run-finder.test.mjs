import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runLive, liveRuns, pickRun } from './run-finder.mjs';

const now = Date.parse('2026-10-19T12:00:00Z'), fresh = new Date(now - 1000).toISOString();
const alive = pid => pid === 100;
test('a run is live only with running, a fresh heartbeat and a manager that still exists', () => {
  assert.equal(runLive({ running: true, heartbeat_at: fresh, manager_pid: 100 }, now, alive), true);
  // 10-19 18:28: the last state write failed, so running stayed true after the manager was gone.
  assert.equal(runLive({ running: true, heartbeat_at: fresh, manager_pid: 200 }, now, alive), false);
  assert.equal(runLive({ running: true, heartbeat_at: new Date(now - 6000).toISOString(), manager_pid: 100 }, now, alive), false);
  assert.equal(runLive({ running: false, heartbeat_at: fresh, manager_pid: 100 }, now, alive), false);
  assert.equal(runLive(null, now, alive), false);
});
test('the target is the only live run, else the one started from this folder', () => {
  const sessions = mkdtempSync(join(tmpdir(), 'run-finder-'));
  const add = (name, state) => { mkdirSync(join(sessions, name)); writeFileSync(join(sessions, name, 'state.json'), JSON.stringify(state)); };
  add('a', { running: true, heartbeat_at: fresh, manager_pid: 100, project: 'C:\\work\\one' });
  add('b', { running: true, heartbeat_at: fresh, manager_pid: 200, project: 'C:\\work\\two' });
  mkdirSync(join(sessions, 'broken'));
  const one = liveRuns(sessions, now, alive);
  assert.deepEqual(one.map(r => r.name), ['a']);
  assert.equal(pickRun(one, 'C:\\elsewhere').run.name, 'a');
  add('c', { running: true, heartbeat_at: fresh, manager_pid: 100, project: 'C:\\work\\two' });
  const two = liveRuns(sessions, now, alive);
  assert.equal(pickRun(two, 'c:\\WORK\\two').run.name, 'c');
  assert.equal(pickRun(two, 'C:\\elsewhere').run, null);
  assert.equal(pickRun([], 'C:\\x').run, null);
});
