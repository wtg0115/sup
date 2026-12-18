// config.mjs 테스트 — 검증이 "던지는지"를 본다.
// 조용한 기본값이 생기면 여기가 먼저 깨진다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { load, validate, substitute, SCHEMA_VERSION } from '../supervisor/config.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REAL_CONFIG = join(REPO_ROOT, 'config', 'backends.json');
const REAL_ENV = { PROJECT_ROOT: REPO_ROOT };
const EXAMPLE_LOCAL = join(REPO_ROOT, 'config', 'examples', 'local-api.json');

// 유효한 최소 설정. 각 테스트가 이걸 복제해서 한 군데만 망가뜨린다.
function fixture() {
  return {
    schema_version: SCHEMA_VERSION,
    grace_ms: { win32: 3000, default: 1000 },
    first_event_timeout_ms: 15000,
    drain_timeout_ms: 120000,
    backends: [
      {
        id: 'a-cli',
        kind: 'cli',
        priority: 1,
        spawn: { cmd: 'node', args: ['x.mjs'], cwd: '/tmp/work' },
        safety: { args: ['--mode', 'auto'] },
        handoff: { via: 'arg', transcript_rel: '.somewhere/projects' },
        probe: {
          type: 'stream-event',
          event: 'rate_limit_event',
          fields: {
            short: 'info.windows.a.utilization',
            long: 'info.windows.b.utilization',
            short_reset: 'info.windows.a.resetsAt',
            long_reset: 'info.windows.b.resetsAt',
          },
          threshold: { short: 0.9, long: 0.95 },
        },
      },
      {
        id: 'b-cli',
        kind: 'cli',
        priority: 2,
        spawn: { cmd: 'node', args: [], cwd: '/tmp/work' },
        safety: { args: ['--sandbox', 'work'] },
        handoff: { via: 'stdin' },
        probe: null,
        cooldown_guess_sec: 3600,
      },
      {
        id: 'c-api',
        kind: 'api',
        priority: null,
        endpoint: 'http://127.0.0.1:11434/api/chat',
        model: 'some-model',
        handoff: { via: 'messages' },
        probe: null,
      },
    ],
    watchdog: { max_consecutive_denials: 3 },
  };
}

// 픽스처를 한 군데만 망가뜨리고 검증이 던지는지 본다.
function rejects(name, mutate, pattern) {
  test(`검증 실패: ${name}`, () => {
    const cfg = fixture();
    mutate(cfg);
    assert.throws(() => validate(cfg), pattern);
  });
}

test('유효한 설정은 통과하고 같은 객체를 돌려준다', () => {
  const cfg = fixture();
  assert.equal(validate(cfg), cfg);
});

test('probe: null 은 정상값이다 (Tier B 백엔드)', () => {
  const cfg = fixture();
  assert.equal(cfg.backends[1].probe, null);
  assert.doesNotThrow(() => validate(cfg));
});

// ---- 안전 인자 (09-28, 감사 A2-2·A2-3) ----
//
// 자식에 붙는 안전 인자는 전부 설정의 safety.args 에서 온다. runner 는 플래그 이름을 모른다.
// cli 백엔드는 비어 있으면 던진다 — 안전 인자 없이 도는 자식은 설정 착오로 본다.

test('safety.args 는 cli 백엔드에 필수이고 비어 있지 않은 문자열 배열이다', () => {
  assert.doesNotThrow(() => validate(fixture()));
});
rejects('safety.args 없음', (c) => { delete c.backends[0].safety.args; }, /safety\.args/);
rejects('safety.args 가 빈 배열', (c) => { c.backends[0].safety.args = []; }, /safety\.args/);
rejects('safety.args 가 문자열', (c) => { c.backends[0].safety.args = '--mode auto'; }, /safety\.args/);
rejects('safety.args 원소가 숫자', (c) => { c.backends[0].safety.args = ['--mode', 3]; }, /safety\.args/);
rejects('safety.args 원소가 빈 문자열', (c) => { c.backends[0].safety.args = ['']; }, /safety\.args/);

test('0.1 판 safety 키(permission_mode·allowed_tools)는 무엇으로 옮길지 말하며 던진다', () => {
  const c = fixture();
  c.backends[0].safety = { permission_mode: 'auto', allowed_tools: null };
  assert.throws(() => validate(c), /permission_mode.*safety\.args/s);
});

