// Remise à zéro des données de test : aperçu, sauvegarde, sécurités, ce qui est effacé et ce qui est gardé.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createD1 } from './d1-shim.mjs';
import { handleApi } from '../src/worker.js';
import { hashPassword } from '../src/lib.js';

const env = { DB: createD1(fileURLToPath(new URL('../migrations', import.meta.url))), PBKDF2_ITER: '1000' };
const db = env.DB.raw;
db.exec('PRAGMA foreign_keys = ON'); // comme Cloudflare D1
async function call(method, path, body, token) {
  const h = { 'content-type': 'application/json' };
  if (token) h.authorization = `Bearer ${token}`;
  const res = await handleApi(new Request('https://alefa.test' + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined }), env);
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text; }
  return { status: res.status, data, headers: res.headers };
}
let admin, staff, courier, cid, vendor, shop;
const n = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;

test('préparation : comptes et activité de test', async () => {
  const h = await hashPassword('admin123', 's', 1000), t = Date.now();
  const add = (phone, name, role, perms = null) => db.prepare("INSERT INTO users (phone, name, role, pass_hash, pass_salt, status, created_at, perms) VALUES (?,?,?,?, 's','active',?,?)").run(phone, name, role, h, t, perms).lastInsertRowid;
  add('+261340000000', 'Tsidy', 'admin');
  add('+261340000009', 'Caissière', 'admin', 'caisse');
  cid = add('+261347429734', 'Santatra', 'courier');
  db.prepare('INSERT INTO couriers (user_id, vehicle, available, lat, lng, last_seen, rating_sum, rating_count, balance, validated_at) VALUES (?,?,?,?,?,?,?,?,?,?)').run(cid, 'velo', 1, -18.9, 47.5, t, 9, 2, 5000, t);
  vendor = add('+261331234567', 'Vendeur test', 'client');
  shop = add('+261331111111', 'Tsena Ampandrana', 'client');
  db.prepare("INSERT INTO merchants (name, user_id, key_prefix, key_hash, webhook_secret, created_at) VALUES ('Tsena', ?, 'ak_x', 'hash1', 'sec', ?)").run(shop, t);
  for (const who of [vendor, shop]) {
    const sid = db.prepare(`INSERT INTO shipments (ref, sender_id, sender_name, sender_phone, pickup_addr, recipient_name, recipient_phone, drop_addr, fee, status, created_at, courier_id, track_token)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(`ALTEST${who}`, who, 'V', '+261331234567', 'Ampandrana', 'Aina', '+261347157744', 'Ampasika', 3000, 'delivered', t, cid, `tok${who}abcdefgh`).lastInsertRowid;
    db.prepare("INSERT INTO shipment_events (shipment_id, status, user_id, at) VALUES (?, 'delivered', ?, ?)").run(sid, cid, t);
  }
  db.prepare('INSERT INTO positions (courier_id, lat, lng, at) VALUES (?,?,?,?)').run(cid, -18.9, 47.5, t);
  db.prepare("INSERT INTO notifications (user_id, kind, title, at) VALUES (?, 'x', 'Test', ?)").run(cid, t);
  db.prepare('INSERT INTO cash_settlements (courier_id, amount, shipments, created_by, at) VALUES (?,?,?,?,?)').run(cid, 6000, 2, 1, t);
  db.prepare("INSERT INTO axes (name, center_lat, center_lng, radius_km) VALUES ('Centre-ville', -18.9, 47.52, 3)").run();
  admin = (await call('POST', '/api/auth/login', { phone: '0340000000', password: 'admin123' })).data.token;
  staff = (await call('POST', '/api/auth/login', { phone: '0340000009', password: 'admin123' })).data.token;
  courier = (await call('POST', '/api/auth/login', { phone: '0347429734', password: 'admin123' })).data.token;
  assert.ok(admin && staff && courier);
});

test('aperçu et sauvegarde : réservés à l\'administrateur principal', async () => {
  const p = (await call('GET', '/api/admin/reset/preview?couriers=1&clients=1', null, admin)).data;
  assert.equal(p.activity.shipments, 2); assert.equal(p.activity.positions, 1); assert.equal(p.activity.cash_settlements, 1);
  assert.deepEqual(p.accounts.couriers.map((u) => u.name), ['Santatra']);
  assert.deepEqual(p.accounts.clients.map((u) => u.name), ['Vendeur test']);
  assert.deepEqual(p.accounts.kept_clients.map((u) => u.name), ['Tsena Ampandrana'], 'le propriétaire de la clé API est gardé');
  const b = await call('GET', '/api/admin/backup', null, admin);
  assert.equal(b.status, 200); assert.match(b.headers.get('content-disposition'), /alefa-sauvegarde-/);
  assert.equal(b.data.tables.shipments.length, 2); assert.ok(!b.data.tables.sessions, 'sessions exclues');
  for (const tok of [staff, courier]) {
    assert.equal((await call('GET', '/api/admin/reset/preview', null, tok)).status, 403);
    assert.equal((await call('POST', '/api/admin/reset', { password: 'admin123', confirm: 'EFFACER' }, tok)).status, 403);
  }
});

test('sécurités : mot EFFACER et mot de passe exigés', async () => {
  assert.equal((await call('POST', '/api/admin/reset', { password: 'admin123', confirm: 'effacer' }, admin)).status, 400);
  assert.equal((await call('POST', '/api/admin/reset', { password: 'faux', confirm: 'EFFACER' }, admin)).status, 403);
  assert.equal(n('shipments'), 2, 'rien n\'a été effacé');
});

test('remise à zéro de l\'activité seule : comptes gardés, livreur remis à zéro', async () => {
  const r = await call('POST', '/api/admin/reset', { password: 'admin123', confirm: 'EFFACER' }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  for (const t of ['shipments', 'shipment_events', 'positions', 'notifications', 'cash_settlements']) assert.equal(n(t), 0, t);
  assert.equal(n('users'), 5); assert.equal(n('axes'), 1); assert.equal(n('merchants'), 1);
  const c = db.prepare('SELECT available, lat, balance, rating_count FROM couriers WHERE user_id = ?').get(cid);
  assert.deepEqual({ ...c }, { available: 0, lat: null, balance: 0, rating_count: 0 });
  assert.ok(db.prepare("SELECT 1 FROM audit WHERE action = 'admin_reset'").get(), 'inscrit au journal');
  // les numéros repartent de 1
  const sid = db.prepare(`INSERT INTO shipments (ref, sender_id, sender_name, sender_phone, pickup_addr, recipient_name, recipient_phone, drop_addr, fee, status, created_at, track_token)
    VALUES ('ALNEW', ?, 'V', '+261331234567', 'A', 'B', '+261347157744', 'C', 2000, 'pending', ?, 'toknewabcdefgh')`).run(vendor, Date.now()).lastInsertRowid;
  assert.equal(Number(sid), 1);
  assert.equal((await call('GET', '/api/me', null, courier)).status, 200, 'le livreur gardé reste connecté');
});

test('remise à zéro avec les comptes livreurs et clients (clés étrangères respectées)', async () => {
  const r = await call('POST', '/api/admin/reset', { password: 'admin123', confirm: 'EFFACER', couriers: true, clients: true }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.deleted_couriers, 1); assert.equal(r.data.deleted_clients, 1);
  assert.deepEqual(db.prepare('SELECT name FROM users ORDER BY id').all().map((u) => u.name), ['Tsidy', 'Caissière', 'Tsena Ampandrana']);
  assert.equal(n('couriers'), 0); assert.equal(n('merchants'), 1);
  assert.equal((await call('GET', '/api/me', null, courier)).status, 401, 'livreur supprimé : déconnecté');
  assert.equal((await call('GET', '/api/me', null, admin)).status, 200);
});

test('remise à zéro : garder les livreurs choisis', async () => {
  const h = await hashPassword('x', 's', 1000), t = Date.now();
  const mk = (phone, name) => { const id = db.prepare("INSERT INTO users (phone, name, role, pass_hash, pass_salt, status, created_at) VALUES (?,?, 'courier', ?, 's', 'active', ?)").run(phone, name, h, t).lastInsertRowid; db.prepare('INSERT INTO couriers (user_id, vehicle, validated_at) VALUES (?,?,?)').run(id, 'velo', t); return Number(id); };
  const keepId = mk('+261399999991', 'Mbola'), oldId = mk('+261399999999', 'Ancien test');
  const p = (await call('GET', `/api/admin/reset/preview?couriers=1&keep=${keepId}`, null, admin)).data;
  assert.deepEqual(p.accounts.couriers.map((u) => u.id), [oldId]);
  const r = await call('POST', '/api/admin/reset', { password: 'admin123', confirm: 'EFFACER', couriers: true, keep_couriers: [keepId] }, admin);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.equal(r.data.deleted_couriers, 1);
  assert.ok(db.prepare('SELECT 1 FROM users WHERE id = ?').get(keepId));
  assert.ok(!db.prepare('SELECT 1 FROM users WHERE id = ?').get(oldId));
});
