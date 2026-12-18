import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';

const ALLOWED = new Set(['initialize', 'account/read', 'account/rateLimits/read']);
// This connection cannot submit turns, redeem credits, change auth, send mail, or approve tools.
export function openUsageClient(executable, { cwd, env, timeoutMs = 15_000, spawnProcess = spawn } = {}) {
  const child = spawnProcess(executable, ['app-server', '--stdio', '-c', 'forced_login_method="chatgpt"',
    '-c', 'model_provider="openai"'], { cwd,...(env?{env}:{}), stdio: ['pipe', 'pipe', 'pipe'], shell: false, windowsHide: true });
  const pending = new Map();
  const decoder = new StringDecoder('utf8');
  let seq = 0, buffer = '', failed = false, closed = false;
  const fail = reason => {
    failed = true;
    for (const request of pending.values()) { clearTimeout(request.timer); request.reject(new Error(reason)); }
    pending.clear();
  };
  const send = message => {
    if (failed || closed || !child.stdin.writable) throw new Error('Usage connection unavailable');
    child.stdin.write(JSON.stringify(message) + '\n');
  };
  child.on('error', () => fail('Usage process failed'));
  child.stdin.on('error', () => fail('Usage pipe failed'));
  child.stdout.on('error', () => fail('Usage stream failed'));
  child.stderr.on('data', () => {}); // Native diagnostics can contain private paths; do not persist them.
  child.on('exit', () => { closed = true; fail('Usage process exited'); });
  child.stdout.on('data', chunk => {
    buffer += decoder.write(chunk);
    if (buffer.length > 4 * 1024 * 1024) { buffer = ''; fail('Usage response too large'); child.kill(); return; }
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { fail('Invalid usage JSON'); continue; }
      if (message.method && message.id != null) {
        try { send({ id: message.id, error: { code: -32601, message: 'Read-only observer' } }); } catch {}
        continue;
      }
      const request = pending.get(message.id);
      if (!request) continue;
      clearTimeout(request.timer); pending.delete(message.id);
      if (message.error) request.reject(new Error('Usage RPC rejected'));
      else if (!Object.hasOwn(message, 'result')) request.reject(new Error('Invalid usage RPC response'));
      else request.resolve(message.result);
    }
  });
  const request = (method, params) => {
    if (!ALLOWED.has(method)) return Promise.reject(new Error('Method forbidden for usage observer'));
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error('Usage RPC timeout')); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { send({ id, method, ...(params === undefined ? {} : { params }) }); }
      catch { clearTimeout(timer); pending.delete(id); reject(new Error('Usage connection unavailable')); }
    });
  };
  return {
    request,
    async initialize() {
      await request('initialize', { clientInfo: { name: 'automation_usage_observer', version: '0.1.0' } });
      send({ method: 'initialized' });
      const account = await request('account/read', { refreshToken: false });
      if (account?.account?.type !== 'chatgpt') throw new Error('A signed-in ChatGPT subscription is required');
    },
    read: () => request('account/rateLimits/read', { excludeResetCreditDetails: true }),
    async close() {
      if (closed) return;
      fail('Usage observer closed');
      await new Promise(resolve => {
        const timer = setTimeout(() => { child.kill(); resolve(); }, 2000);
        child.once('exit', () => { clearTimeout(timer); resolve(); });
        child.stdin.end();
      });
    },
  };
}
