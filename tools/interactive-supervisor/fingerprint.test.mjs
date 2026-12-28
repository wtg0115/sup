import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as m from './cli-markers.mjs';
import { checkDefinition } from './providers.mjs';
import { preflight } from './cli.mjs';
import { versionInfo, CLIS } from './cli-adapters.mjs';
import { switchGate } from './runtime.mjs';
import { inspectCompatibility, compatibilityNotice } from './cli-compatibility.mjs';
const blob = cli => Buffer.from(m.markers(cli).filter(x => x.needle).map(x => x.needle + '\0'.repeat(1100)).join(''));
test('the saved fingerprint needs no old executable: identical core markers pass, one changed window blocks', () => {
  const buf = blob('codex'), base = JSON.parse(JSON.stringify(m.fingerprint(buf, 'codex')));
  assert.deepEqual(m.compareFingerprint(base, m.fingerprint(buf, 'codex')), []);
  const changed = Buffer.from(buf.toString().replace('Trust this folder?', 'Trust that folder?'));
  assert.ok(m.compareFingerprint(base, m.fingerprint(changed, 'codex')).some(x => /Trust this folder/.test(x)));
});
test('safe mode: an incompatible version no longer stops the start; the notice says switching is off and how to check', () => {
  const project = mkdtempSync(join(tmpdir(), 'fingerprint-check-'));
  const check = () => ({ ...versionInfo('codex', '9.0.0'), compatibility: { ok: false, changes: ['창: Trust this folder?'] } });
  const p = preflight({ project, start: 'codex', demo: true }, check);
  const v = Object.values(p.versions).find(x => x.cli === 'codex');
  assert.equal(v.compatibility.ok, false);
  assert.match(compatibilityNotice(p.versions).join('\n'), /Codex 9\.0\.0[\s\S]*자동 전환을 끈 채로 시작[\s\S]*Trust this folder[\s\S]*sup markers[\s\S]*-AllowUnverified/);
  assert.match(compatibilityNotice(p.versions, true).join('\n'), /이번 실행만 자동 전환 허용/);
  assert.deepEqual(compatibilityNotice({ c: { ...versionInfo('codex', '0.167.0') } }), [], 'a verified version says nothing');
  assert.equal(switchGate({ unverified: [v] }).reason, 'unverified-version', 'the runtime keeps switching off');
});
test('a verified version skips the fingerprint inspection entirely', () => {
  let inspected = 0;
  const v = checkDefinition({ adapter: 'codex-signals', executable: process.execPath }, {
    spawn: () => ({ status: 0, stdout: 'codex-cli 0.164.0' }), inspect: () => { inspected++; throw new Error('must skip'); }
  });
  assert.equal(v.verified, true); assert.equal(inspected, 0);
});
test('an unknown version with the same fingerprint keeps automatic switching on, without becoming verified', () => {
  const v = checkDefinition({ adapter: 'codex-signals', executable: process.execPath }, {
    spawn: () => ({ status: 0, stdout: 'codex-cli 9.0.0' }), inspect: () => ({ ok: true, base_version: '0.164.0', changes: [] })
  });
  assert.equal(v.verified, false); assert.equal(v.compatibility?.ok, true);
  assert.equal(switchGate({ unverified: [v] }), null);
});
test('the fingerprint preserves the order of words after a title and records the limits of static input inspection', () => {
  const buf = blob('codex'), a = Buffer.from(buf.toString().replace('Trust this folder? Codex can', 'Trust this folder? Codex can first second'));
  const b = Buffer.from(a.toString().replace('first second', 'second first'));
  assert.ok(m.compareFingerprint(m.fingerprint(a, 'codex'), m.fingerprint(b, 'codex')).length);
  assert.equal(m.fingerprint(buf, 'codex').input.static_layout_verifiable, false);
});
test('a comparison is cached once per binary, baseline and reader contract; changed bytes are checked again', () => {
  const root = mkdtempSync(join(tmpdir(), 'fingerprint-cache-')), bases = join(root, 'bases'), cache = join(root, 'cache'), exe = join(root, 'cli.exe');
  mkdirSync(bases); const buf = blob('codex');
  writeFileSync(join(bases, 'codex-' + CLIS.codex.versions.verified.at(-1) + '.json'), JSON.stringify(m.fingerprint(buf, 'codex')));
  writeFileSync(exe, buf);
  const inspect = () => inspectCompatibility('codex', '9.0.0', exe, { bases, cache });
  assert.equal(inspect().cached, false); assert.equal(inspect().cached, true); assert.equal(inspect().ok, true);
  writeFileSync(exe, buf.toString().replace('session_meta', 'sessionXmeta'));
  const changed = inspect(); assert.equal(changed.cached, false); assert.equal(changed.ok, false);
  assert.ok(changed.changes.some(x => x.includes('session_meta')));
  assert.equal(readFileSync(exe, 'utf8').includes('sessionXmeta'), true, 'inspection never edits the executable');
});

test('12-24 맥 평가: 화면 실물 확인 전인 OS 는 -AllowUnverified 로 켤 수 있다고 말하지 않고 sup switch 를 가리킨다', () => {
  const mac = { codex: { label: 'Codex', version: '0.167.0', verified: false, controlsVerified: false } };
  for (const allow of [false, true]) {
    const text = compatibilityNotice(mac, allow).join('\n');
    assert.match(text, /-AllowUnverified 로도 안 켜져/);
    assert.match(text, /sup switch/);
    assert.doesNotMatch(text, /이번 실행만 자동 전환 허용/);
  }
  assert.ok(switchGate({ allowUnverified: true, evidence: { controlsVerified: false } }), '문구와 같이, 실제로도 막는다');
});
