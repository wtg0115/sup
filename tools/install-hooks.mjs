#!/usr/bin/env node
// install-hooks.mjs — 사용자 설정 파일에 훅 배선을 더한다.
//
// 설치 스크립트 둘(install.sh / install.ps1)이 이걸 부른다. 병합 로직을 셸마다
// 다시 쓰지 않는다 — JSON 을 sh 로 다루려면 jq 같은 게 필요한데 그건 의존성이고,
// PowerShell 과 sh 에 같은 로직을 두 벌 두면 한쪽만 고쳐지는 날이 온다.
// Node 는 어차피 이 프로젝트의 요구사항이라 여기 두는 게 공짜다.
//
//   node tools/install-hooks.mjs            더한다
//   node tools/install-hooks.mjs --check    무엇이 바뀔지만 보고 안 쓴다
//   node tools/install-hooks.mjs --remove   이 저장소가 건 훅만 걷어낸다
//
// 이 파일이 깨지면 훅이 통째로 안 돈다. 그래서:
//   - 기존 파일을 덮어쓰지 않는다. 읽어서 병합한다
//   - 쓰기 전에 백업한다
//   - 쓴 내용을 다시 읽어 파싱해보고, 안 되면 백업으로 되돌린다

import { readFileSync, writeFileSync, existsSync, mkdirSync, copyFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isMain } from '../supervisor/is-main.mjs';

const REPO = resolve(fileURLToPath(new URL('..', import.meta.url)));
const HOOK = join(REPO, 'hooks', 'hook.mjs');

// 훅을 걸 이벤트. matcher 가 있는 둘만 도구를 가린다 — PermissionDenied 는 어느 도구의 거절이든 받는다.
// 09-28 에 StopFailure·Notification·PreCompact 를 뺐다. 쓰기만 하고 읽는 쪽이 없었다(감사 A5-5~7).
const EVENTS = [
  { event: 'PreToolUse', matcher: 'Bash|PowerShell' },
  { event: 'PostToolUse', matcher: 'Bash|PowerShell' },
  { event: 'PermissionDenied', matcher: null },
];

const TIMEOUT_SEC = 10;

function settingsPath() {
  return process.env.SUPERVISOR_HOOK_SETTINGS ?? join(homedir(), '.claude', 'settings.json');
}

/** 이 저장소의 훅을 부르는 명령인가. 경로 구분자와 따옴표 차이를 흡수한다. */
function isOurs(command) {
  if (typeof command !== 'string') return false;
  const norm = command.replace(/\\/g, '/').toLowerCase();
  return norm.includes(HOOK.replace(/\\/g, '/').toLowerCase());
}

function commandFor() {
  // 경로에 공백이 있을 수 있어 따옴표로 감싼다. 슬래시로 통일한다 — 양쪽 OS 에서 다 먹는다.
  return `node "${HOOK.replace(/\\/g, '/')}"`;
}

function load(path) {
  if (!existsSync(path)) return { json: {}, raw: null };
  const raw = readFileSync(path, 'utf8');
  // BOM 이 붙어 있으면 JSON.parse 가 던진다.
  const text = raw.replace(/^\uFEFF/, '');
  if (text.trim() === '') return { json: {}, raw };
  try {
    const json = JSON.parse(text);
    if (json === null || typeof json !== 'object' || Array.isArray(json)) {
      throw new Error('최상위가 객체가 아니다');
    }
    return { json, raw };
  } catch (e) {
    throw new Error(
      `설정 파일을 읽을 수 없다: ${path}\n  ${e.message}\n` +
        '  이 파일이 깨진 상태라면 손대지 않는 게 낫다. 고친 뒤 다시 실행할 것.',
    );
  }
}

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * hooks 트리의 자료형을 본다. 틀리면 던진다 — 고치지 않고, 쓰지 않고 멈춘다.
 *
 * 전에는 hooks 가 배열이면 이벤트 키를 배열에 속성으로 붙였고, JSON 으로 쓰면 그 키가 사라지는데도
 * "훅을 걸었다"고 했다(09-28 외부 감사 N11). entry.hooks 가 문자열이면 우리 훅이 없다고 보고 하나 더 걸었다.
 * 없는 hooks 는 정상이다(아직 아무 훅도 없는 설정).
 */