test('0.1 판 설정은 바뀐 것을 말하며 던진다', () => {
  const c = fixture();
  c.schema_version = '0.1';
  assert.throws(() => validate(c), (e) => {
    assert.match(e.message, /0\.2/);
    assert.match(e.message, /safety\.args/);
    assert.match(e.message, /handoff\.via/);
    return true;
  });
});

// ---- 지원하지 않는 조합은 읽을 때 멈춘다 (외부 감사 N9) ----
rejects('cli 에 via: messages', (c) => { c.backends[0].handoff.via = 'messages'; }, /cli.*arg\/stdin/s);
rejects('api 에 via: arg', (c) => { c.backends[2].handoff.via = 'arg'; }, /api.*messages/s);
rejects('api 에 via: stdin', (c) => { c.backends[2].handoff.via = 'stdin'; }, /api.*messages/s);
rejects('api 에 transcript_rel', (c) => { c.backends[2].handoff.transcript_rel = '.x'; }, /transcript_rel/);

test('transcript_rel 은 via 가 stdin 인 cli 에도 쓴다 — 인계 전달 방식과 기록 위치는 별개다', () => {
  const c = fixture();
  c.backends[1].handoff.transcript_rel = '.x/projects';
  assert.doesNotThrow(() => validate(c));
});

rejects('schema_version 없음', (c) => { delete c.schema_version; }, /schema_version/);
rejects('schema_version 불일치', (c) => { c.schema_version = '9.9'; }, /schema_version/);
rejects('backends 비어 있음', (c) => { c.backends = []; }, /backends/);
rejects('backends 가 배열이 아님', (c) => { c.backends = {}; }, /backends/);
rejects('id 없음', (c) => { delete c.backends[0].id; }, /id/);
rejects('id 중복', (c) => { c.backends[1].id = c.backends[0].id; }, /중복/);
rejects('kind 가 지원 목록에 없음', (c) => { c.backends[0].kind = 'rpc'; }, /kind/);
rejects('kind 없음', (c) => { delete c.backends[0].kind; }, /kind/);
rejects('priority 중복', (c) => { c.backends[1].priority = 1; }, /중복/);
rejects('priority 키 없음', (c) => { delete c.backends[0].priority; }, /priority/);
rejects('priority 가 0', (c) => { c.backends[0].priority = 0; }, /priority/);
rejects('probe 키 자체가 없음', (c) => { delete c.backends[1].probe; }, /probe/);
rejects('probe.fields 없음', (c) => { delete c.backends[0].probe.fields; }, /fields/);
rejects('probe.fields 항목 누락', (c) => { delete c.backends[0].probe.fields.long_reset; }, /long_reset/);
rejects('probe.threshold 없음', (c) => { delete c.backends[0].probe.threshold; }, /threshold/);
rejects('probe.threshold 값이 1 초과', (c) => { c.backends[0].probe.threshold.short = 1.5; }, /threshold/);
// 10-21 경고선: 없어도 되고, 있으면 두 창 다 0 초과·전환 기준 이하
rejects('probe.warn 이 기준보다 높음', (c) => { c.backends[0].probe.warn = { short: 0.95, long: 0.8 }; }, /probe\.warn\.short/);
rejects('probe.warn 한 창 빠짐', (c) => { c.backends[0].probe.warn = { short: 0.8 }; }, /probe\.warn\.long/);
rejects('probe.warn 이 객체 아님', (c) => { c.backends[0].probe.warn = 0.8; }, /probe\.warn 은 객체/);
test('probe.warn 이 기준 이하면 통과한다(같은 값도)', () => {
  const c = fixture(); c.backends[0].probe.warn = { short: 0.8, long: 0.95 };
  assert.deepEqual(validate(c).backends[0].probe.warn, { short: 0.8, long: 0.95 });
});
rejects('probe.type 미지원', (c) => { c.backends[0].probe.type = 'poll'; }, /probe\.type/);
rejects('probe.event 없음', (c) => { delete c.backends[0].probe.event; }, /event/);
rejects('spawn 없음', (c) => { delete c.backends[0].spawn; }, /spawn/);
rejects('spawn.cwd 없음', (c) => { delete c.backends[0].spawn.cwd; }, /cwd/);
rejects('spawn.cmd 없음', (c) => { delete c.backends[0].spawn.cmd; }, /cmd/);
rejects('spawn.args 가 배열이 아님', (c) => { c.backends[0].spawn.args = '-p'; }, /args/);
rejects('safety 없음', (c) => { delete c.backends[0].safety; }, /safety/);
rejects('handoff.via 미지원', (c) => { c.backends[0].handoff.via = 'pipe'; }, /handoff\.via/);
rejects('handoff 없음', (c) => { delete c.backends[0].handoff; }, /handoff/);
rejects('api 백엔드에 endpoint 없음', (c) => { delete c.backends[2].endpoint; }, /endpoint/);
rejects('api 백엔드에 model 없음', (c) => { delete c.backends[2].model; }, /model/);
rejects('watchdog 없음', (c) => { delete c.watchdog; }, /watchdog/);
rejects('grace_ms 없음', (c) => { delete c.grace_ms; }, /grace_ms/);
rejects('grace_ms.default 없음', (c) => { delete c.grace_ms.default; }, /grace_ms.default/);
rejects('grace_ms 값이 0', (c) => { c.grace_ms.win32 = 0; }, /grace_ms.win32/);
rejects('first_event_timeout_ms 없음', (c) => { delete c.first_event_timeout_ms; }, /first_event_timeout_ms/);
rejects('first_event_timeout_ms 가 음수', (c) => { c.first_event_timeout_ms = -1; }, /first_event_timeout_ms/);
rejects('drain_timeout_ms 없음', (c) => { delete c.drain_timeout_ms; }, /drain_timeout_ms/);
rejects('drain_timeout_ms 가 0', (c) => { c.drain_timeout_ms = 0; }, /drain_timeout_ms/);
rejects('transcript_rel 이 빈 문자열', (c) => { c.backends[0].handoff.transcript_rel = ''; }, /transcript_rel/);
rejects('max_consecutive_denials 가 0', (c) => { c.watchdog.max_consecutive_denials = 0; }, /max_consecutive_denials/);
rejects(
  'probe 도 없고 cooldown_guess_sec 도 없는 전환 후보',
  (c) => { delete c.backends[1].cooldown_guess_sec; },
  /cooldown_guess_sec/,
);

