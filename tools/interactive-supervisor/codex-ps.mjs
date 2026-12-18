import { CLIS } from './cli-adapters.mjs';
export const PS_TIMEOUT_MS = 5000;
export const PS_RETRY_MS = 5 * 60_000; // [정한 값] no more than three probes per completed turn.
export function psRetry(last, stop, now) {
  return !last || last.stop !== stop || (last.count < 3 && now - last.at >= PS_RETRY_MS);
}
// Only a fresh, isolated output stream of OUR /ps is supplied. Never search the old screen/history.
export function psResult(screen) {
  const lines = Array.from({ length: screen.rows }, (_, r) => screen.text(r).trim());
  const command = lines.lastIndexOf('/ps');
  const title = lines.lastIndexOf(CLIS.codex.ps.title);
  if (command < 0 || title <= command) return 'unknown';
  const body = lines.slice(title + 1);
  const prompt = body.findIndex(x => x.startsWith(CLIS.codex.input.mark));
  const result = (prompt < 0 ? body : body.slice(0, prompt)).map(x => x.replace(/^•\s*/, '')).filter(Boolean);
  if (!result.length) return 'unknown';
  return result.length === 1 && result[0] === CLIS.codex.ps.empty ? 'empty' : 'listed';
}
