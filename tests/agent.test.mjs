// Commandes centralisées chez l'agent : le client envoie une demande (prix estimatif), l'agent fixe le prix et les horaires
// dans la discussion, puis la commande part dans le circuit normal. Option « achat à récupérer ».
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
let admin, agent, client, sid;
const A = [-18.9065, 47.5253], B = [-18.8790, 47.5080];

test('mise en place : mode agent activé, un agent et un client', async () => {
  db.exec("UPDATE settings SET value = '1' WHERE key = 'agent_mode'");
  const h = await hashPassword('admin123', 's', 1000);
  db.prepare("INSERT INTO users (phone,name,role,pass_hash,pass_salt,status,created_at) VALUES ('+261340000000','Admin','admin',?,?,'active',0)").run(h, 's');
  db.prepare("INSERT INTO users (phone,name,role,pass_hash,pass_salt,status,created_at,perms) VALUES ('+261340000001','Fara Agent','admin',?,?,'active',0,'agent')").run(h, 's');
  admin = (await call('POST', '/api/auth/login', { phone: '0340000000', password: 'admin123' })).data.token;
  agent = (await call('POST', '/api/auth/login', { phone: '0340000001', password: 'admin123' })).data.token;
  client = (await call('POST', '/api/auth/register', { accept_terms: true, phone: '0331112233', name: 'Rova Client', password: 'secret1' })).data.token;
  assert.ok(admin && agent && client);
});

test('la demande du client attend l\'agent : prix estimatif, pas de livreur, discussion ouverte', async () => {
  const r = await call('POST', '/api/shipments', { pickup_addr: 'Anosy (portail bleu)', pickup_lat: A[0], pickup_lng: A[1], recipient_name: 'Hery', recipient_phone: '0341234567',
    drop_addr: 'Ankorondrano', drop_lat: B[0], drop_lng: B[1], description: '2 robes', category: 'S', kind: 'colis', when_note: 'Cet après-midi · après 14 h' }, client);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const s = r.data.shipment; sid = s.id;
  assert.equal(s.fee_estimate, true);
  assert.equal(s.status, 'pending');
  assert.ok(!s.courier);
  // l'agent voit la commande, avec les numéros du client et du destinataire, et un message non lu
  const a = (await call('GET', '/api/admin/agent', null, agent)).data;
  const x = a.to_confirm.find((y) => y.id === sid);
  assert.ok(x.agent); assert.equal(x.sender_phone, '+261331112233'); assert.equal(x.recipient_phone, '+261341234567'); assert.equal(x.unread, 1);
  const th = (await call('GET', '/api/admin/support', null, agent)).data.threads;
  assert.match(th[0].last, /Nouvelle demande .* Anosy .* Ankorondrano .*souhait : Cet après-midi · après 14 h/);
  // le client écrit dans la discussion
  assert.equal((await call('POST', '/api/support', { body: 'Le plus tôt possible svp', ref: s.ref }, client)).status, 201);
});

test('l\'agent fixe le prix et les horaires : le client reçoit la confirmation, la commande entre dans le circuit', async () => {
  const P0 = Date.now() + 3600e3, D0 = P0 + 3 * 3600e3;
  const r = await call('POST', `/api/admin/shipments/${sid}/approve`, { fee: 4500, pickup_from: P0, pickup_to: P0 + 3600e3, deliver_from: D0, deliver_to: D0 + 3600e3, note: 'Le livreur vous appelle avant.' }, agent);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  const s = (await call('GET', `/api/shipments/${sid}`, null, client)).data.shipment;
  assert.equal(s.fee_estimate, false); assert.equal(s.fee, 4500);
  assert.equal(s.windows.pickup[0], P0); assert.equal(s.windows.delivery[1], D0 + 3600e3);
  assert.deepEqual(s.fee_detail, [['Frais confirmés par l\'agent', 4500]]);
  const msgs = (await call('GET', '/api/support', null, client)).data.messages;
  const last = msgs.at(-1);
  assert.equal(last.from_centre, true); assert.match(last.body, /confirmé\. Frais de livraison : 4\s500 Ar\. Récupération : .* Livraison : .* Le livreur vous appelle avant\./);
  assert.equal(last.shipment, s.ref);
  assert.ok(!(await call('GET', '/api/admin/agent', null, agent)).data.to_confirm.some((y) => y.id === sid));
  // la discussion est marquée comme répondue
  assert.equal((await call('GET', '/api/admin/support', null, agent)).data.threads[0].unread, 0);
});

