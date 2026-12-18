// config.mjs — 설정 로드, ${} 치환, 스키마 검증.
//
// 검증은 전부 예외를 던진다. 조용한 기본값을 만들지 않는다.
// 설정 오류로 조용히 잘못 도는 게 이 프로젝트에서 반복된 실패 패턴이라
// "일단 돌게 하고 나중에 이상함을 발견하는" 경로를 열어두지 않는다.

import { readFileSync } from 'node:fs';

import { WHATS } from './activity.mjs';

export const SCHEMA_VERSION = '0.2';

// 판이 바뀌면서 손으로 고쳐야 하는 것. 옛 판 설정을 받으면 이걸 대며 멈춘다 — 조용히 옛 모양을
// 읽어 주면 runner 가 모르는 키를 무시한 채 안전 인자 없이 자식을 띄운다.
const MIGRATIONS = {
  '0.1': [
    'safety.permission_mode·allowed_tools 를 지우고 safety.args(자식에게 붙일 인자 배열)로 옮긴다.',
    '  예: "safety": { "args": ["--permission-mode", "auto"] }',
    '  지금까지 spawn.args 에 두던 안전 인자(예: 샌드박스 지정)도 safety.args 로 옮긴다.',
    'kind cli 는 safety.args 가 비어 있으면 안 된다. handoff.via 는 cli 면 arg/stdin, api 면 messages 만 된다.',
    'handoff.transcript_rel 은 via 와 상관없이 cli 백엔드에 쓴다.',
    '바꾼 뒤 schema_version 을 "0.2" 로 올린다. 기본 설정 config/backends.json 이 새 모양의 예다.',
  ],
};

// 백엔드 분기는 kind 와 probe.type 둘로만 한다. id 로 분기하는 곳은 만들지 않는다.
// index 가 kind 별 runner 표를 이 목록과 대조한다. 한쪽만 늘면 테스트가 잡는다.
export const KINDS = ['cli', 'api'];
const PROBE_TYPES = ['stream-event'];
// kind 마다 쓸 수 있는 인계 전달 방식. 다른 조합은 설정을 읽을 때 멈춘다 — 전에는 cli 에 messages 를
// 줘도 검증을 통과하고 띄우는 순간에야 runner 가 던졌다(09-28 외부 감사 N9).
const HANDOFF_VIA_BY_KIND = { cli: ['arg', 'stdin'], api: ['messages'] };
const HANDOFF_VIA = [...new Set(Object.values(HANDOFF_VIA_BY_KIND).flat())];
const PROBE_FIELD_KEYS = ['short', 'long', 'short_reset', 'long_reset'];
const THRESHOLD_KEYS = ['short', 'long'];

const PLACEHOLDER = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

function fail(msg) {
  throw new Error(`config: ${msg}`);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function isNonEmptyString(v) {
  return typeof v === 'string' && v.trim() !== '';
}

function isPositiveInt(v) {
  return Number.isInteger(v) && v >= 1;
}

/**
 * 문자열 안의 ${NAME} 을 env 값으로 바꾼다. 객체·배열은 재귀.
 * 값이 없으면 던진다 — 치환 실패를 빈 문자열로 흘리면 cwd 가 조용히 잘못된 곳을 가리킨다.
 *
 * 없는 걸 전부 모아 한 번에 던진다. 하나씩 알려주면 배포 환경에서 고치고 다시 돌리기를
 * 변수 수만큼 반복한다. 메시지에는 환경변수 이름과 그 값이 들어갈 설정 위치를 같이 적는다 —
 * 이름만 보고는 그게 환경변수인지, 어느 백엔드가 쓰는지 모른다.
 */
export function substitute(value, env) {
  const missing = new Map(); // 이름 → 설정 위치[]
  const out = fill(value, env, '', missing);

  if (missing.size > 0) {
    const list = [...missing].map(([name, at]) => `${name} (${at.join(', ')})`).join(', ');
    fail(`환경변수가 없거나 비어 있어 설정의 \${} 를 못 채웠다 — ${list}. 필요한 변수 목록은 .env.example`);
  }
  return out;
}

// 배열 원소가 id 를 가진 객체면 위치에 붙인다. validate 의 backends[2](id) 표기와 맞춘다.
function labelOf(v) {
  return isPlainObject(v) && isNonEmptyString(v.id) ? `(${v.id})` : '';
}

function fill(value, env, at, missing) {
  if (typeof value === 'string') {
    return value.replace(PLACEHOLDER, (whole, name) => {
      const resolved = env?.[name];
      if (isNonEmptyString(resolved)) return resolved;
      missing.set(name, [...(missing.get(name) ?? []), at || '(최상위)']);
      return whole;
    });
  }
  if (Array.isArray(value)) {
    return value.map((v, i) => fill(v, env, `${at}[${i}]${labelOf(v)}`, missing));
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) out[k] = fill(v, env, at ? `${at}.${k}` : k, missing);
    return out;
  }
  return value;
}

