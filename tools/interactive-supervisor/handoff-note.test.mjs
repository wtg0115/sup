import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { codexExcerpt, writeHandoff } from './handoff-note.mjs';
import { TITLES,buildHandoff } from './handoff-doc.mjs';
import { PROMPTS } from '../handoff-preview/trial.mjs';

test('handoff extracts selected text, excludes tools/encrypted blocks and labels limits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'handoff-test-')), file = join(root, 'rollout.jsonl');
  writeFileSync(file, [
    { type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '현재 작업' }] } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '작업 결과' }, { type: 'encrypted_content', text: 'SECRET' }] } },
    { type: 'response_item', payload: { type: 'function_call_output', output: 'TOOL SECRET' } },
  ].map(JSON.stringify).join('\n') + '\nbroken\n');
  const extracted = await codexExcerpt(file); assert.equal(extracted.malformed, 1); assert.match(extracted.text, /현재 작업/); assert.doesNotMatch(extracted.text, /SECRET/);
  const note = await writeHandoff({ folder: root, generation: 1, from: 'a', to: 'b', project: root, transcript: file, adapter: 'codex-signals' });
  assert.equal(note.has_transcript, true); assert.match(readFileSync(note.file, 'utf8'), /새로운 사용자 지시가 아니다|새 지시가 아니다/);
});

// ---- 10-21: 실제 전환이 미리보기와 같은 문서를 쓴다 ----

const noGit = () => { throw new Error('no git'); };
test('R07 original request survives two switches with Codex first and Claude first',async()=>{
 for(const first of ['codex-signals','claude-signals']){
  const root=mkdtempSync(join(tmpdir(),'handoff-r07-')),adapters=[first,first==='codex-signals'?'claude-signals':'codex-signals',first],events=[];
  for(let i=0;i<3;i++){
   const generation=i+1,adapter=adapters[i],format=adapter==='codex-signals'?'rollout-dialogue':'hook-dialogue',dir=join(root,'child-'+generation),file=join(root,'source-'+generation+'.jsonl'),text=i?'CONTINUATION-'+generation:'ORIGINAL-FIRST-REQUEST';
   mkdirSync(dir);writeFileSync(join(dir,'binding.json'),JSON.stringify({transcript:file}));
   const row=adapter==='codex-signals'?{type:'response_item',timestamp:'2026-11-15T00:00:00Z',payload:{type:'message',role:'user',content:[{type:'input_text',text}]}}:{type:'user',timestamp:'2026-11-15T00:00:00Z',message:{role:'user',content:text}};
   writeFileSync(file,JSON.stringify(row)+'\n');events.push({kind:'spawn',generation,backend:'backend-'+generation,adapter,transcript_format:format});
  }
  writeFileSync(join(root,'events.jsonl'),events.map(JSON.stringify).join('\n'));writeFileSync(join(root,'state.json'),JSON.stringify({chain:['backend-1','backend-2','backend-3'],project:root}));
  for(let generation=1;generation<=3;generation++){
   const result=await buildHandoff(root,{generation,adapter:adapters[generation-1],gitRun:noGit}),original=result.text.split('## 원래 요청')[1]?.split('## ')[0];
   assert.match(original??'',/ORIGINAL-FIRST-REQUEST/,first+' generation '+generation);
   if(generation>1){assert.equal(result.info.earlier[0].adapter,first);assert.equal(result.info.earlier[0].format,first==='codex-signals'?'rollout-dialogue':'hook-dialogue');}
  }
 }
});
/** 시험 B 모양: 2단계 지시가 585번째 글자부터인 첫 요청, 1단계를 끝낸 턴 */
function trialB(root) {
  const ts = s => `2026-10-21T03:00:${String(s).padStart(2, '0')}Z`;
  const rows = [
    { type: 'user', timestamp: ts(0), message: { role: 'user', content: PROMPTS.b } },
    { type: 'assistant', timestamp: ts(2), message: { content: [{ type: 'text', text: '1단계부터 한다.' }] } },
    { type: 'assistant', timestamp: ts(3), message: { content: [{ type: 'tool_use', id: 'a', name: 'Write', input: { file_path: 'src/slug.mjs' } }] } },
    { type: 'user', timestamp: ts(4), message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' }] } },
    { type: 'assistant', timestamp: ts(5), message: { content: [{ type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'git commit -m step1' } }] } },
    { type: 'user', timestamp: ts(6), message: { content: [{ type: 'tool_result', tool_use_id: 'b', content: 'ok' }] } },
    { type: 'assistant', timestamp: ts(7), message: { content: [{ type: 'text', text: 'STEP1-DONE' }] } },
  ];
  const file = join(root, 'session.jsonl');
  writeFileSync(file, rows.map(r => JSON.stringify(r)).join('\n') + '\n');
  return file;
}
const write = (root, o) => writeHandoff({ folder: root, generation: 1, from: 'claude-code', to: 'codex', project: root, taskFile: null,
  adapter: 'claude-signals', gitRun: noGit, ...o }).then(r => ({ ...r, text: readFileSync(r.file, 'utf8') }));

