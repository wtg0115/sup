// Fake CLI only: exact input recorder, optional repaint and harness-controlled exit.
import { openSync, writeSync, writeFileSync, readFileSync } from 'node:fs';
const input = openSync('command-input.bin', 'wx', 0o600);
process.stdin.setRawMode(true);
writeFileSync('command-child-pid.txt', String(process.pid), { mode: 0o600 });
process.stdin.on('data', bytes => {
  writeSync(input, bytes);
  if (bytes.includes(47)) writeSync(1, Buffer.alloc(512, 65));
});
process.stdout.write('READY\n');
let previous;
setInterval(() => {
  let command;
  try { command = JSON.parse(readFileSync('command-child.json', 'utf8')); } catch { return; }
  if (command.id === previous) return;
  previous = command.id;
  if (command.exit) process.exit(23);
  if (command.length) writeSync(1, Buffer.alloc(command.length, 65));
}, 5);
setTimeout(() => process.exit(124), 30000).unref();
