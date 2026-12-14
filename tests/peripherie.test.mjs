// Périphérie : livraison loin du centre Alefa = au moins le tarif Périphérie (5 000 Ar),
// même si les zones de distance sont larges ; récupération éloignée = 1 000 / 2 000 Ar en plus.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createD1 } from './d1-shim.mjs';
import { handleApi } from '../src/worker.js';
import { hashPassword } from '../src/lib.js';

const env = { DB: createD1(fileURLToPath(new URL('../migrations', import.meta.url))), PBKDF2_ITER: '1000' };
const db = env.DB.raw;
async function call(method, path, body, token) {
  const h = { 'content-type': 'application/json' };
  if (token) h.authorization = `Bearer ${token}`;
  const res = await handleApi(new Request('https://alefa.test' + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined }), env);
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const ANALAKELY = [-18.9065, 47.5253], AMBOHIDRATRIMO = [-18.8186, 47.4395], ITAOSY = [-18.9150, 47.4800], TALATAMATY = [-18.8420, 47.4800];
const est = (p, d, x = {}) => call('POST', '/api/estimate', { pickup_lat: p[0], pickup_lng: p[1], drop_lat: d[0], drop_lng: d[1], category: 'S', ...x }).then((r) => r.data);
let admin;

test('réglages comme en production : zones 10 / 20 / 30 km', async () => {
  db.prepare("INSERT INTO users (phone,name,role,pass_hash,pass_salt,status,created_at) VALUES ('+261340000000','Admin','admin',?,?,'active',0)").run(await hashPassword('admin123', 's', 1000), 's');
  admin = (await call('POST', '/api/auth/login', { phone: '0340000000', password: 'admin123' })).data.token;
  db.exec("UPDATE settings SET value = CASE key WHEN 'zone1_km' THEN '10' WHEN 'zone2_km' THEN '20' WHEN 'zone3_km' THEN '30' WHEN 'zones_enabled' THEN '1' WHEN 'direct_km' THEN '0' ELSE value END");
  db.exec("INSERT OR REPLACE INTO settings (key, value) VALUES ('centre_lat', '-18.9045'), ('centre_lng', '47.5340')"); // Ampandrana
});

test('Analakely → Ambohidratrimo : Périphérie 5 000 Ar (et non plus 3 000)', async () => {
  const q = await est(ANALAKELY, AMBOHIDRATRIMO);
  assert.equal(q.zone, 'Périphérie');
  assert.equal(q.fee, 5000);
  assert.deepEqual(q.lines, [['Livraison (Périphérie)', 5000]]);
});

test('en ville : prix inchangé, pas de frais de récupération', async () => {
  const q = await est(ANALAKELY, ITAOSY);
  assert.equal(q.fee, 2000);
  assert.equal(q.lines.length, 1);
});

test('récupération éloignée : +2 000 Ar depuis Ambohidratrimo, +1 000 Ar depuis Talatamaty', async () => {
  let q = await est(AMBOHIDRATRIMO, ANALAKELY);
  assert.deepEqual(q.lines.at(-1), ['Récupération éloignée', 2000]);
  q = await est(TALATAMATY, ANALAKELY);
  assert.deepEqual(q.lines.at(-1), ['Récupération éloignée', 1000]);
  // Dépôt au centre par l'expéditeur : pas de frais de récupération.
  q = await est(AMBOHIDRATRIMO, ANALAKELY, { category: 'L', centre_drop: true });
  assert.ok(!q.lines.some((l) => /Récupération/.test(l[0])));
});

test('zones éloignée et très éloignée (réglages comme en production : 3 / 6 / 8 km, Périphérie 6 000)', async () => {
  db.exec("UPDATE settings SET value = CASE key WHEN 'zone1_km' THEN '3' WHEN 'zone2_km' THEN '6' WHEN 'zone3_km' THEN '8' WHEN 'zone4_fee' THEN '6000' ELSE value END");
  let q = await est(ANALAKELY, AMBOHIDRATRIMO); // trajet ≈ 17 km
  assert.equal(q.zone, 'Zone éloignée'); assert.equal(q.fee, 8000);
  q = await est(ANALAKELY, [-18.6766, 47.4264]); // Ambohidratrimo nord, ≈ 33 km
  assert.equal(q.zone, 'Zone très éloignée'); assert.equal(q.fee, 10000);
  q = await est(ANALAKELY, TALATAMATY); // trajet ≈ 12 km
  assert.equal(q.zone, 'Périphérie'); assert.equal(q.fee, 6000);
  // trajet court mais destination éloignée du centre : tarif de la zone du lieu vu depuis le centre
  q = await est([-18.8250, 47.4450], AMBOHIDRATRIMO);
  assert.equal(q.zone, 'Zone éloignée'); assert.equal(q.lines[0][1], 8000);
  db.exec("UPDATE settings SET value = CASE key WHEN 'zone1_km' THEN '10' WHEN 'zone2_km' THEN '20' WHEN 'zone3_km' THEN '30' WHEN 'zone4_fee' THEN '5000' WHEN 'zone4_km' THEN '40' WHEN 'zone5_km' THEN '50' ELSE value END");
});

test('réglable dans l\'admin (0 = désactivé) et affiché dans les conditions', async () => {
  const g = await call('GET', '/api/admin/settings', null, admin);
  assert.equal(g.data.settings.periph_km, '8');
  assert.equal((await call('PUT', '/api/admin/settings', { settings: { periph_km: 0, pickup_far1_fee: 1500 } }, admin)).status, 200);
  assert.equal((await est(ANALAKELY, AMBOHIDRATRIMO)).fee, 3000);
  assert.deepEqual((await est(TALATAMATY, ANALAKELY)).lines.at(-1), ['Récupération éloignée', 1500]);
  const c = (await call('GET', '/api/conditions')).data;
  assert.equal(c.far.far1_fee, 1500);
  assert.equal(c.far.periph_fee, 5000);
});
