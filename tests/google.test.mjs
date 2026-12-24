// Connexion avec Google : jeton vérifié auprès de Google (simulé), téléphone demandé à la première connexion,
// compte sans mot de passe (ajout possible ensuite dans le profil), refus si le jeton n'est pas pour Colis.mg.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createD1 } from './d1-shim.mjs';
import { handleApi } from '../src/worker.js';
import { hashPassword } from '../src/lib.js';

const env = { DB: createD1(fileURLToPath(new URL('../migrations', import.meta.url))), PBKDF2_ITER: '1000' };
const db = env.DB.raw;
const CID = '123-abc.apps.googleusercontent.com';
const TOKENS = {
  good: { aud: CID, iss: 'https://accounts.google.com', exp: String(Math.floor(Date.now() / 1000) + 3600), email: 'rova@gmail.com', email_verified: 'true', sub: 'g-111', name: 'Rova Rakoto' },
  other: { aud: 'autre-site.apps.googleusercontent.com', iss: 'accounts.google.com', exp: String(Math.floor(Date.now() / 1000) + 3600), email: 'x@gmail.com', email_verified: 'true', sub: 'g-222' },
};
globalThis.fetch = async (url) => {
  const tok = new URL(String(url)).searchParams.get('id_token');
  const g = TOKENS[tok.replace(/^jwt-/, '').replace(/x+$/, '')];
  return new Response(JSON.stringify(g || { error: 'invalid_token' }), { status: g ? 200 : 400 });
};
async function call(method, path, body, token) {
  const h = { 'content-type': 'application/json' };
  if (token) h.authorization = `Bearer ${token}`;
  const res = await handleApi(new Request('https://alefa.test' + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined }), env);
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const CRED = 'jwt-good' + 'x'.repeat(30);

test('désactivé tant que l\'identifiant Google n\'est pas réglé', async () => {
  assert.equal((await call('POST', '/api/auth/google', { credential: CRED })).status, 503);
  assert.equal((await call('GET', '/api/config')).data.google_client_id, null);
});

test('réglage par l\'administrateur (format vérifié) puis publié dans la configuration', async () => {
  db.prepare("INSERT INTO users (phone,name,role,pass_hash,pass_salt,status,created_at) VALUES ('+261340000000','Admin','admin',?,?,'active',0)").run(await hashPassword('admin123', 's', 1000), 's');
  const admin = (await call('POST', '/api/auth/login', { phone: '0340000000', password: 'admin123' })).data.token;
  assert.equal((await call('GET', '/api/admin/settings', null, admin)).status, 200); // crée le réglage
  assert.equal((await call('PUT', '/api/admin/settings', { settings: { google_client_id: 'nimporte quoi' } }, admin)).status, 400);
  assert.equal((await call('PUT', '/api/admin/settings', { settings: { google_client_id: CID } }, admin)).status, 200);
  assert.equal((await call('GET', '/api/config')).data.google_client_id, CID);
});

test('première connexion : téléphone demandé, puis compte créé sans mot de passe', async () => {
  let r = await call('POST', '/api/auth/google', { credential: CRED });
  assert.equal(r.status, 200); assert.equal(r.data.need_phone, true); assert.equal(r.data.name, 'Rova Rakoto'); assert.equal(r.data.email, 'rova@gmail.com');
  assert.equal((await call('POST', '/api/auth/google', { credential: CRED, phone: '0331112233' })).data.error, 'terms_required');
  r = await call('POST', '/api/auth/google', { credential: CRED, phone: '0331112233', name: 'Rova Rakoto', accept_terms: true });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.user.phone, '+261331112233'); assert.equal(r.data.user.has_password, false); assert.equal(r.data.user.google, true); assert.equal(r.data.user.email, 'rova@gmail.com');
  // connexion par numéro impossible sans mot de passe : message clair
  const l = await call('POST', '/api/auth/login', { phone: '0331112233', password: 'xxxxxx' });
  assert.equal(l.status, 401); assert.equal(l.data.error, 'google_only');
});

test('connexions suivantes : directement connecté ; ajout d\'un mot de passe sans « mot de passe actuel »', async () => {
  const r = await call('POST', '/api/auth/google', { credential: CRED });
  assert.equal(r.status, 200); assert.ok(r.data.token);
  const tok = r.data.token;
  assert.equal((await call('PATCH', '/api/me', { new_password: 'nouveau1' }, tok)).status, 200);
  assert.equal((await call('POST', '/api/auth/login', { phone: '0331112233', password: 'nouveau1' })).status, 200);
  assert.equal((await call('GET', '/api/me', null, tok)).data.user.has_password, true);
});

test('jeton refusé : pour un autre site, ou faux', async () => {
  assert.equal((await call('POST', '/api/auth/google', { credential: 'jwt-other' + 'x'.repeat(30) })).status, 401);
  assert.equal((await call('POST', '/api/auth/google', { credential: 'jwt-faux' + 'x'.repeat(30) })).status, 401);
});

test('un numéro déjà inscrit ne peut pas être repris par un nouveau compte Google', async () => {
  TOKENS.third = { ...TOKENS.good, sub: 'g-333', email: 'autre@gmail.com' };
  const r = await call('POST', '/api/auth/google', { credential: 'jwt-third' + 'x'.repeat(30), phone: '0331112233', name: 'Intrus', accept_terms: true });
  assert.equal(r.status, 409);
});
