// 11-10 (check 5.1 #3): only child-N/pty/output.ansi of runs that ended N days ago goes; events, signals, handoff, state and
// anything not shaped like a run stay. Temporary folders only — the real runtime/sessions is never read here.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, utimesSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expiredCaptures, removeCaptures, retentionSetting, retentionAtStart, previewText, RETENTION_DEFAULT } from './capture-retention.mjs';

const DAY = 86_400_000, now = Date.parse('2026-11-10T03:00:00Z');
const CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url));
// A run folder as sup leaves it. ended: days ago (all its files get that time). state: what state.json says.
function run(sessions, name, { ended, state = { running: false }, children = 2, files = ['events.jsonl', 'state.json'], base = now } = {}) {
  const dir = join(sessions, name); mkdirSync(dir, { recursive: true });
  const at = new Date(base - ended * DAY);
  const touch = (path, body = 'x') => { writeFileSync(path, body); utimesSync(path, at, at); };
  for (const f of files) touch(join(dir, f), f === 'state.json' ? JSON.stringify(state) : '{}\n');
  touch(join(dir, 'handoff-2.md'), '# 인계');
  for (let n = 1; n <= children; n++) {
    mkdirSync(join(dir, `child-${n}`, 'pty'), { recursive: true });
    touch(join(dir, `child-${n}`, 'pty', 'output.ansi'), 'frame'.repeat(100));
    touch(join(dir, `child-${n}`, 'pty', 'status.json'), '{}');
    touch(join(dir, `child-${n}`, 'signals.jsonl'), '{}\n');
  }
  return dir;
}
// base: the clock the runs are aged against (the CLI test runs on the real one).
function sessionsWithEverything(base = now) {
  const sessions = mkdtempSync(join(tmpdir(), 'capture-retention-'));
  const old = run(sessions, '20261020-101010-aaaaaaaa', { ended: 8, base });
  const recent = run(sessions, '20261105-101010-bbbbbbbb', { ended: 3, base });
  // Alive: a fresh heartbeat and this process as its manager, whatever its files' times say.
  const live = run(sessions, '20261021-101010-cccccccc', { ended: 9, state: { running: true, heartbeat_at: new Date(base).toISOString(), manager_pid: process.pid }, base });
  // Not shaped like a run: another name, a copy, a capture loose in the run root.
  const other = run(sessions, 'notes', { ended: 30, base }), copy = run(sessions, '20261020-101010-aaaaaaaa-copy', { ended: 30, base });
  writeFileSync(join(old, 'output.ansi'), 'loose'); utimesSync(join(old, 'output.ansi'), new Date(base - 30 * DAY), new Date(base - 30 * DAY));
  // No state.json and no events.jsonl: when it ended is not known.
  const unknown = run(sessions, '20261001-101010-dddddddd', { ended: 40, files: [], base });
  return { sessions, old, recent, live, other, copy, unknown };
}

test('only the captures of runs that ended N days ago are listed, and removing them leaves everything else', () => {
  const s = sessionsWithEverything();
  const list = expiredCaptures(s.sessions, { days: 7, now });
  assert.deepEqual(list.map(c => c.file), [join(s.old, 'child-1', 'pty', 'output.ansi'), join(s.old, 'child-2', 'pty', 'output.ansi')]);
  assert.equal(list[0].bytes, 500); assert.equal(list[0].ended_at, new Date(now - 8 * DAY).toISOString());
  assert.deepEqual(removeCaptures(list), { removed: 2, bytes: 1000, failed: [] });
  assert.equal(existsSync(join(s.old, 'child-1', 'pty', 'output.ansi')), false);
  for (const kept of ['events.jsonl', 'state.json', 'handoff-2.md', 'output.ansi', join('child-1', 'signals.jsonl'), join('child-1', 'pty', 'status.json')])
    assert.ok(existsSync(join(s.old, kept)), 'kept: ' + kept);
  for (const dir of [s.recent, s.live, s.other, s.copy, s.unknown])
    assert.ok(existsSync(join(dir, 'child-1', 'pty', 'output.ansi')), 'untouched: ' + dir);
  // A day longer and the 8-day run is not old enough; the window is the setting's.
  const again = sessionsWithEverything();
  assert.deepEqual(expiredCaptures(again.sessions, { days: 9, now }), []);
  assert.equal(expiredCaptures(again.sessions, { days: 2, now }).length, 4, 'the 3-day run too, never the live or unknown one');
});