// ---- 타입만 틀린 경우 ----
//
// 위 목록은 대부분 "키가 없다" 를 본다. 아래는 키는 있는데 타입이 틀린 경우다.
// 누락은 배포 전에 걸리지만 타입 착오는 그럴듯해 보여서 안 걸린다 — 문자열 하나를
// 배열 자리에 두면 length 가 있어서 코드가 한참 굴러간 뒤에야 이상해진다.

rejects('백엔드 원소가 객체가 아님', (c) => { c.backends[0] = 'a-cli'; }, /객체가 아니다/);
rejects('백엔드 원소가 null', (c) => { c.backends[0] = null; }, /객체가 아니다/);
rejects('백엔드 원소가 배열', (c) => { c.backends[0] = []; }, /객체가 아니다/);

rejects('probe 가 문자열', (c) => { c.backends[0].probe = 'stream-event'; }, /객체이거나 null/);
rejects('probe 가 배열', (c) => { c.backends[0].probe = []; }, /객체이거나 null/);
// probe: false 는 "없음" 으로 읽고 싶어지는 값이다. null 만 없음이다.
rejects('probe 가 false', (c) => { c.backends[0].probe = false; }, /객체이거나 null/);


rejects('cooldown_guess_sec 가 0', (c) => { c.backends[1].cooldown_guess_sec = 0; }, /cooldown_guess_sec/);
rejects('cooldown_guess_sec 가 음수', (c) => { c.backends[1].cooldown_guess_sec = -60; }, /cooldown_guess_sec/);
rejects('cooldown_guess_sec 가 문자열', (c) => { c.backends[1].cooldown_guess_sec = '3600'; }, /cooldown_guess_sec/);
rejects('cooldown_guess_sec 가 NaN', (c) => { c.backends[1].cooldown_guess_sec = NaN; }, /cooldown_guess_sec/);
rejects('cooldown_guess_sec 가 Infinity', (c) => { c.backends[1].cooldown_guess_sec = Infinity; }, /cooldown_guess_sec/);

