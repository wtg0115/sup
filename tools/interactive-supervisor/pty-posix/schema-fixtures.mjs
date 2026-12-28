// Source-derived wire shapes. No captured screens or private JSON values.
const hash = 'a'.repeat(64), session = 'b'.repeat(64);
export const control = { exit_text: '/exit', ps_text: '/ps', enter_delay_ms: 300, enter_key: 13, clear_home: 5, clear_erase: 127 };
export const remote = { pipe: 'fixture', state_file: '/fixture/state.json', away_file: '/fixture/away.json', manager_pid: 123, approval_profile: 'command-confirm', approval_verified: true };
const common = { id: 'i', nonce: 'N', pid: 123, expect_input_epoch: 7, expires_at: 11000 };
const boundary = { expect_output_at: 9500, expect_output_bytes: 1024 };
export const policy = { id: 'W', profile: 'command-confirm', screen_hash: hash, session_hash: session, generation: 1, pid: 123, input_epoch: 7, last_output_at: 9500, outputBytes: 1024, expires_at: 300000, selected: 1, count: 2, step_up: true, choices: [{ id: 'once', index: 1, allow: true }, { id: 'deny', index: 2, allow: false }] };
export const proof = { window_id: 'W', decision_id: 'V', phone_decision: true, choice: 'once', screen_hash: hash, session_hash: session, step_up_done: true };
export const approve = { ...common, ...boundary, type: 'remote-approval', window_id: 'W', decision_id: 'V', profile: 'command-confirm', screen_hash: hash, session_hash: session, generation: 1, choice: 'once', window_expires_at: 300000 };
export const fixtures = [
  ['launch', { executable: '/usr/bin/node', args: ['공백 있는 인자', 'quote"inside', 'trailing\\', '', '한글'], cwd: '/fixture', nonce: 'N', control }],
  ['control', control], ['remote config', remote], ['away config', { away_file: '/fixture/away.json', hook_calls_file: '/fixture/hooks.ndjson' }],
  ['lock', { id: 'L', nonce: 'N', until: 30000 }],
  ['exit', { ...common, type: 'normal-exit' }],
  ['ps', { ...common, lock_id: 'L', line_seen_empty: true }],
  ['clear', { id: 'c', nonce: 'N', lock_id: 'L', backspaces: 4 }],
  ['confirm', { ...common, ...boundary, lock_id: 'L', type: 'background-exit', screen_hash: hash }],
  ['deny', { ...common, ...boundary, type: 'deny-approval' }],
  ['remote state', { valid: true, online: true, hash: session, expires: 60000, online_until: 30000 }],
  ['away', { on: true }], ['hook', { event: 'PostToolUse', at: '2026-11-17T00:00:00.000Z' }],
  ['input', { ...common, ...boundary, type: 'remote-input', session_hash: session, normal_input: true, text: '한글\t줄\n둘', submit: false }],
  ['submit', { ...common, ...boundary, type: 'remote-submit', session_hash: session, normal_input: true, paste_id: 'paste' }],
  ['policy', policy], ['choice', policy.choices[0]], ['proof', proof], ['approve', approve],
];
export const metadata = { profile: 'command-confirm', selected: 1, count: 2, step_up: true, step_up_grace: false, reason: 'phone', generation: 1, pid: 123, expect_input_epoch: 7, ...boundary, window_expires_at: 300000, classification: 'command', length: 10, sha256: hash };
