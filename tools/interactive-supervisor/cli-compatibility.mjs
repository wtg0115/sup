// No CLI execution here. A known version skips this; new versions compare with the latest verified baseline.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { CLIS } from './cli-adapters.mjs';
import { fingerprint, compareFingerprint, markers } from './cli-markers.mjs';
import {platform as defaultPlatform} from './platform.mjs';
const BASES = fileURLToPath(new URL('./fingerprints/', import.meta.url));
const CACHE = fileURLToPath(new URL('./runtime/fingerprint-checks/', import.meta.url));
const hash = b => createHash('sha256').update(b).digest('hex');
export function inspectCompatibility(cli, version, executable, { bases = BASES, cache = CACHE, read = readFileSync,platform=defaultPlatform,screenProfile='unverified' } = {}) {
  const evidence=platform.cliEvidence({cli,version,screenProfile}).evidence;
  const baseVersion = evidence?platform.verifiedVersions({cli,screenProfile}).at(-1):CLIS[cli].versions.verified.at(-1);
  const blocked = message => ({ ok: false, base_version: baseVersion??null, changes: [message],...(evidence?{evidence}:{} ) });
  if (!version) return blocked('CLI 판을 읽지 못함');
  if(!baseVersion)return blocked('이 환경에서 실물 확인한 화면 profile이 없음');
  let baseText, bytes;
  try { baseText = read(evidence?join(bases,encodeURIComponent(evidence.platform)+'-'+encodeURIComponent(evidence.arch),encodeURIComponent(cli)+'-'+encodeURIComponent(baseVersion)+'-'+encodeURIComponent(screenProfile)+'.json'):join(bases, cli + '-' + baseVersion + '.json'), 'utf8'); }
  catch { return blocked('비교할 지문이 없음: ' + cli + ' ' + baseVersion); }
  try { bytes = read(executable); } catch { return blocked('실행 파일을 읽지 못함'); }
  const sourceHash = hash(bytes), contract = JSON.stringify({ markers: markers(cli), input: CLIS[cli].input });
  const key = hash((evidence?JSON.stringify(evidence):'')+baseText + contract + sourceHash + version), file = cache ? join(cache, key + '.json') : null;
  if (file) try {
    const saved = JSON.parse(read(file, 'utf8'));
    if (saved.key === key && typeof saved.result?.ok === 'boolean' && Array.isArray(saved.result.changes)) return { ...saved.result, cached: true };
  } catch { }
  let changes;
  try { changes = compareFingerprint(JSON.parse(baseText), fingerprint(bytes, cli,{platform,version,screenProfile})); }
  catch { return blocked('비교할 지문 형식이 잘못됨: ' + baseVersion); }
  const result = { ok: changes.length === 0, base_version: baseVersion, source_sha256: sourceHash, changes, cached: false,...(evidence?{evidence}:{}) };
  // Cache failure never changes the verdict. Content, baseline and reader contract all invalidate the cache.
  if (file) try { mkdirSync(cache, { recursive: true }); writeFileSync(file, JSON.stringify({ key, result }) + '\n'); } catch { }
  return result;
}
// 12-14 (user: "애들 업데이트해도 적용되게"): a CLI whose markers moved no longer stops sup from starting. The run starts with
// switching off (runtime switchGate 'unverified-version'); approvals keep their own fingerprint (providers approvalVerified) and an
// unread screen still holds /exit, clears and phone input. These lines say so before the overlay opens. -AllowUnverified as before.
export function compatibilityNotice(versions, allowUnverified = false) {
  return Object.values(versions ?? {}).filter(v => !v.verified).map(v => {
    const head = v.label + ' ' + (v.version ?? '판 모름');
    // 12-24 맥 평가: 화면 실물 확인 전인 OS 는 switchGate 가 -AllowUnverified 와 상관없이 막는다. 켤 수 있는 것처럼 말하지 않는다.
    if (v.controlsVerified === false) return head + ' · 이 OS 에서는 CLI 화면 실물 확인 전이라 자동 전환을 꺼 둬(-AllowUnverified 로도 안 켜져). 넘길 땐 다른 터미널에서 sup switch';
    if (v.compatibility?.ok) return head + ' · 자동 검사 통과';
    if (allowUnverified) return head + ' · 이번 실행만 자동 전환 허용(-AllowUnverified)';
    return head + ' · 확인한 판과 화면 표지가 달라 자동 전환을 끈 채로 시작해(안전 모드)\n'
      + (v.compatibility?.changes ?? ['비교 결과 없음']).map(x => '- ' + x).join('\n')
      + '\n바뀐 곳 확인: sup markers · 이번 실행만 전환을 켜려면 -AllowUnverified';
  });
}