// cooldown_guess_sec 는 probe 가 있으면 없어도 된다. 소수도 양수면 통과한다.
test('cooldown_guess_sec 는 양수면 소수여도 통과한다', () => {
  const cfg = fixture();
  cfg.backends[1].cooldown_guess_sec = 0.5;
  assert.doesNotThrow(() => validate(cfg));
});

test('설정 뿌리가 객체가 아니면 던진다', () => {
  for (const v of [null, undefined, 'x', 7, true, []]) {
    assert.throws(() => validate(v), /설정이 객체가 아니다/, `${JSON.stringify(v)} 에서 안 던졌다`);
  }
});

test('api 백엔드는 spawn/safety 를 요구하지 않는다', () => {
  const cfg = fixture();
  assert.equal(cfg.backends[2].spawn, undefined);
  assert.equal(cfg.backends[2].safety, undefined);
  assert.doesNotThrow(() => validate(cfg));
});

test('priority: null 은 여러 개여도 중복이 아니다', () => {
  const cfg = fixture();
  cfg.backends[1].priority = null;
  assert.doesNotThrow(() => validate(cfg));
});

// ---- ${} 치환 ----

test('치환은 문자열/배열/객체를 재귀로 훑는다', () => {
  const out = substitute(
    { a: '${ROOT}/x', b: ['${ROOT}', 3, null], c: { d: 'no placeholder' } },
    { ROOT: '/base' },
  );
  assert.deepEqual(out, { a: '/base/x', b: ['/base', 3, null], c: { d: 'no placeholder' } });
});

test('한 문자열에 여러 개가 있어도 다 바꾼다', () => {
  assert.equal(substitute('${A}-${B}-${A}', { A: '1', B: '2' }), '1-2-1');
});

test('치환값이 없으면 던진다 (빈 문자열로 흘리지 않는다)', () => {
  assert.throws(() => substitute('${MISSING}/x', {}), /MISSING/);
  assert.throws(() => substitute('${EMPTY}/x', { EMPTY: '' }), /EMPTY/);
});

test('치환 실패는 없는 변수 전부를 설정 위치와 함께 한 번에 댄다', () => {
  const cfg = {
    backends: [
      { id: 'a', spawn: { cwd: '${ROOT}' } },
      { id: 'b', spawn: { cwd: '${ROOT}' }, model: '${MODEL}' },
    ],
  };
  assert.throws(
    () => substitute(cfg, {}),
    (e) => {
      assert.match(e.message, /환경변수/);
      assert.ok(e.message.includes('ROOT (backends[0](a).spawn.cwd, backends[1](b).spawn.cwd)'), e.message);
      assert.ok(e.message.includes('MODEL (backends[1](b).model)'), e.message);
      assert.ok(e.message.includes('.env.example'), e.message);
      return true;
    },
  );
});

// 09-28: 로컬 api 백엔드를 기본 설정에서 예시 파일로 옮겼다. 닿을 수 없는 백엔드 하나 때문에
// 모든 설치자가 LOCAL_MODEL 을 채워야 했다(감사 B-1).
test('기본 설정은 LOCAL_MODEL 없이 읽힌다', () => {
  assert.doesNotThrow(() => load(REAL_CONFIG, { PROJECT_ROOT: REPO_ROOT }));
});

test('예시 로컬 백엔드를 붙이면 LOCAL_MODEL 이름과 쓰는 자리를 댄다', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cfg = JSON.parse(readFileSync(REAL_CONFIG, 'utf8'));
  cfg.backends.push(JSON.parse(readFileSync(EXAMPLE_LOCAL, 'utf8')).backend);
  const file = join(dir, 'backends.json');
  writeFileSync(file, JSON.stringify(cfg), 'utf8');

  assert.throws(() => load(file, { PROJECT_ROOT: REPO_ROOT }), /LOCAL_MODEL \(backends\[\d+\]\([^)]+\)\.model\)/);
  assert.doesNotThrow(() => load(file, { PROJECT_ROOT: REPO_ROOT, LOCAL_MODEL: 'm' }));
});

// ---- load ----

