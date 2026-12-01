// Remise à zéro des données de test (administrateur principal uniquement) et sauvegarde complète avant.
// Ce qui est TOUJOURS gardé : comptes administrateurs et équipe, paramètres et tarifs, axes et zones, codes promo,
// clés API des logiciels de vente (ex. Tsena) et le journal (avec une ligne « remise à zéro »).
import { json, fail, str, now, hashPassword, safeEqual } from './lib.js';
import { one, all, audit, staffPerms, iterations } from './worker.js';

// Tables vidées par « remettre à zéro » (activité) : colis, courses, argent, messages, positions, notifications…
// L'ordre va des tables « enfants » aux « parents » (clés étrangères).
const ACTIVITY = [
  'call_ice', 'calls', 'shipment_delivery_photos', 'shipment_photos', 'shipment_proofs', 'shipment_messages', 'shipment_offers',
  'shipment_events', 'tsena_links', 'sms_log', 'vendor_payout_details', 'vendor_payouts', 'cash_settlements', 'courier_runs',
  'courier_trips', 'transactions', 'offers', 'messages', 'positions', 'notifications', 'complaints', 'support_messages',
  'alerts_sent', 'rate_hits', 'sync_log', 'shipments', 'deliveries',
];
// Jamais vidées. Les tables qui ne sont dans aucune des deux listes ne sont pas touchées non plus (prudence).
const KEEP = ['users', 'couriers', 'sessions', 'settings', 'axes', 'courier_axes', 'zones', 'merchants', 'promos', 'push_keys', 'push_subs',
  'audit', 'payout_accounts', 'favorites', 'd1_migrations', 'sqlite_sequence', '_cf_KV', '_cf_METADATA'];
const NO_BACKUP = ['sessions', 'push_keys', 'rate_hits', 'd1_migrations', 'sqlite_sequence', '_cf_KV', '_cf_METADATA'];

