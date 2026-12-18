// 보관: AI 가 셋 이상이 되면 되살릴 자리. 현재 시작·실행은 이 파일을 읽지 않는다.
import { readFileSync, writeFileSync, mkdirSync, openSync, closeSync, fsyncSync, renameSync, unlinkSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { validatePreset, exportPresets } from './preset-model.mjs';
import { validatePresets } from '../../supervisor/config.mjs';

const hash = text => createHash('sha256').update(text).digest('hex');
export function validateDocument(doc) {
  if (doc?.version !== 1 || doc.terminalMode !== 'same-position' || !Array.isArray(doc.slots) || doc.slots.length !== 5)
    throw new Error('프리셋 파일 형식이 올바르지 않아.');
  const slots = doc.slots.map(p => p === null ? null : validatePreset(p));
  const ids = slots.filter(Boolean).map(p => p.id);
  if (new Set(ids).size !== ids.length || !Number.isInteger(doc.selected) || !slots[doc.selected])
    throw new Error('기본 프리셋이나 중복 ID를 확인해 줘.');
  return { version: 1, slots, selected: doc.selected, terminalMode: 'same-position' };
}
export function importProduction(doc, backendIds) {
  validatePresets(doc, backendIds);
  if (doc.presets.length > 5) throw new Error('다섯 칸을 초과하는 파일은 자동으로 줄이지 않아.');
  return validateDocument({ version: 1, slots: [...doc.presets, ...Array(5 - doc.presets.length).fill(null)],
    selected: doc.presets.findIndex(p => p.id === doc.default), terminalMode: 'same-position' });
}
export function exportProduction(doc, backendIds = ['claude-code', 'codex']) {
  const clean = validateDocument(doc);
  return validatePresets(exportPresets(clean.slots, clean.slots[clean.selected].id), backendIds);
}
export function readStore(file) {
  let text;
  try { text = readFileSync(file, 'utf8'); }
  catch (e) { if (e.code === 'ENOENT') return { document: null, revision: null, error: 'missing' }; throw e; }
  try { return { document: validateDocument(JSON.parse(text.replace(/^\uFEFF/, ''))), revision: hash(text), error: null }; }
  catch { return { document: null, revision: hash(text), error: 'invalid', backups: listBackups(file) }; }
}
export function listBackups(file) {
  try {
    return readdirSync(file + '.backups').filter(n => /^[a-f0-9]{64}\.json$/.test(n)).filter(name => {
      try { validateDocument(JSON.parse(readFileSync(join(file + '.backups', name), 'utf8').replace(/^\uFEFF/, ''))); return true; }
      catch { return false; }
    });
  } catch (e) { if (e.code === 'ENOENT') return []; throw e; }
}
export function saveStore(file, document, expectedRevision) {
  const clean = validateDocument(document);
  mkdirSync(dirname(file), { recursive: true });
  let lock;
  try { lock = openSync(file + '.lock', 'wx'); }
  catch (e) { if (e.code === 'EEXIST') throw new Error('다른 저장이 진행 중이야. 다시 불러와 줘.'); throw e; }
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    const current = readStore(file);
    if (current.revision !== expectedRevision) throw new Error('다른 창에서 바뀐 파일이야. 다시 불러와 줘.');
    if (current.revision) {
      const old = readFileSync(file);
      mkdirSync(file + '.backups', { recursive: true });
      try { writeFileSync(join(file + '.backups', current.revision + '.json'), old, { flag: 'wx' }); }
      catch (e) { if (e.code !== 'EEXIST') throw e; }
    }
    const fd = openSync(temp, 'wx');
    try { writeFileSync(fd, JSON.stringify(clean, null, 2) + '\n'); fsyncSync(fd); }
    finally { closeSync(fd); }
    renameSync(temp, file);
    return readStore(file);
  } finally {
    try { unlinkSync(temp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    closeSync(lock); unlinkSync(file + '.lock');
  }
}
export function restoreBackup(file, name, expectedRevision) {
  if (!listBackups(file).includes(name)) throw new Error('검증된 백업을 선택해 줘.');
  return saveStore(file, JSON.parse(readFileSync(join(file + '.backups', name), 'utf8').replace(/^\uFEFF/, '')), expectedRevision);
}
export function freezeSelection(document) {
  const clean = validateDocument(document), preset = clean.slots[clean.selected];
  exportProduction({ ...clean, slots: [preset, null, null, null, null], selected: 0 });
  return Object.freeze({ id: preset.id, name: preset.name, chain: Object.freeze([...preset.chain]) });
}
