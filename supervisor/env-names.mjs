// env-names.mjs — 환경변수 옛 이름 표와 검사.
//
// 09-28 에 BANDI_·KOEX_ 접두를 SUPERVISOR_ 로 바꿨다(감사 B-8). 받는 사람에게 옛 접두는 뜻이 없다.
// 옛 이름을 조용히 무시하면 설정 파일·로그 위치가 말없이 기본값으로 돌아간다 — 그래서 supervisor 와
// 설치 스크립트는 옛 이름을 보면 새 이름을 알려 주며 멈춘다. 옛 이름을 같이 읽는 한 판은 두지 않았다.
// 둘을 같이 읽으면 어느 쪽이 이겼는지가 또 하나의 조용한 분기가 된다.
//
// 훅(hooks/hook.mjs)은 이 파일을 안 쓴다. 도구를 쓸 때마다 불려서 멈추면 안 되고, 접두만 보고
// 한 번 기록한다.
//
//   node supervisor/env-names.mjs [<.env 경로>...]   옛 이름이 있으면 알리고 exit 2, 없으면 조용히 0

import { readFileSync } from 'node:fs';
import process from 'node:process';
import { isMain } from './is-main.mjs';

/**
 * 옛 이름 → 새 이름. 표에 없는데 옛 접두(OLD_PREFIX)로 시작하는 이름은 기능째 없어진 것이다 —
 * 09-28 에 hooks/handoff.mjs·PreCompact 스냅샷·report 의 로컬 모델 설명을 뺄 때 같이 빠진 것들.
 * 그 이름들을 여기 나열하지 않는다. 로컬 모델 서버 이름이 섞여 있어 업체 이름 가드에 걸리고,
 * 접두로 잡으면 목록이 모자랄 일도 없다.
 */
export const RENAMED = Object.freeze({
  BANDI_BACKENDS: 'SUPERVISOR_CONFIG',
  BANDI_PRESETS: 'SUPERVISOR_PRESETS',
  BANDI_SUPERVISOR_LOG: 'SUPERVISOR_LOG',
  BANDI_PROJECT_DIR: 'SUPERVISOR_TRANSCRIPT_DIR',
  BANDI_SETTINGS: 'SUPERVISOR_HOOK_SETTINGS',
  KOEX_LOG_DIR: 'SUPERVISOR_HOOK_LOG_DIR',
  KOEX_DISABLE: 'SUPERVISOR_HOOK_DISABLE',
});

export const OLD_PREFIX = /^(BANDI|KOEX)_/;

/** 옛 이름이면 새 이름(없어졌으면 null), 옛 이름이 아니면 undefined. */
export function renamedTo(name) {
  if (Object.hasOwn(RENAMED, name)) return RENAMED[name];
  return OLD_PREFIX.test(name) ? null : undefined;
}

/**
 * .env 본문에서 켜져 있는 이름. 순수 함수. 주석 줄은 뺀다 — .env.example 처럼 꺼 둔 줄은 안 읽힌다.
 * @returns {string[]}
 */
export function namesInEnvFile(text) {
  const names = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m) names.push(m[1]);
  }
  return names;
}

/**
 * 옛 이름을 찾는다. 순수 함수.
 * @param {object} o
 * @param {object} o.env               process.env 같은 것
 * @param {{file: string, text: string}[]} [o.files]  읽어 둔 .env 들
 * @returns {{name: string, to: string|null, where: string}[]}
 */
export function findOldNames({ env = {}, files = [] } = {}) {
  const found = [];
  for (const name of Object.keys(env).sort()) {
    const to = renamedTo(name);
    if (to !== undefined) found.push({ name, to, where: '환경변수' });
  }
  for (const { file, text } of files) {
    for (const name of namesInEnvFile(text)) {
      const to = renamedTo(name);
      if (to !== undefined) found.push({ name, to, where: file });
    }
  }
  return found;
}

/** 사람이 읽을 문장. 순수 함수. */
export function describe(found) {
  const lines = ['환경변수 이름이 바뀌었다(09-28). 옛 이름은 읽지 않는다 — 고친 뒤 다시 실행할 것:'];
  for (const f of found) {
    const fix = f.to ? `→ ${f.to} 로 바꾼다` : '→ 없어진 기능이다. 지운다';
    lines.push(`  ${f.name}  ${fix}  (${f.where})`);
  }
  return lines.join('\n');
}

/** 있으면 읽고 없으면 건너뛴다. 못 읽는 것은 없는 것과 다르다 — 던진다. */
export function readEnvFiles(paths) {
  const out = [];
  for (const file of [...new Set(paths)]) {
    let text;
    try {
      text = readFileSync(file, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') continue;
      throw new Error(`env-names: ${file} 을 못 읽었다 (${e.code ?? e.message})`);
    }
    out.push({ file, text });
  }
  return out;
}

if (isMain(import.meta.url)) {
  try {
    const found = findOldNames({ env: process.env, files: readEnvFiles(process.argv.slice(2)) });
    if (found.length > 0) {
      process.stderr.write(`${describe(found)}\n`);
      process.exitCode = 2;
    }
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    process.exitCode = 2;
  }
}
