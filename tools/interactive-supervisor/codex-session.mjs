// codex-session.mjs — finding and following a Codex session: the rollout tailer, which rollout is this run's, the native
// executable. Moved out of tools/interactive-spike/codex-live.mjs (11-10, check 5.1 #1): the product imports nothing from the
// spike; the spike's own launcher (codex-live.mjs) imports this.
import { existsSync, openSync, closeSync, readSync, readdirSync, statSync, realpathSync } from 'node:fs';
import { resolve, join, isAbsolute } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { privateKey } from './codex-live-model.mjs';
import {platform} from './platform.mjs';

export const MAX_LINE = 8 * 1024 * 1024;

// Byte-offset tailer: partial JSON and multibyte characters remain buffered until newline.
export class JsonlTail {
  constructor(file, accept, fault, maxLine = MAX_LINE) {
    Object.assign(this, { file, accept, fault, maxLine, offset: 0, pending: '', discard: false, failed: false, decoder: new StringDecoder('utf8') });
  }
  poll() {
    if (this.failed) return;
    let fd;
    try {
      const size = statSync(this.file).size;
      if (size < this.offset) throw new Error('truncated');
      fd = openSync(this.file, 'r');
      const chunk = Buffer.alloc(64 * 1024);
      const limit = Math.min(size, this.offset + 4 * 1024 * 1024);
      while (this.offset < limit) {
        const count = readSync(fd, chunk, 0, Math.min(chunk.length, limit - this.offset), this.offset);
        if (!count) break;
        this.offset += count;
        const parts = this.decoder.write(chunk.subarray(0, count)).split('\n');
        parts.forEach((part, i) => {
          if (!this.discard) this.pending += part;
          if (this.pending.length > this.maxLine) { this.pending = ''; this.discard = true; this.fault('oversized-line'); }
          if (i < parts.length - 1) {
            if (!this.discard && this.pending.trim()) {
              let value;
              try { value = JSON.parse(this.pending); } catch { this.fault('invalid-json'); }
              if (value) this.accept(value);
            }
            this.pending = ''; this.discard = false;
          }
        });
      }
    } catch { this.failed = true; this.fault('rollout-unavailable'); }
    finally { if (fd !== undefined) closeSync(fd); }
  }
  finish() { this.poll(); if (this.pending.trim() || this.discard) this.fault('incomplete-final-line'); }
}

export function sessionMatch(meta, cwd, launchedAt, now = Date.now()) {
  const p = meta?.payload;
  if (meta?.type !== 'session_meta' || !p || typeof p.cwd !== 'string' || typeof p.id !== 'string') return null;
  if (resolve(p.cwd) !== resolve(cwd) || p.source !== 'cli') return null;
  const time = Date.parse(p.timestamp ?? meta.timestamp);
  if (!Number.isFinite(time) || time < launchedAt - 2000 || time > now + 10_000) return null;
  // The version as the session wrote it (a short dotted number only); callers decide whether they accept it.
  const version = typeof p.cli_version === 'string' && /^\d+\.\d+\.\d+$/.test(p.cli_version) ? p.cli_version : 'unknown';
  return { key: privateKey(p.id), started_ms: time, version };
}

export function listRollouts(sessionsRoot, startedAt, now = Date.now()) {
  const days = new Set([startedAt - 86_400_000, startedAt, now, now + 86_400_000].map(ms => new Date(ms).toISOString().slice(0, 10).replaceAll('-', '/')));
  return [...days].flatMap(day => {
    const dir = join(sessionsRoot, day);
    try { return readdirSync(dir).filter(n => n.startsWith('rollout-') && n.endsWith('.jsonl')).map(n => join(dir, n)); }
    catch (error) { if (error.code === 'ENOENT') return []; throw new Error('Cannot list session directory'); }
  });
}

// The native executable and a subscription-only environment, without any version check. The interactive supervisor runs
// any version and decides on it itself (cli-adapters.mjs versions); the spike's own entry points stay pinned (its codex-live.mjs).
export function nativeCodex(executable) {
  if(platform.requireNativeExecutable){const native=executable&&isAbsolute(executable)?platform.findNative('codex',{explicit:executable}):null;if(!native)throw new Error('Provide the native Codex executable absolute path');executable=native;}
  else if (!executable || !isAbsolute(executable) || !existsSync(executable) || /\.(cmd|bat|ps1)$/i.test(executable)) throw new Error('Provide the native Codex executable absolute path');
  const conflicts = ['OPENAI_API_KEY', 'CODEX_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_API_BASE', 'CODEX_ACCESS_TOKEN'].filter(k => process.env[k]);
  if (conflicts.length) throw new Error('Subscription test refuses provider overrides: ' + conflicts.join(', '));
  return realpathSync(executable);
}
