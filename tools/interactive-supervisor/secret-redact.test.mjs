import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { writeHandoff } from './handoff-note.mjs';
import { redactSecrets } from './secret-redact.mjs';

test('알려진 키 모양과 개인 키 블록은 통째로 가린다', () => {
  const keys = ['sk-ant-api03-' + 'a'.repeat(40), 'sk-proj-' + 'B'.repeat(30), 'ghp_' + 'c'.repeat(36), 'github_pat_' + 'd'.repeat(50),
    'AKIA' + 'E'.repeat(16), 'xoxb-1234567890-abc', 'AIza' + 'f'.repeat(35), 'eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0.SflKxwRJSMeKKF2QT4'];
  for (const k of keys) {
    const r = redactSecrets(`키는 ${k} 야`);
    assert.equal(r.text, '키는 [가림] 야', k);
    assert.equal(r.count, 1);
  }
  const pem = '-----BEGIN OPENSSH PRIVATE KEY-----\nabc\ndef\n-----END OPENSSH PRIVATE KEY-----';
  assert.equal(redactSecrets('a\n' + pem + '\nb').text, 'a\n[가림]\nb');
});

test('이름=값 꼴은 이름은 두고 값만 가린다', () => {
  assert.equal(redactSecrets('password=hunter22').text, 'password=[가림]');
  assert.equal(redactSecrets('ANTHROPIC_API_KEY="abc123def456"').text, 'ANTHROPIC_API_KEY="[가림]"');
  assert.equal(redactSecrets('비밀번호: qwer1234!').text, '비밀번호: [가림]');
  assert.equal(redactSecrets('Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345').text, 'Authorization: Bearer [가림]');
});

test('코드와 평범한 글은 그대로 둔다', () => {
  for (const t of ['max_output_tokens: 1000', 'original_token_count', 'password 를 대화에 적지 마', 'sk-12', 'const x = 1;',
    'ANTHROPIC_API_KEY 를 세우면 종량제가 된다', '| 토큰 | 5시간 84% |']) {
    const r = redactSecrets(t);
    assert.equal(r.text, t, t);
    assert.equal(r.count, 0);
  }
});

test('인계 문서는 다음 CLI 에 넘기기 전에 가리고, 가린 곳 수를 한계 줄에 적는다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'redact-')), file = join(root, 'rollout.jsonl'), key = 'sk-proj-' + 'Z'.repeat(32);
  writeFileSync(file, JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '이 키로 해: ' + key }] } }) + '\n');
  const note = await writeHandoff({ folder: root, generation: 1, from: 'a', to: 'b', project: root, transcript: file, adapter: 'codex-signals', gitRun: () => { throw new Error('no git'); } });
  const doc = readFileSync(note.file, 'utf8');
  assert.match(doc, /이 키로 해: \[가림\]/);
  assert.doesNotMatch(doc, /ZZZZZZZZ/);
  assert.match(note.limitation, /비밀값 가림 \d+곳/);
});
