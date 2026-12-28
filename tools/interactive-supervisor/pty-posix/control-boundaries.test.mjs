import { testRoot } from './test-root.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { fixtures, control, policy, proof, approve, metadata } from './schema-fixtures.mjs';

const supported = process.platform !== 'win32';
const source = fileURLToPath(new URL('.', import.meta.url));
let exe;
function run(rows) {
  const result = spawnSync(exe, ['--batch'], { input: rows.map(row => JSON.stringify({ control, policy, proof, ...row.job }) + '\n').join(''), encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trimEnd().split('\n');assert.equal(lines.length, rows.length);
  for (const [i, row] of rows.entries()) {
    const [accepted, delayed, bytes = ''] = lines[i].split(' ');
    assert.equal(accepted, row.ok ? '1' : '0', row.label);
    assert.equal(bytes, row.ok ? Buffer.from(row.bytes).toString('hex') : '', row.label);
    assert.equal(delayed, row.delayed ? '1' : '0', row.label);
  }
}
test('build pure validation C batch driver', { skip: !supported && 'POSIX C unit은 WSL에서 실행', timeout: 10000 }, () => {
  mkdirSync(testRoot, { recursive: true, mode: 0o700 });
  const dir = mkdtempSync(`${testRoot}/boundaries-`);
  exe = join(dir, 'control.test');
  const sanitize = process.env.SUP_PTY_SANITIZE === '1' ? ['-fsanitize=address,undefined', '-g'] : [];
  const result = spawnSync('cc', ['-std=c11', '-Wall', '-Wextra', '-Werror', ...sanitize, '-I', source, join(source, 'json.c'), join(source, 'control.c'), join(source, 'control.test.c'), '-o', exe], { encoding: 'utf8', env: { ...process.env, TMPDIR: dir } });
  assert.equal(result.status, 0, result.stderr);
});
function suite(name, schema, state, bytes, delayed = false) {
  test(name, { skip: !supported && 'POSIX pure validation은 WSL에서 실행', timeout: 10000 }, () => {
    const request = structuredClone(fixtures[schema][1]);
    const job = { schema, request, state, ...(schema === 8 ? { confirm: structuredClone(request) } : {}) };
    const rows = [{ job, ok: true, bytes, delayed, label: 'valid' }];
    const bad = (label, change) => { const changed = structuredClone(job);change(changed);rows.push({ job: changed, ok: false, label }); };
    for (const [key, value] of Object.entries({ alive: false, fault: true, pending: true })) bad(`state ${key}`, j => { j.state[key] = value; });
    bad('nonce mismatch', j => { j.request.nonce = 'other'; });
    bad('processed A B A id', j => { j.state.processed_ids = [j.request.id, 'other']; });
    for (const field of ['extra', 'key', 'keys']) bad(`unknown ${field}`, j => { j.request[field] = true; });
    if (schema !== 7) {
      bad('pid mismatch', j => { j.request.pid++; });
      bad('epoch mismatch', j => { j.request.expect_input_epoch++; });
      for (const expires of [9999, 11501]) bad(`expiry ${expires}`, j => { j.request.expires_at = expires; });
      for (const expires of [10000, 11500]) {
        const fresh = structuredClone(job);fresh.request.expires_at = expires;
        if (schema === 8) fresh.confirm.expires_at = expires;
        rows.push({ job: fresh, ok: true, bytes, delayed, label: `expiry inclusive ${expires}` });
      }
    }
    if ([7, 6, 8].includes(schema)) {
      for (const [key, value] of Object.entries({ locked: false, lock_until: 10000, lock_deadline: 20000, lock_id: 'other' })) bad(`lock ${key}`, j => { j.state[key] = value; });
    }
    if ([8, 9, 13, 14, 18].includes(schema)) {
      for (const [key, value] of Object.entries({ output_at: 9499, output_bytes: 1023, capture_bytes: 1025, resized: true })) bad(`boundary ${key}`, j => { j.state[key] = value; });
      bad('zero boundary', j => { j.state.output_bytes = 0;j.state.capture_bytes = 0;j.request.expect_output_bytes = 0; });
    }
    if (schema === 7) {
      for (const count of [0, 4097]) bad(`backspaces ${count}`, j => { j.request.backspaces = count; });
      for (const count of [1, 4096]) rows.push({ job: { ...structuredClone(job), request: { ...request, backspaces: count } }, ok: true, bytes: Buffer.concat([Buffer.from([5]), Buffer.alloc(count, 127)]), label: `backspaces inclusive ${count}` });
    }
    if (schema === 5) {
      bad('wrong type', j => { j.request.type = 'background-exit'; });
      bad('same wall time after text does not mean plain Enter', j => { j.state.plain_enter_epoch = 6; });
      bad('already exit', j => { j.state.exit_requested = true; });
      const seen = structuredClone(job);seen.state.locked = true;seen.state.plain_enter_epoch = 6;seen.request.line_seen_empty = true;
      rows.push({ job: seen, ok: true, bytes, delayed, label: 'locked seen-empty' });
      const empty = structuredClone(job);empty.state.epoch = 0;empty.state.plain_enter_epoch = 99;empty.request.expect_input_epoch = 0;
      rows.push({ job: empty, ok: true, bytes, delayed, label: 'initial epoch zero' });
    }
    if (schema === 6) {
      bad('seen empty false', j => { j.request.line_seen_empty = false; });bad('already exit', j => { j.state.exit_requested = true; });
      bad('ps type prohibited', j => { j.request.type = 'ps'; });
    }
    if (schema === 8) {
      for (const [key, value] of Object.entries({ exit_requested: false, confirmed: true, exit_lock_id: 'other' })) bad(`confirm ${key}`, j => { j.state[key] = value; });
      for (const key of Object.keys(request)) bad(`confirm state ${key} mismatch`, j => { j.confirm[key] = typeof j.confirm[key] === 'number' ? j.confirm[key] + 1 : 'other'; });
      for (const missing of [undefined, null, {}]) bad('missing confirm state', j => { j.confirm = missing; });
    }
    if (schema === 9) {
      for (const [key, value] of Object.entries({ deny_configured: false, locked: true, exit_requested: true, denied_output: 1024, remote_valid: true, away: false, hook_clear: false })) bad(`deny ${key}`, j => { j.state[key] = value; });
      bad('wrong deny type', j => { j.request.type = 'other'; });
    }
    if ([13, 14].includes(schema)) {
      for (const [key, value] of Object.entries({ pc_blocked: false, remote_valid: false, remote_online: false, away: false, session_hash: 'c'.repeat(64), locked: true, exit_requested: true })) bad(`remote ${key}`, j => { j.state[key] = value; });
      bad('normal input false', j => { j.request.normal_input = false; });
      bad('wrong remote type', j => { j.request.type = 'arbitrary'; });
    }
    if (schema === 13) {
      for (let code = 0; code <= 127; code++) if (code <= 8 || (code >= 11 && code <= 31) || code === 127) bad(`control U+${code.toString(16)}`, j => { j.request.text = String.fromCharCode(code); });
      bad('submit true', j => { j.request.submit = true; });
      bad('16385 bytes', j => { j.request.text = 'a'.repeat(16385); });
      for (const text of ['', '\t\n', 'a'.repeat(16384)]) rows.push({ job: { ...structuredClone(job), request: { ...request, text } }, ok: true, bytes: `\x1b[200~${text}\x1b[201~`, label: `paste length ${text.length}` });
    }
    if (schema === 14) {
      bad('wrong paste token', j => { j.state.paste_id = 'other'; });bad('old paste epoch', j => { j.state.paste_epoch = 6; });
      for (const key of ['text', 'submit']) bad(`submit forbidden ${key}`, j => { j.request[key] = key === 'text' ? '' : false; });
    }
    run(rows);
  });
}
suite('T030–T033 clear pure boundaries', 7, { locked: true }, Buffer.from([5, 127, 127, 127, 127]));
suite('T040–T046 exit pure boundaries', 5, {}, '/exit', true);
suite('T050–T053 ps pure boundaries', 6, { locked: true }, '/ps', true);
suite('T055–T064 confirm pure boundaries', 8, { locked: true, exit_requested: true }, '\r');
suite('T067–T074 deny pure boundaries', 9, { remote_valid: false }, '\x1b');
suite('T096–T103 input pure boundaries', 13, {}, '\x1b[200~한글\t줄\n둘\x1b[201~');
suite('T104–T105 submit pure boundaries', 14, {}, '\r');

test('T076–T094 approval pure boundaries and numbered byte plans', { skip: !supported && 'POSIX pure validation은 WSL에서 실행', timeout: 10000 }, () => {
  const job = { schema: 18, request: approve, policy, proof, state: {} };
  const rows = [{ job, ok: true, bytes: 'y', label: 'command once' }];
  const bad = (label, change) => { const j = structuredClone(job);change(j);rows.push({ job: j, ok: false, label }); };
  for (const [key, value] of Object.entries({ alive: false, fault: true, pending: true, locked: true, exit_requested: true, approval_verified: false, approval_profile: 'numbered-confirm', remote_valid: false, remote_online: false, session_hash: 'c'.repeat(64), away: false, capture_bytes: 1025, resized: true })) bad(key, j => { j.state[key] = value; });
  for (const [key, value] of Object.entries({ nonce: 'other', pid: 124, type: 'wrong', profile: 'numbered-confirm', window_id: 'other', decision_id: 'other', generation: 2, choice: 'anything', expect_input_epoch: 8, expect_output_at: 9501, expect_output_bytes: 0, expires_at: 9999, window_expires_at: 300001 })) bad(`request ${key}`, j => { j.request[key] = value; });
  for (const field of ['screen_hash', 'session_hash']) for (const part of ['request', 'policy', 'proof']) bad(`${part} ${field}`, j => { j[part][field] = 'c'.repeat(64); });
  for (const done of [false, undefined]) bad('step_up without UV', j => { j.proof.step_up_done = done; });
  bad('phone false allow', j => { j.proof.phone_decision = false; });
  bad('approved window replay', j => { j.state.approved_windows = ['W', 'other']; });
  for (const selected of [0, 3]) bad('selected range', j => { j.policy.selected = selected; });
  bad('command count3', j => { j.policy.count = 3; });
  bad('once missing', j => { j.policy.choices.shift(); });
  bad('once allow false', j => { j.policy.choices[0].allow = false; });
  bad('once index2', j => { j.policy.choices[0].index = 2; });
  bad('deny index wrong', j => { j.policy.choices[1].index = 1; });
  bad('duplicate choice', j => { j.policy.choices.push(structuredClone(j.policy.choices[0])); });
  const noStep = structuredClone(job);noStep.policy.step_up = false;delete noStep.proof.step_up_done;
  rows.push({ job: noStep, ok: true, bytes: 'y', label: 'policy no step_up' });
  const noPc = structuredClone(job);noPc.state.pc_blocked = false;rows.push({ job: noPc, ok: true, bytes: 'y', label: 'approval does not require pc_blocked' });
  const full = structuredClone(job);full.proof = { ...proof, ...metadata };full.request = { ...approve, selected: 1, count: 2, phone_decision: true, step_up: true, step_up_done: true, step_up_grace: false, classification: metadata.classification, length: metadata.length, sha256: metadata.sha256, reason: 'phone' };
  full.policy.step_up_grace = false;rows.push({ job: full, ok: true, bytes: 'y', label: 'full metadata' });
  for (const part of ['proof', 'request']) { const mismatch = structuredClone(full);mismatch[part].selected = 2;rows.push({ job: mismatch, ok: false, label: 'metadata evidence mismatch' }); }
  for (const count of [2, 3, 4]) for (let selected = 1; selected <= count; selected++) for (const choice of count === 3 ? ['once', 'session', 'deny'] : ['once', 'deny']) {
    const j = structuredClone(job);j.state.approval_profile = 'numbered-confirm';j.request.profile = j.policy.profile = 'numbered-confirm';j.policy.count = count;j.policy.selected = selected;
    j.policy.choices = [{ id: 'once', index: 1, allow: true }, ...(count === 3 ? [{ id: 'session', index: 2, allow: true }] : []), { id: 'deny', index: count, allow: false }];
    j.request.choice = j.proof.choice = choice;
    if (choice === 'deny') { j.proof.step_up_done = false;j.policy.expires_at = j.request.window_expires_at = 9000; }
    const target = choice === 'once' ? 1 : 2;
    const bytes = choice === 'deny' ? '\x1b' : (selected < target ? '\x1b[B' : '\x1b[A').repeat(Math.abs(selected - target)) + '\r';
    rows.push({ job: j, ok: true, bytes, label: `numbered ${count}/${selected}/${choice}` });
  }
  for (const [reason, expired, valid, online, session, ok] of [
    ['timeout', true, true, true, true, true], ['timeout', false, true, true, true, false],
    ['revoked', false, false, false, true, true], ['revoked', false, true, false, true, false],
    ['revoked', false, true, false, false, true], ['offline', false, true, false, true, false],
  ]) {
    const j = structuredClone(job);j.request.choice = j.proof.choice = 'deny';j.proof.phone_decision = false;j.proof.step_up_done = false;j.request.reason = reason;
    if (expired) j.policy.expires_at = j.request.window_expires_at = 10000;
    j.state.remote_valid = valid;j.state.remote_online = online;if (!session) j.state.session_hash = 'c'.repeat(64);
    rows.push({ job: j, ok, bytes: '\x1b', label: `automatic ${reason}/${expired}/${valid}/${online}/${session}` });
  }
  run(rows);
});
