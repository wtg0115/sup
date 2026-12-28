import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn } from 'node:child_process';
import { startSession } from './runtime.mjs';
import { createPosixPlatform, posixPlatform } from './platform-posix.mjs';
import { read, until, prepareFixture } from './posix-runtime-harness.mjs';
const options = { skip: process.platform === 'win32' && 'production POSIX relay는 WSL에서 검증', timeout: 60000 };

test('darwin awake lifetime follows remote validity without desktop guard', () => {
  const calls = [], events = [];
  const fakeChild = () => { const child = new EventEmitter(); child.kill = signal => events.push(['kill', signal]); return child; };
  const darwin = createPosixPlatform({ os: 'darwin', spawnAwake: (cmd, args, opts) => { calls.push([cmd, args, opts]); return fakeChild(); } });
  // §5.2 runs independently of the Windows-only lock/guard path (POSIX never starts it).
  assert.equal(darwin.startDesktopGuard({ executable: 'x', managerPid: 1, remoteFile: 'f', awayFile: 'a', folder: 'd' }), null);
  const awake = darwin.maintainAwake({ session: true, managerPid: 4242, previous: null });
  assert.equal(awake.supported, true); assert.equal(awake.active, true); assert.equal(awake.code, null);
  assert.deepEqual(calls, [['/usr/bin/caffeinate', ['-i', '-w', '4242'], { stdio: 'ignore', shell: false, detached: false }]]);
  // Still valid: no duplicate start for the same session lifetime.
  const again = darwin.maintainAwake({ session: true, managerPid: 4242, previous: awake });
  assert.equal(again, awake); assert.equal(calls.length, 1);
  // Session expires: closes the one child, exactly one kill.
  const closed = darwin.maintainAwake({ session: false, managerPid: 4242, previous: awake });
  assert.equal(closed.active, false); assert.deepEqual(events, [['kill', 'SIGTERM']]);
  closed.close(); assert.equal(events.length, 1, 'close must be idempotent');
  // Already inactive and session still invalid: nothing to spawn or close again.
  const stillClosed = darwin.maintainAwake({ session: false, managerPid: 4242, previous: closed });
  assert.equal(stillClosed.active, false); assert.equal(calls.length, 1); assert.equal(events.length, 1);
  // Exec failure is reported as a fixed code, never mistaken for success.
  const broken = createPosixPlatform({ os: 'darwin', spawnAwake: () => { throw Object.assign(new Error('no caffeinate'), { code: 'ENOENT' }); } });
  const log = [];
  const failed = broken.maintainAwake({ session: true, managerPid: 1, previous: null, log: e => log.push(e) });
  assert.equal(failed.supported, true); assert.equal(failed.active, false); assert.equal(failed.code, 'spawn-failed');
  assert.equal(log.length, 1); assert.equal(log[0].active, false);
  // Non-darwin POSIX never spawns anything (Linux is no-op per §5.2).
  const linux = createPosixPlatform({ os: 'linux' });
  const linuxAwake = linux.maintainAwake({ session: true, managerPid: 1, previous: null });
  assert.equal(linuxAwake.supported, false); assert.equal(linuxAwake.active, false);
  linuxAwake.close();
});

test('POSIX runtime forwards owner signal once and releases generation resources', options, async t => {
  const project = mkdtempSync(join(tmpdir(), 'runtime-u8-')), folder = join(project, 'run');
  const definition = { adapter: 'mock-signals' };
  const relays = [], kills = [];
  let child;
  const platform = { ...posixPlatform, async prepareRelay(args) { const relay = await posixPlatform.prepareRelay(args); relays.push(relay); return relay; } };
  const done = startSession({ project, folder, allowPipes: true, platform, prepareImpl: prepareFixture,
    definitions: { 'claude-code': definition, codex: definition },
    spawnImpl(cmd, args, opts) {
      assert.equal(opts.stdio, 'inherit'); assert.equal(opts.shell, false); assert.equal(opts.detached, false);
      child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] }); child.stdout.resume(); child.stderr.resume();
      const forward = child.kill.bind(child);
      child.kill = signal => { kills.push(signal); return forward(signal); };
      return child;
    } });
  t.after(async () => { if (child?.exitCode === null) child.kill('SIGTERM'); await done.catch(() => {}); });
  await until(() => read(join(folder, 'state.json'))?.alive);
  const forwarders = process.listeners('SIGTERM');
  const onSignal = forwarders[forwarders.length - 1];
  onSignal('SIGTERM'); onSignal('SIGTERM');
  assert.deepEqual(kills, ['SIGTERM'], 'the OS signal path must forward to the relay exactly once per child');
  const result = await done;
  assert.ok(['stopped', 'failed'].includes(result.phase));
  assert.equal(relays.length, 1);
  assert.equal(existsSync(relays[0].ownedDirectory), false, 'the ended generation must release its relay resource');
});
