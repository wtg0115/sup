import { writeFileSync, existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
const [name, folder, ...options] = process.argv.slice(2);
writeFileSync(join(folder, 'mock-ready.json'), JSON.stringify({ name, pid: process.pid, tty: !!process.stdin.isTTY, started_at: Date.now() }));
console.log(`[mock ${name}] 같은 터미널 / 종료: /exit / 실패: /fail`);
if (options.includes('--auto-exit')) setTimeout(() => process.exit(0), 300);
if (options.includes('--controlled')) setInterval(() => {
  const path = join(folder, 'finish.json');
  if (existsSync(path)) process.exit(JSON.parse(readFileSync(path, 'utf8')).code);
}, 20);
const reader = createInterface({ input: process.stdin, output: process.stdout, terminal: !!process.stdin.isTTY });
reader.on('line', line => {
  if (line.trim() === '/exit') { reader.close(); process.exit(0); }
  if (line.trim() === '/fail') { reader.close(); process.exit(3); }
  console.log(`[mock ${name}] ${line}`);
});
