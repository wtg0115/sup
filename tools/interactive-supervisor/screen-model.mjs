// screen-model.mjs — rebuilds the terminal screen from the relay's output (output.ansi) to read the CLI's input line (10-21).
//
// No dependency: ConPTY repaints with absolute moves (CUP), line/char erases (EL, ECH), cursor-forward and SGR — measured
// over the 10-19·10-21 captures (21 files: m 7791, ?2026 h/l 6401, K 6161, H 4881, C 1752, X 106, J 36, ?1049 15). A full
// emulator is not needed for that; what is not modelled (scroll regions, insert/delete lines) is listed in KB B29.8.
// Cells keep the character and two style facts only: dim (SGR 2) and the foreground colour, enough to tell a typed
// character from the grey placeholder or suggestion drawn in the same place.

import { DIALOGS, inputShapes } from './cli-adapters.mjs';

const WIDE = [[0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x23e9, 0x23ec], [0x23f0, 0x23f0], [0x23f3, 0x23f3], [0x25fd, 0x25fe],
  [0x2614, 0x2615], [0x2648, 0x2653], [0x267f, 0x267f], [0x2693, 0x2693], [0x26a1, 0x26a1], [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5],
  [0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea], [0x26f2, 0x26f3], [0x26f5, 0x26f5], [0x26fa, 0x26fa], [0x26fd, 0x26fd], [0x2705, 0x2705],
  [0x270a, 0x270b], [0x2728, 0x2728], [0x274c, 0x274c], [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797], [0x27b0, 0x27b0],
  [0x27bf, 0x27bf], [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55], [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff],
  [0xa000, 0xa4cf], [0xa960, 0xa97f], [0xac00, 0xd7a3], [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6],
  [0x1f300, 0x1f64f], [0x1f680, 0x1f6ff], [0x1f900, 0x1f9ff], [0x20000, 0x3fffd]];
/** Terminal cell width of one code point: 0 (combining, zero-width), 1 or 2 (East Asian wide, most emoji). */
export function cellWidth(cp) {
  if (cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0xfe0f || (cp >= 0x0300 && cp <= 0x036f) || (cp >= 0x1160 && cp <= 0x11ff)) return 0;
  for (const [a, b] of WIDE) { if (cp < a) return 1; if (cp <= b) return 2; }
  return 1;
}

const blank = () => ({ ch: ' ', dim: false, fg: null });
class Grid {
  constructor(rows, cols) { this.rows = rows; this.cols = cols; this.lines = Array.from({ length: rows }, () => []); }
  line(r) { return this.lines[r] ??= []; }
}

/**
 * Feed it bytes as text (UTF-8 decoded); read rows back. rows/cols: the terminal size (the relay reports it; for old
 * captures inferSize estimates it from the moves).
 */
