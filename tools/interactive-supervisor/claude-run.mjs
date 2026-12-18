// claude-run.mjs — one Claude Code run's own folder: settings.json (status line and lifecycle hooks), signals.jsonl, run.json.
// Moved out of tools/interactive-spike/spike.mjs (11-10, check 5.1 #1): the product imports nothing from the spike; the spike
// imports this. The text is the spike's own; only the hook command became the caller's (command(run, kind)).
import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { platform } from './platform.mjs';

const writeNew = (path, data) => writeFileSync(path, data, { encoding: 'utf8', flag: 'wx' });
const json = value => JSON.stringify(value, null, 2) + '\n';

// Hook commands run through a shell. Reject characters that could be reinterpreted even inside quotes.
export function quoteHookPath(path) {
  return platform.quoteHookArg(path);
}

// command(run, kind): the hook command line for a hook kind, and 'status' for the status line — the caller's collector.
export function prepare(parent, command) {
  const run = join(resolve(parent), new Date().toISOString().replaceAll(':', '-') + '-' + randomUUID().slice(0, 8));
  mkdirSync(run, { recursive: true });
  const log = join(run, 'signals.jsonl');
  const events = ['SessionStart', 'UserPromptSubmit', 'Stop', 'StopFailure', 'SessionEnd'];
  const settings = { statusLine: { type: 'command', command: command(run, 'status') },
    hooks: Object.fromEntries(events.map(event => [event, [{ hooks: [{ type: 'command', command: command(run, event), timeout: 5 }] }]])) };
  writeNew(join(run, 'settings.json'), json(settings));
  writeNew(log, '');
  writeNew(join(run, 'run.json'), json({ schema: 1, created_at: new Date().toISOString(),
    mode: 'interactive-signal-spike', settings: 'settings.json', log: 'signals.jsonl' }));
  return run;
}
