// E-mail facultatif : inscription avec ou sans e-mail, format vérifié, modifiable dans le profil.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createD1 } from './d1-shim.mjs';
import { handleApi } from '../src/worker.js';

const env = { DB: createD1(fileURLToPath(new URL('../migrations', import.meta.url))), PBKDF2_ITER: '1000' };
async function call(method, path, body, token) {
  const h = { 'content-type': 'application/json' };
  if (token) h.authorization = `Bearer ${token}`;
  const res = await handleApi(new Request('https://alefa.test' + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined }), env);
  return { status: res.status, data: await res.json().catch(() => null) };
}

test('inscription sans e-mail', async () => {
  const r = await call('POST', '/api/auth/register', { accept_terms: true, phone: '0331111111', name: 'Sans Mail', password: 'secret1' });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.user.email, null);
});
test('e-mail invalide refusé, sans créer le compte', async () => {
  const r = await call('POST', '/api/auth/register', { accept_terms: true, phone: '0332222222', name: 'Mauvais', password: 'secret1', email: 'pas-un-mail' });
  assert.equal(r.status, 400);
  const again = await call('POST', '/api/auth/register', { accept_terms: true, phone: '0332222222', name: 'Bon', password: 'secret1', email: ' Rasoa@Exemple.MG ' });
  assert.equal(again.status, 201, JSON.stringify(again.data));
  assert.equal(again.data.user.email, 'rasoa@exemple.mg');
  const tok = again.data.token;
  assert.equal((await call('PATCH', '/api/me', { email: 'autre@exemple.mg' }, tok)).status, 200);
  assert.equal((await call('GET', '/api/me', null, tok)).data.user.email, 'autre@exemple.mg');
  assert.equal((await call('PATCH', '/api/me', { email: '' }, tok)).status, 200); // effacer
  assert.equal((await call('GET', '/api/me', null, tok)).data.user.email, null);
});
