// cli-markers.mjs (11-11): the list of what sup expects in a CLI, the byte lookup, the window comparison and `cli.mjs markers`.
// Fake executables only — the real ones were looked at by hand (KB B36).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { OBSERVED, markers, scan, compareWindows, neighbours } from './cli-markers.mjs';
import { CLIS } from './cli-adapters.mjs';

test('Codex fingerprint covers guidance hook event names and output fields',()=>{
  const entries=markers('codex');
  for(const text of ['PostToolUse','PermissionRequest','hookSpecificOutput','additionalContext'])assert.ok(entries.some(m=>m.text===text),text);
});

const here = name => readFileSync(fileURLToPath(new URL('./' + name, import.meta.url)), 'utf8');
const quoted = (source, text) => source.includes("'" + text + "'") || source.includes('"' + text + '"') || source.includes('.' + text) || source.includes(text + ':') || source.includes("'" + text + '=');

test('every observed marker is still in the file it names — the list cannot outlive the code', () => {
  const stale = Object.values(OBSERVED).flat().filter(m => !quoted(here(m.file), m.text));
  assert.deepEqual(stale, []);
  // control: a marker the file does not hold is caught
  assert.equal(quoted(here('providers.mjs'), 'no-such-flag'), false);
});

test("the screen markers come from cli-adapters.mjs itself, an option's number left out of the lookup; flags without dashes", () => {
  const codex = markers('codex');
  for (const d of CLIS.codex.dialogs) for (const t of [d.title, ...d.options]) assert.ok(codex.some(m => m.group === 'screen' && m.text === t), t);
  assert.equal(codex.find(m => m.text === '2. Back to Agent Command Center').needle, 'Back to Agent Command Center');
  assert.equal(codex.find(m => m.text === '--no-alt-screen').needle, 'no-alt-screen');
  assert.equal(codex.filter(m => m.text === 'Trust this folder? Codex can').length, 1, 'a title shared by two shapes is listed once');
  assert.equal(codex.find(m => m.group === 'input-box').needle, null, 'a one-character mark is not looked up');
  assert.throws(() => markers('nope'), /모르는 CLI/);
});

// A binary's string table: literals end to end, pointers between blocks.
const blob = parts => Buffer.concat(parts.map(p => typeof p === 'string' ? Buffer.from(p, 'utf8') : Buffer.from(p)));
const GAP = [0x00, 0x8f, 0x40, 0x00, 0x10];
test('the lookup counts each needle in the bytes; a missing one is said', () => {
  const buf = blob(['Approaching rate limits', GAP, 'Keep current modelKeep current model (never show again)', GAP, 'no-alt-screen']);
  const rows = scan(buf, markers('codex'));
  assert.equal(rows.find(r => r.text === 'Approaching rate limits').found, 1);
  assert.equal(rows.find(r => r.text === '2. Keep current model').found, 2, 'the shorter option is inside the longer one too');
  assert.equal(rows.find(r => r.text === '--no-alt-screen').found, 1);
  assert.equal(rows.find(r => r.text === 'session_meta').found, 0);
  assert.equal(rows.find(r => r.group === 'input-box').found, null);
});

test("the window comparison flags a change after a title — 0.164.0 → 0.167.0's trust block — and stays quiet when it is the same", () => {
  const title = 'Trust this folder? Codex can read, edit, and run files here.';
  // The two trust blocks as they are in the binaries (cut down): 0.167.0 gained "Quit" and the "back cancel" hint words.
  const v164 = blob([title, GAP, 'Trust and continueOpen restrictedOpen existing taskBack to Agent Command Center continue quit  Folder access']);
  const v167 = blob([title, GAP, 'Trust and continueOpen restrictedOpen existing taskQuitBack to Agent Command Center continue back cancel  Folder access']);
  const trust = compareWindows(v164, v167, 'codex').find(w => w.title === 'Trust this folder? Codex can');
  assert.deepEqual([trust.added.sort(), trust.removed], [['Quit', 'back', 'cancel'], ['quit']]);
  assert.deepEqual(compareWindows(v164, v164, 'codex').find(w => w.title === 'Trust this folder? Codex can'), { title: 'Trust this folder? Codex can', added: [], removed: [] });
  assert.equal(compareWindows(v164, v167, 'codex').find(w => w.title === 'Approaching rate limits').missing, 'base');
  assert.equal(neighbours(v167, 'not there'), null);
});

test('`cli.mjs markers` prints the table and fails when a marker is missing; with --base it compares', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cli-markers-')), CLI = fileURLToPath(new URL('./cli.mjs', import.meta.url));
  const all = markers('codex').filter(m => m.needle).map(m => m.needle).join('\x00');
  writeFileSync(join(dir, 'full.exe'), all); writeFileSync(join(dir, 'short.exe'), all.replace('session_meta', 'sessionXmeta'));
  const run = (...args) => spawnSync(process.execPath, [CLI, 'markers', '--cli', 'codex', ...args], { encoding: 'utf8' });
  const full = run('--exe', join(dir, 'full.exe')), short = run('--exe', join(dir, 'short.exe'), '--base', join(dir, 'full.exe'));
  assert.equal(full.status, 0, full.stderr); assert.match(full.stdout, /표지는 다 있다/);
  assert.equal(short.status, 1); assert.match(short.stdout, /\| \*\*없음\*\* \| rollout \| session_meta \|/); assert.match(short.stdout, /창 제목 뒤 문자열 비교/);
  assert.match(spawnSync(process.execPath, [CLI, 'markers', '--exe', 'x'], { encoding: 'utf8' }).stderr, /--cli 와 같이/);
});