test('시험 B 모양: 자동 전환 제목·사유·사용량, 그리고 500자 뒤의 2단계 지시가 인계에 실린다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'handoff-b-'));
  const r = await write(root, { transcript: trialB(root), reason: { kind: 'threshold', threshold: { short: 90, long: 95 }, usage: { short: 91, long: 40 } } });
  assert.match(r.text, /^# 자동 전환 인계 — 사용량 기준 도달\n/);
  assert.match(r.text, /사유: 사용량이 전환 기준에 닿아 supervisor 가 정상 종료를 요청했다 \(기준 5시간 90% · 주간 95%\)/);
  assert.match(r.text, /넘길 때 사용량: 5시간 91% · 주간 40%/);
  const original = r.text.split('## 원래 요청')[1].split('## ')[0];
  assert.match(original, /2단계: slugify\(text, \{ maxLength \}\)/, '2단계 지시가 원래 요청에 온전히 있다');
  assert.match(r.text, /- Bash git commit -m step1/);
  assert.match(r.text, /STEP1-DONE/);
  assert.equal(r.has_transcript, true);
});

test('사유마다 제목이 다르다: 한도 100%, 백그라운드 30분 초과, 수동, 기록 없음', async () => {
  const root = mkdtempSync(join(tmpdir(), 'handoff-titles-')), transcript = trialB(root);
  const title = async (reason, interrupted = null) => {
    const dir = join(root, String(Math.random()).slice(2)); mkdirSync(dir);
    return (await write(dir, { transcript, reason, interrupted })).text.split('\n')[0];
  };
  assert.equal(await title({ kind: 'limit', usage: { short: 100, long: 50 } }, { background: 1, why: 'limit' }), '# ' + TITLES.limit);
  assert.equal(await title({ kind: 'background-timeout' }, { background: 2, why: 'timeout' }), '# ' + TITLES['background-timeout']);
  assert.equal(await title({ kind: 'manual' }), '# 수동 전환 인계');
  // 음성 대조: 사유를 안 주면 "수동"이라고 지어내지 않는다
  assert.equal(await title(null), '# ' + TITLES.unknown);
});

// 11-04: 경고를 받은 턴이 기준 아래에서 끝나 넘긴 것. "기준 도달"이라고 쓰지 않는다
test('경고받은 턴 끝에서 넘긴 인계는 제목·사유가 그렇게 말한다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'handoff-warned-')), transcript = trialB(root);
  const r = await write(root, { transcript, reason: { kind: 'warned', threshold: { short: 95, long: 98 }, usage: { short: 93, long: 40 } } });
  assert.equal(r.text.split('\n')[0], '# 자동 전환 인계 — 사용량 경고를 받은 턴이 끝남');
  assert.match(r.text, /- 사유: 사용량 경고를 받은 턴이 끝나 supervisor 가 정상 종료를 요청했다\. 전환 기준\(5시간 95% · 주간 98%\)에는 아직 안 닿았다/);
});

