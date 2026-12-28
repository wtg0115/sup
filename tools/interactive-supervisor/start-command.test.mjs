import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { preflight } from './cli.mjs';
const dir = fileURLToPath(new URL('.', import.meta.url));
const psQuote = s => "'" + s.replaceAll("'", "''") + "'";
function launch(name, args = []) {
  const root = mkdtempSync(join(tmpdir(), 'start-command-')), log = join(root, 'calls.json');
  const script = join(root, 'check.ps1');
  // Functions shadow the external commands: no model, relay, overlay or PATH changes.
  writeFileSync(script, `\uFEFFfunction node { ConvertTo-Json -Compress -InputObject @($args) | Add-Content -Encoding UTF8 -LiteralPath ${psQuote(log)}; $global:LASTEXITCODE=0 }\n& ${psQuote(join(dir, name + '.ps1'))} ${args.map(a => /^-[A-Za-z]+$/.test(a) ? a : psQuote(a)).join(' ')}\n`);
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { cwd: root, encoding: 'utf8', windowsHide: true, timeout: 60000 });
  return { ...r, calls: existsSync(log) ? readFileSync(log, 'utf8').replace(/^\uFEFF/, '').trim().split('\n').map(JSON.parse) : [] };
}
test('start commands select both orders without reading even a broken preset file', () => {
  const project = mkdtempSync(join(tmpdir(), 'start-order-')), presets = join(project, 'presets.json');
  writeFileSync(presets, 'broken retired configuration');
  for (const [start, chain] of [['claude', ['claude-code', 'codex']], ['codex', ['codex', 'claude-code']]]) {
    const p = preflight({ project, start, presets, demo: true }, () => ({ verified: true }));
    assert.deepEqual(p.chain, chain);
  }
  assert.throws(() => preflight({ project, start: 'typo', demo: true }), /시작 AI/);
});
test('sup without a management command only explains the two starters', { skip: process.platform !== 'win32' }, () => {
  for (const args of [[], ['할 일']]) {
    const r = launch('sup', args);
    assert.equal(r.calls.length, 0);
    assert.match(r.stdout + r.stderr, /sup-claude/); assert.match(r.stdout + r.stderr, /sup-codex/);
  }
});
test('both starters pass positional tasks and start options, without presets or model arguments', { skip: process.platform !== 'win32' }, () => {
  for (const name of ['sup-claude', 'sup-codex']) {
    assert.match(readFileSync(join(dir, 'command', name + '.cmd'), 'utf8'), new RegExp(name + '\\.ps1'));
    const r = launch(name, ['할 일', '-Manual', '-NoOverlay', '-AllowUnverified', '-Warn', '1']);
    assert.equal(r.status, 0, r.stderr);
    const run = r.calls.find(c => c[1] === 'run'), pre = r.calls.find(c => c[1] === 'preflight');
    assert.ok(run && pre, r.stderr);
    for (const c of [run, pre]) {
      assert.equal(c[c.indexOf('--start') + 1], name.slice(4));
      assert.ok(c.includes('--initial-prompt')); assert.ok(c.includes('--allow-unverified'));
      assert.equal(c[c.indexOf('--warn-threshold') + 1], '1');
      assert.ok(!c.includes('--presets') && !c.includes('--model'));
    }
    assert.equal(readFileSync(run[run.indexOf('--initial-prompt') + 1], 'utf8'), '할 일');
  }
});
test('both starters reject management command typos and expose help without starting', { skip: process.platform !== 'win32' }, () => {
  for (const name of ['sup-claude', 'sup-codex']) {
    for (const word of ['quit.', 'status', '…away!']) {
      const r = launch(name, [word]); assert.equal(r.calls.length, 0); assert.match(r.stderr, /sup /);
    }
    const r = launch(name, ['-Help']); assert.equal(r.calls.length, 0);
    assert.match(r.stdout, /-PromptFile/); assert.match(r.stdout, /-Threshold/); assert.match(r.stdout, /-Project/);
  }
});

test('both starters forward AutoReview through preflight and run and document the default off', {skip:process.platform!=='win32'},()=>{
 for(const flags of [[],['--auto-review']]){const r=spawnSync(process.execPath,[join(dir,'cli.mjs'),'preflight','--project',dir,'--start','codex','--demo',...flags],{encoding:'utf8'});assert.equal(r.status,0,r.stderr);}
 for(const name of ['sup-claude','sup-codex']){
  const r=launch(name,['-Manual','-NoOverlay','-AutoReview']);assert.equal(r.status,0,r.stderr);
  for(const mode of ['preflight','run'])assert.ok(r.calls.find(c=>c[1]===mode)?.includes('--auto-review'),mode);
  const off=launch(name,['-Manual','-NoOverlay']);assert.ok(off.calls.every(c=>!c.includes('--auto-review')));
  assert.match(launch(name,['-Help']).stdout,/-AutoReview/);
 }
});
