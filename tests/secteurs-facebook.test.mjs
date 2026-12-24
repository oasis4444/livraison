// Prix par secteur (centre-ville / périphérie, « à partir de »), tailles par volume et poids volumétrique,
// destination sans carte (repère seulement), connexion avec Facebook (Facebook simulé).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createD1 } from './d1-shim.mjs';
import { handleApi } from '../src/worker.js';
import { hashPassword } from '../src/lib.js';
import { categoryOf, sizeInfo } from '../src/rules.js';

const env = { DB: createD1(fileURLToPath(new URL('../migrations', import.meta.url))), PBKDF2_ITER: '1000' };
const db = env.DB.raw;
const APP = '123456789012345', SECRET = 'a'.repeat(32);
const FB = { good: { user_id: '9001', app_id: APP, name: 'Hanta Rabe', email: 'hanta@fb.mg' }, other: { user_id: '9002', app_id: '999999999999', name: 'X' } };
globalThis.fetch = async (url) => {
  const u = new URL(String(url));
  if (u.pathname.endsWith('/debug_token')) {
    const key = u.searchParams.get('input_token').replace(/x+$/, '');
    if (u.searchParams.get('access_token') !== `${APP}|${SECRET}`) return new Response('{}', { status: 400 });
    const f = FB[key];
    return new Response(JSON.stringify({ data: f ? { is_valid: true, app_id: f.app_id, user_id: f.user_id } : { is_valid: false } }));
  }
  if (u.pathname.endsWith('/me')) { const f = FB[u.searchParams.get('access_token').replace(/x+$/, '')]; return new Response(JSON.stringify(f ? { id: f.user_id, name: f.name, email: f.email } : {})); }
  return new Response('[]');
};
async function call(method, path, body, token) {
  const h = { 'content-type': 'application/json' };
  if (token) h.authorization = `Bearer ${token}`;
  const res = await handleApi(new Request('https://alefa.test' + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined }), env);
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
let admin, client;
const ANALAKELY = [-18.9065, 47.5253];

test('tailles par volume et poids volumétrique (200 kg/m³)', () => {
  const st = {};
  assert.deepEqual(sizeInfo(st, { weight: 2, dims: [50, 40, 30] }), { volume: 0.06, vol_kg: 12, weight: 2, taxed_kg: 12 });
  assert.equal(categoryOf(st, { weight: 2, dims: [50, 40, 30] }), 'L');   // gros mais léger : compte pour son volume
  assert.equal(categoryOf(st, { weight: 9, dims: [20, 20, 10] }), 'M');   // petit mais lourd : compte pour son poids
  assert.equal(categoryOf(st, { weight: 1, dims: [25, 20, 10] }), 'S');
  assert.equal(categoryOf(st, { weight: 1, dims: [70, 60, 50] }), 'XL');  // 0,21 m³ : trop volumineux pour une moto
});

