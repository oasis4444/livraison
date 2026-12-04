// Tableau de bord : Tsena et autres clients séparés (nombre, montant), total et par livreur ; filtre de la liste par origine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { createD1 } from './d1-shim.mjs';
import { handleApi } from '../src/worker.js';
import { hashPassword } from '../src/lib.js';

const env = { DB: createD1(fileURLToPath(new URL('../migrations', import.meta.url))), PBKDF2_ITER: '1000' };
const db = env.DB.raw;
const call = async (method, path, token) => { const r = await handleApi(new Request('https://a.test' + path, { method, headers: { authorization: `Bearer ${token}` } }), env); return r.json(); };
test('Tsena / clients séparés', async () => {
  const h = await hashPassword('a', 's', 1000);
  db.prepare("INSERT INTO users (id, phone,name,role,pass_hash,pass_salt,status,created_at) VALUES (1,'+261340000000','Admin','admin',?, 's','active',0)").run(h);
  db.prepare("INSERT INTO users (id, phone,name,role,pass_hash,pass_salt,status,created_at) VALUES (2,'+261340000001','Toky','courier',?, 's','active',0)").run(h);
  db.prepare("INSERT INTO couriers (user_id, vehicle) VALUES (2,'moto')").run();
  db.prepare("INSERT INTO users (id, phone,name,role,pass_hash,pass_salt,status,created_at) VALUES (3,'+261330000003','Vendeur','client',?, 's','active',0)").run(h);
  const ins = (ref, status, value, cid) => db.prepare(`INSERT INTO shipments (ref, sender_id, sender_name, sender_phone, courier_id, status, pickup_addr, drop_addr, recipient_name, recipient_phone, fee, declared_value, created_at)
    VALUES (?, 3, 'V', '+261330000003', ?, ?, 'A', 'B', 'R', '+261330000000', 2000, ?, ?)`).run(ref, cid, status, value, Date.now()).lastInsertRowid;
  const t1 = ins('T1', 'assigned', 10000, 2), t2 = ins('T2', 'pending', 5000, null);
  ins('C1', 'assigned', 7000, 2);
  db.exec('CREATE TABLE IF NOT EXISTS tsena_links (shipment_id INTEGER PRIMARY KEY, doc_id TEXT NOT NULL UNIQUE, last_step TEXT, synced_at INTEGER, base_note TEXT, last_driver TEXT)');
  db.prepare("INSERT INTO tsena_links (shipment_id, doc_id) VALUES (?, 'a'), (?, 'b')").run(t1, t2);
  const tok = (await (await handleApi(new Request('https://a.test/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ phone: '0340000000', password: 'a' }) }), env)).json()).token;
  const { split } = await call('GET', '/api/admin/stats', tok);
  assert.deepEqual([split.tsena.open, split.tsena.open_value, split.tsena.todo, split.tsena.todo_value], [1, 10000, 1, 5000]);
  assert.deepEqual([split.client.open, split.client.open_value], [1, 7000]);
  assert.deepEqual([split.total.open, split.total.open_value], [2, 17000]);
  const toky = split.couriers.find((c) => c.name === 'Toky');
  assert.deepEqual([toky.tsena.open, toky.client.open, toky.total.open_value], [1, 1, 17000]);
  assert.deepEqual((await call('GET', '/api/admin/shipments?status=&src=tsena', tok)).shipments.map((s) => s.ref).sort(), ['T1', 'T2']);
  assert.deepEqual((await call('GET', '/api/admin/shipments?status=&src=client', tok)).shipments.map((s) => s.ref), ['C1']);
});
