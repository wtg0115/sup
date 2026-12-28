import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INITIAL } from './preset-model.mjs';
import { validateDocument, importProduction, exportProduction, readStore, saveStore, restoreBackup, freezeSelection } from './preset-store.mjs';
const doc = () => ({ version: 1, slots: structuredClone(INITIAL), selected: 0, terminalMode: 'same-position' });
const file = () => join(mkdtempSync(join(tmpdir(), 'presets-test-')), 'presets.json');
test('production import and export retain backend order, gaps persist in the UI store', () => {
  const source = JSON.parse(readFileSync(new URL('../../config/presets.json', import.meta.url)));
  const d = importProduction(source, ['claude-code', 'codex']);
  assert.deepEqual(exportProduction(d).presets.map(p => p.chain), source.presets.map(p => p.chain));
  [d.slots[1], d.slots[4]] = [d.slots[4], d.slots[1]];
  const p = file(); saveStore(p, d, null); assert.deepEqual(readStore(p).document, d);
});
test('atomic save backs up original exact bytes and refuses stale writers', () => {
  const p = file(), first = saveStore(p, doc(), null), raw = readFileSync(p);
  const next = doc(); next.slots[0].name = '바꾼 이름';
  saveStore(p, next, first.revision);
  assert.deepEqual(readFileSync(join(p + '.backups', first.revision + '.json')), raw);
  assert.throws(() => saveStore(p, doc(), first.revision), /다른 창/);
  assert.equal(readStore(p).document.slots[0].name, '바꾼 이름');
  assert.equal(existsSync(p + '.lock'), false);
});
test('invalid drafts leave bytes unchanged and do not create a backup or lock', () => {
  const p = file(), first = saveStore(p, doc(), null), raw = readFileSync(p);
  const bad = doc(); bad.slots[1].id = bad.slots[0].id;
  assert.throws(() => saveStore(p, bad, first.revision));
  assert.deepEqual(readFileSync(p), raw); assert.equal(existsSync(p + '.lock'), false);
});
test('malformed file can recover only from a validated backup without losing corrupt bytes', () => {
  const p = file(), first = saveStore(p, doc(), null);
  const next = doc(); next.selected = 1; saveStore(p, next, first.revision);
  writeFileSync(p, '{broken'); const broken = readStore(p);
  assert.equal(broken.error, 'invalid');
  assert.throws(() => restoreBackup(p, '../other.json', broken.revision));
  restoreBackup(p, first.revision + '.json', broken.revision);
  assert.equal(readStore(p).document.selected, 0);
  assert.equal(readFileSync(join(p + '.backups', broken.revision + '.json'), 'utf8'), '{broken');
});
test('active selection is independent of later editor changes', () => {
  const draft = doc(), active = freezeSelection(draft);
  draft.slots[0].chain.reverse(); draft.selected = 1;
  assert.deepEqual(active.chain, ['claude-code', 'codex']); assert.throws(() => active.chain.push('codex'));
});
test('future backends can be drafted but cannot launch or export as connected', () => {
  const d = doc(); d.slots[0].chain = ['glm']; validateDocument(d);
  assert.throws(() => freezeSelection(d), /연결/); assert.throws(() => exportProduction(d), /연결/);
});
test('locked save cannot replace a file or steal an existing lock', () => {
  const p = file(); writeFileSync(p + '.lock', 'another writer');
  assert.throws(() => saveStore(p, doc(), null), /진행 중/);
  assert.equal(readFileSync(p + '.lock', 'utf8'), 'another writer'); assert.equal(existsSync(p), false);
});