function validateProbe(probe, where) {
  if (probe === null) return; // Tier B 백엔드의 정상값이다. 예외 아님.
  if (!isPlainObject(probe)) fail(`${where}.probe 는 객체이거나 null 이어야 한다`);

  if (!PROBE_TYPES.includes(probe.type)) {
    fail(`${where}.probe.type 이 ${PROBE_TYPES.join('/')} 가 아니다: ${JSON.stringify(probe.type)}`);
  }
  if (!isNonEmptyString(probe.event)) fail(`${where}.probe.event 가 없다`);

  if (!isPlainObject(probe.fields)) fail(`${where}.probe.fields 가 없다`);
  for (const key of PROBE_FIELD_KEYS) {
    if (!isNonEmptyString(probe.fields[key])) fail(`${where}.probe.fields.${key} 가 없다`);
  }

  if (!isPlainObject(probe.threshold)) fail(`${where}.probe.threshold 가 없다`);
  for (const key of THRESHOLD_KEYS) {
    const t = probe.threshold[key];
    if (typeof t !== 'number' || !Number.isFinite(t) || t <= 0 || t > 1) {
      fail(`${where}.probe.threshold.${key} 는 0 초과 1 이하의 수여야 한다: ${JSON.stringify(t)}`);
    }
  }

  // 경고선(10-21). 없어도 된다. 대화형 도구가 이 값에서 모델에게 한 번 알린다 — 전환 기준보다 낮아야 뜻이 있다.
  if (probe.warn === undefined) return;
  if (!isPlainObject(probe.warn)) fail(`${where}.probe.warn 은 객체여야 한다`);
  for (const key of THRESHOLD_KEYS) {
    const w = probe.warn[key];
    if (typeof w !== 'number' || !Number.isFinite(w) || w <= 0 || w > probe.threshold[key]) {
      fail(`${where}.probe.warn.${key} 는 0 초과, 전환 기준(${probe.threshold[key]}) 이하의 수여야 한다: ${JSON.stringify(w)}`);
    }
  }
}

// 활동 규칙. 없어도 된다(undefined·null) — 그러면 그 백엔드는 "무엇을 하나"를 안 남기고
// 생존 신호만 남는다. 다만 있는데 틀린 것은 던진다. 오타 난 규칙은 아무것도 안 뽑아서
// "조용한 백엔드"와 구분이 안 된다.
const ACTIVITY_TYPES = ['stream-event'];