test('mise en place : prix par secteur', async () => {
  db.prepare("INSERT INTO users (phone,name,role,pass_hash,pass_salt,status,created_at) VALUES ('+261340000000','Admin','admin',?,?,'active',0)").run(await hashPassword('admin123', 's', 1000), 's');
  admin = (await call('POST', '/api/auth/login', { phone: '0340000000', password: 'admin123' })).data.token;
  assert.equal((await call('GET', '/api/admin/settings', null, admin)).status, 200);
  const r = await call('PUT', '/api/admin/settings', { settings: { price_mode: 'axe', landmarks: 'Ampandrana, en face Ambassade de Libye\nItaosy Andranonahoatra, Shop Liantsoa' } }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  client = (await call('POST', '/api/auth/register', { accept_terms: true, phone: '0331112233', name: 'Rova Client', password: 'secret1' })).data.token;
});

test('centre-ville dès 2 000 Ar, périphérie dès 5 000 Ar (par le nom du quartier, sans carte)', async () => {
  const q = (drop, x = {}) => call('POST', '/api/estimate', { pickup_lat: ANALAKELY[0], pickup_lng: ANALAKELY[1], drop, category: 'S', ...x }).then((r) => r.data);
  let r = await q('Ankorondrano (en face Galaxy)');
  assert.equal(r.fee, 2000); assert.equal(r.from, true); assert.equal(r.zone, 'Centre-ville');
  r = await q('Itaosy Andranonahoatra (à côté de Shop Liantsoa)');
  assert.equal(r.fee, 5000); assert.equal(r.zone, 'Périphérie');
  r = await q('Ivato aéroport', { category: 'M' });
  assert.equal(r.fee, 6000); // 5 000 + supplément M
  const c = (await call('GET', '/api/conditions')).data;
  assert.equal(c.price_mode, 'axe'); assert.equal(c.axe.city, 2000); assert.equal(c.axe.periph, 5000); assert.equal(c.zones, null);
  assert.deepEqual(c.landmarks, ['Ampandrana, en face Ambassade de Libye', 'Itaosy Andranonahoatra, Shop Liantsoa']);
  assert.equal(c.categories[1].m3, 0.05); assert.equal(c.vol_kg_m3, 200);
});

test('envoi avec destination sans carte (repère seulement) et mesures : taille calculée par le volume', async () => {
  const r = await call('POST', '/api/shipments', { pickup_addr: 'Ampandrana (en face Ambassade de Libye)', pickup_lat: ANALAKELY[0], pickup_lng: ANALAKELY[1],
    recipient_name: 'Hery', recipient_phone: '0341234567', drop_addr: 'Itaosy (Andranonahoatra, à côté de Shop Liantsoa)', description: 'Oreillers', category: 'S', size: { l: 50, w: 40, h: 30 }, weight: 2 }, client);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const s = r.data.shipment;
  assert.equal(s.category, 'L'); assert.deepEqual(s.size, { l: 50, w: 40, h: 30 }); assert.equal(s.weight_kg, 2);
  assert.equal(s.fee, 5000 + 3000 + 2000); // périphérie + supplément L + récupération d'un colis L
});

test('Facebook : désactivé tant que l\'app n\'est pas réglée, puis téléphone demandé et compte créé', async () => {
  assert.equal((await call('POST', '/api/auth/facebook', { access_token: 'good' + 'x'.repeat(30) })).status, 503);
  assert.equal((await call('PUT', '/api/admin/settings', { settings: { facebook_app_id: 'abc' } }, admin)).status, 400);
  assert.equal((await call('PUT', '/api/admin/settings', { settings: { facebook_app_id: APP, facebook_app_secret: SECRET } }, admin)).status, 200);
  // la clé secrète n'est jamais renvoyée en entier, et la renvoyer masquée ne l'efface pas
  const g = (await call('GET', '/api/admin/settings', null, admin)).data.settings;
  assert.equal(g.facebook_app_secret, '••••aaaa');
  assert.equal((await call('PUT', '/api/admin/settings', { settings: { facebook_app_secret: g.facebook_app_secret } }, admin)).status, 200);
  assert.equal((await call('GET', '/api/config')).data.facebook_app_id, APP);
  let r = await call('POST', '/api/auth/facebook', { access_token: 'good' + 'x'.repeat(30) });
  assert.equal(r.data.need_phone, true); assert.equal(r.data.name, 'Hanta Rabe');
  r = await call('POST', '/api/auth/facebook', { access_token: 'good' + 'x'.repeat(30), phone: '0329876543', name: 'Hanta Rabe', accept_terms: true });
  assert.equal(r.status, 201, JSON.stringify(r.data));
  assert.equal(r.data.user.facebook, true); assert.equal(r.data.user.has_password, false); assert.equal(r.data.user.email, 'hanta@fb.mg');
  r = await call('POST', '/api/auth/facebook', { access_token: 'good' + 'x'.repeat(30) });
  assert.equal(r.status, 200); assert.ok(r.data.token);
});

test('Facebook : jeton d\'une autre application ou faux = refusé', async () => {
  assert.equal((await call('POST', '/api/auth/facebook', { access_token: 'other' + 'x'.repeat(30) })).status, 401);
  assert.equal((await call('POST', '/api/auth/facebook', { access_token: 'faux' + 'x'.repeat(30) })).status, 401);
});
