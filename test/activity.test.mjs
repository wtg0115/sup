// activity.mjs — 스트림 줄에서 "무엇을 했나"를 뽑는다.
//
// 고정값은 전부 실물 줄이다. 모양을 지어내면 지어낸 모양만 통과한다.
//
//   test/fixtures/claude-stream.ndjson
//     1~4행  09-26 첫 실물 체험의 Claude 쪽 대화 기록
//            (~/.claude/projects/C--supervisor-trial-work/0d351d6f-….jsonl 의 22·33·34·38행) —
//            Read · Write · Edit · 끝맺는 말. 기록 파일의 줄이지 stream-json 줄은 아니다.
//            다만 규칙이 보는 type 과 message.content 는 stream-json 의 assistant 줄과 같은
//            API 메시지 객체다(아래 5·6행과 비교하면 봉투만 다르다)
//     5~6행  09-02 spawn-probe 가 받은 claude -p --output-format stream-json 의 stdout
//            (vault/verify/2026-09-02/runGit_auto.txt) — Bash · 말
//   test/fixtures/codex-exec.ndjson
//            09-26 임시 폴더에서 codex exec --json --sandbox workspace-write (codex-cli 0.154.0)
//            을 한 번 돌린 stdout 전체. 파일 둘 만들기·고치기 + git --version.
//            경로 앞부분(사용자 홈 아래 임시 폴더)만 C:\supervisor-trial\work 로 바꿨다 —
//            test/ 는 zip 에 실리고 원래 경로에 사용자 이름이 있다

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { extract, maskSecrets, tidy, MAX_TEXT, WHATS } from '../supervisor/activity.mjs';
import { validate } from '../supervisor/config.mjs';

const CONFIG = JSON.parse(readFileSync(fileURLToPath(new URL('../config/backends.json', import.meta.url)), 'utf8'));
const byId = (id) => CONFIG.backends.find((b) => b.id === id);
const CLAUDE = byId('claude-code').activity;
const CODEX = byId('codex').activity;

function lines(name) {
  return readFileSync(fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url)), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l));
}

const claude = lines('claude-stream.ndjson');
const codex = lines('codex-exec.ndjson');

// ---- claude ----

test('claude Read → 읽은 경로', () => {
  assert.deepEqual(extract(CLAUDE, claude[0]), [{ what: 'read', target: 'C:\\supervisor-trial\\work\\TODO.md' }]);
});

test('claude Write → 만든 경로. 쓴 내용은 안 싣는다', () => {
  const got = extract(CLAUDE, claude[1]);
  assert.deepEqual(got, [{ what: 'write', target: 'C:\\supervisor-trial\\work\\notes\\hello.md' }]);
  assert.equal(JSON.stringify(got).includes('안녕'), false, '파일 내용이 샜다');
});

test('claude Edit → 고친 경로. 바꾼 문자열은 안 싣는다', () => {
  const got = extract(CLAUDE, claude[2]);
  assert.deepEqual(got, [{ what: 'edit', target: 'C:\\supervisor-trial\\work\\TODO.md' }]);
  assert.equal(JSON.stringify(got).includes('[x]'), false, '고친 내용이 샜다');
});

test('claude 끝맺는 말 → 첫 줄만, 80자에서 자른다', () => {
  const [got] = extract(CLAUDE, claude[3]);
  assert.equal(got.what, 'say');
  assert.ok(got.target.startsWith('1번 완료: `notes/hello.md`를'), got.target);
  assert.ok(got.target.length <= MAX_TEXT, `${got.target.length}자`);
  assert.ok(got.target.endsWith('…'), '잘렸다는 표시가 없다');
});

test('claude -p stream-json 의 Bash → 명령', () => {
  assert.deepEqual(extract(CLAUDE, claude[4]), [{ what: 'run', target: 'git status' }]);
});

test('claude -p stream-json 의 여러 줄 말 → 첫 줄만. 표는 안 딸려 온다', () => {
  const [got] = extract(CLAUDE, claude[5]);
  assert.deepEqual(got, { what: 'say', target: '`master` 브랜치, 커밋할 스테이징 없음. untracked 2개만 있다.' });
});

test('claude 규칙은 codex 줄에서 아무것도 안 뽑는다 — 모양이 다르다', () => {
  for (const evt of codex) assert.deepEqual(extract(CLAUDE, evt), []);
});

// ---- codex ----

test('codex 줄 전체 → 활동 여섯. 시작·끝·사용량 줄은 없다', () => {
  const got = codex.flatMap((evt) => extract(CODEX, evt));
  assert.deepEqual(got, [
    { what: 'say', target: 'I’ll make the two exact file updates and run the requested Git version command.' },
    { what: 'run', target: 'Get-Content -Raw -LiteralPath note.txt' },
    { what: 'write', target: 'C:\\supervisor-trial\\work\\hello.txt' },
    { what: 'edit', target: 'C:\\supervisor-trial\\work\\note.txt' },
    { what: 'run', target: 'git --version' },
    { what: 'say', target: 'Done.' },
  ]);
});