test('achat à récupérer : magasin comme point de récupération, montant à payer au magasin encaissé à la livraison', async () => {
  const r = await call('POST', '/api/shipments', { pickup_addr: 'Analakely', pickup_lat: A[0], pickup_lng: A[1], sender_name: 'Boutique Hery', sender_phone: '0329998877',
    recipient_name: 'Rova Client', recipient_phone: '0331112233', drop_addr: 'Ankorondrano', drop_lat: B[0], drop_lng: B[1], kind: 'achat', category: 'M',
    description: '🛍️ Achat chez Boutique Hery · à payer au magasin : 45000 Ar · chaussures', declared_value: 45000 }, client);
  assert.equal(r.status, 201, JSON.stringify(r.data));
  const s = r.data.shipment;
  assert.equal(s.kind, 'achat'); assert.equal(s.sender.name, 'Boutique Hery'); assert.equal(s.sender.phone, '+261329998877'); assert.equal(s.fee_estimate, true);
  const x = (await call('GET', '/api/admin/agent', null, agent)).data.to_confirm.find((y) => y.id === s.id);
  assert.equal(x.kind, 'achat'); assert.equal(x.value, 45000);
});

test('rôle agent : poste de l\'agent oui, paramètres non ; mode automatique si désactivé', async () => {
  assert.equal((await call('GET', '/api/admin/settings', null, agent)).status, 403);
  assert.equal((await call('GET', '/api/admin/agent', null, agent)).status, 200);
  assert.equal((await call('GET', '/api/admin/agent', null, client)).status, 403);
  assert.equal((await call('PUT', '/api/admin/settings', { settings: { agent_mode: '0' } }, admin)).status, 200);
  const r = await call('POST', '/api/shipments', { pickup_addr: 'Anosy', pickup_lat: A[0], pickup_lng: A[1], recipient_name: 'Hery', recipient_phone: '0341234567',
    drop_addr: 'Ankorondrano', drop_lat: B[0], drop_lng: B[1], description: 'livre', category: 'S' }, client);
  assert.equal(r.data.shipment.fee_estimate, false);
});

test('modification rapide par l\'agent : horaires, adresse de livraison, destinataire ; client et livreur prévenus', async () => {
  db.exec("UPDATE settings SET value = '0' WHERE key = 'agent_mode'");
  const c = await call('POST', '/api/shipments', { pickup_addr: 'Anosy', pickup_lat: A[0], pickup_lng: A[1], recipient_name: 'Hery', recipient_phone: '0341234567',
    drop_addr: 'Ankorondrano', drop_lat: B[0], drop_lng: B[1], description: 'livre', category: 'S' }, client);
  const id = c.data.shipment.id, P0 = Date.now() + 2 * 3600e3;
  let r = await call('POST', `/api/admin/shipments/${id}/quick`, { pickup_from: P0, pickup_to: P0 + 3600e3, deliver_from: P0 + 2 * 3600e3, deliver_to: P0 + 3 * 3600e3,
    drop_addr: 'Ankorondrano (en face Galaxy)', recipient_name: 'Hery R.', recipient_phone: '034 99 888 77' }, agent);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.deepEqual(r.data.changed, ['horaire de récupération', 'horaire de livraison', 'adresse de livraison', 'nom du destinataire', 'téléphone du destinataire']);
  const s = r.data.shipment;
  assert.equal(s.windows.pickup[0], P0); assert.equal(s.recipient.address, 'Ankorondrano (en face Galaxy)'); assert.equal(s.recipient.phone, '+261349988877');
  // rien de changé : rien d'enregistré
  r = await call('POST', `/api/admin/shipments/${id}/quick`, { drop_addr: 'Ankorondrano (en face Galaxy)' }, agent);
  assert.deepEqual(r.data.changed, []);
  // horaires incohérents refusés ; client non autorisé
  assert.equal((await call('POST', `/api/admin/shipments/${id}/quick`, { deliver_from: P0 - 5 * 3600e3, deliver_to: P0 - 4 * 3600e3 }, agent)).status, 400);
  assert.equal((await call('POST', `/api/admin/shipments/${id}/quick`, { drop_addr: 'Ailleurs' }, client)).status, 403);
  const notes = db.prepare("SELECT title, body FROM notifications WHERE title LIKE '%modifié%' ORDER BY id DESC").all();
  assert.ok(notes.some((n) => /récupération .* livraison/.test(n.body)));
});
