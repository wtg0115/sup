// presets 검증 테스트 — 전부 "던지는지"를 본다.
//
// 체인이 순서를 덮어쓰는 동작은 index 쪽이라 index.test.mjs 에 있다.
// 여기는 파일을 읽고 검증하는 config 쪽만 본다.

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  load,
  loadPresets,
  resolvePreset,
  validatePresets,
  PRESETS_SCHEMA_VERSION,
} from '../supervisor/config.mjs';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REAL_BACKENDS = join(REPO_ROOT, 'config', 'backends.json');
const REAL_PRESETS = join(REPO_ROOT, 'config', 'presets.json');

const IDS = ['a-cli', 'b-cli', 'c-api'];

// 유효한 최소 프리셋 파일. 각 테스트가 복제해서 한 군데만 망가뜨린다.
function fixture() {
  return {
    schema_version: PRESETS_SCHEMA_VERSION,
    default: 'both',
    presets: [
      { id: 'both', name: '둘 다', description: '순서대로 쓴다', chain: ['a-cli', 'b-cli'] },
      { id: 'reversed', name: '거꾸로', description: 'b 를 먼저', chain: ['b-cli', 'a-cli'] },
      { id: 'single', name: '하나만', chain: ['a-cli'] },
    ],
  };
}

function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), 'sup-presets-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writePresets(dir, body) {
  const file = join(dir, 'presets.json');
  writeFileSync(file, typeof body === 'string' ? body : JSON.stringify(body), 'utf8');
  return file;
}

// ---- 통과하는 경우 ----

test('유효한 프리셋은 통과한다', () => {
  assert.deepEqual(validatePresets(fixture(), IDS), fixture());
});

test('description 은 없어도 된다', () => {
  const p = fixture();
  delete p.presets[0].description;
  assert.doesNotThrow(() => validatePresets(p, IDS));
});

test('저장소의 presets.json 이 backends.json 과 맞는다', () => {
  const cfg = load(REAL_BACKENDS, { PROJECT_ROOT: REPO_ROOT });
  const presets = loadPresets(REAL_PRESETS, cfg.backends.map((b) => b.id));
  assert.ok(presets.presets.length >= 1);
  assert.ok(resolvePreset(presets).chain.length >= 1);
});

// ---- schema_version ----

test('schema_version 이 없으면 던진다', () => {
  const p = fixture();
  delete p.schema_version;
  assert.throws(() => validatePresets(p, IDS), /schema_version/);
});

test('schema_version 이 안 맞으면 던진다', () => {
  const p = fixture();
  p.schema_version = '0.2';
  assert.throws(() => validatePresets(p, IDS), /schema_version/);
});

// ---- id ----

test('id 가 없으면 던진다', () => {
  const p = fixture();
  delete p.presets[1].id;
  assert.throws(() => validatePresets(p, IDS), /presets\[1\]\.id/);
});

test('id 가 중복이면 던진다', () => {
  const p = fixture();
  p.presets[1].id = 'both';
  assert.throws(() => validatePresets(p, IDS), /중복/);
});

test('name 이 없으면 던진다 — UI 에 undefined 가 찍힌다', () => {
  const p = fixture();
  delete p.presets[0].name;
  assert.throws(() => validatePresets(p, IDS), /name/);
});

test('description 이 빈 문자열이면 던진다', () => {
  const p = fixture();
  p.presets[0].description = '   ';
  assert.throws(() => validatePresets(p, IDS), /description/);
});

// ---- chain ----

test('chain 이 배열이 아니면 던진다', () => {
  const p = fixture();
  p.presets[0].chain = 'a-cli';
  assert.throws(() => validatePresets(p, IDS), /chain/);
});

test('chain 이 비었으면 던진다', () => {
  const p = fixture();
  p.presets[0].chain = [];
  assert.throws(() => validatePresets(p, IDS), /chain/);
});

