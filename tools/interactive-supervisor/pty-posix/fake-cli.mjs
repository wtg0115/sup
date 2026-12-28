// Native tests only. Raw payload stays in memory or the fixture's private file.
import { writeSync, writeFileSync, openSync, ftruncateSync, existsSync, readFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
const mode = process.argv[2];
if (mode === 'identity') {
  const received = [];process.stdin.setRawMode(true);process.stdin.on('data', bytes => received.push(bytes));
  setTimeout(() => process.stdout.write(JSON.stringify({ argv: process.argv.slice(3), cwd: process.cwd(), pid: process.pid, tty: [process.stdin.isTTY, process.stdout.isTTY, process.stderr.isTTY], received: Array.from(Buffer.concat(received)) }) + '\n', () => process.exit(23)), 100);
} else if (mode === 'record' || mode === 'record23') {
  const recorded = [], recordFd = openSync('input-received.json', 'wx', 0o600);
  process.stdin.setRawMode(true);
  process.stdout.write('READY\n');
  process.stdin.on('data', bytes => {
    recorded.push(bytes);const record = Buffer.from(JSON.stringify(Array.from(Buffer.concat(recorded))));
    ftruncateSync(recordFd, 0);writeSync(recordFd, record, 0, record.length, 0);
    writeSync(1, bytes);
    if (bytes.includes(4)) process.exit(mode === 'record23' ? 23 : 0);
    if (mode === 'record23') setTimeout(() => process.exit(23), 150);
  });
  setTimeout(() => process.exit(124), 4000).unref();
} else if (mode === 'tail' || mode === 'tail0') {
  process.stdout.write(Buffer.alloc(4096, 97), () => process.exit(mode === 'tail0' ? 0 : 23));
} else if (mode === 'restore0' || mode === 'restore23') {
  const received = [];process.stdin.setRawMode(true);process.stdin.on('data', bytes => received.push(bytes));
  setTimeout(() => {
    writeFileSync('received.json', JSON.stringify(Array.from(Buffer.concat(received))), { mode: 0o600 });
    process.stdout.write('RESTORE\n', () => process.exit(mode === 'restore0' ? 0 : 23));
  }, 50);
} else if (mode === 'output-probe') {
  process.stdin.setRawMode(true);process.stdin.on('data', bytes => { if (bytes.includes(4)) process.exit(23); });
  let last = 0;process.stdout.write('READY\n');
  setInterval(() => {
    if (!existsSync('probe-command.json')) return;
    const command = JSON.parse(readFileSync('probe-command.json', 'utf8'));
    if (command.id <= last) return;
    last = command.id;writeSync(1, Buffer.alloc(command.length, 65));
  }, 5);
  setTimeout(() => process.exit(124), 15000).unref();
} else if (mode === 'kitty-set' || mode === 'kitty-none') {
  process.stdout.write(mode === 'kitty-set' ? '\x1b[=1u' : 'plain', () => process.exit(23));
} else if (mode === 'dimensions') {
  process.stdout.write(JSON.stringify({ cols: process.stdout.columns, rows: process.stdout.rows }), () => process.exit(23));
} else if (mode === 'all-modes') {
  process.stdout.write('\x1b[?2026h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1006h\x1b[?1015h\x1b[?1004h\x1b[?2004h\x1b[?9001h\x1b[>1u\x1b[?47h\x1b[?1047h\x1b[?1049h\x1b[=1u\x1b[>2u', () => process.exit(23));
} else if (mode === 'delayed-tail') {
  const received = [];process.stdin.setRawMode(true);process.stdin.on('data', bytes => received.push(bytes));
  setTimeout(() => { writeFileSync('eof-input.json', JSON.stringify(Array.from(Buffer.concat(received))), { mode: 0o600 });process.stdout.write('LATE', () => process.exit(23)); }, 500);
} else if (mode === 'broken-output') {
  process.stdout.write('READY\n');
  setTimeout(() => process.stdout.write('TAIL', () => process.exit(23)), 100);
} else if (mode === 'large-tail') {
  process.stdout.write(Buffer.alloc(8 * 1024 * 1024, 97), () => process.exit(23));
} else if (mode === 'hold-tail') {
  const holder = spawn(process.execPath, [process.argv[1], 'hold-slave'], { stdio: ['inherit', 'inherit', 'inherit', 'ipc'] });
  holder.once('message', () => process.stdout.write(Buffer.alloc(4096, 97), () => process.exit(23)));
} else if (mode === 'hold-slave') {
  process.on('SIGHUP', () => {});
  writeFileSync('holder.json', JSON.stringify({ pid: process.pid, tty: process.stdout.isTTY }), { mode: 0o600 });
  process.send('ready');
  setTimeout(() => process.exit(0), 3000);
} else if (mode === 'stop-modes') {
  let continued = 0;const received = [];process.stdin.setRawMode(true);process.stdin.on('data', bytes => received.push(bytes));
  process.on('SIGCONT', () => { continued++;setTimeout(() => {
    writeFileSync('stop-input.json', JSON.stringify(Array.from(Buffer.concat(received))), { mode: 0o600 });
    process.stdout.write(`CONT:${continued}:${process.stdout.columns}x${process.stdout.rows}`, () => process.exit(23));
  }, 100); });
  process.stdout.write('READY\n\x1b[>1u');
  setTimeout(() => process.exit(124), 4000).unref();
} else if (mode === 'once-record') {
  process.stdin.setRawMode(true);process.stdout.write('READY\n');
  process.stdin.once('data', bytes => {
    writeFileSync('received.json', JSON.stringify(Array.from(bytes)), { mode: 0o600 });
    process.stdout.write(bytes);setTimeout(() => process.exit(0), 150);
  });
  setTimeout(() => process.exit(124), 4000).unref();
} else if (mode === 'resize-timing') {
  const received = [];process.stdin.setRawMode(true);process.stdin.on('data', bytes => received.push(bytes));
  process.on('SIGWINCH', () => {
    const writtenAt = Date.now();writeSync(1, Buffer.alloc(256, 65));
    const timer = setInterval(() => {
      const status = JSON.parse(readFileSync('status.json', 'utf8'));
      if (!status.last_output_at || Date.parse(status.heartbeat_at) < writtenAt || status.cols !== 100 || status.rows !== 40) return;
      clearInterval(timer);
      writeFileSync('resize-status.json', JSON.stringify(status), { mode: 0o600 });
      writeFileSync('resize-input.json', JSON.stringify(Array.from(Buffer.concat(received))), { mode: 0o600 });
      process.exit(23);
    }, 10);
  });
  // Make resize the only recent input event after a full second of silence.
  setTimeout(() => process.stdout.write('READY\n'), 1100);
  setTimeout(() => process.exit(124), 4000).unref();
} else if (mode === 'resize-once') {
  let resized = 0;const received = [];process.stdin.setRawMode(true);process.stdin.on('data', bytes => received.push(bytes));process.stdout.write('READY\n');
  process.on('SIGWINCH', () => { resized++;setTimeout(() => { writeFileSync('resize-input.json', JSON.stringify(Array.from(Buffer.concat(received))), { mode: 0o600 });process.stdout.write(`RESIZE:${resized}:${process.stdout.columns}x${process.stdout.rows}`, () => process.exit(23)); }, 50); });
  setTimeout(() => process.exit(124), 4000).unref();
} else if (mode === 'isig-wait') {
  let signals = 0;const received = [];process.stdin.on('data', bytes => received.push(bytes));
  process.on('SIGINT', () => { signals++;writeFileSync('received.json', JSON.stringify(Array.from(Buffer.concat(received))), { mode: 0o600 });process.stdout.write(`SIGINT:${signals}`, () => process.exit(130)); });
  process.stdout.write('READY\n');setTimeout(() => process.exit(124), 4000).unref();
} else if (mode === 'binary-tail') {
  const raw = spawnSync(process.argv[3], ['--output-raw'], { stdio: 'inherit' });
  if (raw.status !== 0) process.exit(125);
  const pattern = Buffer.from([0, 255, 237, 149, 156, 27, 91, 51, 49, 109, 10]);
  process.stdout.write(Buffer.concat([pattern, Buffer.alloc(8192, 65), pattern]), () => process.exit(23));
} else if (mode === 'signal-tail') {
  let count = 0;
  for (const signal of ['SIGTERM', 'SIGHUP', 'SIGINT']) process.on(signal, () => {
    count++;
    setTimeout(() => process.stdout.write(`${signal}:${count}`, () => process.exit(0)), 50);
  });
  process.stdin.setRawMode(true);process.stdin.resume();process.stdout.write('READY\n');
  setTimeout(() => process.exit(124), 4000).unref();
} else {
  process.exitCode = 125;
}
