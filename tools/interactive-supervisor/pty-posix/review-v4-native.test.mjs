import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { constants } from 'node:os';
import { options, build, publish, json, input, receipt, waitFor } from './native-harness.mjs';
import { remoteLive, request, session, wire } from './remote-harness.mjs';
let binary, driver, cli;
test('build V4 actual outer TTY driver signal observer and paused raw child', options, () => { binary = build('review-signal-probe.c');driver = build('review-outer-driver.c');cli = build('review-paused-cli.c'); });
function rows(run, name) { try { return readFileSync(join(run.dir, name), 'utf8').trim().split('\n').map(line => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean); } catch { return []; } }
async function automatic(run, type) {
  const q = request(run, 'A');
  if (type === 'paste') { const text = 'x'.repeat(16384), connection = await wire(run, [JSON.stringify({ ...q, type: 'remote-input', session_hash: session, normal_input: true, text, submit: false }) + '\n']);return JSON.parse(await connection.closed); }
  const expires = Date.now() + 10000, policy = { id: 'W', profile: 'numbered-confirm', screen_hash: 'a'.repeat(64), session_hash: session, generation: 1, pid: q.pid,
    input_epoch: 0, last_output_at: q.expect_output_at, outputBytes: q.expect_output_bytes, expires_at: expires, selected: 4, count: 4, step_up: false,
    choices: [{ id: 'once', index: 1, allow: true }, { id: 'deny', index: 4, allow: false }] };
  publish(run, 'approval-state.json', policy);publish(run, 'phone-decision.json', { window_id: 'W', decision_id: 'V', phone_decision: true, choice: 'once', screen_hash: policy.screen_hash, session_hash: session });
  publish(run, 'approve-request.json', { ...q, type: 'remote-approval', window_id: 'W', decision_id: 'V', profile: policy.profile, screen_hash: policy.screen_hash, session_hash: session, generation: 1, choice: 'once', window_expires_at: expires });return receipt(run, 'approve', 'A');
}
for (const type of ['paste', 'approval']) for (const phase of ['prefix', 'wait']) for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT', 'SIGWINCH', 'SIGTSTP']) {
  test(`V4 ${type} ${phase} parent ${signal} stops every suffix syscall forwards once and restores the actual outer TTY`, options, async t => {
    const now = Date.now(), run = await remoteLive(t, driver, `${type}-${phase}-${signal}`, { prefixArgs: [binary], realClock: true,
      launch: { executable: cli, args: [] }, remoteFields: { approval_profile: type === 'approval' ? 'numbered-confirm' : 'command-confirm' },
      state: { valid: true, online: true, hash: session, expires: now + 20000, online_until: now + 10000 } });
    await waitFor('V4 actual initial ownership', () => json(run)?.pc_input_blocked);const childPid = json(run).pid, active = automatic(run, type);
    if (phase === 'prefix') await waitFor('V4 positive prefix committed before parent signal', () => json(run, 'native-prefix.json')?.prefix);
    else await waitFor('V4 stable actual POLLOUT wait before parent signal', () => json(run, 'native-poll-wait.json')?.waiting && rows(run, 'native-auto-polls.ndjson').some(row => row.ready === 0));
    const parent = Number(readFileSync(join(run.dir, 'native-relay-parent.pid'), 'utf8'));assert.ok(parent > 1);
    if (signal === 'SIGWINCH') { publish(run, 'native-outer-size.json', { id: 1, rows: 41, cols: 121 });await waitFor('V4 real resize queued parent WINCH once', () => json(run, 'native-outer-size-ack.json')?.id === 1); }
    else process.kill(parent, signal);
    if (phase === 'prefix') publish(run, 'native-prefix-release.json', { release: true });
    assert.equal((await active).accepted, false);
    if (phase === 'wait') assert.ok(rows(run, 'native-auto-polls.ndjson').some(row => row.signal_ready || row.ready < 0 && row.errno === constants.errno.EINTR), 'parent signal must actually interrupt the active POLLOUT poll');
    const writes = rows(run, 'native-auto-writes.ndjson');assert.ok(writes.length > 0);assert.equal(writes.filter(row => row.after_signal).length, 0);
    const n = writes.reduce((sum, row) => sum + Math.max(0, row.written), 0), plan = type === 'paste' ? Buffer.from('\x1b[200~' + 'x'.repeat(16384) + '\x1b[201~') : Buffer.from('\x1b[A'.repeat(3) + '\r');
    assert.ok(n < plan.length);if (phase === 'prefix') assert.equal(n, 1);
    const fill = json(run, 'native-prefill.json').count, expected = Buffer.concat([Buffer.alloc(fill, 102), plan.subarray(0, n)]);
    if (signal === 'SIGWINCH' || signal === 'SIGTSTP') {
      const key = signal === 'SIGWINCH' ? 'WINCH' : 'CONT';await waitFor('V4 child received one forwarded resize/resume', () => json(run, 'native-child-signals.json')?.[key] === 1);
      await waitFor('V4 exact confirmed bytes after resize/resume', () => input(run).length === expected.length);
      if (signal === 'SIGTSTP') { await waitFor('V4 real stopped and raw-resumed parent', () => { const state = json(run, 'native-outer-state.json');return state?.stops === 1 && state.continue_sent === 1 && state.resumed; });assert.equal(json(run, 'native-outer-state.json').stop_restored, true);assert.equal(json(run, 'native-stop-restore.json').restored, true); }
      publish(run, 'native-child.json', { id: ++run.command, exit: true });assert.equal((await run.closed).code, 23);
    } else { assert.equal((await run.closed).code, 128 + constants.signals[signal]);assert.equal((run.output().match(/CHILD_SIGNAL_TAIL/g) ?? []).length, 1); }
    assert.deepEqual(input(run), expected);assert.equal(rows(run, 'native-auto-writes.ndjson').length, writes.length);assert.equal(rows(run, 'native-auto-writes.ndjson').filter(row => row.after_signal).length, 0);
    const groups = rows(run, 'native-group-signals.ndjson'), wanted = signal === 'SIGTSTP' ? [constants.signals.SIGSTOP, constants.signals.SIGCONT] : signal === 'SIGWINCH' ? [] : [constants.signals[signal]];
    assert.deepEqual(groups.map(row => row.signal), wanted);assert.ok(groups.every(row => row.target === -childPid && row.result === 0));
    const child = json(run, 'native-child-signals.json');for (const key of ['TERM', 'HUP', 'INT', 'WINCH', 'CONT']) assert.equal(child[key], key === (signal === 'SIGTSTP' ? 'CONT' : signal.slice(3)) ? 1 : 0);
    assert.equal(json(run, 'native-final-restore.json').restored, true);const outer = json(run, 'native-outer-state.json');assert.equal(outer.raw_seen, true);assert.equal(outer.ended, true);assert.equal(outer.final_restored, true);
    assert.equal(outer.code, ['SIGTERM', 'SIGHUP', 'SIGINT'].includes(signal) ? 128 + constants.signals[signal] : 23);
    assert.equal(json(run).alive, true);assert.equal(Object.hasOwn(json(run), 'exit_code'), false);assert.equal((run.output().match(/PT_CONTROL_FAULT/g) ?? []).length, 1);
  });
}