export class Screen {
  constructor({ rows = 50, cols = 120 } = {}) {
    this.rows = rows; this.cols = cols;
    this.main = new Grid(rows, cols); this.alt = new Grid(rows, cols); this.g = this.main;
    this.r = 0; this.c = 0; this.wrap = false; this.saved = null;
    this.style = { dim: false, fg: null };
    this.pending = '';
  }
  feed(text) {
    const s = this.pending + text; this.pending = '';
    let i = 0;
    while (i < s.length) {
      const ch = s[i];
      if (ch === '\x1b') {
        const rest = s.slice(i);
        let m = /^\x1b\[([?>=<]?)([\d;:]*)([ -/]*)([@-~])/.exec(rest);
        if (m) { this.csi(m[1], m[2], m[3], m[4]); i += m[0].length; continue; }
        m = /^\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/.exec(rest) ?? /^\x1bP[^\x1b]*\x1b\\/.exec(rest);
        if (m) { i += m[0].length; continue; }
        if (rest.length >= 2 && rest[1] !== '[' && rest[1] !== ']' && rest[1] !== 'P') {
          if (rest[1] === '7') this.saved = { r: this.r, c: this.c }; else if (rest[1] === '8' && this.saved) ({ r: this.r, c: this.c } = this.saved);
          i += 2; continue;
        }
        // An escape cut by a read boundary: keep it for the next feed (bounded, so garbage cannot pile up).
        if (rest.length < 512) { this.pending = rest; return; }
        i++; continue;
      }
      const cp = s.codePointAt(i), len = cp > 0xffff ? 2 : 1;
      if (cp === 0x0d) { this.c = 0; this.wrap = false; }
      else if (cp === 0x0a) this.lineFeed();
      else if (cp === 0x08) { this.c = Math.max(0, this.c - 1); this.wrap = false; }
      else if (cp === 0x09) this.c = Math.min(this.cols - 1, (Math.floor(this.c / 8) + 1) * 8);
      else if (cp >= 0x20 && cp !== 0x7f) this.print(String.fromCodePoint(cp), cellWidth(cp));
      i += len;
    }
  }
  lineFeed() {
    this.wrap = false;
    if (this.r < this.rows - 1) { this.r++; return; }
    this.g.lines.shift(); this.g.lines.push([]); // the top row scrolls away
  }
  print(ch, width) {
    if (width === 0) return;
    if (this.wrap || this.c + width > this.cols) { this.c = 0; this.lineFeed(); }
    const line = this.g.line(this.r);
    line[this.c] = { ch, dim: this.style.dim, fg: this.style.fg };
    if (width === 2) line[this.c + 1] = { ch: '', dim: this.style.dim, fg: this.style.fg };
    this.c += width;
    if (this.c >= this.cols) { this.c = this.cols - 1; this.wrap = true; }
  }
  erase(r, from, to) { const line = this.g.line(r); for (let c = from; c < to; c++) line[c] = undefined; }
  csi(prefix, params, inter, final) {
    const n = params.split(';').map(x => (x === '' ? null : Number(x.split(':')[0])));
    const p = (k, d) => (n[k] ?? d) || d;
    if (prefix === '?') {
      if ((final === 'h' || final === 'l') && n.some(x => x === 1049 || x === 1047 || x === 47)) {
        if (final === 'h') { this.g = this.alt = new Grid(this.rows, this.cols); this.saved = { r: this.r, c: this.c }; }
        else { this.g = this.main; if (this.saved) ({ r: this.r, c: this.c } = this.saved); }
      }
      return;
    }
    if (prefix || inter) return; // >m, >u, q (cursor shape) … nothing on screen
    // A colour change keeps a pending wrap: ConPTY writes a full-width rule, a colour, then the next row's text.
    if (final !== 'm') this.wrap = false;
    switch (final) {
      case 'H': case 'f': this.r = Math.min(this.rows - 1, p(0, 1) - 1); this.c = Math.min(this.cols - 1, p(1, 1) - 1); break;
      case 'A': this.r = Math.max(0, this.r - p(0, 1)); break;
      case 'B': this.r = Math.min(this.rows - 1, this.r + p(0, 1)); break;
      case 'C': this.c = Math.min(this.cols - 1, this.c + p(0, 1)); break;
      case 'D': this.c = Math.max(0, this.c - p(0, 1)); break;
      case 'E': this.r = Math.min(this.rows - 1, this.r + p(0, 1)); this.c = 0; break;
      case 'F': this.r = Math.max(0, this.r - p(0, 1)); this.c = 0; break;
      case 'G': this.c = Math.min(this.cols - 1, p(0, 1) - 1); break;
      case 'd': this.r = Math.min(this.rows - 1, p(0, 1) - 1); break;
      case 'K': { const m = n[0] ?? 0; if (m === 0) this.erase(this.r, this.c, this.cols); else if (m === 1) this.erase(this.r, 0, this.c + 1); else this.erase(this.r, 0, this.cols); break; }
      case 'J': {
        const m = n[0] ?? 0;
        if (m === 0) { this.erase(this.r, this.c, this.cols); for (let r = this.r + 1; r < this.rows; r++) this.g.lines[r] = []; }
        else if (m === 1) { for (let r = 0; r < this.r; r++) this.g.lines[r] = []; this.erase(this.r, 0, this.c + 1); }
        else for (let r = 0; r < this.rows; r++) this.g.lines[r] = [];
        break;
      }
      case 'X': { const count=Math.max(0,Math.min(this.cols-this.c,p(0,1)));this.erase(this.r,this.c,this.c+count);break; }
      case 'P': { const count=Math.max(0,Math.min(this.cols-this.c,p(0,1))),line=this.g.line(this.r);line.splice(this.c,count);break; }
      case '@': {
        const count=Math.max(0,Math.min(this.cols-this.c,p(0,1))),line=this.g.line(this.r),end=Math.min(this.cols,Math.max(line.length,this.c)+count);
        // Shift only visible cells. Never allocate or spread an array sized by untrusted CSI input.
        for(let c=end-1;c>=this.c+count;c--)line[c]=line[c-count];
        for(let c=this.c;c<this.c+count;c++)line[c]=undefined;
        line.length=end;break;
      }
      case 'm': this.sgr(n); break;
      case 's': this.saved = { r: this.r, c: this.c }; break;
      case 'u': if (this.saved) ({ r: this.r, c: this.c } = this.saved); break;
      default: break; // scroll region (r), insert/delete lines (L/M), tabs … not used by ConPTY in the captures
    }
  }
  sgr(n) {
    if (!n.length) n = [0];
    for (let i = 0; i < n.length; i++) {
      const x = n[i] ?? 0;
      if (x === 0) this.style = { dim: false, fg: null };
      else if (x === 2) this.style.dim = true;
      else if (x === 22) this.style.dim = false;
      else if ((x >= 30 && x <= 37) || (x >= 90 && x <= 97)) this.style.fg = String(x);
      else if (x === 39) this.style.fg = null;
      else if (x === 38 && n[i + 1] === 5) { this.style.fg = '5;' + n[i + 2]; i += 2; }
      else if (x === 38 && n[i + 1] === 2) { this.style.fg = '2;' + n[i + 2] + ';' + n[i + 3] + ';' + n[i + 4]; i += 4; }
      else if (x === 48 && (n[i + 1] === 5 || n[i + 1] === 2)) i += n[i + 1] === 5 ? 2 : 4; // background: not needed
    }
  }
  /** Row r as cells (blank where nothing is). */
  cells(r) { const line = this.g.lines[r] ?? []; return Array.from({ length: this.cols }, (_, c) => line[c] ?? blank()); }
  text(r) { return this.cells(r).map(x => x.ch).join('').replace(/\s+$/, ''); }
}

/**
 * For a capture without a recorded size: rows from the largest absolute move, columns from the longest rule (─ run) —
 * the input box's rules span the full width and ConPTY lets them wrap, so a move-based width would be too small
 * (10-21 124438: moves reached column 86, the rules were 103 wide).
 */
export function inferSize(text) {
  let rows = 0, cols = 0;
  for (const m of text.matchAll(/\x1b\[(\d+)(?:;(\d+))?H/g)) { rows = Math.max(rows, Number(m[1])); if (m[2]) cols = Math.max(cols, Number(m[2])); }
  for (const m of text.matchAll(/─+/g)) cols = Math.max(cols, m[0].length);
  return { rows: Math.max(rows, 10), cols: Math.max(cols, 40) };
}

// A rule line of the input box: mostly ─ across the screen.
const isRule = (text, cols) => { const t = text.trim(); return t.length >= Math.min(20, cols / 2) && /^[─━]+$/.test(t); };
// Grey or dim: a placeholder, a suggestion or a hint, never something typed. Typed text is drawn in the default colour [10-21 captures].
const faint = cell => cell.dim || (cell.fg !== null && /^(90|37|5;(2[3-5]\d|24\d|8|7)|2;1[0-9]{2};1[0-9]{2};1[0-9]{2})$/.test(cell.fg));

/**
 * Reads the input line from the screen. Content is never returned — only whether something is typed, and its length.
 *   empty   the box is there and holds no typed character (a grey placeholder or suggestion does not count)
 *   typed   it holds `length` typed characters (cells)
 *   unknown the box is not where it should be: a dialog, a menu, an unfamiliar layout. Callers treat it as unread.
 *           why: dialog (a window of cli-adapters.mjs; hold: its kind when it is a holding one) · menu (a numbered
 *           selection row) · no-box · no-prompt
 *
 * shapes: the CLI's input box shapes (cli-adapters.mjs inputShapes) — by default every CLI's, tried in table order.
 */
export function readInputLine(screen, shapes = inputShapes(null)) {
  // A window that holds (cli-adapters.mjs hold) is named whatever else the screen shows: Codex's model-switch question draws
  // "› 1. …" where the box is, and read as a menu it was taken for typing (11-11 011450).
  const held = readDialog(screen);
  if (held?.hold) return { state: 'unknown', length: 0, why: 'dialog', hold: held.kind };
  const box = inputBox(screen, shapes);
  if (!box) {
    // One of the CLI's own windows in place of the box (Claude's trust screen draws no box at all).
    if (readDialog(screen)) return { state: 'unknown', length: 0, why: 'dialog' };
    let rules = 0; for (let r = 0; r < screen.rows; r++) if (isRule(screen.text(r), screen.cols)) rules++;
    return { state: 'unknown', length: 0, why: rules < 2 ? 'no-box' : 'no-prompt' };
  }
  // A selection window draws "❯ 1. …" / "› 1. …" — not an input line.
  if (box.menu) return { state: 'unknown', length: 0, why: 'menu' };
  let length = 0;
  for (let r = box.prompt; r < box.bottom; r++) {
    const cells = screen.cells(r).slice(r === box.prompt ? 2 : 0);
    length += cells.filter(cell => cell.ch !== ' ' && cell.ch !== '' && !faint(cell)).length;
  }
  return length ? { state: 'typed', length } : { state: 'empty', length: 0 };
}

const escape = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const menuRow = (text, mark) => new RegExp('^' + escape(mark) + '\\s*\\d+[.)]\\s').test(text);
// The two layouts of cli-adapters.mjs. Each returns { prompt, bottom, menu } rows, or null.
const LAYOUTS = Object.freeze({
  ruled(rows, { mark }, screen) {
    const rules = rows.map((t, r) => (isRule(t, screen.cols) ? r : -1)).filter(r => r >= 0);
    for (let k = rules.length - 1; k > 0; k--) {
      const top = rules[k - 1], bottom = rules[k];
      if (bottom - top < 2 || bottom - top > 12) continue;
      const prompt = rows.findIndex((t, r) => r > top && r < bottom && t.startsWith(mark));
      if (prompt >= 0) return { prompt, bottom, menu: menuRow(rows[prompt], mark) };
    }
    return null;
  },
  footed(rows, { mark, footer, plainMark = false }, screen) {
    const prompt = rows.findLastIndex((t, r) => t.startsWith(mark) && !(plainMark && faint(screen.cells(r)[0])));
    if (prompt < 0) return null;
    if (menuRow(rows[prompt], mark)) return { prompt, bottom: prompt + 1, menu: true };
    let bottom = prompt + 1;
    while (bottom < rows.length && rows[bottom] !== '' && bottom - prompt < 12) bottom++;
    // Below the box only the status line: a "› …" with more drawn under it is a sent prompt in the history.
    return rows.slice(bottom).filter(t => t !== '').length <= footer ? { prompt, bottom, menu: false } : null;
  },
});
/** Where the input box is: { prompt, bottom } rows, or null. Shared by the reading and the text below. */
function inputBox(screen, shapes) {
  const rows = [];
  for (let r = 0; r < screen.rows; r++) rows.push(screen.text(r));
  for (const shape of shapes) { const box = LAYOUTS[shape.layout]?.(rows, shape, screen); if (box) return box; }
  return null;
}

/**
 * The typed text in the input box (grey placeholder and suggestions left out), rows joined by newlines. Only for moving
 * a half-written message into the handoff or counting what to clear — never logged. null when the box cannot be read.
 */
export function readInputText(screen, shapes = inputShapes(null)) {
  const box = inputBox(screen, shapes);
  if (!box || box.menu) return null;
  const lines = [];
  for (let r = box.prompt; r < box.bottom; r++) {
    const cells = screen.cells(r).slice(r === box.prompt ? 2 : 0);
    lines.push(cells.map(cell => (faint(cell) ? ' ' : cell.ch)).join('').replace(/\s+$/, ''));
  }
  while (lines.length && !lines.at(-1)) lines.pop();
  return lines.join('\n');
}

// The option a row is: the row is the option, or the option and its description after a gap of two or more spaces.
const isOption = (row, option) => row === option || (row.startsWith(option) && /^ {2,}\S/.test(row.slice(option.length)));
/** The dialog on screen: { kind, cli, selected: the option with the mark or null, hold? }, or null. Kinds: cli-adapters.mjs. */
export function readDialog(screen, dialogs = DIALOGS) {
  const rows = []; for (let r = 0; r < screen.rows; r++) rows.push(screen.text(r).trim());
  for (const d of dialogs) {
    if (!rows.some(t => t.includes(d.title))) continue;
    const found = d.options.map(o => [o, rows.find(t => isOption(t.replace(/^[›❯]\s*/, ''), o))]).filter(([, t]) => t);
    if (found.length !== d.options.length) continue;
    const mark = found.find(([, t]) => /^[›❯]/.test(t));
    return { kind: d.kind, cli: d.cli, selected: mark ? mark[0] : null, ...(d.hold ? { hold: true } : {}) };
  }
  return null;
}

/**
 * Follows a relay's output.ansi as it grows and keeps the screen up to date. size: the relay's reported cols/rows; a
 * change rebuilds the screen (ConPTY repaints everything after a resize). Never throws: a read failure keeps the last screen.
 */
export class ScreenTail {
  // frames: the byte sizes of what the last poll read, cut at each synchronized-frame end (ESC[?2026l) — for observation only.
  constructor(file) { this.file = file; this.offset = 0; this.decoder = new TextDecoder('utf-8'); this.screen = null; this.size = null; this.frames = []; }
  poll(size, readImpl) {
    const want = size && Number.isFinite(size.rows) && Number.isFinite(size.cols) ? { rows: size.rows, cols: size.cols } : null;
    if (!want) return this.screen;
    if (!this.screen || this.size.rows !== want.rows || this.size.cols !== want.cols) { this.screen = new Screen(want); this.size = want; }
    try {
      const chunk = readImpl(this.file, this.offset);
      this.frames = [];
      if (chunk && chunk.length) {
        this.offset += chunk.length; this.screen.feed(this.decoder.decode(chunk, { stream: true }));
        for (let from = 0; from < chunk.length;) {
          const end = chunk.indexOf('\x1b[?2026l', from);
          const to = end < 0 ? chunk.length : end + 8; this.frames.push(to - from); from = to;
        }
      }
    } catch { }
    return this.screen;
  }
}