function checkShape(json) {
  if (!('hooks' in json)) return;
  const hooks = json.hooks;
  if (!isPlainObject(hooks)) {
    throw new Error(`hooks 가 객체가 아니다(${hooks === null ? 'null' : Array.isArray(hooks) ? '배열' : typeof hooks}). 손대지 않고 멈춘다.`);
  }
  for (const [event, list] of Object.entries(hooks)) {
    if (!Array.isArray(list)) throw new Error(`hooks.${event} 가 배열이 아니다. 손대지 않고 멈춘다.`);
    list.forEach((entry, i) => {
      if (!isPlainObject(entry)) throw new Error(`hooks.${event}[${i}] 가 객체가 아니다. 손대지 않고 멈춘다.`);
      if (!Array.isArray(entry.hooks)) throw new Error(`hooks.${event}[${i}].hooks 가 배열이 아니다. 손대지 않고 멈춘다.`);
      entry.hooks.forEach((h, j) => {
        if (!isPlainObject(h)) throw new Error(`hooks.${event}[${i}].hooks[${j}] 가 객체가 아니다. 손대지 않고 멈춘다.`);
      });
    });
  }
}

/**
 * 한 이벤트 목록에서 우리 명령만 뺀다. 같은 entry 의 다른 훅과 matcher 같은 키는 둔다.
 * entry 의 hooks 가 비었을 때만 entry 를 지운다. 전에는 우리 명령이 섞인 entry 를 통째로 지워
 * 남이 같은 entry 에 건 훅까지 사라졌다(09-28 외부 감사 N2).
 * @returns {boolean} 뺀 게 있나
 */
function stripOurs(hooks, event) {
  let changed = false;
  const kept = [];
  for (const entry of hooks[event]) {
    const rest = entry.hooks.filter((h) => !isOurs(h.command));
    if (rest.length === entry.hooks.length) {
      kept.push(entry);
      continue;
    }
    changed = true;
    if (rest.length > 0) kept.push({ ...entry, hooks: rest });
  }
  if (kept.length > 0) hooks[event] = kept;
  else delete hooks[event];
  return changed;
}

/**
 * hooks 트리에 우리 항목을 더한다. 남의 항목은 건드리지 않는다.
 *
 * EVENTS 에 없는 이벤트에 걸린 우리 훅은 걷어낸다. 이벤트를 줄였을 때 설치를 다시 돌리면
 * 설정이 저절로 따라오게 하려는 것이다(09-28 에 여섯에서 셋으로 줄었다).
 * 이미 우리 훅이 걸린 이벤트는 그대로 둔다. 저장소를 옮겨 경로가 바뀐 훅은 isOurs 가 못 알아본다 —
 * 그때는 옛 경로의 설치에서 --remove 를 먼저 돌린다.
 * @returns {{added: string[], kept: string[], removed: string[]}}
 */
function merge(json) {
  checkShape(json);
  const cmd = commandFor();
  const added = [];
  const kept = [];
  const removed = [];

  const hooks = (json.hooks ??= {});
  const wanted = new Set(EVENTS.map((e) => e.event));

  for (const event of Object.keys(hooks)) {
    if (!wanted.has(event) && stripOurs(hooks, event)) removed.push(event);
  }

  for (const { event, matcher } of EVENTS) {
    const list = (hooks[event] ??= []);
    if (list.some((entry) => entry.hooks.some((h) => isOurs(h.command)))) {
      kept.push(event);
      continue;
    }
    list.push({
      ...(matcher ? { matcher } : {}),
      hooks: [{ type: 'command', command: cmd, timeout: TIMEOUT_SEC }],
    });
    added.push(event);
  }

  return { added, kept, removed };
}

