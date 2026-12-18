import { readFileSync, writeFileSync, appendFileSync, realpathSync, existsSync } from 'node:fs';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { claudeRecord, claudeActivityRecord, statusText } from './signal-model.mjs';

// Hooks that only mark a running turn or an open dialog for the auto-exit guard.
export const ACTIVITY_HOOKS = Object.freeze(['PreToolUse', 'PermissionRequest', 'Notification']);
// Observation only, no decision uses it yet (10-19 design B27). Counts and kinds, never descriptions or commands.
// Stop's background_tasks tells "done" from "paused until background work wakes it"; null means the CLI sent no field.
const TASK_TYPES = new Set(['shell', 'subagent', 'monitor', 'workflow', 'teammate', 'cloud session', 'MCP task']);
export function backgroundSummary(kind, input) {
  if (kind === 'PreToolUse') return { background_request: input?.tool_input?.run_in_background === true };
  if (kind !== 'Stop') return {};
  const tasks = Array.isArray(input?.background_tasks) ? input.background_tasks : null;
  return { background_tasks: tasks && tasks.length,
    background_types: tasks && [...new Set(tasks.map(t => TASK_TYPES.has(t?.type) ? t.type : 'other'))].sort(),
    session_crons: Array.isArray(input?.session_crons) ? input.session_crons.length : null };
}

// Whether a prompt was a person's or a finished background task waking Claude, by its shape only (never the text).
// 10-19 tests 2·3: the wake-up turn's prompt starts with <task-notification> (transcript: promptSource=system).
export function promptSummary(kind, input) {
  if (kind !== 'UserPromptSubmit') return {};
  const prompt = input?.prompt;
  return { prompt_shape: typeof prompt !== 'string' ? 'unknown' : /^\s*<task-notification>/.test(prompt) ? 'task-notification' : prompt.trim() ? 'text' : 'empty' };
}

export function collect(run, kind, input, transcriptRoot = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects')) {
  const descriptor = JSON.parse(readFileSync(join(run, 'owner.json'), 'utf8'));
  // The project or a folder inside it: Claude's cwd follows `cd` and worktrees (10-19: 10 of 49 past sessions).
  if (typeof input.cwd !== 'string') throw new Error('Wrong project');
  const inside = relative(realpathSync(descriptor.project), realpathSync(input.cwd));
  if (inside.startsWith('..') || isAbsolute(inside)) throw new Error('Wrong project');
  const record = { ...(ACTIVITY_HOOKS.includes(kind) ? claudeActivityRecord(input, kind) : claudeRecord(input, kind)), ...backgroundSummary(kind, input), ...promptSummary(kind, input) };
  const bindingFile = join(run, 'binding.json');
  let binding = existsSync(bindingFile) ? JSON.parse(readFileSync(bindingFile, 'utf8')) : null;
  if (!record.session_key) throw new Error('Missing session');
  if (!binding && kind === 'SessionStart') {
    binding = { session_key: record.session_key, transcript: null };
    writeFileSync(bindingFile, JSON.stringify(binding), { flag: 'wx' });
  }
  if (!binding || binding.session_key !== record.session_key) throw new Error('Wrong session');
  if (!binding.transcript && typeof input.transcript_path === 'string' && existsSync(input.transcript_path) && existsSync(transcriptRoot)) {
    const path = realpathSync(input.transcript_path), rel = relative(realpathSync(transcriptRoot), path);
    if (rel && !rel.startsWith('..') && !isAbsolute(rel) && path.endsWith('.jsonl')) {
      binding.transcript = path;
      writeFileSync(bindingFile, JSON.stringify(binding));
    }
  }
  appendFileSync(join(run, 'signals.jsonl'), JSON.stringify(record) + '\n');
  return record;
}
// Why an observer row was refused, as a category only (never the input or message text).
export function errorReason(error) {
  const known = { 'Wrong project': 'wrong-project', 'Wrong session': 'wrong-session', 'Missing session': 'missing-session', 'Oversized event': 'oversized' };
  if (known[error?.message]) return known[error.message];
  if (error instanceof SyntaxError) return 'bad-input';
  if (/does not match|Expected a JSON object/.test(error?.message ?? '')) return 'event-mismatch';
  if (typeof error?.code === 'string') return 'io';
  return 'other';
}
async function main([run, kind]) {
  let text = '';
  try {
    for await (const chunk of process.stdin) { text += chunk; if (text.length > 8 * 1024 * 1024) throw new Error('Oversized event'); }
    const record = collect(resolve(run), kind, JSON.parse(text));
    if (kind === 'status') process.stdout.write(statusText(record));
  } catch (error) {
    // Observers never issue approval, continuation, or stop decisions. Activity hooks print nothing and
    // exit 0, so Claude Code keeps its own permission flow; a failure here only disables auto-exit.
    try { appendFileSync(join(resolve(run), 'signals.jsonl'), JSON.stringify({ schema: 1, kind: 'ObserverError', reason: errorReason(error), hook: kind, received_at: new Date().toISOString() }) + '\n'); } catch { }
  }
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) await main(process.argv.slice(2));
