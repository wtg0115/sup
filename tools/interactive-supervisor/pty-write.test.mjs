import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

test('U04 committed short writes continue at the suffix and failures close automatic control', {skip:process.platform!=='win32',timeout:30000},()=>{
  const dir=mkdtempSync(join(import.meta.dirname,'runtime','windows-write-'));
  let source=readFileSync(new URL('./PtyConsole.cs',import.meta.url),'utf8').replace('class PtyConsole {','partial class PtyConsole {');
  // Explicit regression copy of the former single WriteFile && full-length check.
  if(process.env.SUP_PTY_WRITE_LEGACY==='1'){
    const start=source.indexOf('    committed=0;var elapsed='),end=source.indexOf('\n  static bool ControlWrite',start);
    assert.ok(start>0&&end>start);
    source=source.slice(0,start)+'    return write(data,out committed)&&committed==data.Length;\n  }\n'+source.slice(end);
  }
  source+=`
partial class PtyConsole {
  static void Demand(bool value,string label){if(!value)throw new Exception(label);}
  public static void BoundaryTests(){
    int calls=0,n;var bytes=new byte[]{1,2,3,4};var seen=new List<byte>();controlFault=false;
    bool ok=WritePlan(bytes,delegate(byte[] part,out int count){calls++;count=Math.Min(2,part.Length);for(int i=0;i<count;i++)seen.Add(part[i]);return true;},()=>true,out n);
    Demand(ok&&n==4&&calls==2&&String.Join(",",seen)=="1,2,3,4","short write suffix");
    controlFault=false;calls=0;
    ok=WritePlan(bytes,delegate(byte[] part,out int count){calls++;count=2;return false;},()=>true,out n);
    Demand(!ok&&n==2&&calls==1&&controlFault,"failed write committed prefix");
    ok=WritePlan(bytes,delegate(byte[] part,out int count){calls++;count=4;return true;},()=>true,out n);
    Demand(!ok&&n==0&&calls==1,"fault forbids replay");
    controlFault=false;calls=0;
    ok=WritePlan(bytes,delegate(byte[] part,out int count){calls++;count=1;return true;},()=>calls==0,out n);
    Demand(!ok&&n==1&&calls==1&&controlFault,"boundary after prefix");
    controlFault=false;calls=0;
    ok=WritePlan(bytes,delegate(byte[] part,out int count){calls++;count=0;return true;},()=>true,out n);
    Demand(!ok&&n==0&&calls==1&&controlFault,"zero progress");
    StartLock("equal",Now());Demand(!LiveLock("equal"),"lock equality expires");
    foreach(string kind in new[]{"exit","ps","clear","confirm","deny","approve","remote-input","remote-submit","lock"}){
      Demand(TakeRequest(kind,"A")&&TakeRequest(kind,"B")&&!TakeRequest(kind,"A"),kind+" replay");
    }
    for(int i=0;i<65536;i++)Demand(TakeRequest("capacity",i.ToString()),"capacity insert");
    Demand(!TakeRequest("capacity","overflow")&&!TakeRequest("capacity","0"),"capacity never evicts");
  }
}
class BoundaryHarness {static int Main(){try{PtyConsole.BoundaryTests();return 0;}catch(Exception e){Console.Error.WriteLine(e.Message);return 1;}}}
`;
  const file=join(dir,'Boundary.cs'),exe=join(dir,'Boundary.exe');writeFileSync(file,source);
  const build=spawnSync(join(process.env.WINDIR,'Microsoft.NET','Framework64','v4.0.30319','csc.exe'),
    ['/nologo','/main:BoundaryHarness','/target:exe',`/out:${exe}`,'/reference:System.Web.Extensions.dll',file],{encoding:'utf8',windowsHide:true,timeout:20000});
  assert.equal(build.status,0,build.stdout+build.stderr);
  const run=spawnSync(exe,[],{encoding:'utf8',windowsHide:true,timeout:5000});
  assert.equal(run.status,0,run.stdout+run.stderr);
});