/** 우리 훅만 걷어낸다. 남의 훅과 키는 남긴다. hooks 가 다 비었을 때만 hooks 키를 지운다. */
function unmerge(json) {
  checkShape(json);
  const removed = [];
  const hooks = json.hooks;
  if (hooks === undefined) return { removed };

  for (const event of Object.keys(hooks)) {
    if (stripOurs(hooks, event)) removed.push(event);
  }
  if (Object.keys(hooks).length === 0) delete json.hooks;
  return { removed };
}

function backup(path) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = `${path}.bak-${stamp}`;
  copyFileSync(path, dest);
  return dest;
}

function writeSafely(path, json, hadFile) {
  const text = JSON.stringify(json, null, 2) + '\n';

  // 쓰기 전에 우리가 만든 것부터 파싱해본다. 여기서 걸리면 파일에 손도 안 댄다.
  JSON.parse(text);

  const saved = hadFile ? backup(path) : null;
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, 'utf8');

  // 쓴 것을 다시 읽어 확인한다. 인코딩이나 중간에 끊긴 쓰기까지 잡는다.
  try {
    JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
  } catch (e) {
    if (saved) copyFileSync(saved, path);
    throw new Error(`쓴 파일이 다시 안 읽힌다. 백업으로 되돌렸다.\n  ${e.message}`);
  }
  return saved;
}

function main(argv) {
  const check = argv.includes('--check');
  const remove = argv.includes('--remove');
  const path = settingsPath();

  if (!existsSync(HOOK)) {
    process.stderr.write(`훅 파일이 없다: ${HOOK}\n`);
    return 1;
  }

  let loaded;
  try {
    loaded = load(path);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 1;
  }
  const { json, raw } = loaded;
  const hadFile = raw !== null;

  if (remove) {
    let removed;
    try {
      ({ removed } = unmerge(json));
    } catch (e) {
      process.stderr.write(`${e.message}\n`);
      return 1;
    }
    if (removed.length === 0) {
      process.stdout.write('걸린 훅이 없다. 바꿀 게 없다.\n');
      return 0;
    }
    if (check) {
      process.stdout.write(`걷어낼 이벤트: ${removed.join(', ')}\n`);
      return 0;
    }
    let saved;
    try {
      saved = writeSafely(path, json, hadFile);
    } catch (e) {
      process.stderr.write(`${e.message}\n`);
      return 1;
    }
    process.stdout.write(`걷어냈다: ${removed.join(', ')}\n백업: ${saved}\n`);
    return 0;
  }

  let result;
  try {
    result = merge(json);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 1;
  }

  if (result.added.length === 0 && result.removed.length === 0) {
    process.stdout.write(`이미 전부 걸려 있다 (${result.kept.length}개). 바꿀 게 없다.\n`);
    return 0;
  }

  // 옛 이벤트를 걷어내는 것도 바뀌는 것이다. --check 에서 안 보이면 사람은 무엇이 사라질지 모른 채 승인한다
  const summary =
    (result.kept.length ? `이미 있는 것: ${result.kept.join(', ')}\n` : '') +
    (result.removed.length ? `걷어낼 옛 이벤트: ${result.removed.join(', ')} (이 저장소의 훅만. 남의 훅은 둔다)\n` : '');

  if (check) {
    process.stdout.write(
      (result.added.length ? `더할 이벤트: ${result.added.join(', ')}\n` : '') + summary + `대상 파일: ${path}\n`,
    );
    return 0;
  }

  let saved;
  try {
    saved = writeSafely(path, json, hadFile);
  } catch (e) {
    process.stderr.write(`${e.message}\n`);
    return 1;
  }

  process.stdout.write(
    (result.added.length ? `훅을 걸었다: ${result.added.join(', ')}\n` : '') +
      summary.replace('걷어낼 옛 이벤트', '걷어낸 옛 이벤트') +
      (saved ? `백업: ${saved}\n` : `새로 만들었다: ${path}\n`),
  );
  return 0;
}

export { merge, unmerge, isOurs, checkShape, EVENTS };

// 링크를 지나는 경로로 불려도 돌게 realpath 로 대조한다(is-main.mjs). 전에는 여기서 조용히
// 아무것도 안 해서, junction 경로의 install.ps1 이 훅을 안 건 채 "통과"로 끝났다(09-25).
if (isMain(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