test('codex 명령은 시작할 때 한 번 — 끝난 줄에서 또 안 뽑고 출력도 안 싣는다', () => {
  const started = codex.filter((e) => e.type === 'item.started' && e.item.type === 'command_execution');
  const completed = codex.filter((e) => e.type === 'item.completed' && e.item.type === 'command_execution');
  assert.equal(started.length, 2);
  assert.equal(completed.length, 2);
  for (const e of completed) assert.deepEqual(extract(CODEX, e), [], '끝난 명령이 한 번 더 잡혔다');
  const all = JSON.stringify(codex.flatMap((evt) => extract(CODEX, evt)));
  assert.equal(all.includes('첫 줄'), false, '명령 출력이 샜다');
  assert.equal(all.includes('git version 2'), false, '명령 출력이 샜다');
});

test('codex 명령의 셸 껍데기는 설정의 unwrap 으로 벗긴다 — 벗길 게 없으면 그대로', () => {
  const rule = CODEX.rules.find((r) => r.what === 'run');
  assert.equal(tidy('run', "\"C:\\\\WINDOWS\\\\System32\\\\WindowsPowerShell\\\\v1.0\\\\powershell.exe\" -Command 'ls'", rule), 'ls');
  assert.equal(tidy('run', "/bin/bash -lc 'ls -la'", rule), 'ls -la');
  assert.equal(tidy('run', 'git status', rule), 'git status');
});

test('codex 규칙은 claude 줄에서 아무것도 안 뽑는다', () => {
  for (const evt of claude) assert.deepEqual(extract(CODEX, evt), []);
});

// ---- 다듬기 ----

