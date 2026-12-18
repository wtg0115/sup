// handoff.mjs — 인계 문서를 만든다.
//
// extract 원본만 던지면 받는 쪽이 "이게 뭐야"가 된다. 앞뒤로 붙일 게 필요하다.
//
// 설계 원칙 셋:
//   벤더 중립   평범한 텍스트여야 한다. 특정 도구 전용 포맷을 쓰면
//               그 도구가 막히는 순간 같이 막힌다
//   요약 안 함  머리말·꼬리말만 여기서 쓰고 본문은 extract 출력 그대로.
//               로컬 모델을 부르면 자원을 다투고 전환이 느려진다
//   사유 명시   threshold / watchdog / crash / manual 중 무엇인지 본문에 넣는다.
//               특히 watchdog 이면 다음 백엔드가 같은 벽에 안 박게 알려야 한다

import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const EXTRACT = fileURLToPath(new URL('../hooks/extract.mjs', import.meta.url));
const EXTRACT_TIMEOUT_MS = 30000;
const MAX_BODY_CHARS = 60000;
// hooks/extract.mjs 가 자르는 폭. 그 파일은 불러오면 바로 돌아서 import 하지 못한다 — 값을 맞춰 둔다.
// test/handoff.test.mjs 가 두 파일의 값이 같은지 본다
export const ASSISTANT_CLIP = 300;
export const USER_CLIP = 500;
export const TABLE_RUN_MIN = 4;

export const REASONS = ['threshold', 'watchdog', 'crash', 'manual'];

/**
 * 세션 id 로 transcript 파일 경로를 만든다.
 *
 * @param {string} dir        platform.transcriptDir() 이 준 절대 경로
 * @param {string} sessionId
 */
export function sessionFileFor(dir, sessionId) {
  if (!dir || !sessionId) return null;
  return join(dir, `${sessionId}.jsonl`);
}

/**
 * 기록 파일을 찾는다. 이름으로 먼저, 안 되면 session id 로 뒤진다.
 *
 * 폴더 이름(names)은 실물 CLI 의 규칙을 흉내 내 계산한 것이다(platform.projectSlug). 규칙이
 * 바뀌거나 계산이 어긋나면 이름으로는 못 찾는다. 세션 파일 이름은 규칙과 무관하게
 * <session id>.jsonl 이라 root 아래 폴더를 한 겹 뒤지면 찾는다. 뒤져서 찾았으면 via 가
 * 'scan' 이다 — 부르는 쪽이 로그에 남겨야 한다. 조용히 메우면 규칙이 어긋난 사실이 묻힌다.
 *
 * @param {string} root      기록 폴더들의 부모 (transcriptDir 결과)
 * @param {string[]} names   기대하는 폴더 이름들, 먼저 볼 것부터
 * @param {string} sessionId
 * @returns {{file: string|null, via: 'name'|'scan'|null, tried: string[]}}
 */
export function findSessionFile(root, names, sessionId) {
  if (!root || !sessionId) return { file: null, via: null, tried: [] };
  const tried = names.map((n) => join(root, n));
  for (const dir of tried) {
    const f = sessionFileFor(dir, sessionId);
    if (existsSync(f)) return { file: f, via: 'name', tried };
  }

  let entries;
  try {
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return { file: null, via: null, tried }; // 뿌리가 없으면 뒤질 것도 없다
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const f = sessionFileFor(join(root, e.name), sessionId);
    if (existsSync(f)) return { file: f, via: 'scan', tried };
  }
  return { file: null, via: null, tried };
}

/**
 * extract 를 세션 파일 직접 지정으로 부른다.
 *
 * --hours 를 쓰지 않는다. supervisor 는 자기가 spawn 한 세션 id 를 아니까
 * 파일 수정 시각으로 짐작할 이유가 없다.
 *
 * @returns {Promise<{ok:boolean, text:string, chars:number, error:string|null}>}
 *          실패해도 던지지 않는다. 전환을 막으면 안 된다
 */
