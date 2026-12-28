import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Screen } from './screen-model.mjs';
import { psResult, psRetry, PS_RETRY_MS } from './codex-ps.mjs';
test('231244 real ps replay proves empty only after the new command and result', () => {
  const s = new Screen({ rows: 30, cols: 103 });
  s.feed(readFileSync(new URL('./fixtures/captures/codex-ps-231244/output.ansi', import.meta.url), 'utf8'));
  assert.equal(psResult(s), 'empty');
});
test('synthetic listed, quoted, partial and missing ps screens never prove zero', () => {
  const make = text => { const s = new Screen(); s.feed(text); return s; };
  assert.equal(psResult(make('/ps\r\nBackground terminals\r\n  1 node still running')), 'listed');
  assert.equal(psResult(make('No background terminals running.')), 'unknown');
  assert.equal(psResult(make('/ps\r\nBackground terminals')), 'unknown');
  assert.equal(psResult(make('/ps\r\nBackground terminals\r\nNo background terminals running. extra')), 'listed');
  assert.equal(psResult(make('/ps\r\nBackground terminals\r\nNo background terminals running.\r\n1 node still running')), 'listed');
});
test('ps retries once per new stop or five quiet minutes, at most three per same stop', () => {
  const last = { stop: 1, at: 100, count: 1 };
  assert.equal(PS_RETRY_MS, 5 * 60_000);
  assert.equal(psRetry(last, 1, 101), false);
  assert.equal(psRetry(last, 2, 101), true);
  assert.equal(psRetry(last, 1, 100 + PS_RETRY_MS), true);
  assert.equal(psRetry({ ...last, count: 3 }, 1, 100 + PS_RETRY_MS), false);
});
