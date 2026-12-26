// Téléphones de la société : compte livreur lié à un téléphone, refus sur un autre, perte / vol,
// batterie (application et Traccar), alertes GPS coupé et batterie faible.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createD1 } from './d1-shim.mjs';
import { handleApi } from '../src/worker.js';
import { hashPassword } from '../src/lib.js';
import { alertHolds } from '../src/shipments.js';

const env = { DB: createD1(fileURLToPath(new URL('../migrations', import.meta.url))), PBKDF2_ITER: '1000' };
const db = env.DB.raw;
async function call(method, path, body, token) {
  const h = { 'content-type': 'application/json' };
  if (token) h.authorization = `Bearer ${token}`;
  const res = await handleApi(new Request('https://alefa.test' + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined }), env);
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const PHONE_A = 'a'.repeat(32), PHONE_B = 'b'.repeat(32);
let admin, hery, tok;
const login = (device_id) => call('POST', '/api/auth/login', { phone: '0341000001', password: 'velo1234', device_id });

test('mise en place : un livreur', async () => {
  db.prepare("INSERT INTO users (phone,name,role,pass_hash,pass_salt,status,created_at) VALUES ('+261340000000','Admin','admin',?,?,'active',0)").run(await hashPassword('admin123', 's', 1000), 's');
  admin = (await call('POST', '/api/auth/login', { phone: '0340000000', password: 'admin123' })).data.token;
  await call('POST', '/api/admin/users', { role: 'courier', phone: '0341000001', name: 'Hery Velo', cin: '101211100001', password: 'velo1234', vehicle: 'velo' }, admin);
  hery = db.prepare("SELECT id FROM users WHERE name = 'Hery Velo'").get().id;
  db.prepare("UPDATE users SET status = 'active' WHERE id = ?").run(hery);
  // sans réglage : le livreur peut se connecter sur n'importe quel téléphone
  assert.equal((await login(PHONE_B)).status, 200);
});

test('le centre lie le compte au téléphone de la société : connexion sur ce téléphone seulement', async () => {
  let r = await call('POST', `/api/admin/couriers/${hery}/device`, { label: 'Samsung A15 · puce 034 11 111 11', bind: true, lock: true }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.device.device_bind, true); assert.equal(r.data.device.bound, false); assert.equal(r.data.device.device_id, undefined);
  r = await login(PHONE_A); // le téléphone de la société se connecte : il est lié, les autres sont déconnectés
  assert.equal(r.status, 200); tok = r.data.token;
  assert.equal(db.prepare('SELECT COUNT(*) n FROM sessions WHERE user_id = ?').get(hery).n, 1);
  r = await call('GET', `/api/admin/couriers/${hery}/device`, null, admin);
  assert.equal(r.data.device.bound, true); assert.equal(r.data.device.device_lock, true); assert.equal(r.data.device.device_label, 'Samsung A15 · puce 034 11 111 11');
  // un autre téléphone est refusé, et le centre est prévenu
  r = await login(PHONE_B);
  assert.equal(r.status, 403); assert.equal(r.data.error, 'device_locked');
  assert.ok(db.prepare("SELECT body FROM complaints ORDER BY id DESC LIMIT 1").get().body.includes('autre téléphone'));
  assert.equal((await login(PHONE_A)).status, 200);
  // l'identifiant du téléphone n'est jamais renvoyé au livreur
  assert.equal((await call('GET', '/api/me', null, tok)).data.courier.device_id, undefined);
});

test('batterie envoyée par l\'application, visible par le centre', async () => {
  db.prepare('UPDATE couriers SET available = 1 WHERE user_id = ?').run(hery);
  assert.equal((await call('POST', '/api/courier/location', { lat: -18.9065, lng: 47.5253, battery: 0.42 }, tok)).status, 200);
  const d = (await call('GET', `/api/admin/couriers/${hery}/device`, null, admin)).data.device;
  assert.equal(d.battery, 42);
  const u = (await call('GET', '/api/admin/users?role=courier', null, admin)).data.users.find((x) => x.id === hery);
  assert.equal(u.battery, 42); assert.equal(u.device_bound, 1);
});

test('alertes : GPS coupé pendant qu\'il a un colis, batterie faible', async () => {
  const cli = (await call('POST', '/api/auth/register', { accept_terms: true, phone: '0331112233', name: 'Rova Client', password: 'secret1' })).data.token;
  const cr = await call('POST', '/api/shipments', { pickup_addr: 'Anosy', pickup_lat: -18.9065, pickup_lng: 47.5253, recipient_name: 'Koto', recipient_phone: '0347777777', drop_addr: 'Ankorondrano', drop_lat: -18.879, drop_lng: 47.508, description: 'livre', category: 'S' }, cli);
  assert.equal(cr.status, 201, JSON.stringify(cr.data)); const s = cr.data.shipment;
  db.prepare("UPDATE shipments SET status = 'assigned', courier_id = ? WHERE id = ?").run(hery, s.id);
  db.prepare('UPDATE couriers SET last_seen = ?, battery = 9, battery_at = ? WHERE user_id = ?').run(Date.now() - 25 * 60e3, Date.now() - 60e3, hery);
  await alertHolds(env);
  const al = db.prepare('SELECT body FROM complaints ORDER BY id DESC LIMIT 5').all().map((x) => x.body).join(' | ');
  assert.match(al, /Hery Velo n'envoie plus sa position depuis 25 min \(1 colis en cours\)/);
  assert.match(al, /Batterie du téléphone de Hery Velo : 9 %/);
  // pas de doublon au passage suivant
  const n = db.prepare('SELECT COUNT(*) n FROM complaints').get().n;
  await alertHolds(env);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM complaints').get().n, n);
});

test('téléphone perdu ou volé : déconnecté, bloqué partout ; le centre peut lier un nouveau téléphone', async () => {
  let r = await call('POST', `/api/admin/couriers/${hery}/lost`, {}, admin);
  assert.equal(r.status, 200);
  assert.equal(r.data.device.bound, false); assert.equal(r.data.device.sessions, 0);
  assert.equal((await call('GET', '/api/me', null, tok)).status, 401);   // session coupée
  assert.equal((await login(PHONE_A)).status, 403);                      // même l'ancien téléphone est refusé
  await call('POST', `/api/admin/couriers/${hery}/device`, { bind: true }, admin);
  assert.equal((await login(PHONE_B)).status, 200);                      // nouveau téléphone lié
  assert.equal((await login(PHONE_A)).status, 403);
  // un agent sans le droit « livreurs » ne peut pas y toucher
  db.prepare("INSERT INTO users (phone,name,role,pass_hash,pass_salt,status,created_at,perms) VALUES ('+261340000009','Caisse','admin',?,?,'active',0,'caisse')").run(await hashPassword('admin123', 's', 1000), 's');
  const cash = (await call('POST', '/api/auth/login', { phone: '0340000009', password: 'admin123' })).data.token;
  assert.equal((await call('POST', `/api/admin/couriers/${hery}/lost`, {}, cash)).status, 403);
});