test('chain 원소가 문자열이 아니면 던진다', () => {
  const p = fixture();
  p.presets[0].chain = ['a-cli', 7];
  assert.throws(() => validatePresets(p, IDS), /chain\[1\]/);
});

test('chain 에 backends 에 없는 id 가 있으면 던진다', () => {
  const p = fixture();
  p.presets[0].chain = ['a-cli', 'no-such-backend'];
  assert.throws(() => validatePresets(p, IDS), /no-such-backend/);
});

test('chain 에 같은 백엔드가 두 번 있으면 던진다', () => {
  const p = fixture();
  p.presets[0].chain = ['a-cli', 'b-cli', 'a-cli'];
  assert.throws(() => validatePresets(p, IDS), /두 번/);
});

test('priority: null 인 백엔드도 chain 에 쓸 수 있다', () => {
  const p = fixture();
  p.presets[0].chain = ['c-api', 'a-cli'];
  assert.doesNotThrow(() => validatePresets(p, IDS));
});

// ---- default ----

test('default 가 없으면 던진다', () => {
  const p = fixture();
  delete p.default;
  assert.throws(() => validatePresets(p, IDS), /default/);
});

test('default 가 presets 에 없는 id 면 던진다', () => {
  const p = fixture();
  p.default = 'nope';
  assert.throws(() => validatePresets(p, IDS), /default/);
});

// ---- 바깥 모양 ----

test('presets 가 배열이 아니거나 비었으면 던진다', () => {
  for (const bad of [undefined, [], {}, 'x']) {
    const p = fixture();
    p.presets = bad;
    assert.throws(() => validatePresets(p, IDS), /presets/);
  }
});

test('설정이 객체가 아니면 던진다', () => {
  for (const bad of [null, [], 'x', 3]) {
    assert.throws(() => validatePresets(bad, IDS), /presets:/);
  }
});

test('대조할 backends.id 목록이 없으면 던진다 — 체인을 검사할 수 없다', () => {
  assert.throws(() => validatePresets(fixture(), []), /backends\.id/);
  assert.throws(() => validatePresets(fixture(), null), /backends\.id/);
});

// ---- loadPresets ----

test('파일이 없으면 null 이다 — 프리셋을 안 쓰는 설치가 정상값이다', (t) => {
  const dir = sandbox(t);
  assert.equal(loadPresets(join(dir, 'nope.json'), IDS), null);
});

test('파일이 있는데 JSON 이 깨졌으면 던진다', (t) => {
  const dir = sandbox(t);
  const file = writePresets(dir, '{ "schema_version":');
  assert.throws(() => loadPresets(file, IDS), /JSON/);
});

test('파일이 있는데 내용이 틀렸으면 던진다 — 조용히 null 을 주지 않는다', (t) => {
  const dir = sandbox(t);
  const p = fixture();
  p.default = 'nope';
  const file = writePresets(dir, p);
  assert.throws(() => loadPresets(file, IDS), /default/);
});

test('BOM 이 붙어 있어도 읽는다', (t) => {
  const dir = sandbox(t);
  const file = writePresets(dir, '﻿' + JSON.stringify(fixture()));
  assert.equal(loadPresets(file, IDS).default, 'both');
});

// ---- resolvePreset ----

test('지정이 없으면 default 를 고른다', () => {
  assert.equal(resolvePreset(fixture()).id, 'both');
});

test('지정한 것을 고른다', () => {
  assert.deepEqual(resolvePreset(fixture(), 'reversed').chain, ['b-cli', 'a-cli']);
});

test('없는 프리셋을 지정하면 던진다 — 있는 목록을 같이 보여준다', () => {
  assert.throws(() => resolvePreset(fixture(), 'nope'), /nope.*both.*reversed/s);
});

test('프리셋 파일이 없으면 null 이다', () => {
  assert.equal(resolvePreset(null), null);
});

test('프리셋 파일이 없는데 지정했으면 던진다 — 다른 순서로 조용히 돌지 않는다', () => {
  assert.throws(() => resolvePreset(null, 'quick'), /quick/);
});