function validateActivity(activity, where) {
  if (activity === undefined || activity === null) return;
  if (!isPlainObject(activity)) fail(`${where}.activity 는 객체이거나 null 이어야 한다`);
  if (!ACTIVITY_TYPES.includes(activity.type)) {
    fail(`${where}.activity.type 이 ${ACTIVITY_TYPES.join('/')} 가 아니다: ${JSON.stringify(activity.type)}`);
  }
  if (!Array.isArray(activity.rules) || activity.rules.length === 0) {
    fail(`${where}.activity.rules 는 비어 있지 않은 배열이어야 한다`);
  }
  activity.rules.forEach((r, i) => {
    const at = `${where}.activity.rules[${i}]`;
    if (!isPlainObject(r)) fail(`${at} 가 객체가 아니다`);
    if (!isNonEmptyString(r.event)) fail(`${at}.event 가 없다`);
    if (!WHATS.includes(r.what)) fail(`${at}.what 이 ${WHATS.join('/')} 가 아니다: ${JSON.stringify(r.what)}`);
    if (!isNonEmptyString(r.target)) fail(`${at}.target 이 없다`);
    if (r.each !== undefined && !isNonEmptyString(r.each)) fail(`${at}.each 가 빈 값이다`);
    if (r.match !== undefined) {
      if (!isPlainObject(r.match) || Object.keys(r.match).length === 0) {
        fail(`${at}.match 는 비어 있지 않은 객체여야 한다`);
      }
    }
    if (r.unwrap !== undefined) {
      if (!Array.isArray(r.unwrap)) {
        fail(`${at}.unwrap 은 정규식 문자열·치환 규칙 배열이어야 한다`);
      }
      for (const p of r.unwrap) {
        const pattern = typeof p === 'string' ? p : p?.pattern;
        if (!isNonEmptyString(pattern) || (typeof p !== 'string' && (!isPlainObject(p) || typeof p.replace !== 'string'))) {
          fail(`${at}.unwrap 은 정규식 문자열 또는 {pattern, replace}여야 한다`);
        }
        try {
          new RegExp(pattern, 'gs');
        } catch (e) {
          fail(`${at}.unwrap 의 정규식이 깨졌다: ${p} (${e.message})`);
        }
      }
    }
  });
}

function validateCliBackend(b, where) {
  // spawn.cwd 가 자식의 방어선을 결정한다. 빠지면 supervisor 자신의 cwd 를 물려받아
  // 프로젝트 규칙이 통째로 미로드인 채로 도는 사고가 난다.
  if (!isPlainObject(b.spawn)) fail(`${where}.spawn 이 없다`);
  if (!isNonEmptyString(b.spawn.cmd)) fail(`${where}.spawn.cmd 가 없다`);
  if (!Array.isArray(b.spawn.args) || b.spawn.args.some((a) => typeof a !== 'string')) {
    fail(`${where}.spawn.args 는 문자열 배열이어야 한다`);
  }
  if (!isNonEmptyString(b.spawn.cwd)) fail(`${where}.spawn.cwd 가 없다`);

  // 자식에 붙는 안전 인자. 플래그 이름은 도구마다 다르므로 코드는 모르고 설정이 전부 준다.
  // 전에는 runner 가 한 도구 전용 플래그(--permission-mode 등)를 직접 붙여, 다른 도구 항목에는
  // 필수 키에 null 말고 넣을 값이 없었다(감사 A2-3). 비어 있으면 던진다 — 안전 인자 없이 도는
  // 자식은 설정 착오로 본다.
  if (!isPlainObject(b.safety)) fail(`${where}.safety 가 없다`);
  for (const old of ['permission_mode', 'allowed_tools']) {
    if (old in b.safety) {
      fail(`${where}.safety.${old} 는 0.1 판 키다. safety.args 에 플래그째 옮긴다 (예: ["--permission-mode", "auto"])`);
    }
  }
  const args = b.safety.args;
  if (!Array.isArray(args) || args.length === 0 || args.some((a) => !isNonEmptyString(a))) {
    fail(`${where}.safety.args 는 비어 있지 않은 문자열 배열이어야 한다: ${JSON.stringify(args)}`);
  }
}

function validateApiBackend(b, where) {
  if (!isNonEmptyString(b.endpoint)) fail(`${where}.endpoint 가 없다`);
  if (!isNonEmptyString(b.model)) fail(`${where}.model 이 없다`);
}

