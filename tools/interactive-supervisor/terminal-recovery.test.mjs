import test from 'node:test';import assert from 'node:assert/strict';import {spawnSync} from 'node:child_process';
const moduleUrl=new URL('./terminal-recovery.mjs',import.meta.url).href;
test('manager uncaught rejection and exit paths restore terminal modes exactly once',()=>{
 const script=`const m=await import(${JSON.stringify(moduleUrl)}).catch(()=>null);m?.installTerminalRecovery({fatalExit:()=>{}});process.emit('uncaughtException',new Error('PRIVATE'));process.emit('unhandledRejection',new Error('PRIVATE'),Promise.resolve());process.emit('exit',0);process.emit('exit',0);`;
 const r=spawnSync(process.execPath,['--input-type=module','-e',script],{encoding:'utf8',timeout:5000});assert.equal(r.status,0);for(const mode of ['1000l','1002l','1003l','1004l','1006l','2004l','25h'])assert.equal(r.stdout.split('\x1b[?'+mode).length-1,1,mode);assert.ok(!r.stderr.includes('PRIVATE'));
});
test('a real unhandled rejection restores modes and exits unsuccessfully without exception contents',()=>{
 const r=spawnSync(process.execPath,['--input-type=module','-e',`const m=await import(${JSON.stringify(moduleUrl)}).catch(()=>null);m?.installTerminalRecovery();Promise.reject(new Error('PRIVATE_REJECTION'));`],{encoding:'utf8',timeout:5000});assert.equal(r.status,1);assert.equal(r.stdout.split('\x1b[?25h').length-1,1);assert.ok(!r.stderr.includes('PRIVATE_REJECTION'));
});