test('the setting: off by default, wrong values stop; at the start, off reads nothing and on removes', () => {
  assert.deepEqual(retentionSetting({}), RETENTION_DEFAULT);
  assert.deepEqual(RETENTION_DEFAULT, { enabled: false, days: 7 });
  assert.deepEqual(retentionSetting({ interactive: { capture_retention: { enabled: true, days: 3 } } }), { enabled: true, days: 3 });
  for (const v of [{ enabled: 'yes', days: 7 }, { enabled: true, days: 0 }, { enabled: true, days: 1.5 }, { enabled: true }, 7])
    assert.throws(() => retentionSetting({ interactive: { capture_retention: v } }), /capture_retention/, JSON.stringify(v));
  const s = sessionsWithEverything();
  // Off: not even a missing folder is an error — it is not read.
  assert.equal(retentionAtStart({ setting: RETENTION_DEFAULT, sessions: join(s.sessions, 'nope') }), null);
  assert.equal(retentionAtStart({ setting: { enabled: false, days: 7 }, sessions: s.sessions, now }), null);
  assert.ok(existsSync(join(s.old, 'child-1', 'pty', 'output.ansi')), 'off: nothing removed');
  assert.deepEqual(retentionAtStart({ setting: { enabled: true, days: 7 }, sessions: s.sessions, now }), { removed: 2, bytes: 1000, failed: [], days: 7 });
  assert.equal(existsSync(join(s.old, 'child-1', 'pty', 'output.ansi')), false);
});

test('the real config ships it off at 7 days', async () => {
  const { readFileSync } = await import('node:fs');
  const cfg = JSON.parse(readFileSync(fileURLToPath(new URL('../../config/backends.json', import.meta.url)), 'utf8'));
  assert.deepEqual(retentionSetting(cfg), { enabled: false, days: 7 });
});

test('the preview command lists what would go and deletes nothing', () => {
  const s = sessionsWithEverything(Date.now());
  const r = spawnSync(process.execPath, [CLI, 'captures', '--sessions', s.sessions, '--days', '7'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /화면 캡처 보존: 꺼짐/);
  assert.match(r.stdout, /20261020-101010-aaaaaaaa · child-1\\pty\\output\.ansi/);
  assert.doesNotMatch(r.stdout, /bbbbbbbb|cccccccc|dddddddd|notes|copy/);
  assert.equal(readdirSync(join(s.old, 'child-1', 'pty')).includes('output.ansi'), true, 'nothing deleted');
  assert.match(previewText([], { enabled: true, days: 7 }), /지울 것 없음/);
});

test('12-24 맥 평가: Mac·Linux 실행 폴더 이름(ISO 시각-UUID)도 정리 대상이고, 비슷한 다른 이름은 안 건드린다', () => {
  const sessions = mkdtempSync(join(tmpdir(), 'capture-retention-posix-'));
  const name = new Date(now - 10 * DAY).toISOString().replace(/[:.]/g, '-') + '-0f1e2d3c-4b5a-4968-8776-655443322110';
  const posix = run(sessions, name, { ended: 10 });
  const near = run(sessions, name + '-copy', { ended: 30 });
  const list = expiredCaptures(sessions, { days: 7, now });
  assert.deepEqual(list.map(c => c.run), [name, name]);
  assert.ok(list.every(c => c.file.startsWith(posix)));
  assert.ok(!list.some(c => c.file.startsWith(near + '/') || c.file.startsWith(near + '\\')));
});
