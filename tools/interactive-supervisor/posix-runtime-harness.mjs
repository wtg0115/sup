// Real-runtime test fixtures. Product input is never copied into a test log.
import { mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
export const read = path => { try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; } };
// Explicit synthetic screen/key evidence for integration fixtures, never a version-list registration.
export const observedFixturePlatform=platform=>({...platform,cliEvidence:value=>({...platform.cliEvidence(value),controlsVerified:true})});
export async function until(fn, timeout = 8000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) { const value = fn(); if (value) return value; await new Promise(r => setTimeout(r, 20)); }
  throw new Error('POSIX runtime fixture timeout');
}
export function prepareFixture(def, { childDir }) {
  mkdirSync(childDir, { recursive: true, mode: 0o700 });
  return { command: process.execPath, args: [fileURLToPath(new URL('./fixtures/posix-runtime-cli.mjs', import.meta.url)), childDir,
    '공백 있는 인자', 'quote"inside', 'literal$`', "single'quote", '', '한글'],
    env: { SUP_PTY_SOCKET: join(childDir,'provider-override.sock') }, adapter: 'mock-signals', run: childDir,
    rows: [], startedAt: Date.now(), poll() {}, close: async () => {}, transcript: () => null };
}