function validateBackend(b, index) {
  const where = `backends[${index}]`;
  if (!isPlainObject(b)) fail(`${where} 가 객체가 아니다`);
  if (!isNonEmptyString(b.id)) fail(`${where}.id 가 없다`);

  const named = `backends[${index}](${b.id})`;

  if (!KINDS.includes(b.kind)) {
    fail(`${named}.kind 가 ${KINDS.join('/')} 가 아니다: ${JSON.stringify(b.kind)}`);
  }

  if (!('priority' in b)) fail(`${named}.priority 가 없다`);
  if (b.priority !== null && (!Number.isInteger(b.priority) || b.priority < 1)) {
    fail(`${named}.priority 는 1 이상의 정수이거나 null 이어야 한다: ${JSON.stringify(b.priority)}`);
  }

  if (!isPlainObject(b.handoff)) fail(`${named}.handoff 가 없다`);
  if (!HANDOFF_VIA.includes(b.handoff.via)) {
    fail(`${named}.handoff.via 가 ${HANDOFF_VIA.join('/')} 가 아니다: ${JSON.stringify(b.handoff.via)}`);
  }
  const vias = HANDOFF_VIA_BY_KIND[b.kind];
  if (!vias.includes(b.handoff.via)) {
    fail(`${named}: kind ${b.kind} 는 handoff.via 로 ${vias.join('/')} 만 쓴다 (지금은 "${b.handoff.via}")`);
  }

  // 홈 기준 transcript 상대 경로. 벤더 고유 조각이라 설정에만 둔다.
  // 이 백엔드의 기록을 다음 백엔드에 넘길 때 읽는 곳이다 — 인계를 어떻게 받는지(via)와는 별개다.
  // 전에는 via 가 arg 일 때만 받았는데, stdin 으로 받는 cli 의 기록도 읽어야 한다(09-28 N16).
  const rel = b.handoff.transcript_rel;
  if (rel !== undefined) {
    if (!isNonEmptyString(rel)) fail(`${named}.handoff.transcript_rel 이 빈 값이다`);
    if (b.kind !== 'cli') fail(`${named}.handoff.transcript_rel 은 cli 백엔드에만 쓴다`);
  }

  if (!('probe' in b)) fail(`${named}.probe 가 없다 (없으면 null 을 명시한다)`);
  validateProbe(b.probe, named);
  validateActivity(b.activity, named);

  if (b.kind === 'cli') validateCliBackend(b, named);
  if (b.kind === 'api') validateApiBackend(b, named);

  // 모의 백엔드라는 표시. 조회 도구가 실물과 모의를 가르는 유일한 근거다.
  // 없으면 화면이 id 를 보고 추측하게 되고, 그러면 id 로 분기하는 코드가 생긴다.
  if (b.mock !== undefined && typeof b.mock !== 'boolean') {
    fail(`${named}.mock 은 true/false 여야 한다: ${JSON.stringify(b.mock)}`);
  }

  const guess = b.cooldown_guess_sec;
  if (guess !== undefined) {
    if (typeof guess !== 'number' || !Number.isFinite(guess) || guess <= 0) {
      fail(`${named}.cooldown_guess_sec 는 양수여야 한다: ${JSON.stringify(guess)}`);
    }
  } else if (b.probe === null && b.priority !== null) {
    // probe 도 없고 추정치도 없으면 cooldown 진입 시 대기 시각을 계산할 방법이 없다.
    fail(`${named} 는 probe 가 null 이므로 cooldown_guess_sec 가 필요하다`);
  }
}

/**
 * 설정 객체를 검증한다. 순수 함수. 문제가 있으면 던진다.
 */
