import { dirname, join } from 'node:path';
import { ScreenTail, readDialog, readInputLine } from './screen-model.mjs';

// Consume keys up to the first output without the dialog/menu, using the relay's sequence, never wall time.
export function dialogKeyBase(state, line, dialog, epoch) {
  state ??= { open: false, base: null };
  if (!Number.isSafeInteger(epoch) || epoch < 0) return state;
  if (dialog || line?.why === 'menu' || line?.why === 'dialog') return { ...state, open: true };
  if (state.open && line) return { open: false, base: { epoch } };
  return state;
}

// output-order.ndjson pairs a capture byte boundary with the input sequence held by the relay at that write.
// A status.json may lag either stream. Replaying these boundaries also preserves dialogs inside one polling interval.
export class DialogScreenTail extends ScreenTail {
  constructor(file, shapes) {
    super(file); this.shapes = shapes; this.orderFile = join(dirname(file), 'output-order.ndjson');
    this.orderOffset = 0; this.partial = ''; this.queue = []; this.keys = null; this.keyBase = null;
    this.ordered = false; this.orderError = false; this.lastEnd = 0; this.lastEpoch = 0;
  }
  poll(size, read) {
    let chunk;
    try { chunk = read(this.orderFile, this.orderOffset); this.ordered = true; }
    catch (error) {
      // Legacy fixture bridges do not write ordering metadata. A broken established stream never falls back.
      if (!this.ordered && error.code === 'ENOENT') return super.poll(size, read);
      this.ordered = true;
      this.orderError = true;
      return this.screen;
    }
    if (this.orderError) return this.screen;
    if (chunk?.length) {
      this.orderOffset += chunk.length;
      this.partial += chunk.toString('utf8');
      const lines = this.partial.split('\n'); this.partial = lines.pop();
      for (const line of lines) {
        try { this.queue.push(JSON.parse(line)); } catch { this.orderError = true; return this.screen; }
      }
    }
    const frames = [];
    while (this.queue.length) {
      const r = this.queue[0];
      if (!Number.isSafeInteger(r.end) || r.end <= this.lastEnd || !Number.isSafeInteger(r.epoch) || r.epoch < this.lastEpoch
        || !Number.isInteger(r.rows) || r.rows < 1 || r.rows > 1000 || !Number.isInteger(r.cols) || r.cols < 1 || r.cols > 1000) {
        this.orderError = true; break;
      }
      let bytes;
      try { bytes = read(this.file, this.offset); } catch { break; }
      if (!bytes || bytes.length < r.end - this.offset) break;
      super.poll({ rows: r.rows, cols: r.cols }, () => bytes.subarray(0, r.end - this.offset));
      frames.push(...this.frames);
      const line = readInputLine(this.screen, this.shapes);
      this.keys = dialogKeyBase(this.keys, line, readDialog(this.screen), r.epoch);
      this.keyBase = this.keys?.base ?? null;
      this.lastEnd = r.end; this.lastEpoch = r.epoch; this.queue.shift();
    }
    this.frames = frames;
    return this.screen;
  }
}
