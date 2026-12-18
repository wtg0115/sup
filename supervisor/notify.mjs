// notify.mjs — 사용자에게 알린다. OSC 2(창 제목) + BEL.
//
// 언제 알릴지는 판단하지 않는다. index 가 부르면 쓸 뿐이다.
//
// 채널은 실측으로 골랐다(KB B1.11). 토스트(OSC 9)는 이 터미널에서 안 떴고
// 창 제목(OSC 2)은 한글까지 그대로 통과했다. 제목은 자동으로 복구되지 않는다 —
// 자리를 비운 사이에 알림이 사라지지 않는다는 뜻이라 오히려 장점이다.
//
// TTY 가 아니면 이스케이프를 쓰지 않는다. 파이프나 파일로 흘러가면 제어 문자가
// 그대로 박혀 로그를 읽을 수 없게 된다. 그때 알림은 로그에만 남는다.

import process from 'node:process';

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);

// 사람에게 보이는 출력은 stderr 로 모은다. stdout 은 status 의 JSON 이 쓴다.
function defaultStream() {
  return process.stderr;
}

// C0 제어 문자, DEL, C1 제어 문자.
function isControl(codePoint) {
  return codePoint < 0x20 || (codePoint >= 0x7f && codePoint <= 0x9f);
}

/**
 * 제목에 들어갈 수 없는 제어 문자를 공백으로 바꾼다.
 * ESC 나 BEL 이 섞이면 시퀀스가 중간에 끝나고 나머지가 화면에 새어 나온다.
 * 한글 같은 비ASCII 는 건드리지 않는다.
 */
export function sanitizeTitle(text) {
  let out = '';
  for (const ch of String(text ?? '')) {
    out += isControl(ch.codePointAt(0)) ? ' ' : ch;
  }
  return out.trim();
}

/**
 * 창 제목을 바꾸고 벨을 울리는 문자열. 순수.
 * BEL 이 두 번인 이유: 첫 번째는 OSC 의 종결자라 소리가 안 난다. 두 번째가 실제 벨이다.
 */
export function titleSequence(title) {
  return `${ESC}]2;${sanitizeTitle(title)}${BEL}${BEL}`;
}

/**
 * 이 스트림에 이스케이프를 쓸 수 있나.
 * @returns {'title'|'none'}
 */
export function channelFor(stream = defaultStream()) {
  return stream?.isTTY === true ? 'title' : 'none';
}

/**
 * 깨어날 시각을 제목에 넣을 형태로. 순수.
 *
 * 추정값이면 "~14:30 (추정)" 이다. 표시가 없으면 추정치를 정확한 시각으로 믿고
 * 그 시각에 맞춰 돌아왔다가 헛걸음한다. exact 로 확인된 것만 표시를 뗀다.
 * 오늘이 아니면 날짜를 붙인다 — 긴 창의 reset 은 며칠 뒤일 수 있다.
 *
 * @param {number} at             epoch ms
 * @param {string|null} source    'exact' | 'guess'
 * @param {number} now            epoch ms
 */
export function formatWake(at, source, now) {
  const d = new Date(at);
  const n = new Date(now);
  const p = (v) => String(v).padStart(2, '0');

  const time = `${p(d.getHours())}:${p(d.getMinutes())}`;
  const sameDay =
    d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  const when = sameDay ? time : `${p(d.getMonth() + 1)}/${p(d.getDate())} ${time}`;

  return source === 'exact' ? when : `~${when} (추정)`;
}

/** cooldown 알림 제목. soonest 는 index.earliestReset 의 반환값이다. */
export function cooldownTitle(soonest, now) {
  if (!soonest) return '[supervisor] 전부 소진 · 해제 시각 모름';
  return `[supervisor] 전부 소진 · 해제 ${formatWake(soonest.at, soonest.source, now)}`;
}

/** 복구 불가 알림 제목. */
export function failedTitle() {
  return '[supervisor] 복구 불가 · 개입 필요';
}

/**
 * 알린다. TTY 가 아니면 아무것도 쓰지 않는다.
 *
 * @param {string} title
 * @param {object} [opts]
 * @param {object} [opts.stream]  기본 process.stderr. 테스트가 가짜 TTY 를 넣는다
 * @returns {{channel: 'title'|'none', title: string}}
 */
export function notify(title, { stream = defaultStream() } = {}) {
  const clean = sanitizeTitle(title);
  const channel = channelFor(stream);
  if (channel === 'title') stream.write(titleSequence(clean));
  return { channel, title: clean };
}
