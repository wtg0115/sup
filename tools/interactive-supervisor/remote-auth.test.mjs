import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, createHash, sign } from 'node:crypto';
const auth = () => import('./remote-auth.mjs');
export const ORIGIN = 'https://sup.example.ts.net';
export function fixture(algorithm = -7) {
  const keys = algorithm === -7 ? generateKeyPairSync('ec', { namedCurve: 'prime256v1' }) : generateKeyPairSync('rsa', { modulusLength: 2048 });
  const id = Buffer.from('test-credential').toString('base64url');
  const challenge = { value: Buffer.alloc(32, 7).toString('base64url'), expires: 2000, used: false, purpose: 'login' };
  function response({ type = 'webauthn.get', origin = ORIGIN, rpId = new URL(ORIGIN).hostname, flags = 5, count = 2, key = keys.privateKey, value = challenge.value } = {}) {
    const client = Buffer.from(JSON.stringify({ type, origin, challenge: value, crossOrigin: false }));
    let data = Buffer.alloc(37); createHash('sha256').update(rpId).digest().copy(data); data[32] = flags; data.writeUInt32BE(count, 33);
    if (type === 'webauthn.create') {
      data[32] |= 64;
      const size = Buffer.alloc(2); size.writeUInt16BE(Buffer.from(id, 'base64url').length);
      data = Buffer.concat([data, Buffer.alloc(16), size, Buffer.from(id, 'base64url'), Buffer.from([0xa0])]);
    }
    return { id, algorithm, publicKey: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      authenticatorData: data.toString('base64url'), clientDataJSON: client.toString('base64url'),
      signature: sign('sha256', Buffer.concat([data, createHash('sha256').update(client).digest()]), key).toString('base64url') };
  }
  const credential = { id, algorithm, publicKey: response().publicKey, signCount: 1 };
  return { keys, id, challenge, response, credential, args: { challenge, credential, origin: ORIGIN, rpId: new URL(ORIGIN).hostname, now: 1000, purpose: 'login' } };
}
for (const alg of [-7, -257]) test('passkey registration and signed assertion ' + alg, async () => {
  const { verifyRegistration, verifyAssertion } = await auth(), f = fixture(alg);
  const registered = verifyRegistration({ ...f.args, purpose: 'register', challenge: { ...f.challenge, purpose: 'register' }, response: f.response({ type: 'webauthn.create', count: 0 }) });
  assert.equal(registered.credential.algorithm, alg);
  const got = verifyAssertion({ ...f.args, response: f.response() });
  assert.equal(got.credential.signCount, 2); assert.equal(got.challenge.used, true);
  assert.equal(f.challenge.used, false); assert.equal(f.credential.signCount, 1);
});
const failures = {
  'reused challenge': f => ({ challenge: { ...f.challenge, used: true } }),
  'wrong origin': f => ({ response: f.response({ origin: 'https://evil.example' }) }),
  'wrong rpId': f => ({ response: f.response({ rpId: 'evil.example' }) }),
  'missing UV': f => ({ response: f.response({ flags: 1 }) }),
  'missing UP': f => ({ response: f.response({ flags: 4 }) }),
  'decreased signCount': f => ({ response: f.response({ count: 0 }) }),
  'unchanged nonzero signCount': f => ({ response: f.response({ count: 1 }) }),
  'other signing key': f => ({ response: f.response({ key: fixture().keys.privateKey }) }),
  'expired challenge': () => ({ now: 2000 }),
  'wrong challenge': f => ({ response: f.response({ value: Buffer.alloc(32, 8).toString('base64url') }) }),
  'wrong type': f => ({ response: f.response({ type: 'webauthn.create' }) }),
  'wrong purpose': () => ({ purpose: 'approve' }),
  'truncated authenticator data': f => ({ response: { ...f.response(), authenticatorData: 'AA' } }),
  'cross origin': f => ({ response: { ...f.response(), clientDataJSON: Buffer.from(JSON.stringify({ type: 'webauthn.get', origin: ORIGIN, challenge: f.challenge.value, crossOrigin: true })).toString('base64url') } }),
};
for (const [name, change] of Object.entries(failures)) test('reject ' + name, async () => {
  const { verifyAssertion } = await auth(), f = fixture();
  assert.throws(() => verifyAssertion({ ...f.args, response: f.response(), ...change(f) }));
});
test('registration rejects unsupported algorithms, mismatched key types and credential IDs', async () => {
  const { verifyRegistration } = await auth(), f = fixture();
  const args = { ...f.args, purpose: 'register', challenge: { ...f.challenge, purpose: 'register' } };
  for (const patch of [{ algorithm: -8 }, { algorithm: -257 }, { id: 'YWJj' }, { publicKey: 'AA' }, { authenticatorData: 'AA' }])
    assert.throws(() => verifyRegistration({ ...args, response: { ...f.response({ type: 'webauthn.create' }), ...patch } }));
});