export function validate(cfg) {
  if (!isPlainObject(cfg)) fail('설정이 객체가 아니다');

  if (cfg.schema_version !== SCHEMA_VERSION) {
    const steps = MIGRATIONS[cfg.schema_version];
    if (steps) {
      const list = steps.map((x) => `\n  - ${x}`).join('');
      fail(`schema_version "${cfg.schema_version}" 판 설정이다. "${SCHEMA_VERSION}" 에서 바뀐 것:${list}`);
    }
    fail(`schema_version 이 "${SCHEMA_VERSION}" 이 아니다: ${JSON.stringify(cfg.schema_version)}`);
  }

  if (!Array.isArray(cfg.backends) || cfg.backends.length === 0) {
    fail('backends 가 비어 있다');
  }

  cfg.backends.forEach(validateBackend);

  const ids = cfg.backends.map((b) => b.id);
  const dupId = ids.find((id, i) => ids.indexOf(id) !== i);
  if (dupId !== undefined) fail(`backends.id 가 중복이다: ${dupId}`);

  const priorities = cfg.backends.map((b) => b.priority).filter((p) => p !== null);
  const dupPriority = priorities.find((p, i) => priorities.indexOf(p) !== i);
  if (dupPriority !== undefined) fail(`backends.priority 가 중복이다: ${dupPriority}`);

  // killTree 유예. OS 키는 여기 설정에만 있고 코드는 platform 이 고른 키로 조회한다.
  if (!isPlainObject(cfg.grace_ms)) fail('grace_ms 가 없다');
  if (!isPositiveInt(cfg.grace_ms.default)) {
    fail(`grace_ms.default 는 1 이상의 정수여야 한다: ${JSON.stringify(cfg.grace_ms.default)}`);
  }
  for (const [key, value] of Object.entries(cfg.grace_ms)) {
    if (!isPositiveInt(value)) {
      fail(`grace_ms.${key} 는 1 이상의 정수여야 한다: ${JSON.stringify(value)}`);
    }
  }

  if (!isPositiveInt(cfg.first_event_timeout_ms)) {
    fail(
      `first_event_timeout_ms 는 1 이상의 정수여야 한다: ${JSON.stringify(cfg.first_event_timeout_ms)}`,
    );
  }

  // draining 은 자식을 죽이지 않고 기다린다. 그 기다림의 상한이다.
  if (!isPositiveInt(cfg.drain_timeout_ms)) {
    fail(`drain_timeout_ms 는 1 이상의 정수여야 한다: ${JSON.stringify(cfg.drain_timeout_ms)}`);
  }

  if (!isPlainObject(cfg.watchdog)) fail('watchdog 이 없다');
  const max = cfg.watchdog.max_consecutive_denials;
  if (!Number.isInteger(max) || max < 1) {
    fail(`watchdog.max_consecutive_denials 는 1 이상의 정수여야 한다: ${JSON.stringify(max)}`);
  }

  return cfg;
}

/**
 * 파일을 읽어 치환하고 검증한 설정을 돌려준다.
 * @param {string} path
 * @param {object} env  ${} 치환에 쓸 값들
 */
export function load(path, env = process.env) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    fail(`설정 파일을 못 읽었다 (${path}): ${e.message}`);
  }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1); // BOM

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    fail(`JSON 파싱 실패 (${path}): ${e.message}`);
  }

  return validate(substitute(parsed, env));
}

// ---- 프리셋 ------------------------------------------------------------------
//
// backends.json 의 priority 는 "보통 이 순서로 쓴다"는 기본값이다. 작업 성격에 따라
// 순서를 바꾸려고 설정 파일을 손으로 고치면 그 편집이 다음 작업에도 남는다.
// 프리셋은 순서만 갈아끼우는 별도 파일이고, backends.json 은 안 건드린다.
//
// 체인은 백엔드 id 를 나열하는 데이터다. 코드가 그 id 를 아는 게 아니다 —
// 여기서 하는 일은 "backends 에 실제로 있는 id 인가" 대조뿐이다.

export const PRESETS_SCHEMA_VERSION = '0.1';

function failPresets(msg) {
  throw new Error(`presets: ${msg}`);
}

function validatePreset(p, index, backendIds) {
  const where = `presets[${index}]`;
  if (!isPlainObject(p)) failPresets(`${where} 가 객체가 아니다`);
  if (!isNonEmptyString(p.id)) failPresets(`${where}.id 가 없다`);

  const named = `presets[${index}](${p.id})`;

  // UI 가 카드에 그대로 찍는다. 빠지면 화면에 undefined 가 나온다.
  if (!isNonEmptyString(p.name)) failPresets(`${named}.name 이 없다`);
  if (p.description !== undefined && !isNonEmptyString(p.description)) {
    failPresets(`${named}.description 이 빈 값이다`);
  }

  if (!Array.isArray(p.chain) || p.chain.length === 0) {
    failPresets(`${named}.chain 은 비어 있지 않은 배열이어야 한다: ${JSON.stringify(p.chain)}`);
  }
  p.chain.forEach((entry, j) => {
    if (!isNonEmptyString(entry)) {
      failPresets(`${named}.chain[${j}] 이 문자열이 아니다: ${JSON.stringify(entry)}`);
    }
    // 오타를 조용히 넘기면 후보가 하나 줄어든 채로 돌고, 그게 "왜 전환이 안 되지"가 된다.
    if (!backendIds.includes(entry)) {
      failPresets(`${named}.chain[${j}] 이 backends 에 없는 id 다: ${entry}`);
    }
  });

  const dup = p.chain.find((entry, j) => p.chain.indexOf(entry) !== j);
  if (dup !== undefined) failPresets(`${named}.chain 에 같은 백엔드가 두 번 있다: ${dup}`);
}

