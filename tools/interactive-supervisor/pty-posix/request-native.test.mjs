import test from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { statSync, readFileSync, existsSync, readdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { options, build, publish, json, input, clock, waitFor, receipt, seven, output, lock, exit } from './native-harness.mjs';
import { remoteLive, remoteState, request, session, wire } from './remote-harness.mjs';
let binary;
test('build native approval and remote input recorder', options, () => { binary = build('remote-probe.c'); });
async function fixture(t, kind = 'clock', settings = {}) {
  const run = await remoteLive(t, binary, kind, settings);await seven(run);remoteState(run);
  await waitFor('remote fixture valid PC lease', () => json(run)?.pc_input_blocked);return run;
}
function evidence(run, id, policyFields = {}, requestFields = {}, proofFields = {}) {
  const boundary = request(run, id), window = `W-${id}`;
  const policy = { id: window, profile: 'command-confirm', screen_hash: 'a'.repeat(64), session_hash: session, generation: 1,
    pid: boundary.pid, input_epoch: boundary.expect_input_epoch, last_output_at: boundary.expect_output_at, outputBytes: boundary.expect_output_bytes,
    expires_at: run.wall + 10000, selected: 1, count: 2, step_up: true, choices: [{ id: 'once', index: 1, allow: true }, { id: 'deny', index: 2, allow: false }], ...policyFields };
  const proof = { window_id: window, decision_id: `V-${id}`, phone_decision: true, choice: 'once', screen_hash: policy.screen_hash,
    session_hash: session, step_up_done: true, ...proofFields };
  const approval = { ...boundary, type: 'remote-approval', window_id: window, decision_id: proof.decision_id, profile: policy.profile,
    screen_hash: policy.screen_hash, session_hash: session, generation: 1, choice: 'once', window_expires_at: policy.expires_at, ...requestFields };
  return { policy, proof, approval };
}
async function approve(run, id, p = {}, r = {}, v = {}) {
  const epoch = json(run).input_epoch, objects = evidence(run, id, p, r, v);publish(run, 'approval-state.json', objects.policy);publish(run, 'phone-decision.json', objects.proof);
  publish(run, 'approve-request.json', objects.approval);const result = await receipt(run, 'approve', id);
  if (result.accepted) { clock(run);await waitFor('fresh approval status epoch', () => json(run)?.input_epoch === epoch + 1); }
  return result;
}
async function refused(run, id, p = {}, r = {}, v = {}) {
  const before = input(run);assert.equal((await approve(run, id, p, r, v)).accepted, false, id);assert.deepEqual(input(run), before, id);
}
function choices(count) {
  return [{ id: 'once', index: 1, allow: true }, ...(count === 3 ? [{ id: 'session', index: 2, allow: true }] : []), { id: 'deny', index: count, allow: false }];
}
async function ipc(run, id, fields = {}, chunks = false) {
  const value = { ...request(run, id), type: 'remote-input', session_hash: session, normal_input: true, text: '한글\t줄\n둘', submit: false, ...fields };
  const line = JSON.stringify(value) + '\n';const connection = await wire(run, chunks ? [line.slice(0, 11), line.slice(11)] : [line]);
  const response = await connection.closed;return response ? JSON.parse(response) : null;
}
test('T076 native command confirmation writes y once for either selected item without Enter', options, async t => {
  for (const selected of [1, 2]) {
    const run = await fixture(t), before = input(run), state = json(run);
    const full = selected === 2 ? { profile: 'command-confirm', selected, count: 2, step_up: true, step_up_grace: false, phone_decision: true, step_up_done: true,
      generation: 1, pid: state.pid, expect_input_epoch: state.input_epoch, expect_output_at: state.last_output_at, expect_output_bytes: statSync(join(run.dir, 'output.ansi')).size,
      window_expires_at: run.wall + 10000, classification: 'command', length: 10, sha256: 'a'.repeat(64), reason: 'phone' } : {};
    const audit = selected === 2 ? { step_up_grace: false, identity: 'c'.repeat(64), view_hash: 'd'.repeat(64), summary_complete: true, category: 'command', done: false } : {};
    assert.equal((await approve(run, 'once', { selected, ...audit }, full, full)).reason, 'remote-approved');
    await waitFor('single approval y', () => input(run).length === before.length + 1);assert.deepEqual(input(run).subarray(before.length), Buffer.from('y'));
    clock(run);await waitFor('approval epoch8', () => json(run)?.input_epoch === 8);assert.equal(json(run).input_kinds.remote, 1);
    assert.equal(json(run).last_enter_at, state.last_enter_at);assert.equal(json(run).disarm_kind, state.disarm_kind);
  }
});
test('T096 native IPC pastes exact Korean TAB LF text with wrappers and no automatic Enter', options, async t => {
  const run = await fixture(t), before = input(run);const response = await ipc(run, 'paste', {}, true);
  assert.equal(response.accepted, true);assert.equal(response.reason, 'remote-written');assert.equal(response.input_epoch, 8);assert.equal(response.paste_id, 'paste');
  const expected = Buffer.from('\x1b[200~한글\t줄\n둘\x1b[201~');await waitFor('exact remote paste bytes', () => input(run).length === before.length + expected.length);
  assert.deepEqual(input(run).subarray(before.length), expected);
  clock(run);await waitFor('fresh epoch for maximum framed line', () => json(run)?.input_epoch === 8);
  const value = JSON.stringify({ ...request(run, 'full-line'), type: 'remote-input', session_hash: session, normal_input: true, text: 'K', submit: false });
  const line = Buffer.from(value + ' '.repeat(65536 - Buffer.byteLength(value)) + '\n'), full = await wire(run, [line.subarray(0, 32768), line.subarray(32768)]);
  const reply = await full.closed;assert.equal(reply.split('\n').length, 2);assert.equal(JSON.parse(reply).accepted, true);
  const suffix = Buffer.from('\x1b[200~K\x1b[201~');await waitFor('maximum line exact paste', () => input(run).length === before.length + expected.length + suffix.length);
  assert.deepEqual(input(run).subarray(before.length + expected.length), suffix);
});
test('T077 native numbered once navigates exactly from every selected item in menus of two three and four', options, async t => {
  const run = await fixture(t);let expected = input(run);
  for (const count of [2, 3, 4]) for (let selected = 1; selected <= count; selected++) {
    const profile = 'numbered-confirm';
    // This fixture's configured profile is replaced only in its launch at startup.
    const numberedRun = await fixture(t, 'clock', { remoteFields: { approval_profile: profile } });
    const before = input(numberedRun);assert.equal((await approve(numberedRun, `${count}-${selected}`, { profile, count, selected, choices: choices(count) })).accepted, true);
    const bytes = Buffer.from('\x1b[A'.repeat(selected - 1) + '\r');
    await waitFor('numbered exact once bytes', () => input(numberedRun).length === before.length + bytes.length);assert.deepEqual(input(numberedRun).subarray(before.length), bytes);
  }
  assert.deepEqual(input(run), expected);
});
test('T078 native numbered session moves only to the second item then writes CR', options, async t => {
  for (const selected of [1, 2, 3]) {
    const run = await fixture(t, 'clock', { remoteFields: { approval_profile: 'numbered-confirm' } }), before = input(run);
    assert.equal((await approve(run, 'session', { profile: 'numbered-confirm', count: 3, selected, choices: choices(3) }, { choice: 'session' }, { choice: 'session' })).accepted, true);
    const bytes = Buffer.from((selected === 1 ? '\x1b[B' : selected === 3 ? '\x1b[A' : '') + '\r');
    await waitFor('numbered exact session bytes', () => input(run).length === before.length + bytes.length);assert.deepEqual(input(run).subarray(before.length), bytes);
  }
});
test('T079 native phone deny writes ESC without UV for command and numbered profiles', options, async t => {
  for (const [profile, count] of [['command-confirm', 2], ['numbered-confirm', 2], ['numbered-confirm', 3], ['numbered-confirm', 4]]) for (let selected = 1; selected <= count; selected++) {
    const run = await fixture(t, 'clock', { remoteFields: { approval_profile: profile } }), before = input(run);
    assert.equal((await approve(run, 'deny', { profile, count, selected, choices: choices(count) }, { choice: 'deny' }, { choice: 'deny', step_up_done: false })).reason, 'remote-denied');
    await waitFor('approval deny exact ESC', () => input(run).length === before.length + 1);assert.deepEqual(input(run).subarray(before.length), Buffer.from([27]));
  }
});
test('T080/T081 native approval requires verified matching configuration and valid menu geometry', options, async t => {
  for (const settings of [{ remote: false }, { remoteFields: { approval_verified: false } }, { remoteFields: { approval_profile: 'numbered-confirm' } }]) {
    const run = settings.remote === false ? await remoteLive(t, binary, 'clock', settings) : await fixture(t, 'clock', settings);await refused(run, 'config');
  }
  const missing = await remoteLive(t, binary, 'clock', { remoteFields: { approval_verified: undefined }, startupFailure: true });assert.equal(input(missing).length, 0);
  const run = await fixture(t);
  for (const [id, p, r] of [['policy-profile', { profile: 'numbered-confirm' }, { profile: 'command-confirm' }], ['command3', { count: 3 }],
    ['numbered1', { profile: 'numbered-confirm', count: 1 }], ['numbered5', { profile: 'numbered-confirm', count: 5 }], ['selected0', { selected: 0 }], ['selected3', { selected: 3 }], ['profile', { profile: 'other' }]])
    await refused(run, id, p, r);
  const numbered = await fixture(t, 'clock', { remoteFields: { approval_profile: 'numbered-confirm' } });
  for (const count of [1, 5]) await refused(numbered, `numbered-${count}`, { profile: 'numbered-confirm', count, choices: choices(count) });
});
test('T082 native approval rejects inconsistent choice meaning duplicate ids and arbitrary choices', options, async t => {
  const run = await fixture(t);
  for (const [i, altered] of [[{ id: 'deny', index: 2, allow: false }], [{ id: 'once', index: 2, allow: true }, { id: 'deny', index: 2, allow: false }],
    [{ id: 'once', index: 1, allow: false }, { id: 'deny', index: 2, allow: false }], [...choices(2), { id: 'session', index: 2, allow: true }],
    [{ id: 'once', index: 1, allow: true }, { id: 'deny', index: 1, allow: false }], [...choices(2), { id: 'once', index: 1, allow: true }]].entries())
    await refused(run, `choices${i}`, { choices: altered });
  await refused(run, 'arbitrary', {}, { choice: 'anything' }, { choice: 'anything' });
  for (const count of [2, 4]) {
    const numbered = await fixture(t, 'clock', { remoteFields: { approval_profile: 'numbered-confirm' } });
    await refused(numbered, `session-${count}`, { profile: 'numbered-confirm', count, choices: [...choices(count), { id: 'session', index: 2, allow: true }] }, { choice: 'session' }, { choice: 'session' });
  }
});
test('T083 native allow requires phone proof and an active matching online pass and manager', options, async t => {
  const run = await fixture(t);await refused(run, 'not-phone', {}, {}, { phone_decision: false });await refused(run, 'missing-phone', {}, {}, { phone_decision: undefined });
  for (const [id, fields] of [['invalid', { valid: false }], ['expired', { expires: run.wall }], ['offline', { online: false }], ['online-expired', { online_until: run.wall }], ['hash', { hash: 'c'.repeat(64) }]]) {
    remoteState(run, fields);await refused(run, id);
  }
  remoteState(run);publish(run, 'native-owner-dead', '1', true);await refused(run, 'manager');
});
test('T084/T085 native UV and policy expiry apply to allow while phone deny permits expired policy', options, async t => {
  const run = await fixture(t);
  for (const expires_at of [run.wall, run.wall - 1]) await refused(run, `expired${expires_at}`, { expires_at });
  for (const step_up_done of [false, undefined]) await refused(run, `uv${step_up_done}`, {}, {}, { step_up_done });
  const before = input(run);assert.equal((await approve(run, 'no-uv-policy', { step_up: false }, {}, { step_up_done: undefined })).accepted, true);
  await waitFor('allow without UV when not required', () => input(run).length === before.length + 1);
  assert.equal((await approve(run, 'expired-deny', { expires_at: run.wall - 1 }, { choice: 'deny' }, { choice: 'deny', step_up_done: false })).accepted, true);
  await waitFor('expired phone deny exact ESC', () => input(run).length === before.length + 2);assert.equal(input(run).subarray(before.length).toString(), 'y\x1b');
});
test('T086/T087/T088 native automatic deny accepts only actual timeout or revoked pass including manager loss', options, async t => {
  const run = await fixture(t), auto = { phone_decision: false, choice: 'deny', step_up_done: false };
  await refused(run, 'not-timeout', {}, { choice: 'deny', reason: 'timeout' }, auto);
  for (const reason of ['offline', 'unknown']) await refused(run, reason, {}, { choice: 'deny', reason }, auto);
  await refused(run, 'automatic-allow', {}, { reason: 'timeout' }, { phone_decision: false });
  assert.equal((await approve(run, 'timeout', { expires_at: run.wall }, { choice: 'deny', reason: 'timeout' }, auto)).accepted, true);
  for (const [id, fields, ok] of [['offline-only', { online: false }, false], ['invalid', { valid: false }, true], ['changed-hash', { hash: 'c'.repeat(64) }, true]]) {
    remoteState(run, fields);const before = input(run), result = await approve(run, id, {}, { choice: 'deny', reason: 'revoked' }, auto);
    assert.equal(result.accepted, ok, id);if (ok) await waitFor('revoked deny ESC', () => input(run).length === before.length + 1);else assert.deepEqual(input(run), before);
  }
  remoteState(run);publish(run, 'native-owner-dead', '1', true);assert.equal((await approve(run, 'dead', {}, { choice: 'deny', reason: 'revoked' }, auto)).accepted, true);
});
test('T089 native approval rejects altered identity arbitrary keys and previously successful windows', options, async t => {
  const run = await fixture(t);
  for (const [id, fields] of [['nonce', { nonce: 'other' }], ['pid', { pid: 1 }], ['type', { type: 'other' }], ['key', { key: 'y' }], ['keys', { keys: [] }]]) await refused(run, id, {}, fields);
  assert.equal((await approve(run, 'original')).accepted, true);await waitFor('first window key', () => input(run).at(-1) === 121);
  const before = input(run);await refused(run, 'replayed-window', { id: 'W-original' }, { window_id: 'W-original' }, { window_id: 'W-original' });
  const replay = evidence(run, 'original');publish(run, 'approval-state.json', replay.policy);publish(run, 'phone-decision.json', replay.proof);publish(run, 'approve-request.json', replay.approval);
  await delay(150);assert.deepEqual(input(run), before);assert.equal(json(run, 'approve-receipt.json').id, 'replayed-window');
});
test('T090/T091/T092 native approval matches all three evidence identities hashes generation and pid', options, async t => {
  const run = await fixture(t);
  for (const [id, p, r, v] of [['policy-id', { id: 'other' }], ['proof-window', {}, {}, { window_id: 'other' }], ['proof-decision', {}, { decision_id: 'other' }], ['proof-choice', {}, {}, { choice: 'deny' }],
    ['p-screen', { screen_hash: 'c'.repeat(64) }, { screen_hash: 'a'.repeat(64) }, { screen_hash: 'a'.repeat(64) }], ['v-screen', {}, {}, { screen_hash: 'c'.repeat(64) }], ['r-screen', {}, { screen_hash: 'c'.repeat(64) }],
    ['p-session', { session_hash: 'c'.repeat(64) }], ['v-session', {}, {}, { session_hash: 'c'.repeat(64) }], ['r-session', {}, { session_hash: 'c'.repeat(64) }],
    ['bad-hash', {}, { screen_hash: 'BAD' }], ['generation', { generation: 2 }], ['policy-pid', { pid: 1 }]]) await refused(run, id, p, r, v);
});
test('T093/T094 native approval enforces current input output expiry away lock pending and exit', options, async t => {
  const run = await fixture(t), state = json(run), size = statSync(join(run.dir, 'output.ansi')).size;
  for (const [id, p, r] of [['epoch', { input_epoch: 6 }, { expect_input_epoch: 6 }], ['output-at', { last_output_at: state.last_output_at + 1 }, { expect_output_at: state.last_output_at + 1 }],
    ['bytes', { outputBytes: size + 1 }, { expect_output_bytes: size + 1 }], ['zero', { outputBytes: 0 }, { expect_output_bytes: 0 }], ['window-expiry', {}, { window_expires_at: run.wall + 9999 }],
    ['expired', {}, { expires_at: run.wall - 1 }], ['distant', {}, { expires_at: run.wall + 1501 }]]) await refused(run, id, p, r);
  for (const [name, p, r, bad] of [['epoch', 'input_epoch', 'expect_input_epoch', 6], ['output', 'last_output_at', 'expect_output_at', state.last_output_at + 1], ['bytes', 'outputBytes', 'expect_output_bytes', size + 1]]) {
    await refused(run, `policy-${name}`, { [p]: bad });await refused(run, `request-${name}`, {}, { [r]: bad });
  }
  publish(run, 'away.json', { on: false });await refused(run, 'away');
  const locked = await fixture(t);await lock(locked);await refused(locked, 'locked');
  const pending = await fixture(t);pending.child.stdin.write('\x1b[');clock(pending);await waitFor('approval pending', () => json(pending)?.protocol_pending);await refused(pending, 'pending');
  const exiting = await remoteLive(t, binary);await exit(exiting);remoteState(exiting);await refused(exiting, 'exit');
});
test('T095 native approval reports uncertain writes and never retries lost receipts or successful windows', options, async t => {
  for (const kind of ['approval-zero', 'approval-error', 'approval-partial', 'approval-receipt-fail']) {
    const run = await fixture(t, kind, { remoteFields: { approval_profile: 'numbered-confirm' } }), before = input(run);
    const objects = evidence(run, kind, { profile: 'numbered-confirm', selected: 2 });publish(run, 'approval-state.json', objects.policy);publish(run, 'phone-decision.json', objects.proof);publish(run, 'approve-request.json', objects.approval);
    await waitFor('approval uncertainty stops control', () => run.error().includes('PT_CONTROL_FAULT'));
    if (kind !== 'approval-receipt-fail') assert.equal((await receipt(run, 'approve', kind)).reason, 'write-uncertain');
    const amount = kind === 'approval-partial' ? 1 : kind === 'approval-receipt-fail' ? 4 : 0;
    if (amount) await waitFor('only approval written prefix', () => input(run).length === before.length + amount);
    assert.equal(input(run).length, before.length + amount);publish(run, 'approve-request.json', { ...objects.approval, id: 'retry' });clock(run);await delay(150);assert.equal(input(run).length, before.length + amount);
  }
  const lost = await fixture(t), objects = evidence(lost, 'unread'), before = input(lost);
  publish(lost, 'approval-state.json', objects.policy);publish(lost, 'phone-decision.json', objects.proof);publish(lost, 'approve-request.json', objects.approval);
  // Simulate the sender timing out without consuming the first receipt.
  await waitFor('approval written while receipt unread', () => input(lost).length === before.length + 1);clock(lost);
  await waitFor('unread approval epoch', () => json(lost)?.input_epoch === 8);
  await refused(lost, 'after-timeout', { id: 'W-unread' }, { window_id: 'W-unread' }, { window_id: 'W-unread' });
  assert.equal(input(lost).subarray(before.length).toString(), 'y');
});
test('T094 native approval remains valid without PC block when all approval evidence matches', options, async t => {
  const run = await remoteLive(t, binary, 'no-pc-block');await seven(run);remoteState(run);const before = input(run);
  assert.equal((await approve(run, 'unblocked')).accepted, true);await waitFor('unblocked approval y', () => input(run).length === before.length + 1);
  assert.equal(input(run).subarray(before.length).toString(), 'y');assert.equal(json(run).pc_input_blocked, false);
});
async function ipcRefused(run, id, fields = {}) {
  const before = input(run), response = await ipc(run, id, fields);assert.equal(response?.accepted, false, id);assert.deepEqual(input(run), before, id);return response;
}
test('T097/T098 native paste requires matching identity PC ownership away valid online pass and manager', options, async t => {
  const run = await fixture(t);
  for (const [id, fields] of [['nonce', { nonce: 'other' }], ['pid', { pid: 1 }], ['session', { session_hash: 'c'.repeat(64) }], ['id-type', { id: 3 }]]) await ipcRefused(run, id, fields);
  for (const [id, state] of [['invalid', { valid: false }], ['expired', { expires: run.wall }], ['offline', { online: false }], ['online-expired', { online_until: run.wall }]]) { remoteState(run, state);await ipcRefused(run, id); }
  remoteState(run);publish(run, 'away.json', { on: false });await ipcRefused(run, 'away');
  publish(run, 'away.json', { on: true });publish(run, 'remote.json', '{', true);await ipcRefused(run, 'damaged');
  remoteState(run);assert.equal((await ipc(run, 'valid-after-refusals')).accepted, true);
  const noBlock = await remoteLive(t, binary, 'no-pc-block');await seven(noBlock);remoteState(noBlock);await ipcRefused(noBlock, 'unblocked');
  clock(run);await waitFor('valid paste epoch before owner loss', () => json(run)?.input_epoch === 8);const before = input(run);
  publish(run, 'native-owner-dead', '1', true);clock(run);await waitFor('dead owner closes remote listener', () => !existsSync(run.socket));
  await assert.rejects(ipc(run, 'dead-owner'));assert.deepEqual(input(run), before);
});
test('T099 native paste refuses missing normal-input flags arbitrary keys lock pending and exit', options, async t => {
  const run = await fixture(t);
  for (const [id, fields] of [['false', { normal_input: false }], ['missing', { normal_input: undefined }], ['string', { normal_input: 'true' }], ['key', { key: 'x' }], ['keys', { keys: [] }]]) await ipcRefused(run, id, fields);
  assert.equal((await ipc(run, 'valid')).accepted, true);
  const locked = await fixture(t);await lock(locked);await ipcRefused(locked, 'locked');
  const pending = await fixture(t);pending.child.stdin.write('\x1b[');clock(pending);await waitFor('IPC pending', () => json(pending)?.protocol_pending);await ipcRefused(pending, 'pending');
  const exiting = await remoteLive(t, binary);await exit(exiting);remoteState(exiting);await ipcRefused(exiting, 'exit');
});
test('T100 native paste enforces current boundaries and inclusive request expiry', options, async t => {
  const run = await fixture(t), state = json(run), size = statSync(join(run.dir, 'output.ansi')).size;
  for (const [i, fields] of [{ expect_input_epoch: 6 }, { expect_output_at: state.last_output_at + 1 }, { expect_output_bytes: 0 }, { expect_output_bytes: size + 1 },
    { expires_at: run.wall - 1 }, { expires_at: run.wall + 1501 }].entries()) await ipcRefused(run, `boundary${i}`, fields);
  for (const offset of [0, 1500]) { assert.equal((await ipc(run, `edge${offset}`, { expires_at: run.wall + offset })).accepted, true);clock(run);await waitFor('paste epoch status', () => json(run)?.input_epoch === (offset ? 9 : 8)); }
});
test('T101/T102/T103 native paste rejects controls invalid UTF8 oversized text and non-false submit', options, async t => {
  const run = await fixture(t);
  assert.equal(await ipc(run, 'control0', { text: '\0' }), null); // NUL is rejected by the JSON parser before a typed ID exists.
  for (const code of [...Array.from({ length: 8 }, (_, i) => i + 1), ...Array.from({ length: 21 }, (_, i) => i + 11), 127]) await ipcRefused(run, `control${code}`, { text: String.fromCharCode(code) });
  for (const [id, fields] of [['too-long', { text: 'x'.repeat(16385) }], ['true', { submit: true }], ['missing', { submit: undefined }], ['string', { submit: 'false' }], ['number-text', { text: 3 }], ['type', { type: 'arbitrary' }]]) await ipcRefused(run, id, fields);
  for (const bytes of [Buffer.from([123, 34, 116, 101, 120, 116, 34, 58, 34, 255, 34, 125, 10]), Buffer.from('{"text":"\\ud800"}\n')]) {
    const connection = await wire(run, [bytes]);assert.equal(await connection.closed, '');
  }
  for (const text of ['\t\n', 'x'.repeat(16384), '']) {
    const before = input(run), response = await ipc(run, `size-${text.length}`, { text });
    assert.equal(response.accepted, true, JSON.stringify({ length: text.length, write: json(run, 'native-large-write.json'), response, error: run.error() }));
    const expected = Buffer.from('\x1b[200~' + text + '\x1b[201~');await waitFor('boundary-length paste bytes', () => input(run).length === before.length + expected.length);assert.deepEqual(input(run).subarray(before.length), expected);
    clock(run);await waitFor('large paste status epoch', () => json(run)?.input_epoch === response.input_epoch);
  }
});
async function submit(run, id, paste_id, fields = {}) {
  return ipc(run, id, { type: 'remote-submit', text: undefined, submit: undefined, paste_id, ...fields });
}
test('T104/T105/T106 native submit requires the current paste token and consumes it once with one CR', options, async t => {
  const run = await fixture(t);assert.equal((await submit(run, 'without-token', 'none')).accepted, false);
  const paste = await ipc(run, 'paste');assert.equal(paste.accepted, true);clock(run);await waitFor('paste epoch recorded', () => json(run)?.input_epoch === 8);
  for (const [id, token, fields] of [['wrong-token', 'other', {}], ['text-present', 'paste', { text: '' }], ['submit-present', 'paste', { submit: false }], ['wrong-epoch', 'paste', { expect_input_epoch: 7 }]]) {
    const before = input(run), result = await submit(run, id, token, fields);assert.equal(result.accepted, false);assert.equal(result.paste_id, 'paste');assert.deepEqual(input(run), before);
  }
  const before = input(run), accepted = await submit(run, 'submit', 'paste');assert.equal(accepted.accepted, true);assert.equal(accepted.input_epoch, 9);assert.equal(accepted.paste_id, null);
  await waitFor('single submit CR', () => input(run).length === before.length + 1);assert.deepEqual(input(run).subarray(before.length), Buffer.from([13]));
  clock(run);await waitFor('submit metadata', () => json(run)?.input_epoch === 9);assert.equal(json(run).input_kinds.remote, 2);assert.equal(json(run).last_enter_at, json(run).last_key_at);
  assert.equal((await submit(run, 'replay', 'paste')).accepted, false);assert.equal(input(run).length, before.length + 1);
  assert.equal((await ipc(run, 'next-paste')).accepted, true);clock(run);await waitFor('second paste epoch', () => json(run)?.input_epoch === 10);
  assert.equal((await approve(run, 'epoch-change')).accepted, true);assert.equal(json(run).input_epoch, 11);
  const current = input(run), changed = await submit(run, 'new-epoch', 'next-paste');assert.equal(changed.accepted, false);assert.equal(changed.paste_id, 'next-paste');assert.deepEqual(input(run), current);
});
test('T107 native a newer paste replaces the old token and only its fresh submit succeeds', options, async t => {
  const run = await fixture(t);assert.equal((await ipc(run, 'A')).accepted, true);clock(run);await waitFor('paste A', () => json(run)?.input_epoch === 8);
  assert.equal((await ipc(run, 'B')).accepted, true);clock(run);await waitFor('paste B', () => json(run)?.input_epoch === 9);
  assert.equal((await submit(run, 'submit-A', 'A')).accepted, false);assert.equal((await submit(run, 'submit-B', 'B')).accepted, true);
});
test('T108 native partial paste and failed submit report refusal with exact prefix and no reusable token', options, async t => {
  for (const kind of ['wire-partial', 'submit-error']) {
    const run = await fixture(t, kind), before = input(run);let result;
    if (kind === 'wire-partial') result = await ipc(run, kind);
    else { const paste = await ipc(run, 'P');assert.equal(paste.accepted, true);clock(run);await waitFor('submit fault paste ready', () => json(run)?.input_epoch === 8);result = await submit(run, kind, 'P'); }
    assert.equal(result?.accepted, false);assert.equal(result.paste_id, null);await waitFor('wire fault control stop', () => run.error().includes('PT_CONTROL_FAULT'));
    if (kind === 'wire-partial') { assert.equal(result.input_epoch, 8);await waitFor('only paste prefix five', () => input(run).length === before.length + 5);assert.deepEqual(input(run).subarray(before.length), Buffer.from('\x1b[200')); }
    else assert.equal(result.input_epoch, 8);
    assert.equal(existsSync(run.socket), false);
  }
});
test('T154 native remote zero-byte EINTR and EAGAIN are revalidated and written only once', options, async t => {
  for (const kind of ['wire-eintr', 'wire-eagain']) {
    const run = await fixture(t, kind), before = input(run);assert.equal((await ipc(run, kind)).accepted, true);
    const expected = Buffer.from('\x1b[200~한글\t줄\n둘\x1b[201~');await waitFor('retry exact paste once', () => input(run).length === before.length + expected.length);assert.deepEqual(input(run).subarray(before.length), expected);
  }
});
