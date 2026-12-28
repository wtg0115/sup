import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { CLIS } from './cli-adapters.mjs';
const names=Object.keys(CLIS).join('|');
const direct=new RegExp(`(?:===|!==|==|!=|case\\s+)\\s*['"][^'"]*(?:${names})[^'"]*['"]|['"][^'"]*(?:${names})[^'"]*['"]\\s*(?:===|!==|==|!=)|\\.(?:includes|Equals)\\(['"][^'"]*(?:${names})[^'"]*['"]`,'i');
const branches=text=>text.split('\n').filter(l=>!/^\s*(?:\/\/|\*)/.test(l)&&direct.test(l));
test('product CLI-name branches stay in adapter data, never runtime or native relay',()=>{
  const files=readdirSync(import.meta.dirname).filter(f=>(f.endsWith('.mjs')&&!f.endsWith('.test.mjs')||f==='PtyConsole.cs')&&!['cli-adapters.mjs','cli-markers.mjs'].includes(f));
  const bad=files.flatMap(f=>branches(readFileSync(new URL('./'+f,import.meta.url),'utf8')).map(l=>f+': '+l.trim()));
  assert.deepEqual(bad,[]);
});
test('CLI branch guard detects planted comparisons and includes but permits data lookups',()=>{
  for(const cli of Object.keys(CLIS)){
    assert.equal(branches(`if(adapter === '${cli}-signals') go();`).length,1);
    assert.equal(branches(`if(adapter.includes('${cli}')) go();`).length,1);
    assert.equal(branches(`if('${cli}' === adapter) go();`).length,1);
  }
  assert.equal(branches('if(profile.signals.mode === "rollout") go();').length,0);
});
