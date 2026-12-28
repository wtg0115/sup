import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, statSync, lstatSync, existsSync, chmodSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawn } from 'node:child_process';
import { startSession, sendCommand } from './runtime.mjs';
import { posixPlatform } from './platform-posix.mjs';
import { read, until, prepareFixture } from './posix-runtime-harness.mjs';
const options = { skip: process.platform === 'win32' && 'POSIX runtime의 실제 relay는 WSL에서 검증', timeout: 60000 };

test('POSIX runtime spawns production relay with private launch and owned socket', options, async t => {
  const project = mkdtempSync(join(tmpdir(), 'runtime-u2-')), folder = join(project, 'run'), relays = [], spawned = [], children = [];
  let closeHeld=true,closing=false,releaseClose;
  const platform = { ...posixPlatform, async prepareRelay(args) { const relay = await posixPlatform.prepareRelay(args); relays.push(relay); return relay; } };
  const definition = { adapter: 'mock-signals' };
  const done = startSession({ project, folder, allowPipes: true, platform, prepareImpl:(def,options)=>{
    const provider=prepareFixture(def,options);
    return options.childDir===join(folder,'child-1')?{...provider,close:async()=>{closing=true;if(closeHeld)await new Promise(resolve=>releaseClose=resolve);}}:provider;
  },
    definitions: { 'claude-code': definition, codex: definition },
    spawnImpl(cmd, args, opts) {
      spawned.push({ cmd, args, opts });
      assert.equal(opts.stdio, 'inherit'); assert.equal(opts.shell, false); assert.equal(opts.detached, false);
      const child = spawn(cmd, args, { ...opts, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.resume(); child.stderr.resume(); children.push(child); return child;
    },
  });
  const runs=[done];
  t.after(async () => {
    closeHeld=false;releaseClose?.();
    for(const target of [folder,join(project,'nonzero')])for (const generation of [1, 2]) if (existsSync(join(target, 'child-' + generation)))
      writeFileSync(join(target, 'child-' + generation, 'finish.json'), '{"code":0}', { mode: 0o600 });
    if (!await Promise.race([Promise.allSettled(runs).then(()=>true), new Promise(r => setTimeout(() => r(false), 2500))])) {
      for (const child of children) if (child.exitCode === null) child.kill('SIGTERM'); await Promise.allSettled(runs);
    }
  });
  await until(() => read(join(folder, 'state.json'))?.alive);
  assert.equal(relays.length, 1, 'runtime must prepare production relay even in manual mode');
  const identities = [], cacheSnapshots = [];
  for (const generation of [1, 2]) {
    if (generation === 2) await until(() => read(join(folder, 'state.json'))?.generation === 2 && read(join(folder, 'child-2', 'identity.json')));
    const childDir = join(folder, 'child-' + generation), pty = join(childDir, 'pty');
    const identity = await until(() => read(join(childDir, 'identity.json'))), status = await until(() => read(join(pty, 'status.json'))?.alive && read(join(pty, 'status.json')));
    identities.push(identity);
    assert.deepEqual(identity.tty, [true, true, true]); assert.equal(identity.cwd, project); assert.equal(status.pid, identity.pid);
    assert.notEqual(status.pid, children[generation - 1].pid);
    assert.deepEqual(identity.argv, ['공백 있는 인자', 'quote"inside', 'literal$`', "single'quote", '', '한글']);
    for (const dir of [folder, join(folder, 'commands'), join(folder, 'receipts'), childDir, pty]) assert.equal(statSync(dir).mode & 0o777, 0o700, dir);
    assert.equal(statSync(join(pty, 'launch.json')).mode & 0o777, 0o600);
    const launch = read(join(pty, 'launch.json')), relay = relays[generation - 1], endpoint = platform.relayEndpoint(relay, launch.remote_control.pipe);
    assert.equal(endpoint.kind, 'unix'); assert.equal(endpoint.path, spawned[generation - 1].opts.env.SUP_PTY_SOCKET);
    assert.equal(lstatSync(endpoint.path).isSocket(), true); assert.equal(statSync(endpoint.path).mode & 0o777, 0o600);
    assert.equal(statSync(dirname(endpoint.path)).mode & 0o777, 0o700);
    assert.match(spawned[generation - 1].cmd, /SupervisorPtyPosix-/); assert.equal(launch.remote_control.manager_pid, process.pid);
    cacheSnapshots.push(statSync(spawned[generation - 1].cmd,{bigint:true}));
    assert.equal('socket' in launch, false); assert.equal('socket' in launch.remote_control, false);
    assert.throws(() => platform.relayEndpoint(relay, 'another-generation'));
    if (generation === 1) {
      sendCommand(folder, 'switch'); await until(() => read(join(folder, 'state.json'))?.phase === 'awaiting-exit');
      writeFileSync(join(childDir, 'finish.json'), '{"code":0}', { mode: 0o600 });
      await until(()=>closing);
      assert.throws(()=>platform.relayEndpoint(relays[0],launch.remote_control.pipe),error=>error.code==='stale-relay-endpoint');
      closeHeld=false;releaseClose();
      await until(() => relays.length === 2);
      assert.notEqual(relays[0].endpoint.path, relays[1].endpoint.path);
      assert.throws(() => platform.relayEndpoint(relays[0], launch.remote_control.pipe));
      assert.equal(existsSync(relays[0].ownedDirectory), false);
    } else {
      sendCommand(folder, 'quit'); writeFileSync(join(childDir, 'finish.json'), '{"code":0}', { mode: 0o600 });
    }
  }
  assert.equal((await done).phase, 'stopped');
  for (const relay of relays) assert.equal(existsSync(relay.ownedDirectory), false);
  assert.notEqual(identities[0].pid, identities[1].pid);
  // Cache hit is observed without rewriting a successful build.
  const [first,second] = cacheSnapshots;
  assert.equal(first.ino, second.ino); assert.equal(first.mtimeNs, second.mtimeNs);
  assert.equal(read(join(folder,'child-1','pty','status.json')).exit_code,0);
  assert.equal(read(join(folder,'child-2','pty','status.json')).exit_code,0);
  const nonzeroFolder=join(project,'nonzero');let nonzeroSpawns=0;
  const nonzero=startSession({project,folder:nonzeroFolder,allowPipes:true,definitions:{'claude-code':definition,codex:definition},prepareImpl:prepareFixture,
    spawnImpl(cmd,args,opts){nonzeroSpawns++;const child=spawn(cmd,args,{...opts,stdio:'ignore'});children.push(child);return child;}});
  runs.push(nonzero);
  await until(()=>read(join(nonzeroFolder,'child-1','identity.json')));
  writeFileSync(join(nonzeroFolder,'child-1','finish.json'),'{"code":23}',{mode:0o600});
  assert.equal((await nonzero).phase,'failed');assert.equal(nonzeroSpawns,1);
  assert.equal(read(join(nonzeroFolder,'child-1','pty','status.json')).exit_code,23);
  const failedFolder = join(project, 'spawn-failed'), failedRelays = [];
  const failed = await startSession({ project, folder: failedFolder, allowPipes: true, definitions: { 'claude-code': definition, codex: definition }, prepareImpl: prepareFixture,
    platform: { ...posixPlatform, async prepareRelay(args) { const relay = await posixPlatform.prepareRelay(args); failedRelays.push(relay); return relay; } },
    spawnImpl() { throw Object.assign(new Error('fixture spawn failure'), { code: 'EAGAIN' }); },
  });
  assert.equal(failed.phase, 'failed'); assert.equal(failedRelays.length, 1); assert.equal(existsSync(failedRelays[0].ownedDirectory), false);
});

test('POSIX start rejects unsafe or long socket paths without direct fallback', options, async () => {
  const root = mkdtempSync(join(tmpdir(), 'runtime-u2-unsafe-')), definition = { adapter: 'mock-signals' }; let spawns = 0;
  const run = (folder, extra = {}) => startSession({ folder, project: root, allowPipes: true, definitions: { 'claude-code': definition, codex: definition },
    prepareImpl: prepareFixture, platform: posixPlatform, spawnImpl() { spawns++; throw new Error('must not reach spawn'); }, ...extra });
  const unsafe = join(root, 'unsafe'); mkdirSync(unsafe, { mode: 0o700 }); chmodSync(unsafe, 0o777);
  await assert.rejects(run(join(unsafe, 'run')), /run|parent|directory|permission/i);
  const alias = join(root, 'alias'); symlinkSync(unsafe, alias);
  await assert.rejects(run(join(alias, 'run')), /run|parent|directory|permission/i);
  const prior = process.env.TMPDIR, long = join(root, 'a'.repeat(100)); mkdirSync(long, { mode: 0o700 });
  process.env.TMPDIR = long;
  try { await assert.rejects(run(join(root, 'long-run')), /socket|path/i); }
  finally { if (prior === undefined) delete process.env.TMPDIR; else process.env.TMPDIR = prior; }
  assert.equal(spawns, 0);
  const script = join(root, 'not-native'); writeFileSync(script, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  await assert.rejects(run(join(root, 'script-run'), { ptyBridge: script }), /native|relay|executable/i);
  assert.equal(spawns, 0);
  const {createPosixPlatform}=await import('./platform-posix.mjs');
  for (const stdout of ['relative.bin\n','/tmp/a\n/tmp/b\n','/tmp/not-the-cache.bin\n']) {
    const platform=createPosixPlatform({execute:async(file,args,opts)=>{
      assert.equal(file,'sh');assert.equal(opts.shell,false);assert.equal(opts.timeout,60000);assert.equal(opts.maxBuffer,65536);
      assert.equal(args.length,1);return {stdout};
    }});
    await assert.rejects(platform.prepareRelay({launchPath:join(root,'unused.json'),pipeId:'fixture'}),/relay|build|cache/i);
  }
  // The Darwin bound is a byte-count fixture, not a claim of a Mac execution.
  const base=join(root,'b'.repeat(83-Buffer.byteLength(root)-1));mkdirSync(base,{mode:0o700});let built=0;
  const execute=async()=>{built++;throw new Error('fixture build failure');};
  await assert.rejects(createPosixPlatform({os:'darwin',temporaryDirectory:()=>base,execute}).prepareRelay({pipeId:'mac-bound'}),/socket-path-too-long/);
  assert.equal(built,0);
  await assert.rejects(createPosixPlatform({os:'linux',temporaryDirectory:()=>base,execute}).prepareRelay({pipeId:'linux-bound'}),/relay-build-failed/);
  assert.equal(built,1);
});
