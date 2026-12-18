// WebAuthn verification only: no IO, clock, random source or CBOR decoder.
import { createHash, createPublicKey, timingSafeEqual, verify } from 'node:crypto';
const hash = b => createHash('sha256').update(b).digest();
const fail = what => { throw new Error('passkey: ' + what); };
export function bytes(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value) || value.length > 32768) fail('base64url');
  const b = Buffer.from(value, 'base64url');
  if (b.toString('base64url') !== value) fail('base64url');
  return b;
}
export function publicKey(credential) {
  const key = createPublicKey({ key: bytes(credential.publicKey), type: 'spki', format: 'der' });
  if (credential.algorithm === -7 && key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1') return key;
  if (credential.algorithm === -257 && key.asymmetricKeyType === 'rsa' && key.asymmetricKeyDetails?.modulusLength >= 2048) return key;
  fail('algorithm/key');
}
function common({ response, challenge, origin, rpId, now, purpose }, type) {
  if (!challenge || challenge.used || challenge.purpose !== purpose || !Number.isFinite(now) || now >= challenge.expires) fail('challenge expired/used/purpose');
  if (new URL(origin).origin !== origin || !origin.startsWith('https://') || new URL(origin).hostname !== rpId) fail('RP origin');
  const clientBytes = bytes(response.clientDataJSON), client = JSON.parse(clientBytes.toString('utf8'));
  if (client.type !== type || client.origin !== origin || client.challenge !== challenge.value ||
      (client.crossOrigin !== undefined && client.crossOrigin !== false) || client.topOrigin !== undefined) fail('client data');
  bytes(challenge.value);
  const data = bytes(response.authenticatorData);
  if (data.length < 37 || !timingSafeEqual(data.subarray(0, 32), hash(rpId))) fail('rpIdHash');
  const flags = data[32];
  if ((flags & 5) !== 5 || ((flags & 16) && !(flags & 8))) fail('UP/UV/backup flags');
  return { data, clientBytes, count: data.readUInt32BE(33), challenge: { ...challenge, used: true } };
}
export function verifyRegistration(args) {
  const checked = common(args, 'webauthn.create'), { response } = args;
  if (!(checked.data[32] & 64) || checked.data.length < 55) fail('attested credential data');
  const n = checked.data.readUInt16BE(53);
  if (!n || checked.data.length <= 55 + n || !bytes(response.id).equals(checked.data.subarray(55, 55 + n))) fail('credential id');
  const credential = { id: response.id, publicKey: response.publicKey, algorithm: response.algorithm, signCount: checked.count };
  publicKey(credential);
  // attestation:none has no attestation signature. The server must require an assertion with
  // this SPKI before persisting it; create alone never establishes possession of a private key.
  return { credential, challenge: checked.challenge };
}
export function verifyAssertion(args) {
  const checked = common(args, 'webauthn.get'), { response, credential } = args;
  if (response.id !== credential.id || !Number.isInteger(credential.signCount) || credential.signCount < 0 ||
      ((checked.count || credential.signCount) && checked.count <= credential.signCount)) fail('credential/counter');
  if (!verify('sha256', Buffer.concat([checked.data, hash(checked.clientBytes)]), publicKey(credential), bytes(response.signature))) fail('signature');
  return { credential: { ...credential, signCount: checked.count }, challenge: checked.challenge };
}