async function tables(env) {
  return (await all(env, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'")).map((r) => r.name);
}
const count = async (env, t, where = '', ...args) => (await one(env, `SELECT COUNT(*) AS n FROM "${t}" ${where}`, ...args)).n;
function mainAdmin(u) { if (staffPerms(u)) fail(403, 'forbidden', 'Réservé à l\'administrateur principal'); }

// Ce qui serait effacé (aperçu affiché avant de confirmer).
async function plan(env, { couriers = false, clients = false, keep = [] } = {}) {
  const have = new Set(await tables(env));
  const activity = {};
  for (const t of ACTIVITY) if (have.has(t)) { const n = await count(env, t); if (n) activity[t] = n; }
  const keptClients = clients ? await all(env, "SELECT DISTINCT u.id, u.name FROM users u JOIN merchants m ON m.user_id = u.id WHERE u.role = 'client'") : [];
  const accounts = {
    // Livreurs : tous, sauf ceux cochés « à garder » (par défaut ceux qui ont déjà un planning d'axes)
    all_couriers: couriers ? await all(env, `SELECT u.id, u.name, u.phone, ${have.has('courier_axes') ? '(SELECT COUNT(*) FROM courier_axes ca WHERE ca.courier_id = u.id)' : '0'} AS axes FROM users u WHERE u.role = 'courier' ORDER BY u.name`) : [],
    couriers: [],
    clients: clients ? (await all(env, "SELECT id, name, phone FROM users WHERE role = 'client' ORDER BY name")).filter((u) => !keptClients.some((k) => k.id === u.id)) : [],
    kept_clients: keptClients, // propriétaires d'une clé API (logiciel de vente) : gardés pour ne pas couper la connexion
  };
  const keepIds = new Set((Array.isArray(keep) ? keep : String(keep || '').split(',')).map(Number).filter(Number.isInteger));
  accounts.couriers = accounts.all_couriers.filter((c) => !keepIds.has(c.id));
  accounts.kept_couriers = accounts.all_couriers.filter((c) => keepIds.has(c.id));
  return { activity, total: Object.values(activity).reduce((a, n) => a + n, 0), accounts, untouched: [...have].filter((t) => !ACTIVITY.includes(t) && !KEEP.includes(t)) };
}

async function resetPreview(ctx, env) {
  mainAdmin(ctx.user);
  const p = ctx.url.searchParams;
  return json(await plan(env, { couriers: p.get('couriers') === '1', clients: p.get('clients') === '1', keep: p.get('keep') || '' }));
}

// Sauvegarde complète en JSON (à télécharger avant d'effacer). Les sessions et la clé privée des notifications ne sont pas incluses.
async function backup(ctx, env) {
  mainAdmin(ctx.user);
  const out = { app: 'Alefa.mg', at: new Date(now()).toISOString(), tables: {} };
  for (const t of await tables(env)) if (!NO_BACKUP.includes(t)) out.tables[t] = await all(env, `SELECT * FROM "${t}"`);
  await audit(env, ctx, 'admin_backup', { tables: Object.keys(out.tables).length });
  return new Response(JSON.stringify(out), { headers: { 'Content-Type': 'application/json; charset=utf-8', 'Content-Disposition': `attachment; filename="alefa-sauvegarde-${out.at.slice(0, 10)}.json"`, 'Cache-Control': 'no-store' } });
}

async function reset(ctx, env) {
  const u = ctx.user, b = ctx.body || {};
  mainAdmin(u);
  if (b.confirm !== 'EFFACER') fail(400, 'confirm_required', 'Tapez EFFACER pour confirmer');
  const me = await one(env, 'SELECT pass_hash, pass_salt FROM users WHERE id = ?', u.id);
  const h = await hashPassword(str(b.password, { min: 1, name: 'Mot de passe' }), me.pass_salt, iterations(env));
  if (!safeEqual(h, me.pass_hash)) fail(403, 'bad_credentials', 'Mot de passe incorrect');
  const p = await plan(env, { couriers: !!b.couriers, clients: !!b.clients, keep: b.keep_couriers || [] });
  const stmts = [env.DB.prepare('PRAGMA defer_foreign_keys = on')];
  for (const t of ACTIVITY) if (p.activity[t] != null) stmts.push(env.DB.prepare(`DELETE FROM "${t}"`));
  const gone = [...p.accounts.couriers, ...p.accounts.clients].map((x) => x.id);
  if (gone.length) {
    const ids = gone.join(','); // identifiants numériques venant de la base
    const have = new Set(await tables(env));
    for (const t of ['sessions', 'favorites', 'push_subs', 'payout_accounts', 'courier_axes'].filter((x) => have.has(x))) stmts.push(env.DB.prepare(`DELETE FROM "${t}" WHERE ${t === 'courier_axes' ? 'courier_id' : 'user_id'} IN (${ids})`));
    stmts.push(env.DB.prepare(`DELETE FROM couriers WHERE user_id IN (${ids})`));
    stmts.push(env.DB.prepare(`UPDATE audit SET user_id = NULL WHERE user_id IN (${ids})`));
    stmts.push(env.DB.prepare(`DELETE FROM users WHERE id IN (${ids})`));
  }
  // Livreurs gardés : remis à zéro (hors service, sans position, sans solde ni note de test).
  stmts.push(env.DB.prepare('UPDATE couriers SET available = 0, lat = NULL, lng = NULL, last_seen = NULL, rating_sum = 0, rating_count = 0, balance = 0'));
  // Une seule transaction : tout ou rien. Si la base refuse le PRAGMA, l'ordre des suppressions suffit.
  try { await env.DB.batch(stmts); } catch (e) {
    if (!/pragma|not authorized|SQLITE_AUTH/i.test(String(e?.message || e))) throw e;
    await env.DB.batch(stmts.slice(1));
  }
  // Les numéros (identifiants) des colis et courses repartent de 1 (sans importance si la base ne le permet pas).
  const seq = ACTIVITY.filter((t) => p.activity[t] != null);
  if (seq.length) await env.DB.prepare(`DELETE FROM sqlite_sequence WHERE name IN (${seq.map((t) => `'${t}'`).join(',')})`).run().catch(() => {});
  await audit(env, ctx, 'admin_reset', { rows: p.total, couriers: p.accounts.couriers.length, clients: p.accounts.clients.length });
  return json({ ok: true, deleted_rows: p.total, deleted_couriers: p.accounts.couriers.length, deleted_clients: p.accounts.clients.length, kept_clients: p.accounts.kept_clients });
}

export function registerResetRoutes(route) {
  route('GET', '/api/admin/reset/preview', ['admin'], resetPreview);
  route('GET', '/api/admin/backup', ['admin'], backup);
  route('POST', '/api/admin/reset', ['admin'], reset);
}
