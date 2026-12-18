// activity.mjs — 스트림 이벤트에서 "무엇을 했나"를 뽑는다. 순수 함수다.
//
// 파일을 만들었다·고쳤다·읽었다, 명령을 돌렸다, 말했다 — 이 다섯 가지만 안다.
// 파일 내용·명령 출력·말의 전문은 안 뽑는다. 사람이 "지금 뭘 하나"를 알면 되고,
// 전문은 자식의 날것 출력 파일과 대화 기록에 이미 있다.
//
// 이벤트 모양은 백엔드마다 다르다. 그 모양은 설정(backend.activity.rules)에만 있고
// 여기서는 규칙을 적용할 뿐이다. probe 가 필드 이름을 점 경로로 받는 것과 같다.

import { dig } from './probe.mjs';
import { stripVTControlCharacters } from 'node:util';

const ACTIVITY_TYPES = ['stream-event'];

/** 기록할 수 있는 "무엇". 설정의 rules[].what 은 이 중 하나여야 한다. */
export const WHATS = Object.freeze(['write', 'edit', 'delete', 'read', 'run', 'say']);

/** 명령·말은 이 길이에서 자른다. 사람이 한 줄로 읽을 길이다. */
export const MAX_TEXT = 80;
/** 경로는 길어도 자르지 않는 게 낫지만, 이상한 값이 로그를 불리는 건 막는다. */
export const MAX_PATH = 240;

// 비밀값처럼 보이는 것. 틀리게 가려도 잃는 건 명령 몇 글자지만, 못 가리면 로그에 남는다.
// 그래서 넓게 잡는다. 순서가 있다 — 이름=값 꼴을 먼저 가려야 값만 남은 꼴이 안 겹친다.
const SECRET_PATTERNS = [
  // URL 안의 사용자:비밀번호
  [/(:\/\/)[^\s/:@]+:[^\s/@]+@/g, '$1***@'],
  // Authorization 머리
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 ***'],
  // 이름이 비밀스러운 변수·옵션에 붙은 값: KEY=..., "token": "...", --password x, $env:API_KEY = '...'
  [
    /((?:[A-Za-z0-9_]*(?:api[_-]?key|secret|token|passw(?:or)?d|pwd|credential|auth[_-]?key)[A-Za-z0-9_]*)["']?\s*(?:[:=]\s*|\s+(?=["']))["']?)([^\s"'&|;,]{3,})/gi,
    '$1***',
  ],
  [/(--?(?:[a-z0-9]+-)*(?:api-?key|token|secret|password|passwd|pwd)[= ]\s*["']?)([^\s"']{3,})/gi, '$1***'],
  // 잘 알려진 토큰 모양
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, '***'],
  [/\bgh[pousr]_[A-Za-z0-9]{20,}/g, '***'],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, '***'],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, '***'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '***'],
  [/\bAIza[0-9A-Za-z_-]{30,}/g, '***'],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '***'],
  // 이름 없이 떨어진 긴 난수 덩어리. 글자와 숫자가 섞인 32자 이상.
  // - / _ 는 뺀다 — 넣으면 세션 id(UUID)·경로·긴 함수 이름이 가려져 "무엇을 했나"가 안 읽힌다
  [/(?<![A-Za-z0-9+=])(?=[A-Za-z0-9+=]*\d)(?=[A-Za-z0-9+=]*[A-Za-z])[A-Za-z0-9+=]{32,}/g, '***'],
];

/** 비밀값처럼 보이는 조각을 *** 로 바꾼다. */
export function maskSecrets(text) {
  let out = String(text);
  for (const [re, to] of SECRET_PATTERNS) out = out.replace(re, to);
  return out;
}

function clip(text, max) {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** 실패 진단 한 줄. 제어문자를 지우고 활동과 같은 규칙으로 가린 뒤 길이를 제한한다. */
export function stderrTail(raw) {
  const plain = stripVTControlCharacters(String(raw)).replace(/[\p{Cc}\p{Cf}]/gu, '').trim();
  return clip(maskSecrets(plain), MAX_PATH) || null;
}

function firstLine(text) {
  return (
    String(text)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l !== '') ?? ''
  );
}

function unwrap(command, patterns = []) {
  let out = command;
  let matched = false;
  for (const p of patterns) {
    if (typeof p === 'string') {
      if (matched) continue;
      const m = new RegExp(p, 's').exec(out);
      if (m && typeof m[1] === 'string') {
        out = m[1];
        matched = true;
      }
    } else if (matched) {
      // 껍데기를 알아본 명령에만 적용한다. 평범한 명령의 인용 문자는 건드리지 않는다.
      out = out.replace(new RegExp(p.pattern, 'gs'), p.replace);
    }
  }
  return out;
}

/**
 * 뽑은 값을 로그에 남길 모양으로 다듬는다. 가린 뒤에 자른다 — 자르고 가리면
 * 비밀값이 잘린 채로 반쯤 남는다.
 *
 * @returns {string|null} 남길 게 없으면 null
 */
export function tidy(what, raw, rule = {}) {
  if (typeof raw !== 'string') return null;

  if (what === 'run') {
    const cmd = maskSecrets(unwrap(raw.trim(), rule.unwrap)).replace(/\s+/g, ' ').trim();
    return cmd === '' ? null : clip(cmd, MAX_TEXT);
  }
  if (what === 'say') {
    const line = maskSecrets(firstLine(raw)).replace(/\s+/g, ' ');
    return line === '' ? null : clip(line, MAX_TEXT);
  }
  const path = maskSecrets(raw.trim());
  return path === '' ? null : clip(path, MAX_PATH);
}

function matches(subject, match) {
  if (!match) return true;
  return Object.entries(match).every(([path, value]) => dig(subject, path) === value);
}

/**
 * 이벤트 한 줄에서 활동을 뽑는다.
 *
 * 규칙 하나는 이렇게 읽는다: 이 종류의 이벤트에서(event), 이 배열의 원소마다(each, 없으면
 * 이벤트 자체), 이 값들이 맞으면(match), 이 자리의 값(target)을 "무엇"(what)으로 남긴다.
 *
 * @param {object|null} activityCfg  backend.activity. null 이면 항상 [] — 활동을 안 보는
 *                                   백엔드도 정상값이다
 * @param {object} evt               NDJSON 한 줄 파싱 결과
 * @returns {{what: string, target: string}[]}
 * @throws activity.type 이 모르는 값이면 던진다
 */
export function extract(activityCfg, evt) {
  if (activityCfg === null || activityCfg === undefined) return [];

  if (!ACTIVITY_TYPES.includes(activityCfg.type)) {
    throw new Error(`activity: 알 수 없는 activity.type ${JSON.stringify(activityCfg.type)}`);
  }
  if (evt === null || typeof evt !== 'object' || Array.isArray(evt)) return [];

  const out = [];
  for (const rule of activityCfg.rules) {
    if (evt.type !== rule.event) continue;

    let subjects = [evt];
    if (rule.each) {
      const list = dig(evt, rule.each);
      if (!Array.isArray(list)) continue; // 이 줄에는 그 배열이 없다. 대부분 그렇다
      subjects = list;
    }

    for (const s of subjects) {
      if (s === null || typeof s !== 'object' || !matches(s, rule.match)) continue;
      const target = tidy(rule.what, dig(s, rule.target), rule);
      if (target !== null) out.push({ what: rule.what, target });
    }
  }
  return out;
}
