// probe.mjs — 스트림 이벤트에서 사용률을 뽑고 임계값을 본다. 순수 함수다.
//
// 전환을 결정하지 않는다. 값을 내고 넘었는지만 답한다.
//
// 벤더 고유 필드 이름(어떤 창이 몇 시간짜리인지)은 설정의 점 경로 문자열에만 있고
// 여기서는 short / long 두 이름만 안다.

const PROBE_TYPES = ['stream-event'];

/**
 * 점 경로를 따라간다. 경로가 없으면 undefined 다. 예외가 아니다 —
 * 이벤트 종류가 여럿이라 대부분의 줄에는 해당 경로가 없는 게 정상이다.
 *
 * @param {object} obj
 * @param {string} path  "a.b.c"
 */
export function dig(obj, path) {
  if (typeof path !== 'string' || path === '') return undefined;

  let cur = obj;
  for (const key of path.split('.')) {
    if (cur === null || typeof cur !== 'object') return undefined;
    cur = cur[key];
  }
  return cur;
}

function asRatio(v) {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function asEpoch(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const t = Date.parse(v);
    if (!Number.isNaN(t)) return Math.floor(t / 1000);
  }
  return null;
}

/**
 * 이벤트 한 줄에서 사용률을 뽑는다.
 *
 * @param {object|null} probeCfg  backend.probe. null 이면 항상 null 을 돌려준다 —
 *                                사후 감지 백엔드가 정상값이라 여기만 예외다
 * @param {object} evt            NDJSON 한 줄 파싱 결과
 * @returns {{short:number, long:number, shortReset:number|null, longReset:number|null}|null}
 * @throws probe.type 이 모르는 값이면 던진다. 분기는 kind 와 probe.type 둘로만 한다
 */
export function extract(probeCfg, evt) {
  if (probeCfg === null || probeCfg === undefined) return null;

  if (!PROBE_TYPES.includes(probeCfg.type)) {
    throw new Error(`probe: 알 수 없는 probe.type ${JSON.stringify(probeCfg.type)}`);
  }
  if (evt === null || typeof evt !== 'object' || Array.isArray(evt)) return null;

  // 이 백엔드가 사용률을 싣는 이벤트가 아니면 볼 것도 없다.
  if (probeCfg.event && evt.type !== probeCfg.event) return null;

  const f = probeCfg.fields;
  const short = asRatio(dig(evt, f.short));
  const long = asRatio(dig(evt, f.long));

  // 두 창이 다 있어야 판정이 성립한다. 하나만 있으면 값을 안 낸다.
  if (short === null || long === null) return null;

  return {
    short,
    long,
    shortReset: asEpoch(dig(evt, f.short_reset)),
    longReset: asEpoch(dig(evt, f.long_reset)),
  };
}

/**
 * 어느 한 창이라도 임계값에 닿았나.
 *
 * 초과가 아니라 도달이다. 429 가 난 뒤가 아니라 임계값에 닿은 시점에 넘겨야
 * 선제 전환이 된다.
 *
 * @param {object|null} reading    extract 의 반환값
 * @param {object} threshold       {short, long}
 * @returns {boolean}
 */
export function exceeded(reading, threshold) {
  if (!reading) return false;
  if (!threshold || typeof threshold !== 'object') {
    throw new Error('probe: threshold 가 없다');
  }

  const hitShort = typeof threshold.short === 'number' && reading.short >= threshold.short;
  const hitLong = typeof threshold.long === 'number' && reading.long >= threshold.long;
  return hitShort || hitLong;
}

/**
 * 어느 창이 넘었는지. 전환 사유를 인계 문서와 로그에 적을 때 쓴다.
 *
 * @returns {{window:'short'|'long', utilization:number, resetsAt:number|null}|null}
 */
export function breach(reading, threshold) {
  if (!exceeded(reading, threshold)) return null;

  if (typeof threshold.short === 'number' && reading.short >= threshold.short) {
    return { window: 'short', utilization: reading.short, resetsAt: reading.shortReset };
  }
  return { window: 'long', utilization: reading.long, resetsAt: reading.longReset };
}
