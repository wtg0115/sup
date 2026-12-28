// Fixture only: record exact PTY input and emit output on harness command.
import { openSync, writeSync, readFileSync, writeFileSync } from 'node:fs';
const fd = openSync('clear-input.bin', 'wx', 0o600);
process.stdin.setRawMode(true);
writeFileSync('clear-child-pid.txt', String(process.pid), { mode: 0o600 });
process.stdin.on('data', bytes => writeSync(fd, bytes));
process.stdout.write('READY\n');
let previous;
setInterval(() => {
  let command;
  try { command = JSON.parse(readFileSync('clear-child.json', 'utf8')); } catch { return; }
  if (command.id === previous) return;
  previous = command.id;
  if (command.exit) process.exit(23);
  if (command.length) writeSync(1, Buffer.alloc(command.length, 65));
}, 5);
setTimeout(() => process.exit(124), 30000).unref();
