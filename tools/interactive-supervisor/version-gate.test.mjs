// 10-27: Claude (2.1.281) and Codex (0.163.0) were each pinned to exactly one version, checked before the run, and a run with
// any other version did not start — both update themselves, so every update stopped the whole tool. The verified versions are
// now a list in cli-adapters.mjs; another version starts, and only automatic switching that involves it is off (runtime, see
// auto-exit-guard.test.mjs). Here: the check before the run with a fake --version, and a Codex usage meter that cannot start.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { checkDefinition, prepareProvider } from './providers.mjs';
import { versionsOf } from './cli.mjs';
import { CLIS, parseVersion, versionInfo } from './cli-adapters.mjs';
import { switchGate, autoStatus } from './runtime.mjs';

// A real native file (node itself) stands in for the CLI; only what its --version prints is faked.
const EXE = process.execPath;
const fake = stdout => (file, args) => { assert.deepEqual(args, ['--version']); return { status: 0, stdout }; };
const PRINTS = { claude: v => v + ' (Claude Code)\n', codex: v => 'codex-cli ' + v + '\n' };
const DEF = { claude: { adapter: 'claude-signals', executable: EXE }, codex: { adapter: 'codex-signals', executable: EXE } };

test('the verified versions are adapter data, one list per CLI', () => {
  assert.deepEqual([...CLIS.claude.versions.verified], ['2.1.281']);
  assert.deepEqual([...CLIS.codex.versions.verified], ['0.163.0', '0.164.0', '0.167.0'], '0.167.0: work11 trust unlock 1163 ms, switch/quit exit 0, trial check 13/13 (11-12)');
  assert.equal(parseVersion('claude', '2.1.281 (Claude Code)'), '2.1.281');
  assert.equal(parseVersion('codex', 'codex-cli 0.164.0'), '0.164.0');
  assert.equal(parseVersion('codex', '2.1.281 (Claude Code)'), null, 'another CLI\'s output is not a version');
  assert.equal(versionInfo('codex', null).verified, false, 'an unread version is not verified');
  assert.equal(versionInfo(null, null).verified, true, 'the mock is never held back');
});

test('--version in or off the list × Claude/Codex: the probe reports verification and the new fingerprint verdict', () => {
  const cases = [['claude', '2.1.281', true], ['claude', '2.1.300', false], ['codex', '0.163.0', true], ['codex', '0.164.0', true], ['codex', '0.165.0', false]];
  for (const [cli, version, verified] of cases) {
    const r = checkDefinition(DEF[cli], { spawn: fake(PRINTS[cli](version)) });
    const { compatibility, ...info } = r;
    assert.deepEqual(info, { cli, label: CLIS[cli].label, version, verified }, cli + ' ' + version);
    if (!verified) assert.equal(compatibility.ok, false, 'node is no CLI fingerprint');
  }
  // A --version that fails or prints something else: the run still starts, as unverified with no version.
  for (const cli of ['codex', 'claude']) {
    const r = checkDefinition(DEF[cli], { spawn: fake('something else\n') });
    assert.equal(r.version, null); assert.equal(r.verified, false); assert.equal(r.compatibility.ok, false);
  }
  // What still stops it: not a native file, an API setting mixed into a subscription CLI, an unknown adapter.
  assert.throws(() => checkDefinition({ adapter: 'codex-signals', executable: 'C:\\nope\\codex.cmd' }, { spawn: fake('codex-cli 0.163.0') }));
  assert.throws(() => checkDefinition({ adapter: 'other' }));
  const saved = process.env.ANTHROPIC_API_KEY; process.env.ANTHROPIC_API_KEY = 'x';
  try { assert.throws(() => checkDefinition(DEF.claude, { spawn: fake('2.1.281') }), /외부 API/); }
  finally { if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved; }
  // Before the run, every CLI of the chain is checked.
  const both = versionsOf(['claude-code', 'codex'], { 'claude-code': DEF.claude, codex: DEF.codex },
    def => checkDefinition(def, { spawn: fake(def === DEF.claude ? PRINTS.claude('2.1.281') : PRINTS.codex('0.165.0')) }));
  assert.deepEqual(Object.fromEntries(Object.entries(both).map(([k, v]) => [k, v.verified])), { 'claude-code': true, codex: false });
});

test('the gate: an unverified CLI turns switching off unless -AllowUnverified; a meter that could not start always does', () => {
  const codex = versionInfo('codex', '0.165.0');
  assert.equal(switchGate({ unverified: [] }), null);
  assert.equal(switchGate({ unverified: [codex] }).text, 'Codex 0.165.0 · 아직 확인 안 한 판 · 자동 전환 꺼짐');
  assert.equal(switchGate({ unverified: [codex], allowUnverified: true }), null);
  assert.equal(switchGate({ unverified: [codex], allowUnverified: true, meterDown: true, label: 'Codex' }).text, 'Codex 사용량을 못 읽음 · 자동 전환 꺼짐');
  const base = { automatic: true, autoOff: false, quitting: false, hasNext: true, limits: { short: 0, long: 0 }, test: true };
  assert.deepEqual(autoStatus({ ...base, gate: switchGate({ unverified: [codex] }) }), { on: false, text: 'Codex 0.165.0 · 아직 확인 안 한 판 · 자동 전환 꺼짐' });
  assert.equal(autoStatus({ ...base, allowed: [codex] }).text, '자동 전환 켜짐 · 시험 기준 0% · 확인 안 한 판 허용(-AllowUnverified): Codex 0.165.0');
  assert.equal(autoStatus({ ...base, gate: switchGate({ unverified: [codex] }), hasNext: false }).text, '자동 전환 없음 · 마지막 AI');
});

test('a Codex usage meter that cannot start does not stop Codex: it says so and the observer is ready', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'version-gate-')), saved = process.env.CODEX_HOME;
  process.env.CODEX_HOME = join(dir, 'codex-home');
  let closed = 0;
  const openRpc = () => ({ initialize: async () => { throw new Error('Usage RPC rejected'); }, read: async () => ({}), close: async () => { closed++; } });
  try {
    const p = await prepareProvider(DEF.codex, { project: dir, childDir: join(dir, 'child-1'), prompt: null, openRpc });
    assert.equal(p.adapter, 'codex-signals'); assert.ok(p.args.includes('--no-alt-screen'));
    const rows = readFileSync(join(dir, 'child-1', 'signals.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    assert.deepEqual(rows.map(r => r.kind), ['MeterUnavailable', 'ObserverReady']);
    assert.equal(rows[0].reason, 'initialize'); assert.equal(closed, 1);
    p.poll(); await p.close(); assert.equal(closed, 1, 'no meter, nothing more to close');
  } finally { if (saved === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = saved; }
});

test('neither provider passes a model or reasoning selection to its CLI', async () => {
  const root = mkdtempSync(join(tmpdir(), 'provider-user-model-'));
  for (const cli of ['claude', 'codex']) {
    const p = await prepareProvider(DEF[cli], { project: root, childDir: join(root, cli), prompt: null,
      openRpc: () => ({ initialize: async () => { throw new Error('test: no RPC'); }, close: async () => {} }) });
    assert.ok(!p.args.some(a => /^(?:-m|--model)(?:=|$)|model_reasoning_effort|reasoning_effort/.test(a)), JSON.stringify(p.args));
    await p.close();
  }
});
