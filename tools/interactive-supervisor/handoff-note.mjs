import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildHandoff, codexExcerpt, interruptedLine, fence } from './handoff-doc.mjs';

// The document itself is handoff-doc.mjs — the same code the preview tool runs (10-21 decision).
export { codexExcerpt, interruptedLine };

// reason: { kind: threshold|warned|limit|background-timeout|manual, threshold?, usage? } — what the runtime saw when it decided.
// interrupted: { background, why } when the switch went ahead while background tasks were still running (limit or the
// 30-minute wait, 10-20 decision B). Only the count goes in — never what the tasks were.
// extras: (info) → { sections, tail, cuts } — the progress record (checkpoint.mjs), handed through unchanged.
// draft: what was left half-written in the input line and cleared before the switch (10-21, the person was away). It goes
// first and says plainly that nobody sent it.
export function draftSection(text) {
  return { title: '사용자가 쓰다 만 입력 (전환 직전 입력창에 있던 글 — 보내지 않은 채 옮기고 지웠다)',
    lines: ['사람이 보낸 지시가 아니다. 이대로 실행하지 말고, 이어갈 일과 관계있으면 사용자에게 확인해라.', fence(text)] };
}
export async function writeHandoff({ folder, generation, from, to, project, taskFile, transcript, adapter, interrupted = null, reason = null,
  extras = null, draft = null, gitRun, extractOpts }) {
  const task = taskFile ? readFileSync(taskFile, 'utf8') : null;
  if (task !== null && Buffer.byteLength(task) > 65536) throw new Error('현재 작업 파일이 너무 커. 64 KiB 이내로 정리해 줘.');
  const { text, cuts, hasTranscript } = await buildHandoff(folder, { generation, from, to, project, transcript: transcript ?? null, adapter,
    reason: { kind: 'unknown', ...(reason ?? {}), forcedBackground: interrupted }, task, gitRun, extractOpts,
    extras: draft || extras ? info => { const e = extras ? extras(info) : { sections: [], tail: null, cuts: [] };
      return { ...e, sections: [...(draft ? [draftSection(draft)] : []), ...e.sections] }; } : null });
  const file = join(folder, `handoff-${generation}.md`);
  writeFileSync(file, text, { encoding: 'utf8', flag: 'wx' });
  const limitation = (hasTranscript ? '규칙으로 추린 기록이며 원본 전체가 아니다.' : '이전 세션의 대화 기록을 못 읽었다.')
    + (cuts.length ? ' 잘림: ' + cuts.join(', ') : '');
  return { file, has_transcript: hasTranscript, limitation, chars: text.length };
}
