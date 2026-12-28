import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants } from 'node:os';
import { options, build, publish, json, input, waitFor } from './native-harness.mjs';
import { remoteLive, request, session, wire } from './remote-harness.mjs';
let binary, cli;
test('build V1 pure syscall observer and a child that does not read stdin before resume', options, () => { binary = build('review-backpressure-probe.c');cli = build('review-paused-cli.c'); });
function rows(run, name) { try { return readFileSync(join(run.dir, name), 'utf8').trim().split('\n').map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean); } catch { return []; } }
test('V1 natural real PTY backpressure yields an actual short write or EAGAIN then POLLOUT continuation delivers all 16384 bytes', options, async t => {
  const now = Date.now(), run = await remoteLive(t, binary, 'natural', { realClock: true, launch: { executable: cli, args: [] }, state: { valid: true, online: true, hash: session, expires: now + 20000, online_until: now + 10000 } });
  await waitFor('V1 initial actual PC lease', () => json(run)?.pc_input_blocked);const fill = json(run, 'native-prefill.json');assert.ok(fill.count > 0);assert.equal(fill.setup_eagain, true);assert.equal(input(run).length, 0);
  const text = 'x'.repeat(16384), q = { ...request(run, 'A'), type: 'remote-input', session_hash: session, normal_input: true, text, submit: false };
  const connection = await wire(run, [JSON.stringify(q) + '\n']);await waitFor('V1 actual automatic POLLOUT wait entered', () => json(run, 'native-poll-wait.json')?.waiting === true);
  const attempts = rows(run, 'native-auto-writes.ndjson');assert.ok(attempts.some(row => (row.written > 0 && row.written < row.requested) || (row.written < 0 && [constants.errno.EAGAIN, constants.errno.EWOULDBLOCK].includes(row.errno))), 'automatic write must actually return short/EAGAIN; setup fill does not count');
  publish(run, 'native-child.json', { id: ++run.command, resume: true });const result = JSON.parse(await connection.closed);assert.equal(result.accepted, true);assert.equal(result.input_epoch, 1);
  const paste = Buffer.from('\x1b[200~' + text + '\x1b[201~'), expected = Buffer.concat([Buffer.alloc(fill.count, 102), paste]);await waitFor('V1 filler plus entire paste arrives byte exactly', () => input(run).length === expected.length);assert.deepEqual(input(run), expected);
  assert.equal(rows(run, 'native-auto-writes.ndjson').reduce((sum, row) => sum + Math.max(0, row.written), 0), paste.length);assert.ok(rows(run, 'native-auto-polls.ndjson').some(row => row.ready > 0 && row.master_out && row.child_resumed));assert.equal(run.error(), '');
  const observed = rows(run, 'native-auto-writes.ndjson');
  console.log('transaction-summary', JSON.stringify({ case: 'natural-PTY-backpressure', filler_bytes: fill.count, actual_auto_write_calls: observed.length,
    actual_short_writes: observed.filter(row => row.written > 0 && row.written < row.requested).length, actual_EAGAIN: observed.filter(row => row.written < 0 && [constants.errno.EAGAIN, constants.errno.EWOULDBLOCK].includes(row.errno)).length,
    actual_POLLOUT_waits: rows(run, 'native-auto-polls.ndjson').length, bytes_delivered: paste.length }));
});