test('load 는 읽고 치환하고 검증한다', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const file = join(dir, 'backends.json');
  const cfg = fixture();
  cfg.backends[0].spawn.cwd = '${PROJECT_ROOT}';
  writeFileSync(file, JSON.stringify(cfg), 'utf8');

  const loaded = load(file, { PROJECT_ROOT: '/base/work' });
  assert.equal(loaded.backends[0].spawn.cwd, '/base/work');
});

test('load 는 BOM 이 붙어 있어도 읽는다', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const file = join(dir, 'backends.json');
  writeFileSync(file, '\uFEFF' + JSON.stringify(fixture()), 'utf8');
  assert.doesNotThrow(() => load(file, {}));
});

test('load 는 깨진 JSON 에서 던진다', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sup-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const file = join(dir, 'broken.json');
  writeFileSync(file, '{ not json', 'utf8');
  assert.throws(() => load(file, {}), /JSON/);
});

test('load 는 없는 파일에서 던진다', () => {
  assert.throws(() => load(join(tmpdir(), 'sup-nope-does-not-exist.json'), {}), /못 읽었다/);
});

test('transcript_rel 은 선택이다 — 없어도 통과한다', () => {
  const cfg = fixture();
  delete cfg.backends[0].handoff.transcript_rel;
  assert.doesNotThrow(() => validate(cfg));
});

test('저장된 config/backends.json 이 실제로 검증을 통과한다', () => {
  const cfg = load(REAL_CONFIG, REAL_ENV);
  assert.equal(cfg.schema_version, SCHEMA_VERSION);
  // 기본 설정은 cli 둘이다(probe 있는 것·없는 것). api 는 예시 파일에 있다 — 아래 테스트
  assert.ok(cfg.backends.some((b) => b.kind === 'cli' && b.probe !== null));
  assert.ok(cfg.backends.some((b) => b.kind === 'cli' && b.probe === null));
  assert.equal(cfg.backends.some((b) => b.kind === 'api'), false, 'api 백엔드가 기본 설정으로 돌아왔다');
});

test('예시 파일의 백엔드는 kind api 이고 기본 설정에 붙이면 검증을 통과한다', () => {
  const example = JSON.parse(readFileSync(EXAMPLE_LOCAL, 'utf8')).backend;
  assert.equal(example.kind, 'api');
  const cfg = load(REAL_CONFIG, REAL_ENV);
  assert.doesNotThrow(() => validate({ ...cfg, backends: [...cfg.backends, { ...example, model: 'm' }] }));
});

// 09-26: 기본 설정의 codex 가 `["exec"]` 뿐이었다. --json 이 없으면 평문을 내서 러너가 첫 이벤트로
// 안 센다 → first_event_timeout 에 끊긴다. 샌드박스를 안 주면 기본값을 따르는데, 읽기 전용이면
// 이어받은 쪽이 파일을 못 써서 인계가 조용히 헛돈다. 둘 다 명시한다.
test('기본 설정의 codex 는 JSON 줄을 내고 작업 폴더 쓰기 샌드박스로 돈다', () => {
  const codex = load(REAL_CONFIG, REAL_ENV).backends.find((b) => b.id === 'codex');
  // 샌드박스 지정은 안전 인자라 safety.args 에 있다(09-28). 자식이 받는 건 둘을 이은 것이다
  const args = [...codex.spawn.args, ...codex.safety.args];
  assert.ok(codex.spawn.args.includes('--json'), `--json 이 없다: ${args.join(' ')}`);
  const i = args.indexOf('--sandbox');
  assert.ok(i >= 0 && args[i + 1] === 'workspace-write', `샌드박스를 기본값에 맡겼다: ${args.join(' ')}`);
});

// ---- mock 표시 ----
//
// 모니터가 실물과 모의를 구분할 수 있어야 한다. 화면이 백엔드 id 를 보고
// 추측하게 두면 id 로 분기하는 코드가 생긴다. 설정이 말하게 한다.

test('mock 은 선택 필드이고 기본은 없다', () => {
  const cfg = fixture();
  assert.equal(validate(cfg).backends[0].mock, undefined);
});

test('mock 은 참/거짓만 받는다', () => {
  const cfg = fixture();
  cfg.backends[0].mock = true;
  assert.doesNotThrow(() => validate(cfg));
});

rejects('mock 이 불리언이 아니다', (cfg) => {
  cfg.backends[0].mock = 'yes';
}, /mock/);