test('비밀값처럼 보이는 것을 가린다', () => {
  const cases = [
    ['curl -H "Authorization: Bearer abcdEFGH12345678" https://x', 'Bearer ***'],
    ["$env:MY_API_KEY = 'abc123secret'", "$env:MY_API_KEY = '***'"],
    ['export GITHUB_TOKEN=ghp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'GITHUB_TOKEN=***'],
    ['tool --password hunter2 --verbose', '--password ***'],
    ['git clone https://me:s3cr3t@example.com/r.git', 'https://***@example.com'],
    ['echo sk-proj-AAAAAAAAAAAAAAAAAAAAAAAA', 'echo ***'],
    ['set KEY AKIAABCDEFGHIJKLMNOP', 'AKIA'],
    ['x 4f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a', 'x ***'],
  ];
  for (const [raw, want] of cases) {
    const got = maskSecrets(raw);
    if (want === 'AKIA') assert.equal(got.includes('AKIAABCDEFGHIJKLMNOP'), false, got);
    else assert.ok(got.includes(want), `${raw}\n→ ${got}`);
  }
});

test('가리지 말아야 할 것은 그대로 — 경로·세션 id·평범한 명령', () => {
  for (const s of [
    'C:\\supervisor-trial\\work\\notes\\hello.md',
    '~/.claude/projects/C--x/0d351d6f-6e01-4547-9507-f6bff3afa98e.jsonl',
    'git log --oneline -5',
    'npm test -- --test-name-pattern tokenizer',
  ]) {
    assert.equal(maskSecrets(s), s);
  }
});

test('가린 뒤에 자른다 — 자른 자리에 비밀값 반쪽이 남지 않는다', () => {
  const secret = 'Z9'.repeat(30); // 60자 난수 모양
  const cmd = `${'a'.repeat(60)} ${secret}`;
  const got = tidy('run', cmd);
  assert.ok(got.length <= MAX_TEXT);
  assert.equal(got.includes('Z9Z9'), false, got);
});

test('명령의 줄바꿈·연속 공백은 한 칸으로', () => {
  assert.equal(tidy('run', 'a\n   b\t c'), 'a b c');
});

test('빈 값·문자열 아닌 값은 안 남긴다', () => {
  assert.equal(tidy('say', '   \n  '), null);
  assert.equal(tidy('run', 42), null);
  assert.equal(tidy('write', undefined), null);
});

// ---- 경계 ----

test('activity 가 없는 백엔드는 항상 빈 목록', () => {
  assert.deepEqual(extract(null, claude[1]), []);
  assert.deepEqual(extract(undefined, claude[1]), []);
});

test('모르는 activity.type 은 던진다', () => {
  assert.throws(() => extract({ type: 'nope', rules: [] }, claude[1]), /activity\.type/);
});

test('객체가 아닌 줄은 빈 목록', () => {
  for (const v of [null, [], 'x', 3]) assert.deepEqual(extract(CLAUDE, v), []);
});

// ---- 설정 검증 ----

function cfgWith(activity) {
  const cfg = structuredClone(CONFIG);
  cfg.backends[0].activity = activity;
  // ${} 는 검증 대상이 아니다 — 치환된 모양으로 넣는다
  for (const b of cfg.backends) {
    if (b.spawn) b.spawn.cwd = '/tmp';
    if (b.model) b.model = 'm';
  }
  return cfg;
}

test('설정: 실제 backends.json 의 활동 규칙이 검증을 통과한다', () => {
  assert.doesNotThrow(() => validate(cfgWith(CLAUDE)));
});

test('설정: activity 가 null 이거나 없어도 된다', () => {
  assert.doesNotThrow(() => validate(cfgWith(null)));
  assert.doesNotThrow(() => validate(cfgWith(undefined)));
});

test('설정: 틀린 활동 규칙은 던진다', () => {
  const rule = { event: 'e', what: 'write', target: 't' };
  const bad = [
    [{ type: 'x', rules: [rule] }, /activity\.type/],
    [{ type: 'stream-event', rules: [] }, /rules/],
    [{ type: 'stream-event', rules: [{ ...rule, what: 'sing' }] }, /what/],
    [{ type: 'stream-event', rules: [{ ...rule, event: '' }] }, /event/],
    [{ type: 'stream-event', rules: [{ ...rule, target: undefined }] }, /target/],
    [{ type: 'stream-event', rules: [{ ...rule, match: {} }] }, /match/],
    [{ type: 'stream-event', rules: [{ ...rule, unwrap: ['('] }] }, /unwrap/],
  ];
  for (const [activity, re] of bad) assert.throws(() => validate(cfgWith(activity)), re, JSON.stringify(activity));
});

test('WHATS 는 여섯 — 화면 문구가 이 목록을 다 안다', () => {
  assert.deepEqual([...WHATS].sort(), ['delete', 'edit', 'read', 'run', 'say', 'write']);
});

// 10-04 성공 실행의 item.command 넷. 사용자 이름·홈 경로는 가린 fixture다.
const commands1004 = lines('codex-commands-10-04.ndjson');
const readable1004 = [
  'Get-Location; rg --files --hidden -g AGENTS.md -g TODO.md -g fruits.md -g count.md -g summary.md',
  'Get-ChildItem -Force; Get-ChildItem -Path . -Filter AGENTS.md -Recurse -File | Select-Object',
  "$ancestorInstructions = @('C:\\\\AGENTS.md', 'C:\\\\supervisor-trial\\\\AGENTS.md'); foreach (",
  "$ErrorActionPreference = 'Stop' $fruitNames = @(Get-Content -LiteralPath data/fruits.md",
];
for (const [i, evt] of commands1004.entries()) {
  test(`10-04 실물 명령 ${i + 1}: 셸 경로·인용 조각 없이 읽을 명령을 보인다`, () => {
    const expected = readable1004[i].slice(0, MAX_TEXT - 1) + '…';
    assert.deepEqual(extract(CODEX, evt), [{ what: 'run', target: expected }]);
  });
}

test('unwrap: 일치한 껍데기 안에만 설정의 치환을 순서대로 적용한다', () => {
  const rule = { unwrap: ['^wrapper "(.*)"$', { pattern: '<q>', replace: "'" }] };
  assert.equal(tidy('run', 'wrapper "echo <q>a<q> <q>b<q>"', rule), "echo 'a' 'b'");
  assert.equal(tidy('run', 'echo <q>a<q>', rule), 'echo <q>a<q>');
  assert.equal(tidy('run', 'wrapper "API_KEY=<q>hidden-value<q>"', rule), "API_KEY='***'");
});

test('unwrap 설정: 문자열 추출과 치환 규칙은 검증하고 잘못된 치환은 거부한다', () => {
  const rule = { event: 'e', what: 'run', target: 'command', unwrap: ['^wrapper (.*)$', { pattern: '<q>', replace: '' }] };
  const cfg = r => cfgWith({ type: 'stream-event', rules: [r] });
  assert.doesNotThrow(() => validate(cfg(rule)));
  for (const step of [null, {}, { pattern: '(', replace: '' }, { pattern: '', replace: '' }, { pattern: 'x', replace: 1 }]) {
    assert.throws(() => validate(cfg({ ...rule, unwrap: [step] })), /unwrap/);
  }
});

test('인용 조각 정리는 실제 명령의 따옴표·변수·줄바꿈 내용을 유지한다', () => {
  const rule = CODEX.rules.find(r => r.what === 'run');
  assert.equal(tidy('run', 'pwsh -Command "Write-Output \'hello\'"', rule), "Write-Output 'hello'");
  assert.equal(tidy('run', "pwsh -Command '$x = '\"'a'; \"'echo $x'", rule), "$x = 'a'; echo $x");
  assert.equal(tidy('run', 'echo \'"\'literal', rule), 'echo \'"\'literal');
});
