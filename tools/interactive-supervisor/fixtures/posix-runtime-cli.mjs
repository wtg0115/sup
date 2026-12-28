import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const childDir = process.argv[2];
const identity = { argv: process.argv.slice(3), cwd: process.cwd(), pid: process.pid,
  tty: [process.stdin.isTTY === true, process.stdout.isTTY === true, process.stderr.isTTY === true] };
writeFileSync(join(childDir, 'identity.json'), JSON.stringify(identity), { flag: 'wx', mode: 0o600 });
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdout.write('READY\r\n');
const timer = setInterval(() => {
  try { const value = JSON.parse(readFileSync(join(childDir, 'finish.json'), 'utf8')); clearInterval(timer); process.exit(value.code); } catch {}
}, 20);
