// Codex folder trust, read from config.toml in the shape this machine's file has (10-25). Synthetic files only — the
// person's ~/.codex is never read or written by a test.
import test from 'node:test';
import assert from 'node:assert/strict';
import { tomlProjects, gitRoot, codexTrust, readTrust } from './folder-trust.mjs';

test('trust reader dispatches from data and JSON trust never guesses parent inheritance',()=>{
  const read=()=>JSON.stringify({projects:{'C:\\repo':{hasTrustDialogAccepted:true},'C:\\no':{hasTrustDialogAccepted:false}}});
  assert.equal(readTrust({reader:'json-projects'},'C:\\repo',{read}).trusted,true);
  assert.equal(readTrust({reader:'json-projects'},'C:\\no',{read}).trusted,false);
  assert.equal(readTrust({reader:'json-projects'},'C:\\repo\\child',{read}).trusted,null);
  assert.equal(readTrust({reader:'unknown'},'C:\\repo').trusted,null);
});

const CONFIG = [
  'model = "x"', '',
  "[projects.'c:\\supervisor-trial\\work5-q\\project']", 'trust_level = "trusted"', '',
  '[projects."c:\\\\repo"]', 'trust_level = "trusted"', '',
  "[projects.'c:\\supervisor-trial\\no']", "trust_level = 'untrusted'", '',
  '[windows]', 'trust_level = "trusted"',
].join('\n');
const env = (files, repos = []) => ({ home: 'H:\\codex', read: f => { if (f in files) return files[f]; throw Object.assign(new Error('no'), { code: 'ENOENT' }); },
  exists: p => repos.some(r => p.toLowerCase() === (r + '\\.git').toLowerCase()) });
const FILE = 'H:\\codex\\config.toml';

test('the [projects.…] tables: literal and basic keys, lower-cased; other tables are not projects', () => {
  assert.deepEqual([...tomlProjects(CONFIG)], [['c:\\supervisor-trial\\work5-q\\project', 'trusted'], ['c:\\repo', 'trusted'], ['c:\\supervisor-trial\\no', 'untrusted']]);
});

test('trusted by its own entry (any case), by its repository root, not at all, or said untrusted', () => {
  const e = env({ [FILE]: CONFIG }, ['C:\\repo']);
  assert.deepEqual(codexTrust('C:\\Supervisor-Trial\\work5-q\\project', e), { trusted: true, level: 'trusted', path: 'c:\\supervisor-trial\\work5-q\\project' });
  assert.deepEqual(codexTrust('C:\\repo\\sub\\dir', e), { trusted: true, level: 'trusted', path: 'c:\\repo' }, 'inside a trusted repository');
  assert.deepEqual(codexTrust('C:\\supervisor-trial\\work5-a\\project', e), { trusted: false, level: null, path: null }, 'the 221302 folder: no entry');
  assert.equal(codexTrust('C:\\supervisor-trial\\no', e).trusted, false);
  // [추정] Codex looks no further up than the repository root: a trusted parent alone does not count.
  assert.equal(codexTrust('C:\\supervisor-trial\\work5-q\\project\\sub', e).trusted, false);
});

test('no config.toml: nothing trusted; an unreadable one: unknown', () => {
  assert.equal(codexTrust('C:\\x', env({})).trusted, false);
  assert.equal(codexTrust('C:\\x', { home: 'H:\\codex', read: () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }); }, exists: () => false }).trusted, null);
  assert.equal(gitRoot('C:\\a\\b', p => p === 'C:\\a\\.git'), 'C:\\a');
  assert.equal(gitRoot('C:\\a\\b', () => false), null);
});
