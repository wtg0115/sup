// A fake CLI, never a real subscription backend.
import { openSync, writeSync, readFileSync, writeFileSync } from 'node:fs';
const recorder = openSync('native-input.bin', 'wx', 0o600);
process.stdin.setRawMode(true);
writeFileSync('native-child-pid.txt', String(process.pid), { mode: 0o600 });
let echo = false;
process.stdin.on('data', bytes => { writeSync(recorder, bytes);if (echo) writeSync(1, bytes);if (bytes.includes(47)) writeSync(1, Buffer.alloc(512, 65)); });
process.stdout.write('READY\n');
let previous;
setInterval(() => {
  let message;try { message = JSON.parse(readFileSync('native-child.json', 'utf8')); } catch { return; }
  if (message.id === previous) return;previous = message.id;
  if (message.exit) process.exit(23);
  if (typeof message.echo === 'boolean') echo = message.echo;
  if (message.length) writeSync(1, Buffer.alloc(message.length, 65));
  if (message.kitty_pushes) {
    const bytes = Buffer.from('\x1b[>1u'.repeat(message.kitty_pushes));let offset = 0;
    while (offset < bytes.length) offset += writeSync(1, bytes, offset, bytes.length - offset);
  }
  writeFileSync('native-child-ack.json', JSON.stringify({ id: message.id }), { mode: 0o600 });
}, 5);
setTimeout(() => process.exit(124), 30000).unref();