test('headless 다섯 가지: 사유, 뺀 것 보고, 꼬리말 할 일, 못 읽었을 때 경고, 60,000자 상한', async () => {
  const root = mkdtempSync(join(tmpdir(), 'handoff-five-'));
  const ok = await write(root, { transcript: trialB(root), reason: { kind: 'manual' } });
  assert.match(ok.text, /- 사유: 수동 전환/);
  assert.match(ok.text, /hooks\/extract\.mjs 규칙으로 추린 기록이다[^\n]*\n- 응답 \d+개를 앞 300자에서, 요청 \d+개를 앞 500자에서 잘랐다\n- 도구 호출 2개, 도구 결과 2개/);
  assert.match(ok.text, /\n---\n\n할 일: /);
  assert.doesNotMatch(ok.text, /!!!/);

  const lost = mkdtempSync(join(tmpdir(), 'handoff-lost-'));
  const missing = await write(lost, { transcript: join(lost, 'gone.jsonl'), reason: { kind: 'manual' } });
  assert.match(missing.text, /^!!! 이전 세션의 대화 기록을 못 읽었다 — 이 인계에는 이전 대화가 없다 !!!\n찾아본 곳: .*gone\.jsonl {2}이유: 기록 파일이 없다\n이전 작업 내용을 짐작해서 이어가지 마라/);
  assert.equal(missing.has_transcript, false);

  const big = mkdtempSync(join(tmpdir(), 'handoff-big-')), file = join(big, 's.jsonl');
  const lines = [];
  for (let i = 0; i < 400; i++) lines.push({ type: 'user', timestamp: '2026-10-21T03:00:00Z', message: { content: `요청 ${i} ` + 'x'.repeat(480) } },
    { type: 'assistant', timestamp: '2026-10-21T03:00:01Z', message: { content: [{ type: 'text', text: `응답 ${i} ` + 'y'.repeat(290) }] } });
  writeFileSync(file, lines.map(l => JSON.stringify(l)).join('\n') + '\n');
  const capped = await write(big, { transcript: file, reason: { kind: 'manual' } });
  assert.ok(capped.text.length <= 60000, String(capped.text.length));
  assert.match(capped.text, /문서 길이 상한 때문에 앞쪽 \d+자를 잘랐다/);
  assert.match(capped.limitation, /잘림: 전체 흐름 앞쪽 \d+자/);
});

test('백그라운드가 도는 중에 넘겼으면 "끊긴 작업" 줄은 예전 모양 그대로다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'handoff-cut-'));
  const r = await write(root, { transcript: trialB(root), reason: { kind: 'limit' }, interrupted: { background: 1, why: 'limit' } });
  assert.match(r.text, /\n## 끊긴 작업\n백그라운드 작업 1개가 돌다 끊김 — transcript 확인\n/);
});

test('-TaskFile 내용은 "현재 작업" 으로 싣고, 없으면 그 절이 없다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'handoff-task-')), task = join(root, 'task.md');
  writeFileSync(task, 'TASK-BODY');
  const withTask = await write(root, { transcript: trialB(root), reason: { kind: 'manual' }, taskFile: task });
  assert.match(withTask.text, /## 현재 작업 \(사용자가 파일로 준 것\)\n`+text\nTASK-BODY/);
  const root2 = mkdtempSync(join(tmpdir(), 'handoff-notask-'));
  assert.doesNotMatch((await write(root2, { transcript: trialB(root2), reason: { kind: 'manual' } })).text, /## 현재 작업/);
});

test('이전 세대가 Codex 면 rollout 대화만 뽑고 주입·도구 호출을 버린다', async () => {
  const root = mkdtempSync(join(tmpdir(), 'handoff-codex-')), file = join(root, 'rollout.jsonl');
  writeFileSync(file, [
    { type: 'response_item', timestamp: 't0', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>x</environment_context>' }] } },
    { type: 'response_item', timestamp: 't1', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'CODEX-REQUEST' }] } },
    { type: 'response_item', timestamp: 't2', payload: { type: 'function_call', name: 'shell', arguments: JSON.stringify({ command: ['node', '--test'] }) } },
    { type: 'response_item', timestamp: 't3', payload: { type: 'function_call_output', output: 'TOOL-OUT' } },
    { type: 'response_item', timestamp: 't4', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'CODEX-DONE' }] } },
  ].map(r => JSON.stringify(r)).join('\n') + '\n');
  const r = await writeHandoff({ folder: root, generation: 2, from: 'codex', to: 'claude-code', project: root, taskFile: null, transcript: file,
    adapter: 'codex-signals', reason: { kind: 'manual' }, gitRun: noGit });
  const text = readFileSync(r.file, 'utf8');
  assert.match(text, /## 원래 요청[^\n]*\n`+text\nCODEX-REQUEST/);
  assert.doesNotMatch(text, /environment_context/);
  assert.doesNotMatch(text, /- shell node --test/);
  assert.doesNotMatch(text, /TOOL-OUT/);
  assert.match(text, /이전 세션\(Codex\)의 대화 글만 뽑은 것이다/);
});
