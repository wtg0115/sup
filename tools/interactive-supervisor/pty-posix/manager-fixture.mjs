// The actual parent of the relay. PC stdin and relay outputs are inherited FDs
// owned independently by the outer harness, so killing this parent does not EOF them.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
const [binary, directory] = process.argv.slice(2);
while (!existsSync(join(directory, 'manager-go'))) await delay(5);
const child = spawn(binary, ['clock', directory, join(directory, 'launch.json')], { stdio: [3, 4, 5], env: { ...process.env, SUP_PTY_SOCKET: join(directory, 'r.sock') } });
process.stdout.write(JSON.stringify({ relay_pid: child.pid }) + '\n');
child.once('close', code => { process.exitCode = code ?? 125; });
