// secret-redact.mjs — 인계 문서에서 키·비밀번호로 보이는 글자를 가린다(12-24 맥 평가).
//
// 대화에 적은 API 키가 인계 문서에 그대로 남아 다음 CLI 에게 넘어갔다. 인계는 일을 잇기 위한 것이라
// 비밀값 자체는 필요 없다. 모양이 분명한 것(알려진 키 접두사, 개인 키 블록, "이름=값" 꼴)만 가린다.
// 넓게 잡으면 코드가 가려져 인계가 망가진다. 못 잡는 비밀값이 있으니 대화에 적지 않는 게 먼저다.
// 순수 함수다.

const MARK = '[가림]';
// 값 전체가 비밀인 모양
const WHOLE = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\bsk-ant-[A-Za-z0-9_-]{20,}/g,
  /\bsk-(?:proj-|svcacct-)?[A-Za-z0-9_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{40,}/g,
  /\bglpat-[A-Za-z0-9_-]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\bAIza[0-9A-Za-z_-]{35}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
];
// 이름은 두고 값만 가리는 모양: Bearer 토큰, password=…, API_KEY: … 처럼 이름 뒤에 = 나 : 가 오는 것
const BEARER = /\b(Bearer\s+)[A-Za-z0-9._~+/-]{20,}=*/g;
const NAMED = /((?<![A-Za-z0-9])(?:password|passwd|pwd|passphrase|secret|client[_-]?secret|api[_-]?key|access[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|비밀번호|암호)["']?\s*[:=]\s*["']?)([^\s"'`,;<>]{6,})/gi;

/** @returns {{ text: string, count: number }} */
export function redactSecrets(text) {
  let count = 0;
  let out = String(text ?? '');
  for (const re of WHOLE) out = out.replace(re, () => { count += 1; return MARK; });
  out = out.replace(BEARER, (_, head) => { count += 1; return head + MARK; });
  out = out.replace(NAMED, (all, head, value) => {
    if (value === MARK || value.startsWith('[가림')) return all;
    count += 1; return head + MARK;
  });
  return { text: out, count };
}
