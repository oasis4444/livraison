// Suppression d'un livreur : refus si colis en cours, suppression nette sans historique, archivage avec historique.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createD1 } from './d1-shim.mjs';
import { handleApi } from '../src/worker.js';
import { hashPassword } from '../src/lib.js';

const env = { DB: createD1(fileURLToPath(new URL('../migrations', import.meta.url))), PBKDF2_ITER: '1000' };
const db = env.DB.raw; db.exec('PRAGMA foreign_keys = ON');
async function call(method, path, body, token) {
  const h = { 'content-type': 'application/json' }; if (token) h.authorization = `Bearer ${token}`;
  const res = await handleApi(new Request('https://alefa.test' + path, { method, headers: h, body: body ? JSON.stringify(body) : undefined }), env);
  return { status: res.status, data: await res.json().catch(() => null) };
}
let admin;
const mk = async (phone, name, role = 'courier') => {
  const id = Number(db.prepare("INSERT INTO users (phone, name, role, pass_hash, pass_salt, status, created_at) VALUES (?,?,?,?, 's','active',?)").run(phone, name, role, await hashPassword('admin123', 's', 1000), Date.now()).lastInsertRowid);
  if (role === 'courier') db.prepare('INSERT INTO couriers (user_id, vehicle, validated_at) VALUES (?,?,?)').run(id, 'velo', Date.now());
  return id;
};
test('préparation', async () => {
  await mk('+261340000000', 'Tsidy', 'admin');
  admin = (await call('POST', '/api/auth/login', { phone: '0340000000', password: 'admin123' })).data.token;
  assert.ok(admin);
});
test('livreur sans historique : supprimé pour de bon', async () => {
  const id = await mk('+261399999991', 'Nouveau');
  const r = await call('DELETE', `/api/admin/couriers/${id}`, null, admin);
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.mode, 'deleted');
  assert.ok(!db.prepare('SELECT 1 FROM users WHERE id = ?').get(id));
});
test('colis en cours : refusé ; livré : archivé et numéro libéré', async () => {
  const id = await mk('+261399999992', 'Ancien'), sender = await mk('+261331111111', 'Vendeur', 'client');
  const ins = (status) => db.prepare(`INSERT INTO shipments (ref, sender_id, sender_name, sender_phone, courier_id, status, pickup_addr, drop_addr, recipient_name, recipient_phone, fee, created_at)
    VALUES (?,?, 'V', '+261331111111', ?,?, 'A', 'B', 'R', '+261330000000', 2000, ?)`).run('T' + Math.random(), sender, id, status, Date.now()).lastInsertRowid;
  const sid = ins('assigned');
  assert.equal((await call('DELETE', `/api/admin/couriers/${id}`, null, admin)).status, 409);
  db.prepare("UPDATE shipments SET status = 'delivered', cash_settled_at = ? WHERE id = ?").run(Date.now(), sid);
  const r = await call('DELETE', `/api/admin/couriers/${id}`, null, admin);
  assert.equal(r.status, 200, JSON.stringify(r.data)); assert.equal(r.data.mode, 'archived');
  const list = (await call('GET', '/api/admin/users?role=courier', null, admin)).data.users;
  assert.ok(!list.some((u) => u.id === id));
  assert.equal((await call('POST', '/api/auth/login', { phone: '0399999992', password: 'admin123' })).status === 200, false);
  assert.equal((await call('POST', '/api/admin/users', { role: 'courier', name: 'Réutilise', phone: '0399999992', cin: 'AB12345', password: 'secret1' }, admin)).status, 201);
});

test('modifier le CIN d\'un livreur', async () => {
  const id = await mk('+261399999993', 'Avec CIN');
  db.prepare('UPDATE couriers SET cin = ? WHERE user_id = ?').run('OLD123', id);
  assert.equal((await call('POST', `/api/admin/users/${id}/profile`, { name: 'Avec CIN', phone: '0399999993', cin: '12' }, admin)).status, 400);
  assert.equal(db.prepare('SELECT cin FROM couriers WHERE user_id = ?').get(id).cin, 'OLD123');
  assert.equal((await call('POST', `/api/admin/users/${id}/profile`, { name: 'Avec CIN', phone: '0399999993', cin: '101 211 345 678' }, admin)).status, 200);
  assert.equal(db.prepare('SELECT cin FROM couriers WHERE user_id = ?').get(id).cin, '101 211 345 678');
});
