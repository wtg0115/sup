// 11-10 (check 5.1 #1): the product imported five modules from tools/interactive-spike — an experiment folder could break sup
// without anyone touching sup. They moved here; the spike now imports the product. This guard keeps the direction: no file of
// the product (this folder and handoff-preview, which sup's handoff runs) names interactive-spike in an import.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const DIRS = ['./', '../handoff-preview/'].map(d => fileURLToPath(new URL(d, import.meta.url)));
// import … from '…', import('…'), export … from '…' — anything whose module string names the spike folder.
const SPIKE = /(?:\bfrom\s*|\bimport\s*\(?\s*)['"`][^'"`]*interactive-spike[^'"`]*['"`]/;
export const spikeImports = text => text.split('\n').map((line, i) => [i + 1, line]).filter(([, line]) => SPIKE.test(line));

test('no product file imports from tools/interactive-spike', () => {
  const found = DIRS.flatMap(dir => readdirSync(dir).filter(n => n.endsWith('.mjs'))
    .flatMap(n => spikeImports(readFileSync(join(dir, n), 'utf8')).map(([line, text]) => `${n}:${line} ${text.trim()}`)));
  assert.deepEqual(found, []);
});

test('the guard is alive: planted imports are caught, a comment that only names the folder is not', () => {
  // Built at run time, so this file's own text does not trip the scan above.
  const spike = 'interactive' + '-spike';
  for (const line of [`import { prepare } from '../${spike}/spike.mjs';`, `const m = await import("../${spike}/x.mjs");`,
    `export { liveState } from '../${spike}/codex-live-model.mjs';`])
    assert.equal(spikeImports(line).length, 1, line);
  assert.equal(spikeImports('// moved out of tools/interactive-spike/spike.mjs (11-10)').length, 0);
});