export function runExtract(sessionFile, opts = {}) {
  const exec = opts.execImpl ?? execFile;
  const script = opts.script ?? EXTRACT;

  return new Promise((resolve) => {
    if (!sessionFile) {
      resolve({ ok: false, text: '', chars: 0, error: 'no_session_file' });
      return;
    }
    if (!existsSync(sessionFile)) {
      resolve({ ok: false, text: '', chars: 0, error: 'session_file_missing' });
      return;
    }

    exec(
      process.execPath,
      [script, sessionFile],
      { timeout: EXTRACT_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (err, stdout = '', stderr = '') => {
        const text = String(stdout).trim();
        const stats = parseStats(stderr);
        if (err) {
          resolve({ ok: false, text, chars: text.length, error: err.code ?? err.message, stats });
          return;
        }
        if (text === '') {
          resolve({ ok: false, text: '', chars: 0, error: 'empty', stats });
          return;
        }
        resolve({ ok: true, text, chars: text.length, error: null, stats });
      },
    );
  });
}

/** extract 가 stderr 에 낸 "extract-stats {json}" 줄. 없거나 깨졌으면 null — 0 으로 지어내지 않는다. */
export function parseStats(stderr) {
  const m = /^extract-stats (\{.*\})$/m.exec(String(stderr ?? ''));
  if (!m) return null;
  try {
    const s = JSON.parse(m[1]);
    return s !== null && typeof s === 'object' ? s : null;
  } catch {
    return null;
  }
}

function minutes(ms) {
  const m = Math.round((ms ?? 0) / 60000);
  return m >= 1 ? `${m}분` : `${Math.round((ms ?? 0) / 1000)}초`;
}

/**
 * 이 기록이 무엇인지 사실대로 말한다. 원본이 아니다.
 * 전에는 "대화 기록 원본이다. 요약이 아니라 원본이므로" 라고 했다(09-28 에 고쳤다) — 받는 쪽이
 * 빠진 것을 없었던 것으로 믿게 된다.
 */
function bodyNote({ stats, cutChars, drainCut }) {
  const lines = [
    '아래는 그 세션의 대화를 규칙으로 추린 기록이다. 요약은 아니지만 원본도 아니다:',
  ];
  if (stats) {
    lines.push(
      `- 응답 ${stats.clippedAssistant ?? 0}개를 앞 ${ASSISTANT_CLIP}자에서, 요청 ${stats.clippedUser ?? 0}개를 앞 ${USER_CLIP}자에서 잘랐다`,
      `- 도구 호출 ${stats.toolUse ?? 0}개, 도구 결과 ${stats.toolResult ?? 0}개, 생각 과정 ${stats.thinking ?? 0}개를 뺐다`,
      `- ${TABLE_RUN_MIN}줄 이상 이어진 표 ${stats.tables ?? 0}개를 한 줄로 접었다`,
    );
    if (stats.backgroundNotices) {
      lines.push(`- "백그라운드 알림" ${stats.backgroundNotices}개는 작업이 끝나 깨운 알림이다. 사람이 쓴 지시가 아니다`);
    }
  } else {
    lines.push(
      `- 응답은 앞 ${ASSISTANT_CLIP}자, 요청은 앞 ${USER_CLIP}자에서 자르고, 도구 호출·결과·생각 과정을 빼고, 긴 표를 접는다. 이번에 빠진 개수는 모른다`,
    );
  }
  if (cutChars > 0) lines.push(`- 길이 상한(${MAX_BODY_CHARS}자) 때문에 앞쪽 ${cutChars}자를 잘랐다. 뒤쪽(최근 대화)만 남았다`);
  if (drainCut) {
    lines.push(
      `- 마지막 턴은 끝나기 전에 끊겼다. 넘기기 전 마무리를 ${minutes(drainCut.drain_timeout_ms)} 기다렸는데 안 끝났다 — 마지막 응답과 그 직전의 파일 변경은 미완성일 수 있다`,
    );
  }
  lines.push('파일 상태는 이 기록을 믿지 말고 직접 열어 확인해라. 지금 할 작업에 맞춰 필요한 부분만 읽으면 된다.');
  return lines.join('\n');
}

function reasonLine(reason) {
  switch (reason?.kind) {
    case 'threshold':
      return `사용량 한도에 근접했다 (${reason.window} ${reason.utilization}).`;
    case 'watchdog':
      return `툴 권한 거절이 연속 ${reason.count ?? '여러'}회 나서 중단했다.`;
    case 'crash':
      return `이전 프로세스가 비정상 종료했다 (exit ${reason.code ?? '?'}).`;
    case 'manual':
      return '사용자가 직접 전환을 지시했다.';
    default:
      return '전환 사유가 기록되지 않았다.';
  }
}

function head(from, to, reason, note) {
  const lines = [
    '이전 세션이 중단되어 작업을 이어받는다.',
    reasonLine(reason),
    `직전 백엔드: ${from ?? '알 수 없음'} / 이어받는 쪽: ${to ?? '이 세션'}`,
    '',
  ];

  // 다음 백엔드가 같은 벽에 다시 박으면 또 죽는다. 반드시 알려야 한다.
  if (reason?.kind === 'watchdog') {
    lines.push(
      '주의: 직전 세션은 같은 작업을 권한 층에 막힌 채 여러 번 변형해서 재시도하다 중단됐다.',
      '같은 명령을 다시 시도하지 마라. 막힌 이유를 사용자에게 보고하고 지시를 받아라.',
      '권한 설정 파일을 고치려 하지 마라.',
      '',
    );
  }

  lines.push(bodyNote(note));
  return lines.join('\n');
}

function tail(hasBody) {
  const lines = ['', '---', ''];
  if (hasBody) {
    lines.push(
      '위 기록에서 아직 끝나지 않은 작업을 찾아 이어서 진행해라.',
      '무엇을 이어받았는지 한 줄로 먼저 말하고 시작해라.',
    );
  } else {
    lines.push(
      '대화 기록을 가져오지 못했다. 인계 내용 없이 시작한다.',
      '무엇을 해야 하는지 사용자에게 먼저 물어라.',
    );
  }
  return lines.join('\n');
}

/**
 * 인계 문서를 파일로 남긴다. 실패해도 던지지 않는다 — 남기지 못했다고 전환까지 막지 않는다.
 *
 * 전에는 만들어서 바로 다음 백엔드에 넘기고 사라졌다(09-26). 사람이 "인계가 말이 되는지"를
 * 읽을 수가 없었다.
 *
 * @param {string} dir   run 별 폴더
 * @param {string} name  파일 이름
 * @returns {{file: string|null, bytes: number|null, error: string|null}}
 */
export function saveHandoff(dir, name, text) {
  try {
    mkdirSync(dir, { recursive: true });
    const file = join(dir, name);
    writeFileSync(file, text, 'utf8');
    return { file, bytes: Buffer.byteLength(text, 'utf8'), error: null };
  } catch (e) {
    return { file: null, bytes: null, error: e.code ?? e.message };
  }
}

function missingBanner(sessionFile, error) {
  return [
    '!!! 대화 기록을 못 찾았다 — 이 인계에는 이전 세션의 대화가 없다 !!!',
    `찾아본 곳: ${sessionFile ?? '(경로를 만들지 못했다)'}  이유: ${error ?? '알 수 없음'}`,
    '이전 작업 내용을 짐작해서 이어가지 마라.',
  ].join('\n');
}

/**
 * 인계 문서를 만든다. 다음 백엔드의 첫 프롬프트로 쓸 문자열이다.
 *
 * extract 가 실패하거나 빈 결과를 내도 던지지 않는다. 본문 없이 머리말·꼬리말만으로
 * 문서를 만들고 사실을 로그에 남긴다 — 인계가 안 된다고 전환까지 막으면
 * 한도에 걸린 백엔드에 계속 매달리게 된다.
 *
 * @param {object} o
 * @param {string|null} o.sessionFile  transcript .jsonl 절대 경로
 * @param {string|null} o.from         직전 백엔드 id
 * @param {string|null} o.to           이어받을 백엔드 id
 * @param {object} o.reason            {kind, ...}
 * @param {object} [o.lookup]          기록 파일을 어떻게 찾았나 — 뒤져서 찾았거나 못 찾았을 때만. make_handoff 줄에 싣는다
 * @param {object} [o.log]             log.mjs 로거. 있으면 extract 결과를 남긴다
 * @param {Function} [o.save]          prompt → {file, bytes, error}. 있으면 문서를 남긴다
 * @returns {Promise<{prompt:string, extract:object}>}
 */
export async function build({ sessionFile, from, to, reason, lookup = null, log, save, drainCut = null, ...opts }) {
  if (reason && !REASONS.includes(reason.kind)) {
    throw new Error(`handoff: 알 수 없는 전환 사유 ${JSON.stringify(reason.kind)}`);
  }

  const extract = await runExtract(sessionFile, opts);

  let body = extract.text;
  let truncated = false;
  let cutChars = 0;
  if (body.length > MAX_BODY_CHARS) {
    // 뒤쪽이 최근 대화다. 이어받는 쪽에 더 쓸모 있다. 얼마나 잘랐는지 머리말이 말한다
    cutChars = body.length - MAX_BODY_CHARS;
    body = body.slice(-MAX_BODY_CHARS);
    truncated = true;
  }

  // 빈 인계가 조용히 나가는 게 최악이다(09-25). 받는 쪽은 "이전 대화가 없었다"와
  // "못 찾았다"를 구분 못 하고, 꼬리말 한 줄은 묻힌다. 첫 줄에 크게 적는다.
  // 로그에는 make_handoff 줄에 싣는다 — 전에는 log_failure 를 따로 남겼는데, 전이가 선언하지 않은
  // action 줄이 되고 정상 전환에 실패가 찍혔다(09-26). extract_ok 와 transcript_missing 이 같은 줄에 있다.

  const parts = extract.ok ? [] : [missingBanner(sessionFile, extract.error), ''];
  parts.push(head(from, to, reason, { stats: extract.stats ?? null, cutChars, drainCut }));
  if (extract.ok) parts.push('', body);
  parts.push(tail(extract.ok));
  const prompt = parts.join('\n');

  // 남길 곳을 받았으면 파일로 남기고, 그 경로와 크기를 make_handoff 줄에 싣는다
  const saved = save ? save(prompt) : { file: null, bytes: null, error: null };

  log?.action({
    action: 'make_handoff',
    backend: from ?? null,
    detail: {
      reason: reason?.kind ?? null,
      extract_ok: extract.ok,
      extract_chars: extract.chars,
      extract_error: extract.error,
      ...(extract.ok ? {} : { transcript_missing: true, session_file: sessionFile ?? null }),
      ...(lookup ? { transcript_lookup: lookup } : {}),
      truncated,
      ...(cutChars ? { truncated_chars: cutChars } : {}),
      ...(extract.stats ? { extract_stats: extract.stats } : {}),
      // drain 상한에 끊고 넘기는 길이면 그 사실과 끊은 결과(09-28 N3)
      ...(drainCut ? { drain_cut: drainCut } : {}),
      handoff_file: saved.file,
      handoff_bytes: saved.bytes,
      ...(saved.error ? { handoff_save_error: saved.error } : {}),
    },
  });

  return { prompt, extract: { ...extract, truncated }, saved };
}
