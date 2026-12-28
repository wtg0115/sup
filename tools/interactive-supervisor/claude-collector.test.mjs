import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { collect } from './claude-collector.mjs';
test('Claude collector binds one project/session and confines transcript discovery to its configured root', () => {
  const root = mkdtempSync(join(tmpdir(), 'collector-test-')), logs = join(root,'logs'); mkdirSync(logs);
  writeFileSync(join(root,'owner.json'),JSON.stringify({project:root}));
  const transcript = join(logs,'session.jsonl'); writeFileSync(transcript,'');
  const raw={hook_event_name:'SessionStart',session_id:'correct',cwd:root,transcript_path:transcript,prompt:'PRIVATE'};
  collect(root,'SessionStart',raw,logs);
  assert.equal(JSON.parse(readFileSync(join(root,'binding.json'))).transcript,transcript);
  assert.doesNotMatch(readFileSync(join(root,'signals.jsonl'),'utf8'),/PRIVATE|correct/);
  assert.throws(()=>collect(root,'UserPromptSubmit',{...raw,hook_event_name:'UserPromptSubmit',session_id:'wrong'},logs));
  assert.throws(()=>collect(root,'UserPromptSubmit',{...raw,hook_event_name:'UserPromptSubmit',cwd:mkdtempSync(join(tmpdir(),'collector-elsewhere-'))},logs),/Wrong project/);
  const other = mkdtempSync(join(tmpdir(), 'collector-outside-'));
  writeFileSync(join(other,'owner.json'), JSON.stringify({project:other}));
  const outside = join(other,'outside.jsonl'); writeFileSync(outside,'');
  collect(other,'SessionStart',{...raw,cwd:other,transcript_path:outside},logs);
  assert.equal(JSON.parse(readFileSync(join(other,'binding.json'))).transcript,null);
});
test('activity hooks keep no tool data, print nothing and exit 0 even when rejected', async () => {
  const { spawnSync } = await import('node:child_process');
  const { fileURLToPath } = await import('node:url');
  const root = mkdtempSync(join(tmpdir(), 'collector-activity-')), logs = join(root, 'logs'); mkdirSync(logs);
  writeFileSync(join(root, 'owner.json'), JSON.stringify({ project: root }));
  collect(root, 'SessionStart', { hook_event_name: 'SessionStart', session_id: 's', cwd: root }, logs);
  const script = fileURLToPath(new URL('./claude-collector.mjs', import.meta.url));
  const run = (kind, input) => spawnSync(process.execPath, [script, root, kind], { input: JSON.stringify(input), encoding: 'utf8' });
  const tool = { session_id: 's', cwd: root, tool_name: 'Bash', tool_input: { command: 'PRIVATE-CMD' } };
  for (const [kind, input] of [['PreToolUse', { ...tool, hook_event_name: 'PreToolUse' }],
    ['PermissionRequest', { ...tool, hook_event_name: 'PermissionRequest' }],
    ['Notification', { hook_event_name: 'Notification', session_id: 's', cwd: root, notification_type: 'permission_prompt', message: 'PRIVATE-MSG' }],
    ['PreToolUse', { ...tool, hook_event_name: 'PreToolUse', session_id: 'other' }]]) {
    const r = run(kind, input); assert.equal(r.status, 0); assert.equal(r.stdout, ''); assert.equal(r.stderr, '');
  }
  const rows = readFileSync(join(root, 'signals.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(rows.map(r => r.kind), ['SessionStart', 'PreToolUse', 'PermissionRequest', 'Notification', 'ObserverError']);
  assert.equal(rows[3].notification_type, 'permission_prompt');
  assert.deepEqual([rows[4].reason, rows[4].hook], ['wrong-session', 'PreToolUse']);
  assert.doesNotMatch(readFileSync(join(root, 'signals.jsonl'), 'utf8'), /PRIVATE|Bash/);
});
test('Stop keeps only the number and kinds of background tasks; PreToolUse only whether it asked for background', () => {
  const root = mkdtempSync(join(tmpdir(), 'collector-bg-')), logs = join(root, 'logs'); mkdirSync(logs);
  writeFileSync(join(root, 'owner.json'), JSON.stringify({ project: root }));
  const base = { session_id: 's', cwd: root };
  collect(root, 'SessionStart', { ...base, hook_event_name: 'SessionStart' }, logs);
  collect(root, 'PreToolUse', { ...base, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'PRIVATE-CMD', run_in_background: true } }, logs);
  collect(root, 'Stop', { ...base, hook_event_name: 'Stop', stop_hook_active: false, last_assistant_message: 'PRIVATE-MSG',
    background_tasks: [{ id: 't1', type: 'shell', status: 'running', description: 'PRIVATE-DESC', command: 'PRIVATE-CMD' }, { id: 't2', type: 'weird' }, { id: 't3', type: 'shell' }],
    session_crons: [{ id: 'c', prompt: 'PRIVATE-CRON' }] }, logs);
  collect(root, 'Stop', { ...base, hook_event_name: 'Stop', stop_hook_active: false }, logs);
  const text = readFileSync(join(root, 'signals.jsonl'), 'utf8'), rows = text.trim().split('\n').map(JSON.parse);
  assert.equal(rows[1].background_request, true);
  assert.deepEqual([rows[2].background_tasks, rows[2].background_types, rows[2].session_crons], [3, ['other', 'shell'], 1]);
  assert.deepEqual([rows[3].background_tasks, rows[3].background_types, rows[3].session_crons], [null, null, null]);
  assert.doesNotMatch(text, /PRIVATE|t1|Bash/);
});
test('UserPromptSubmit keeps only the shape of the prompt: typed text or a background wake-up', () => {
  const root = mkdtempSync(join(tmpdir(), 'collector-prompt-')), logs = join(root, 'logs'); mkdirSync(logs);
  writeFileSync(join(root, 'owner.json'), JSON.stringify({ project: root }));
  const base = { session_id: 's', cwd: root, hook_event_name: 'UserPromptSubmit' };
  collect(root, 'SessionStart', { ...base, hook_event_name: 'SessionStart' }, logs);
  for (const prompt of ['PRIVATE-TEXT', '<task-notification>\n<task-id>PRIVATE-ID</task-id>', '  ', undefined]) collect(root, 'UserPromptSubmit', { ...base, prompt }, logs);
  const text = readFileSync(join(root, 'signals.jsonl'), 'utf8'), rows = text.trim().split('\n').map(JSON.parse).slice(1);
  assert.deepEqual(rows.map(r => r.prompt_shape), ['text', 'task-notification', 'empty', 'unknown']);
  assert.doesNotMatch(text, /PRIVATE/);
});
test('a hook from a subfolder of the project or from a subagent of the same session is accepted; outside is not', () => {
  const root = mkdtempSync(join(tmpdir(), 'collector-cwd-')), logs = join(root, 'logs'), sub = join(root, 'src', 'deep');
  mkdirSync(logs); mkdirSync(sub, { recursive: true });
  const outside = mkdtempSync(join(tmpdir(), 'collector-cwd-out-')), sibling = root + '-sibling'; mkdirSync(sibling);
  writeFileSync(join(root, 'owner.json'), JSON.stringify({ project: root }));
  collect(root, 'SessionStart', { hook_event_name: 'SessionStart', session_id: 's', cwd: root }, logs);
  // 10-19: 10 of 49 past sessions moved the hook cwd into a subfolder (cd in Bash, worktrees).
  collect(root, 'PreToolUse', { hook_event_name: 'PreToolUse', session_id: 's', cwd: sub, tool_name: 'Bash', tool_input: {} }, logs);
  // A subagent's tool call carries the main session id and its own agent_id.
  collect(root, 'PreToolUse', { hook_event_name: 'PreToolUse', session_id: 's', agent_id: 'agent-1', cwd: root, tool_name: 'Read', tool_input: {} }, logs);
  collect(root, 'Stop', { hook_event_name: 'Stop', session_id: 's', cwd: sub, stop_hook_active: false }, logs);
  assert.throws(() => collect(root, 'PreToolUse', { hook_event_name: 'PreToolUse', session_id: 's', cwd: outside, tool_input: {} }, logs), /Wrong project/);
  assert.throws(() => collect(root, 'PreToolUse', { hook_event_name: 'PreToolUse', session_id: 's', cwd: sibling, tool_input: {} }, logs), /Wrong project/);
  assert.throws(() => collect(root, 'PreToolUse', { hook_event_name: 'PreToolUse', session_id: 'other', agent_id: 'agent-1', cwd: root, tool_input: {} }, logs), /Wrong session/);
  const kinds = readFileSync(join(root, 'signals.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l).kind);
  assert.deepEqual(kinds, ['SessionStart', 'PreToolUse', 'PreToolUse', 'Stop']);
});