/**
 * 프리셋 목록을 검증한다. 순수 함수. 문제가 있으면 던진다.
 *
 * @param {object} cfg         presets.json 의 내용
 * @param {string[]} backendIds  backends.json 에서 온 id 목록. 체인을 이것과 대조한다
 */
export function validatePresets(cfg, backendIds) {
  if (!isPlainObject(cfg)) failPresets('설정이 객체가 아니다');

  if (cfg.schema_version !== PRESETS_SCHEMA_VERSION) {
    failPresets(
      `schema_version 이 "${PRESETS_SCHEMA_VERSION}" 이 아니다: ${JSON.stringify(cfg.schema_version)}`,
    );
  }

  if (!Array.isArray(backendIds) || backendIds.length === 0) {
    failPresets('대조할 backends.id 목록이 없다');
  }

  if (!Array.isArray(cfg.presets) || cfg.presets.length === 0) {
    failPresets('presets 가 비어 있다');
  }

  cfg.presets.forEach((p, i) => validatePreset(p, i, backendIds));

  const ids = cfg.presets.map((p) => p.id);
  const dupId = ids.find((entry, i) => ids.indexOf(entry) !== i);
  if (dupId !== undefined) failPresets(`presets.id 가 중복이다: ${dupId}`);

  if (!isNonEmptyString(cfg.default)) failPresets('default 가 없다');
  if (!ids.includes(cfg.default)) {
    failPresets(`default 가 presets 에 없는 id 다: ${cfg.default}`);
  }

  return cfg;
}

/**
 * 프리셋 파일을 읽어 검증한다.
 *
 * 파일이 아예 없으면 null 이다 — 프리셋을 안 쓰는 설치가 정상값이고, 그때는
 * priority 순으로 돈다. 다만 파일이 있는데 내용이 틀린 것은 던진다.
 * 이 둘을 같이 묶어 조용히 null 을 주면 오타 하나가 순서를 통째로 바꿔놓는다.
 *
 * @param {string} path
 * @param {string[]} backendIds
 * @returns {object|null}
 */
export function loadPresets(path, backendIds) {
  let raw;
  try {
    raw = readFileSync(path, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    failPresets(`프리셋 파일을 못 읽었다 (${path}): ${e.message}`);
  }
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1); // BOM

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    failPresets(`JSON 파싱 실패 (${path}): ${e.message}`);
  }

  return validatePresets(parsed, backendIds);
}

/**
 * 쓸 프리셋 하나를 고른다. 순수 함수.
 *
 * @param {object|null} presets  loadPresets 의 반환값
 * @param {string|null} wanted   --preset 으로 지정된 id. 없으면 파일의 default
 * @returns {object|null} 프리셋. 프리셋을 안 쓰면 null
 */
export function resolvePreset(presets, wanted = null) {
  if (presets === null) {
    // 지정한 걸 못 주는데 조용히 다른 순서로 도는 것이 제일 나쁘다.
    if (wanted) failPresets(`프리셋 파일이 없어 "${wanted}" 를 쓸 수 없다`);
    return null;
  }

  const target = wanted ?? presets.default;
  const found = presets.presets.find((p) => p.id === target);
  if (!found) {
    const known = presets.presets.map((p) => p.id).join(', ');
    failPresets(`그런 프리셋이 없다: ${target} (있는 것: ${known})`);
  }
  return found;
}
