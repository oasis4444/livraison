// Colis.mg Livraison — API (Cloudflare Worker + D1).
// Clients, livreurs (vélo) et administrateurs ; négociation de prix à la inDrive ; suivi GPS par actualisation 5 s.
import { speedKmh, vehicleOf, VEHICLES,
  HttpError, fail, json, withSecurityHeaders, readJson, str, int, coord, normalizePhone,
  randomHex, randomPin, hashPassword, safeEqual, haversineKm, bbox, suggestPrice, csv, fmtDate, now,
} from './lib.js';
import { registerTsenaRoutes, syncTsena } from './tsena.js';
import { registerTripRoutes, rateLimit, purgeLogs, nearest, simplify } from './trips.js';
import { validHHMM, PERIPH_PLACES } from './rules.js';
import { registerSupportRoutes } from './support.js';
import { registerSmsRoutes } from './sms.js';
import { registerTalkRoutes } from './talk.js';
import { setPayoutAccount, getPayoutAccount } from './payouts.js';
import { registerPushRoutes, queuePush, takePending } from './push.js';
import { registerResetRoutes } from './reset.js';
import { registerShipmentRoutes, authenticateMerchant, onCourierMove, courierOpenShipments, liveShipments, liveFeed, lateReason } from './shipments.js';
import { buildKnowledge } from './centralia.js';

const SESSION_DAYS = 30;
// Sans position GPS reçue depuis 2 minutes, le livreur n'est plus proposé aux clients ni notifié.
const GPS_FRESH_MS = 2 * 60e3;
const ACTIVE = ['assigned', 'picked_up'];
const PAYMENT_METHODS = ['cash', 'mvola', 'orange_money', 'airtel_money'];
const TYPES = ['colis', 'documents', 'marchandises', 'repas', 'autre'];

// ---------------------------------------------------------------- base
export const q = (env, sql, ...params) => env.DB.prepare(sql).bind(...params);
export const one = (env, sql, ...p) => q(env, sql, ...p).first();
export const all = async (env, sql, ...p) => (await q(env, sql, ...p).all()).results || [];
export const run = (env, sql, ...p) => q(env, sql, ...p).run();

export async function settings(env) {
  const rows = await all(env, 'SELECT key, value FROM settings');
  return Object.fromEntries(rows.map((r) => [r.key, r.value]));
}

export async function audit(env, ctx, action, detail) {
  await run(env, 'INSERT INTO audit (user_id, action, detail, ip, at) VALUES (?,?,?,?,?)',
    ctx.user?.id ?? null, action, detail ? JSON.stringify(detail).slice(0, 1000) : null, ctx.ip, now());
}

export async function notify(env, userIds, kind, title, body, deliveryId = null) {
  const ids = [...new Set(userIds.filter(Boolean))];
  if (!ids.length) return;
  const t = now();
  await env.DB.batch(ids.map((id) =>
    q(env, 'INSERT INTO notifications (user_id, kind, title, body, delivery_id, at) VALUES (?,?,?,?,?,?)', id, kind, title, body ?? null, deliveryId, t)));
  // aussi sur le téléphone, même site fermé (si la personne a activé les notifications)
  queuePush(env, ids, { title, body: body ?? '', tag: kind === 'sos' ? 'sos' : null });
}

export async function alertAdmins(env, kind, body, deliveryId = null, userId = null, lat = null, lng = null) {
  await run(env, 'INSERT INTO complaints (delivery_id, user_id, kind, body, lat, lng, at) VALUES (?,?,?,?,?,?,?)',
    deliveryId, userId, kind, body, lat, lng, now());
  const admins = await all(env, "SELECT id FROM users WHERE role='admin' AND status='active'");
  await notify(env, admins.map((a) => a.id), kind, kind === 'sos' ? '🚨 SOS' : '⚠️ Alerte', body, deliveryId);
}

// ---------------------------------------------------------------- auth
async function authenticate(req, env) {
  const h = req.headers.get('authorization') || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  if (!token || !/^[a-f0-9]{64}$/.test(token)) return null;
  const row = await one(env, `SELECT u.*, s.expires_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?`, token);
  if (!row || row.expires_at < now()) return null;
  if (row.status === 'suspended' || row.status === 'rejected') return null;
  row.token = token;
  return row;
}

const publicUser = (u) => ({ id: u.id, phone: u.phone, name: u.name, email: u.email || null, has_password: !!u.pass_hash, google: !!u.google_sub, facebook: !!u.facebook_id, role: u.role, status: u.status, lang: u.lang, is_business: !!u.is_business, company: u.company,
  ...(u.role === 'admin' ? { staff: u.perms || 'admin', perms: staffPerms(u) } : {}) });

// ---------------------------------------------------------------- équipe de l'administration : rôles
// perms vide = administrateur complet. Sinon, un rôle donne accès à certaines rubriques ; le serveur le vérifie à chaque demande.
export const STAFF_ROLES = {
  agent: { label: 'Agent (commandes)', perms: ['agent', 'ops', 'live', 'parcels', 'couriers', 'clients', 'support', 'complaints'] },
  operateur: { label: 'Opérateur', perms: ['ops', 'live', 'parcels', 'deliveries', 'couriers', 'axes', 'clients', 'support', 'complaints', 'reports', 'creport'] },
  caisse: { label: 'Caisse', perms: ['ops', 'parcels', 'cash', 'creport', 'payments', 'reports'] },
  service: { label: 'Service client', perms: ['ops', 'live', 'parcels', 'clients', 'support', 'complaints'] },
};
export const staffPerms = (u) => (u.role !== 'admin' ? [] : STAFF_ROLES[u.perms]?.perms || null); // null = tout
// Rubrique exigée par chaque adresse de l'administration (« system » : administrateur complet seulement).
const STAFF_RULES = [
  [/^\/api\/admin\/(settings|zones|promos|sms-|merchants|tsena|sync-log|audit|export|staff|centralia)/, 'system'],
  [/^POST \/api\/admin\/users$|^\S+ \/api\/admin\/users\/\d+\/password$/, 'system'],
  [/^DELETE \/api\/admin\/couriers\/\d+$/, 'system'],
  [/^\S+ \/api\/admin\/couriers\/\d+\/(device|lost)$/, 'couriers'],
  [/^\S+ \/api\/admin\/(cash|vendors|transactions)|\/settle$|\/payment$/, 'cash'],
  [/^GET \/api\/admin\/support\/unread$/, null],
  [/^GET \/api\/admin\/agent$/, ['agent', 'ops']],
  [/^\S+ \/api\/admin\/support/, 'support'],
  [/^\S+ \/api\/admin\/complaints/, 'complaints'],
  [/^\S+ \/api\/admin\/(axes|trips)|\/axes$|\/trips$/, 'axes'],
  [/^\S+ \/api\/admin\/users\/\d+\/(status|vehicle)$/, ['couriers', 'clients']],
  [/^\S+ \/api\/admin\/(reports|courier-stats)/, 'reports'],
  [/^\S+ \/api\/admin\/deliveries/, 'deliveries'],
  [/^(POST|PUT|PATCH|DELETE) \/api\/admin\/shipments/, ['parcels', 'ops']],
];
function checkStaff(u, method, path) {
  const perms = staffPerms(u); if (!perms) return;
  const key = `${method} ${path}`;
  const rule = STAFF_RULES.find(([re]) => re.test(key) || re.test(path));
  if (!rule || rule[1] == null) return;
  const need = Array.isArray(rule[1]) ? rule[1] : [rule[1]];
  if (!need.some((n) => perms.includes(n))) fail(403, 'forbidden', 'Votre rôle ne donne pas accès à cette rubrique');
}

async function createSession(env, user) {
  const token = randomHex(32);
  await run(env, 'INSERT INTO sessions (token, user_id, expires_at, created_at) VALUES (?,?,?,?)', token, user.id, now() + SESSION_DAYS * 864e5, now());
  return token;
}

export const iterations = (env) => Number(env.PBKDF2_ITER || 10000);

// E-mail facultatif (création de compte, profil, livreurs). Colonne ajoutée au premier usage :
// le déploiement par git push n'applique pas les migrations D1.
let emailCol = false;
export async function ensureEmailColumn(env) {
  if (emailCol) return;
  try { await run(env, 'ALTER TABLE users ADD COLUMN email TEXT'); } catch (e) { if (!/duplicate column/i.test(String(e?.message || e))) throw e; }
  emailCol = true;
}
export function emailOf(v) {
  const e = String(v ?? '').trim().toLowerCase();
  if (!e) return null;
  if (e.length > 120 || !/^[^\s@]+@[^\s@]+\.[a-z]{2,}$/.test(e)) fail(400, 'invalid_email', 'Adresse e-mail invalide');
  return e;
}

async function register(ctx, env) {
  const b = ctx.body;
  if (b.role === 'courier') fail(403, 'courier_by_admin', 'Les comptes livreurs sont créés par l\'administration Colis.mg. Contactez-nous.');
  const role = 'client';
  const phone = normalizePhone(b.phone);
  const name = str(b.name, { min: 2, max: 80, name: 'Nom' });
  const password = str(b.password, { min: 6, max: 128, name: 'Mot de passe (6 caractères min.)' });
  if (await one(env, 'SELECT id FROM users WHERE phone = ?', phone)) fail(409, 'phone_taken', 'Ce numéro est déjà inscrit');
  emailOf(b.email); // facultatif, mais vérifié avant de créer le compte
  // Acceptation des conditions de livraison et des tarifs (obligatoire, version enregistrée).
  if (![true, 1, '1', 'true'].includes(b.accept_terms)) fail(400, 'terms_required', 'Cochez « J\'ai lu et j\'accepte les conditions de livraison et les tarifs »');
  const termsVersion = (await settings(env)).terms_version || null;
  const salt = randomHex(16);
  const hash = await hashPassword(password, salt, iterations(env));
  const status = 'active';
  const res = await run(env, `INSERT INTO users (phone, name, role, pass_hash, pass_salt, status, lang, is_business, company, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`, phone, name, role, hash, salt, status, b.lang === 'mg' ? 'mg' : 'fr',
    b.is_business ? 1 : 0, b.is_business ? str(b.company, { max: 120 }) : null, now());
  const id = res.meta.last_row_id;
  await run(env, 'UPDATE users SET terms_version = ?, terms_at = ? WHERE id = ?', termsVersion, now(), id);
  const email = emailOf(b.email);
  if (email) { await ensureEmailColumn(env); await run(env, 'UPDATE users SET email = ? WHERE id = ?', email, id); }
  const user = await one(env, 'SELECT * FROM users WHERE id = ?', id);
  ctx.user = user;
  await audit(env, ctx, 'register', { role, terms: termsVersion });
  return json({ token: await createSession(env, user), user: publicUser(user) }, 201);
}

// ---------------------------------------------------------------- connexion avec Google
// Le site reçoit de Google un jeton signé (Google Identity Services) ; il est vérifié auprès de Google
// (destinataire = notre identifiant client, e-mail vérifié, pas expiré). Nouveau compte : on demande ensuite
// le téléphone (c'est l'identifiant Colis.mg) ; pas de mot de passe, à ajouter plus tard dans le profil.
let googleCol = false;
async function ensureGoogleColumn(env) {
  if (googleCol) return;
  try { await run(env, 'ALTER TABLE users ADD COLUMN google_sub TEXT'); } catch (e) { if (!/duplicate column/i.test(String(e?.message || e))) throw e; }
  await run(env, 'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google ON users(google_sub)');
  googleCol = true;
}
async function verifyGoogle(env, credential, clientId) {
  const r = await fetch(`https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`);
  const g = r.ok ? await r.json() : null;
  if (!g || g.aud !== clientId || !['accounts.google.com', 'https://accounts.google.com'].includes(g.iss) || Number(g.exp) * 1000 < now()
    || !(g.email_verified === true || g.email_verified === 'true') || !g.sub) fail(401, 'google_invalid', 'Connexion Google refusée, réessayez');
  return g;
}
async function googleAuth(ctx, env) {
  const b = ctx.body, st = await settings(env);
  if (!st.google_client_id) fail(503, 'google_off', 'La connexion avec Google n\'est pas encore activée');
  const g = await verifyGoogle(env, str(b.credential, { min: 20, max: 5000, name: 'Jeton Google' }), st.google_client_id);
  await ensureGoogleColumn(env);
  return socialLogin(ctx, env, st, { col: 'google_sub', id: g.sub, name: g.name, email: g.email, via: 'google' });
}
// Facebook : le site reçoit un jeton d'accès (SDK Facebook) ; on vérifie auprès de Facebook qu'il a été émis
// pour NOTRE application (debug_token avec la clé secrète), puis on lit le nom et l'e-mail.
let fbCol = false;
async function ensureFacebookColumn(env) {
  if (fbCol) return;
  try { await run(env, 'ALTER TABLE users ADD COLUMN facebook_id TEXT'); } catch (e) { if (!/duplicate column/i.test(String(e?.message || e))) throw e; }
  await run(env, 'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_facebook ON users(facebook_id)');
  fbCol = true;
}
async function facebookAuth(ctx, env) {
  const b = ctx.body, st = await settings(env);
  if (!st.facebook_app_id || !st.facebook_app_secret) fail(503, 'facebook_off', 'La connexion avec Facebook n\'est pas encore activée');
  const token = str(b.access_token, { min: 20, max: 5000, name: 'Jeton Facebook' });
  const G = 'https://graph.facebook.com/v19.0';
  const dbg = await fetch(`${G}/debug_token?input_token=${encodeURIComponent(token)}&access_token=${encodeURIComponent(`${st.facebook_app_id}|${st.facebook_app_secret}`)}`).then((r) => r.json()).catch(() => null);
  const d = dbg?.data;
  if (!d?.is_valid || String(d.app_id) !== String(st.facebook_app_id) || !d.user_id || (d.expires_at && d.expires_at * 1000 < now())) fail(401, 'facebook_invalid', 'Connexion Facebook refusée, réessayez');
  const me = await fetch(`${G}/me?fields=id,name,email&access_token=${encodeURIComponent(token)}`).then((r) => r.json()).catch(() => ({}));
  if (me.id && String(me.id) !== String(d.user_id)) fail(401, 'facebook_invalid', 'Connexion Facebook refusée, réessayez');
  await ensureFacebookColumn(env);
  return socialLogin(ctx, env, st, { col: 'facebook_id', id: String(d.user_id), name: me.name, email: me.email, via: 'facebook' });
}
// Compte lié à Google ou Facebook : connexion directe ; sinon téléphone (et conditions) demandés, puis compte client
// créé sans mot de passe (ajout possible dans le profil). Un numéro déjà inscrit ne peut pas être repris.
async function socialLogin(ctx, env, st, { col, id, name: pname, email, via }) {
  const b = ctx.body;
  await ensureEmailColumn(env);
  let user = await one(env, `SELECT * FROM users WHERE ${col} = ?`, id);
  if (!user) {
    if (!b.phone) return json({ need_phone: true, name: pname || '', email: email || '' });
    const phone = normalizePhone(b.phone);
    if (await one(env, 'SELECT id FROM users WHERE phone = ?', phone)) fail(409, 'phone_taken', 'Ce numéro a déjà un compte : connectez-vous avec le numéro et le mot de passe');
    if (![true, 1, '1', 'true'].includes(b.accept_terms)) fail(400, 'terms_required', 'Cochez « J\'ai lu et j\'accepte les conditions de livraison et les tarifs »');
    const name = str(b.name || pname || '', { min: 2, max: 80, name: 'Nom' });
    const res = await run(env, `INSERT INTO users (phone, name, role, pass_hash, pass_salt, status, lang, created_at) VALUES (?,?,?,?,?,?,?,?)`,
      phone, name, 'client', '', randomHex(16), 'active', b.lang === 'mg' ? 'mg' : 'fr', now());
    await run(env, `UPDATE users SET ${col} = ?, email = ?, terms_version = ?, terms_at = ? WHERE id = ?`, id, String(email || '').toLowerCase() || null, st.terms_version || null, now(), res.meta.last_row_id);
    user = await one(env, 'SELECT * FROM users WHERE id = ?', res.meta.last_row_id);
    ctx.user = user; await audit(env, ctx, 'register', { role: 'client', via, terms: st.terms_version || null });
    return json({ token: await createSession(env, user), user: publicUser(user) }, 201);
  }
  if (user.status === 'suspended') fail(403, 'suspended', 'Compte suspendu. Contactez le support.');
  ctx.user = user; await audit(env, ctx, 'login', { via });
  return json({ token: await createSession(env, user), user: publicUser(user) });
}

// ---------------------------------------------------------------- téléphones de la société
// Chaque téléphone a un identifiant tiré au hasard et gardé par l'application. Le centre peut lier le compte d'un
// livreur à « son » téléphone : le compte ne s'ouvre alors que sur ce téléphone. Téléphone perdu : tout est coupé
// à distance (sessions), mais le GPS permanent continue d'envoyer la position pour le retrouver.
const devId = (v) => { const s = String(v ?? '').trim(); return /^[\w-]{16,64}$/.test(s) ? s : null; };
async function deviceCheck(ctx, env, user) {
  const c = await one(env, 'SELECT device_id, device_lock, device_bind, device_label FROM couriers WHERE user_id = ?', user.id);
  if (!c) return;
  const dev = devId(ctx.body.device_id);
  if (c.device_bind) {
    if (!dev) fail(400, 'device_required', 'Mettez à jour l\'application puis reconnectez-vous');
    await run(env, 'UPDATE couriers SET device_id = ?, device_bind = 0, device_bound_at = ? WHERE user_id = ?', dev, now(), user.id);
    await run(env, 'DELETE FROM sessions WHERE user_id = ?', user.id); // anciens téléphones déconnectés
    await audit(env, ctx, 'device_bound', { label: c.device_label || null });
    return;
  }
  if (c.device_lock && (!c.device_id || dev !== c.device_id)) {
    await audit(env, ctx, 'login_refused_device', {});
    await alertAdmins(env, 'alert', `📵 Tentative de connexion de ${user.name} sur un autre téléphone que celui de la société`, null, user.id);
    fail(403, 'device_locked', c.device_id ? 'Ce compte livreur ne s\'ouvre que sur le téléphone de la société. Contactez le centre.' : 'Le téléphone de la société n\'est pas encore lié à votre compte : demandez au centre.');
  }
}
async function adminDeviceGet(ctx, env) {
  const id = int(ctx.params.id);
  const c = await one(env, `SELECT c.device_id, c.device_label, c.device_lock, c.device_bind, c.device_bound_at, c.battery, c.battery_at, c.last_seen, c.lat, c.lng, c.gps_seen,
      (c.gps_key IS NOT NULL) AS gps_on, (SELECT COUNT(*) FROM sessions s WHERE s.user_id = c.user_id AND s.expires_at > ?) AS sessions
    FROM couriers c WHERE c.user_id = ?`, now(), id) || fail(404, 'not_found', 'Livreur introuvable');
  const { device_id, ...rest } = c;
  return json({ device: { ...rest, bound: !!device_id, device_lock: !!c.device_lock, device_bind: !!c.device_bind, gps_on: !!c.gps_on } });
}
async function adminDeviceSet(ctx, env) {
  const id = int(ctx.params.id), b = ctx.body;
  await one(env, 'SELECT user_id FROM couriers WHERE user_id = ?', id) || fail(404, 'not_found', 'Livreur introuvable');
  const what = [];
  if (b.label != null) { await run(env, 'UPDATE couriers SET device_label = ? WHERE user_id = ?', str(b.label, { min: 0, max: 160, name: 'Téléphone' }) || null, id); what.push('label'); }
  if (b.lock != null) { await run(env, 'UPDATE couriers SET device_lock = ? WHERE user_id = ?', b.lock ? 1 : 0, id); what.push(b.lock ? 'lock' : 'unlock'); }
  if (b.bind) { await run(env, 'UPDATE couriers SET device_bind = 1, device_id = NULL, device_bound_at = NULL WHERE user_id = ?', id); what.push('bind'); }
  if (b.unbind) { await run(env, 'UPDATE couriers SET device_bind = 0, device_id = NULL, device_bound_at = NULL WHERE user_id = ?', id); what.push('unbind'); }
  if (b.logout) { await run(env, 'DELETE FROM sessions WHERE user_id = ?', id); what.push('logout'); }
  await audit(env, ctx, 'courier_device', { courier: id, what });
  return adminDeviceGet(ctx, env);
}
// Téléphone perdu ou volé : déconnexion immédiate, compte bloqué sur tout autre téléphone ; le GPS permanent
// reste actif pour suivre le téléphone (le couper à part si besoin).
async function adminDeviceLost(ctx, env) {
  const id = int(ctx.params.id);
  const u = await one(env, "SELECT id, name FROM users WHERE id = ? AND role = 'courier'", id) || fail(404, 'not_found', 'Livreur introuvable');
  await run(env, 'DELETE FROM sessions WHERE user_id = ?', id);
  await run(env, 'UPDATE couriers SET device_id = NULL, device_bind = 0, device_lock = 1, available = 0 WHERE user_id = ?', id);
  await audit(env, ctx, 'courier_device_lost', { courier: id });
  await alertAdmins(env, 'alert', `🚨 Téléphone de ${u.name} déclaré perdu ou volé : compte déconnecté et bloqué`, null, id);
  return adminDeviceGet(ctx, env);
}

async function login(ctx, env) {
  const phone = normalizePhone(ctx.body.phone);
  const password = str(ctx.body.password, { min: 1, max: 128, name: 'Mot de passe' });
  const user = await one(env, 'SELECT * FROM users WHERE phone = ?', phone);
  if (!user) fail(401, 'bad_credentials', 'Numéro ou mot de passe incorrect');
  if (user.locked_until && user.locked_until > now()) fail(429, 'locked', 'Trop de tentatives. Réessayez dans 15 minutes.');
  if (!user.pass_hash) fail(401, 'google_only', 'Ce compte se connecte avec Google ou Facebook (bouton « Continuer avec … »). Vous pouvez ajouter un mot de passe dans votre profil.');
  const hash = await hashPassword(password, user.pass_salt, iterations(env));
  if (!safeEqual(hash, user.pass_hash)) {
    const n = user.failed_logins + 1;
    await run(env, 'UPDATE users SET failed_logins = ?, locked_until = ? WHERE id = ?', n >= 5 ? 0 : n, n >= 5 ? now() + 15 * 60e3 : null, user.id);
    fail(401, 'bad_credentials', 'Numéro ou mot de passe incorrect');
  }
  if (user.status === 'suspended') fail(403, 'suspended', 'Compte suspendu. Contactez le support.');
  if (user.status === 'rejected') fail(403, 'rejected', 'Inscription refusée. Contactez le support.');
  await run(env, 'UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?', user.id);
  ctx.user = user;
  if (user.role === 'courier') await deviceCheck(ctx, env, user);
  await audit(env, ctx, 'login');
  return json({ token: await createSession(env, user), user: publicUser(user) });
}

async function me(ctx, env) {
  const u = ctx.user;
  const out = { user: publicUser(u) };
  if (u.role === 'courier') { out.courier = await courierProfile(env, u.id); out.axe = await courierAxeState(env, u.id); }
  // Nouvelle version des conditions : le client doit les accepter à nouveau.
  if (u.role === 'client') { const v = (await settings(env)).terms_version || null; out.terms = { version: v, accepted: !v || u.terms_version === v, accepted_at: u.terms_at ?? null }; }
  if (u.role === 'client') out.payout = await getPayoutAccount(env, u.id); // où l'expéditeur veut être payé
  return json(out);
}
async function acceptTerms(ctx, env) {
  const v = (await settings(env)).terms_version || null;
  await run(env, 'UPDATE users SET terms_version = ?, terms_at = ? WHERE id = ?', v, now(), ctx.user.id);
  await audit(env, ctx, 'terms_accept', { version: v });
  return json({ ok: true, version: v });
}

async function courierProfile(env, id) {
  const c = await one(env, 'SELECT * FROM couriers WHERE user_id = ?', id);
  if (!c) return null;
  const { gps_key, device_id, ...rest } = c; // la clé GPS ne circule que dans l'écran « GPS permanent »
  return { ...rest, gps_on: !!gps_key, rating: c.rating_count ? Math.round((c.rating_sum / c.rating_count) * 10) / 10 : null };
}

async function updateMe(ctx, env) {
  const b = ctx.body, u = ctx.user;
  if (b.lang) await run(env, 'UPDATE users SET lang = ? WHERE id = ?', b.lang === 'mg' ? 'mg' : 'fr', u.id);
  if (b.name) await run(env, 'UPDATE users SET name = ? WHERE id = ?', str(b.name, { min: 2, max: 80, name: 'Nom' }), u.id);
  // Changer son numéro (c'est aussi l'identifiant de connexion) : mot de passe actuel exigé, numéro libre.
  // Les livreurs passent par l'administration (leur numéro est vérifié à la création du compte).
  if (b.phone != null && b.phone !== '') {
    const phone = normalizePhone(b.phone);
    if (phone !== u.phone) {
      if (u.role === 'courier') fail(403, 'forbidden', 'Demandez à l\'administration Colis.mg de changer votre numéro');
      if (u.pass_hash) {
        const cur = await hashPassword(str(b.password, { min: 1, name: 'Mot de passe actuel' }), u.pass_salt, iterations(env));
        if (!safeEqual(cur, u.pass_hash)) fail(403, 'bad_credentials', 'Mot de passe actuel incorrect');
      }
      if (await one(env, 'SELECT id FROM users WHERE phone = ? AND id != ?', phone, u.id)) fail(409, 'phone_taken', 'Ce numéro est déjà utilisé par un autre compte');
      await run(env, 'UPDATE users SET phone = ? WHERE id = ?', phone, u.id);
      await audit(env, ctx, 'phone_change', { from: u.phone, to: phone });
    }
  }
  if (b.email !== undefined) { await ensureEmailColumn(env); await run(env, 'UPDATE users SET email = ? WHERE id = ?', emailOf(b.email), u.id); }
  if (b.payout && u.role === 'client') await setPayoutAccount(env, u.id, b.payout);
  if (b.new_password) {
    if (u.pass_hash) { // compte Google sans mot de passe : il en ajoute un, sans « mot de passe actuel »
      const cur = await hashPassword(str(b.password, { min: 1, name: 'Mot de passe actuel' }), u.pass_salt, iterations(env));
      if (!safeEqual(cur, u.pass_hash)) fail(403, 'bad_credentials', 'Mot de passe actuel incorrect');
    }
    const salt = randomHex(16);
    await run(env, 'UPDATE users SET pass_hash = ?, pass_salt = ? WHERE id = ?',
      await hashPassword(str(b.new_password, { min: 6, max: 128, name: 'Nouveau mot de passe (6 caractères min.)' }), salt, iterations(env)), salt, u.id);
    await run(env, 'DELETE FROM sessions WHERE user_id = ? AND token != ?', u.id, u.token);
    await audit(env, ctx, 'password_change');
  }
  return json({ ok: true });
}

async function logout(ctx, env) {
  await run(env, 'DELETE FROM sessions WHERE token = ?', ctx.user.token);
  return json({ ok: true });
}

// ---------------------------------------------------------------- public config & devis
async function publicConfig(ctx, env) {
  const s = await settings(env);
  const zones = await all(env, 'SELECT id, name, center_lat, center_lng, radius_km FROM zones WHERE active = 1');
  return json({
    platform_name: s.platform_name, google_client_id: s.google_client_id || null, facebook_app_id: s.facebook_app_id && s.facebook_app_secret ? s.facebook_app_id : null, support_phone: s.support_phone || '038 51 201 42', min_price: Number(s.min_price),
    commission_mode: s.commission_mode, payment_numbers: { mvola: s.mvola_number, orange_money: s.orange_money_number, airtel_money: s.airtel_money_number },
    zones,
  });
}

async function findZone(env, lat, lng) {
  const zones = await all(env, 'SELECT * FROM zones WHERE active = 1');
  return zones.find((z) => haversineKm(lat, lng, z.center_lat, z.center_lng) <= z.radius_km) || null;
}

async function quote(ctx, env) {
  const b = ctx.body;
  const p = coord(b.pickup_lat, b.pickup_lng), d = coord(b.drop_lat, b.drop_lng);
  const s = await settings(env);
  const qv = suggestPrice(s, p, d);
  const zone = await findZone(env, p[0], p[1]);
  const nearby = await nearbyCouriers(env, p[0], p[1], Number(s.request_radius_km));
  return json({ ...qv, min_price: Number(s.min_price), zone: zone ? zone.name : null, couriers_nearby: nearby.length });
}

async function nearbyCouriers(env, lat, lng, km) {
  const [a, b, c, d] = bbox(lat, lng, km);
  const rows = await all(env, `SELECT c.user_id, c.lat, c.lng, c.rating_sum, c.rating_count FROM couriers c JOIN users u ON u.id = c.user_id
    WHERE c.available = 1 AND u.status = 'active' AND c.last_seen > ? AND c.lat BETWEEN ? AND ? AND c.lng BETWEEN ? AND ?`,
    now() - GPS_FRESH_MS, a, b, c, d);
  return rows.map((r) => ({ ...r, distance_km: haversineKm(lat, lng, r.lat, r.lng) })).filter((r) => r.distance_km <= km);
}

// ---------------------------------------------------------------- axes (secteurs) et planning
export const mgNow = () => { const d = new Date(now() + 3 * 3600e3); return { min: d.getUTCHours() * 60 + d.getUTCMinutes(), day: ((d.getUTCDay() + 6) % 7) + 1 }; };
// Un point est dans l'axe s'il est dans le cercle de l'axe, ou à moins de AXE_CORRIDOR_M du chemin départ → arrivée du créneau.
export const AXE_CORRIDOR_M = 800;
const routeCache = new Map();
export function slotRoute(a) {
  if (!a) return null;
  if (Array.isArray(a.route)) return a.route.length ? a.route : null;
  if (typeof a.route === 'string' && a.route) {
    let r = routeCache.get(a.route);
    if (!r) { try { r = JSON.parse(a.route); } catch { r = []; } if (routeCache.size > 500) routeCache.clear(); routeCache.set(a.route, r); }
    return r.length ? r : null;
  }
  return a.from_lat != null && a.to_lat != null ? [[a.from_lat, a.from_lng], [a.to_lat, a.to_lng]] : null;
}
export const inAxe = (a, lat, lng) => {
  if (a.center_lat != null && haversineKm(lat, lng, a.center_lat, a.center_lng) <= a.radius_km) return true;
  const r = slotRoute(a);
  return !!r && nearest(r, [lat, lng]).d <= AXE_CORRIDOR_M;
};
const slotPath = (x) => (x.from_lat != null ? { from_addr: x.from_addr, from_lat: x.from_lat, from_lng: x.from_lng, to_addr: x.to_addr, to_lat: x.to_lat, to_lng: x.to_lng, route: slotRoute(x), km: x.km } : {});
export const SLOT_SQL = `SELECT ca.*, a.name, a.center_lat, a.center_lng, a.radius_km, a.color, a.active FROM courier_axes ca JOIN axes a ON a.id = ca.axe_id`;

export function axeState(slots) {
  if (!slots.length) return { free: true, slots: [] };
  const { min, day } = mgNow();
  const today = slots.filter((x) => String(x.days).includes(String(day)) && x.active).sort((a, b) => a.start_min - b.start_min);
  const pick = (x) => x && { id: x.axe_id, name: x.name, center_lat: x.center_lat, center_lng: x.center_lng, radius_km: x.radius_km, color: x.color, start_min: x.start_min, end_min: x.end_min, ...slotPath(x) };
  return { free: false, current: pick(today.find((x) => x.start_min <= min && min < x.end_min)), next: pick(today.find((x) => x.start_min > min)), today: today.map(pick) };
}
export async function courierAxeState(env, courierId) {
  return axeState(await all(env, `${SLOT_SQL} WHERE ca.courier_id = ? ORDER BY ca.start_min`, courierId));
}
// Le livreur peut-il servir ce point de départ ? Sans planning : tout le rayon. Avec planning : uniquement l'axe du créneau en cours.
const axeAllows = (st, lat, lng) => st.free || (st.current && inAxe(st.current, lat, lng));

// Livreurs à prévenir pour une demande : disponibles, et (sans axe & dans le rayon) ou (axe du créneau contenant le départ).
async function eligibleCouriers(env, lat, lng, km) {
  const rows = await all(env, `SELECT c.user_id, c.lat, c.lng FROM couriers c JOIN users u ON u.id = c.user_id
    WHERE c.available = 1 AND u.status = 'active' AND c.last_seen > ? AND c.lat IS NOT NULL`, now() - GPS_FRESH_MS);
  if (!rows.length) return [];
  const slots = await all(env, `${SLOT_SQL} WHERE ca.courier_id IN (${rows.map(() => '?').join(',')})`, ...rows.map((r) => r.user_id));
  return rows.filter((r) => {
    const st = axeState(slots.filter((x) => x.courier_id === r.user_id));
    return st.free ? haversineKm(lat, lng, r.lat, r.lng) <= km : axeAllows(st, lat, lng);
  });
}

async function clientNearby(ctx, env) {
  const [lat, lng] = coord(ctx.url.searchParams.get('lat'), ctx.url.searchParams.get('lng'));
  const s = await settings(env);
  const list = await nearbyCouriers(env, lat, lng, Math.max(Number(s.request_radius_km), 5));
  const names = list.length ? await all(env, `SELECT id, name FROM users WHERE id IN (${list.map(() => '?').join(',')})`, ...list.map((c) => c.user_id)) : [];
  // Positions réelles, actualisées toutes les 5 s (prénom seulement).
  return json({ couriers: list.slice(0, 80).map((c) => ({ id: c.user_id, name: (names.find((n) => n.id === c.user_id)?.name || '').split(' ')[0], lat: c.lat, lng: c.lng,
    rating: c.rating_count ? Math.round((c.rating_sum / c.rating_count) * 10) / 10 : null, distance_km: Math.round(c.distance_km * 100) / 100 })) });
}

// ---------------------------------------------------------------- livraisons (client)
async function createDelivery(ctx, env) {
  const b = ctx.body, u = ctx.user;
  const s = await settings(env);
  const p = coord(b.pickup_lat, b.pickup_lng), d = coord(b.drop_lat, b.drop_lng);
  const zone = await findZone(env, p[0], p[1]);
  if (!zone) fail(400, 'out_of_zone', 'Le point de récupération est hors de la zone de service');
  if (!(await findZone(env, d[0], d[1]))) fail(400, 'out_of_zone', 'La destination est hors de la zone de service');
  const openCount = await one(env, "SELECT COUNT(*) AS n FROM deliveries WHERE client_id = ? AND status IN ('open','assigned','picked_up')", u.id);
  if (openCount.n >= Number(s.max_open_requests) && !u.is_business) fail(429, 'too_many', `Maximum ${s.max_open_requests} demandes en cours`);
  const qv = suggestPrice(s, p, d);
  if (qv.distance_km < 0.1) fail(400, 'too_close', 'Départ et arrivée sont trop proches');
  let price = int(b.proposed_price, { min: Number(s.min_price), max: 1_000_000, name: `Prix (minimum ${s.min_price} Ar)` });
  const type = TYPES.includes(b.type) ? b.type : 'colis';
  const pay = PAYMENT_METHODS.includes(b.payment_method) ? b.payment_method : 'cash';
  let scheduled = null;
  if (b.scheduled_at) {
    scheduled = int(b.scheduled_at, { min: now() - 60e3, max: now() + 30 * 864e5, name: 'Date programmée' });
    if (scheduled < now() + 10 * 60e3) scheduled = null;
  }
  let discount = 0, promo = null;
  if (b.promo_code) {
    promo = str(b.promo_code, { max: 30 }).toUpperCase();
    const pr = await one(env, 'SELECT * FROM promos WHERE code = ? AND active = 1', promo);
    if (!pr || (pr.expires_at && pr.expires_at < now()) || (pr.max_uses && pr.uses >= pr.max_uses)) fail(400, 'bad_promo', 'Code promo invalide ou expiré');
    discount = Math.round((price * pr.percent) / 100);
    if (pr.max_amount) discount = Math.min(discount, pr.max_amount);
  }
  const res = await run(env, `INSERT INTO deliveries (client_id, zone_id, type, description, pickup_lat, pickup_lng, pickup_addr, drop_lat, drop_lng, drop_addr,
      recipient_name, recipient_phone, distance_km, suggested_price, proposed_price, discount, promo_code, payment_method, pin, scheduled_at, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    u.id, zone.id, type, str(b.description, { max: 300 }), p[0], p[1], str(b.pickup_addr, { max: 200 }), d[0], d[1], str(b.drop_addr, { max: 200 }),
    str(b.recipient_name, { max: 80 }), b.recipient_phone ? normalizePhone(b.recipient_phone) : null,
    qv.distance_km, qv.suggested_price, price, discount, promo, pay, randomPin(), scheduled, now());
  const id = res.meta.last_row_id;
  if (promo) await run(env, 'UPDATE promos SET uses = uses + 1 WHERE code = ?', promo);
  const near = await eligibleCouriers(env, p[0], p[1], Number(s.request_radius_km));
  await notify(env, near.map((c) => c.user_id), 'new_request', 'Nouvelle demande de livraison',
    `${price.toLocaleString('fr-FR')} Ar · ${qv.distance_km} km · ${b.pickup_addr || ''}`.trim(), id);
  await audit(env, ctx, 'delivery_create', { id, price });
  return json({ id, ...qv, couriers_notified: near.length }, 201);
}

async function loadDelivery(env, id) {
  const d = await one(env, 'SELECT * FROM deliveries WHERE id = ?', id);
  if (!d) fail(404, 'not_found', 'Livraison introuvable');
  return d;
}

function canSee(u, d) {
  return u.role === 'admin' || d.client_id === u.id || d.courier_id === u.id || (u.role === 'courier' && d.status === 'open');
}

async function getDelivery(ctx, env) {
  const u = ctx.user;
  const d = await loadDelivery(env, ctx.params.id);
  if (!canSee(u, d)) fail(403, 'forbidden', 'Accès refusé');
  await expireIfStale(env, d);
  const out = { ...d };
  if (u.role === 'courier' && d.client_id !== u.id) delete out.pin; // le PIN reste chez le client
  const client = await one(env, 'SELECT id, name, phone FROM users WHERE id = ?', d.client_id);
  out.client = { id: client.id, name: client.name, phone: d.courier_id === u.id || u.role === 'admin' ? client.phone : null };
  if (d.courier_id) {
    const c = await one(env, `SELECT u.id, u.name, u.phone, c.lat, c.lng, c.last_seen, c.rating_sum, c.rating_count, c.vehicle
      FROM users u JOIN couriers c ON c.user_id = u.id WHERE u.id = ?`, d.courier_id);
    out.courier = { id: c.id, name: c.name, phone: c.phone, vehicle: c.vehicle,
      rating: c.rating_count ? Math.round((c.rating_sum / c.rating_count) * 10) / 10 : null };
    if (ACTIVE.includes(d.status) || u.role === 'admin') Object.assign(out.courier, { lat: c.lat, lng: c.lng, last_seen: c.last_seen });
  }
  if (u.role === 'admin' || d.client_id === u.id) {
    out.offers = await all(env, `SELECT o.*, u.name AS courier_name, c.rating_sum, c.rating_count, c.lat, c.lng,
        (SELECT COUNT(*) FROM deliveries x WHERE x.courier_id = o.courier_id AND x.status = 'delivered') AS deliveries_done
      FROM offers o JOIN users u ON u.id = o.courier_id JOIN couriers c ON c.user_id = o.courier_id
      WHERE o.delivery_id = ? AND o.status IN ('pending','accepted') ORDER BY o.price ASC, o.created_at ASC`, d.id);
    out.offers = out.offers.map((o) => ({ id: o.id, courier_id: o.courier_id, courier_name: o.courier_name, price: o.price, status: o.status,
      distance_km: o.distance_km, eta_min: o.eta_min, deliveries_done: o.deliveries_done,
      rating: o.rating_count ? Math.round((o.rating_sum / o.rating_count) * 10) / 10 : null,
      lat: Math.round(o.lat * 1000) / 1000, lng: Math.round(o.lng * 1000) / 1000, created_at: o.created_at }));
  } else if (u.role === 'courier') {
    out.my_offer = await one(env, 'SELECT * FROM offers WHERE delivery_id = ? AND courier_id = ?', d.id, u.id);
  }
  if (d.client_id === u.id || d.courier_id === u.id || u.role === 'admin') {
    const since = Number(ctx.url.searchParams.get('msg_after') || 0);
    out.messages = await all(env, 'SELECT id, sender_id, body, at FROM messages WHERE delivery_id = ? AND id > ? ORDER BY id LIMIT 200', d.id, since);
  }
  if (u.role === 'admin') out.track = await all(env, 'SELECT lat, lng, at FROM positions WHERE delivery_id = ? ORDER BY at LIMIT 2000', d.id);
  return json(out);
}

async function expireIfStale(env, d) {
  if (d.status !== 'open' || d.scheduled_at) return;
  const s = await settings(env);
  if (d.created_at < now() - Number(s.request_ttl_min) * 60e3) {
    await run(env, "UPDATE deliveries SET status = 'expired' WHERE id = ? AND status = 'open'", d.id);
    d.status = 'expired';
  }
}

async function myDeliveries(ctx, env) {
  const u = ctx.user;
  const col = u.role === 'courier' ? 'courier_id' : 'client_id';
  const rows = await all(env, `SELECT d.*, cu.name AS courier_name, cl.name AS client_name FROM deliveries d
    LEFT JOIN users cu ON cu.id = d.courier_id LEFT JOIN users cl ON cl.id = d.client_id
    WHERE d.${col} = ? ORDER BY d.created_at DESC LIMIT 100`, u.id);
  for (const r of rows) if (u.role === 'courier') delete r.pin;
  return json({ deliveries: rows });
}

async function raisePrice(ctx, env) {
  const d = await loadDelivery(env, ctx.params.id);
  if (d.client_id !== ctx.user.id) fail(403, 'forbidden', 'Accès refusé');
  if (d.status !== 'open') fail(409, 'not_open', 'La demande n\'est plus ouverte');
  const price = int(ctx.body.price, { min: d.proposed_price + 1, max: 1_000_000, name: 'Nouveau prix (doit être supérieur)' });
  await run(env, 'UPDATE deliveries SET proposed_price = ? WHERE id = ?', price, d.id);
  const s = await settings(env);
  const near = await eligibleCouriers(env, d.pickup_lat, d.pickup_lng, Number(s.request_radius_km));
  await notify(env, near.map((c) => c.user_id), 'price_raised', 'Prix augmenté', `${price.toLocaleString('fr-FR')} Ar · ${d.pickup_addr || ''}`, d.id);
  return json({ ok: true, proposed_price: price });
}

async function acceptOffer(ctx, env) {
  const d = await loadDelivery(env, ctx.params.id);
  if (d.client_id !== ctx.user.id) fail(403, 'forbidden', 'Accès refusé');
  const offer = await one(env, "SELECT * FROM offers WHERE id = ? AND delivery_id = ? AND status = 'pending'", int(ctx.body.offer_id), d.id);
  if (!offer) fail(404, 'not_found', 'Offre introuvable ou retirée');
  const busy = await one(env, "SELECT id FROM deliveries WHERE courier_id = ? AND status IN ('assigned','picked_up')", offer.courier_id);
  if (busy) fail(409, 'courier_busy', 'Ce livreur vient d\'accepter une autre course');
  const finalPrice = Math.max(0, offer.price - d.discount);
  const res = await run(env, `UPDATE deliveries SET courier_id = ?, final_price = ?, status = 'assigned', assigned_at = ? WHERE id = ? AND status = 'open'`,
    offer.courier_id, finalPrice, now(), d.id);
  if (!res.meta.changes) fail(409, 'not_open', 'La demande n\'est plus ouverte');
  await env.DB.batch([
    q(env, "UPDATE offers SET status = 'accepted' WHERE id = ?", offer.id),
    q(env, "UPDATE offers SET status = 'rejected' WHERE delivery_id = ? AND id != ? AND status = 'pending'", d.id, offer.id),
  ]);
  const losers = await all(env, "SELECT courier_id FROM offers WHERE delivery_id = ? AND status = 'rejected'", d.id);
  await notify(env, [offer.courier_id], 'offer_accepted', '✅ Offre acceptée !', `Allez récupérer le colis : ${d.pickup_addr || ''}`, d.id);
  await notify(env, losers.map((l) => l.courier_id), 'offer_rejected', 'Course attribuée à un autre livreur', null, d.id);
  await audit(env, ctx, 'offer_accept', { delivery: d.id, offer: offer.id, price: offer.price });
  return json({ ok: true, final_price: finalPrice });
}

async function cancelDelivery(ctx, env) {
  const u = ctx.user;
  const d = await loadDelivery(env, ctx.params.id);
  const isClient = d.client_id === u.id, isCourier = d.courier_id === u.id, isAdmin = u.role === 'admin';
  if (!isClient && !isCourier && !isAdmin) fail(403, 'forbidden', 'Accès refusé');
  if (!['open', 'assigned'].includes(d.status) && !(isAdmin && d.status === 'picked_up')) fail(409, 'cannot_cancel', 'Cette livraison ne peut plus être annulée');
  const reason = str(ctx.body.reason, { max: 300 });
  const by = isAdmin ? 'admin' : isClient ? 'client' : 'courier';
  if (isCourier && !isAdmin) {
    // Le livreur se désiste : la demande redevient ouverte pour les autres.
    await env.DB.batch([
      q(env, "UPDATE deliveries SET status = 'open', courier_id = NULL, final_price = NULL, assigned_at = NULL, created_at = ? WHERE id = ?", now(), d.id),
      q(env, "UPDATE offers SET status = 'withdrawn' WHERE delivery_id = ? AND courier_id = ?", d.id, u.id),
      q(env, "UPDATE offers SET status = 'pending' WHERE delivery_id = ? AND status = 'rejected'", d.id),
      q(env, 'UPDATE users SET cancel_count = cancel_count + 1 WHERE id = ?', u.id),
    ]);
    await notify(env, [d.client_id], 'courier_cancelled', 'Le livreur s\'est désisté', 'Votre demande est de nouveau visible par les livreurs.', d.id);
  } else {
    await run(env, "UPDATE deliveries SET status = 'cancelled', cancelled_at = ?, cancelled_by = ?, cancel_reason = ? WHERE id = ?", now(), by, reason, d.id);
    if (isClient) await run(env, 'UPDATE users SET cancel_count = cancel_count + 1 WHERE id = ?', u.id);
    await notify(env, [d.courier_id, isAdmin ? d.client_id : null], 'cancelled', 'Livraison annulée', reason || null, d.id);
    const pend = await all(env, "SELECT courier_id FROM offers WHERE delivery_id = ? AND status = 'pending'", d.id);
    await notify(env, pend.map((p) => p.courier_id), 'cancelled', 'Demande annulée par le client', null, d.id);
  }
  // Détection d'abus : annulations répétées en 24 h.
  const recent = await one(env, `SELECT COUNT(*) AS n FROM audit WHERE user_id = ? AND action = 'delivery_cancel' AND at > ?`, u.id, now() - 864e5);
  if (!isAdmin && recent.n >= 4) await alertAdmins(env, 'alert', `Annulations répétées (${recent.n + 1} en 24 h) : ${u.name} ${u.phone}`, d.id, u.id);
  await audit(env, ctx, 'delivery_cancel', { id: d.id, by, reason });
  return json({ ok: true });
}

async function rateDelivery(ctx, env) {
  const d = await loadDelivery(env, ctx.params.id);
  if (d.client_id !== ctx.user.id) fail(403, 'forbidden', 'Accès refusé');
  if (d.status !== 'delivered') fail(409, 'not_delivered', 'La livraison n\'est pas terminée');
  if (d.rating) fail(409, 'already_rated', 'Déjà évaluée');
  const r = int(ctx.body.rating, { min: 1, max: 5, name: 'Note' });
  await env.DB.batch([
    q(env, 'UPDATE deliveries SET rating = ?, rating_comment = ? WHERE id = ?', r, str(ctx.body.comment, { max: 300 }), d.id),
    q(env, 'UPDATE couriers SET rating_sum = rating_sum + ?, rating_count = rating_count + 1 WHERE user_id = ?', r, d.courier_id),
  ]);
  if (r <= 2) await alertAdmins(env, 'alert', `Note ${r}/5 sur la livraison #${d.id} : ${ctx.body.comment || ''}`, d.id, ctx.user.id);
  return json({ ok: true });
}

async function postMessage(ctx, env) {
  const u = ctx.user;
  const d = await loadDelivery(env, ctx.params.id);
  if (d.client_id !== u.id && d.courier_id !== u.id && u.role !== 'admin') fail(403, 'forbidden', 'Accès refusé');
  if (!d.courier_id) fail(409, 'no_courier', 'Aucun livreur attribué');
  const body = str(ctx.body.body, { min: 1, max: 500, name: 'Message' });
  const res = await run(env, 'INSERT INTO messages (delivery_id, sender_id, body, at) VALUES (?,?,?,?)', d.id, u.id, body, now());
  const to = u.id === d.client_id ? d.courier_id : d.client_id;
  await notify(env, [to], 'message', `Message de ${u.name}`, body.slice(0, 120), d.id);
  return json({ id: res.meta.last_row_id }, 201);
}

// ---------------------------------------------------------------- favoris
const listFavorites = async (ctx, env) => json({ favorites: await all(env, 'SELECT * FROM favorites WHERE user_id = ? ORDER BY id', ctx.user.id) });
async function addFavorite(ctx, env) {
  const [lat, lng] = coord(ctx.body.lat, ctx.body.lng);
  const n = await one(env, 'SELECT COUNT(*) AS n FROM favorites WHERE user_id = ?', ctx.user.id);
  if (n.n >= 20) fail(400, 'limit', '20 adresses favorites maximum');
  await run(env, 'INSERT INTO favorites (user_id, label, addr, lat, lng) VALUES (?,?,?,?,?)', ctx.user.id,
    str(ctx.body.label, { min: 1, max: 40, name: 'Nom' }), str(ctx.body.addr, { max: 200 }), lat, lng);
  return json({ ok: true }, 201);
}
async function deleteFavorite(ctx, env) {
  await run(env, 'DELETE FROM favorites WHERE id = ? AND user_id = ?', ctx.params.id, ctx.user.id);
  return json({ ok: true });
}

// ---------------------------------------------------------------- livreur
async function courierGuard(env, u) {
  if (u.status !== 'active') fail(403, 'not_validated', 'Votre compte est en attente de validation par l\'administrateur');
  return one(env, 'SELECT * FROM couriers WHERE user_id = ?', u.id);
}

async function setAvailability(ctx, env) {
  await courierGuard(env, ctx.user);
  const avail = ctx.body.available ? 1 : 0;
  await run(env, 'UPDATE couriers SET available = ? WHERE user_id = ?', avail, ctx.user.id);
  await audit(env, ctx, avail ? 'courier_online' : 'courier_offline');
  return json({ ok: true, available: !!avail });
}

// Niveau de batterie du téléphone (0–100, ou 0–1 envoyé par le navigateur).
async function saveBattery(env, uid, v) {
  let b = Number(v); if (v == null || v === '' || !Number.isFinite(b)) return;
  if (b <= 1 && String(v).includes('.')) b *= 100;
  b = Math.round(Math.min(100, Math.max(0, b)));
  await run(env, 'UPDATE couriers SET battery = ?, battery_at = ? WHERE user_id = ?', b, now(), uid);
}
async function postLocation(ctx, env) {
  const u = ctx.user;
  const c = await courierGuard(env, u);
  await saveBattery(env, u.id, ctx.body.battery);
  const [lat, lng] = coord(ctx.body.lat, ctx.body.lng);
  const t = now();
  const active = await one(env, "SELECT id FROM deliveries WHERE courier_id = ? AND status IN ('assigned','picked_up')", u.id);
  const parcels = await courierOpenShipments(env, u.id);
  // Suivi pendant le service : disponible, course express en cours, ou colis en cours (parti du centre / récupéré).
  if (!c.available && !active && !parcels) return json({ ok: true, ignored: 'offline' });
  if (c.last_seen && t - c.last_seen < 2500) return json({ ok: true, throttled: true });
  if (c.lat != null && c.last_seen) {
    const km = haversineKm(c.lat, c.lng, lat, lng), h = (t - c.last_seen) / 3600e3;
    if (h > 0 && km > 0.3 && km / h > (c.vehicle === 'moto' ? 110 : 70)) {
      await alertAdmins(env, 'alert', `Saut GPS suspect : ${u.name} (${Math.round(km / h)} km/h)`, active?.id ?? null, u.id, lat, lng);
    }
  }
  await env.DB.batch([
    q(env, 'UPDATE couriers SET lat = ?, lng = ?, last_seen = ? WHERE user_id = ?', lat, lng, t, u.id),
    q(env, 'INSERT INTO positions (courier_id, delivery_id, lat, lng, at) VALUES (?,?,?,?,?)', u.id, active?.id ?? null, lat, lng, t),
  ]);
  const stages = parcels ? await onCourierMove(env, u, lat, lng) : [];
  return json({ ok: true, active_delivery: active?.id ?? null, stages });
}

// Positions gardées par le téléphone pendant une coupure de réseau, envoyées en une fois au retour de la connexion.
// Chaque point garde son heure réelle : le trajet est reconstitué sans trou (l'historique est trié par heure).
async function postLocations(ctx, env) {
  const u = ctx.user;
  const c = await courierGuard(env, u);
  const t = now(), raw = Array.isArray(ctx.body.points) ? ctx.body.points.slice(0, 500) : fail(400, 'invalid', 'Points manquants');
  const pts = [];
  for (const p of raw) {
    const at = Math.round(Number(p?.at));
    if (!Number.isFinite(at) || at > t + 60e3 || at < t - 24 * 3600e3) continue; // pas plus de 24 h de retard
    let lat, lng; try { [lat, lng] = coord(p.lat, p.lng); } catch { continue; }
    pts.push({ lat, lng, at: Math.min(at, t) });
  }
  return json(await savePoints(env, u, c, pts));
}
async function savePoints(env, u, c, pts) {
  pts.sort((a, b) => a.at - b.at);
  if (!pts.length) return { ok: true, saved: 0 };
  await saveBattery(env, u.id, pts[pts.length - 1].batt);
  const active = await one(env, "SELECT id FROM deliveries WHERE courier_id = ? AND status IN ('assigned','picked_up')", u.id);
  await env.DB.batch(pts.map((p) => q(env, 'INSERT INTO positions (courier_id, delivery_id, lat, lng, at) VALUES (?,?,?,?,?)', u.id, active?.id ?? null, p.lat, p.lng, p.at)));
  const last = pts[pts.length - 1];
  let stages = [];
  if (!c.last_seen || last.at > c.last_seen) {
    await run(env, 'UPDATE couriers SET lat = ?, lng = ?, last_seen = ? WHERE user_id = ?', last.lat, last.lng, last.at, u.id);
    if (await courierOpenShipments(env, u.id)) stages = await onCourierMove(env, u, last.lat, last.lng);
  }
  return { ok: true, saved: pts.length, stages, active_delivery: active?.id ?? null };
}

// ---------------------------------------------------------------- GPS permanent (application « Traccar Client »)
// Le téléphone envoie sa position en arrière-plan (application fermée, écran éteint) et garde les points
// sans réseau pour les envoyer plus tard. Formats acceptés : paramètres OsmAnd (adresse ou formulaire)
// ?id=CLE&lat=..&lon=..&timestamp=.. ou JSON { device_id, location: { timestamp, coords: { latitude, longitude } } }.
const gpsTime = (v, t) => {
  if (v == null || v === '') return t;
  const n = Number(v);
  if (Number.isFinite(n)) return n < 1e11 ? n * 1000 : n;       // secondes ou millisecondes
  const d = Date.parse(String(v).replace(' ', 'T') + (/[zZ]|[+-]\d\d:?\d\d$/.test(String(v)) ? '' : 'Z'));
  return Number.isFinite(d) ? d : t;
};
async function gpsTracker(req, env, url) {
  const t = now(), p = Object.fromEntries(url.searchParams);
  let locs = [], key = p.id || p.deviceid || p.device_id;
  if (req.method === 'POST') {
    const ct = req.headers.get('content-type') || '', raw = (await req.text()).slice(0, 256 * 1024);
    if (ct.includes('json') || /^\s*[[{]/.test(raw)) {
      let b = {}; try { b = JSON.parse(raw || '{}'); } catch { return new Response('bad json', { status: 400 }); }
      key ||= b.device_id || b.deviceid || b.id;
      const L = b.location ?? b.locations ?? (b.lat != null ? b : null);
      locs = (Array.isArray(L) ? L : L ? [L] : []).map((l) => ({ lat: l.coords?.latitude ?? l.latitude ?? l.lat, lng: l.coords?.longitude ?? l.longitude ?? l.lon ?? l.lng,
        at: gpsTime(l.timestamp ?? l.time, t), batt: l.battery?.level ?? l.batt }));
    } else if (raw) Object.assign(p, Object.fromEntries(new URLSearchParams(raw)));
  }
  key ||= p.id || p.deviceid || p.device_id;
  if (!locs.length && (p.lat != null || p.location)) {
    const [la, lo] = p.location ? String(p.location).split(',') : [p.lat, p.lon ?? p.lng];
    locs = [{ lat: la, lng: lo, at: gpsTime(p.timestamp, t), batt: p.batt }];
  }
  if (!key || !/^gk_[A-Za-z0-9]{16,64}$/.test(key)) return new Response('unknown device', { status: 404 });
  const c = await one(env, `SELECT c.*, u.id AS uid, u.name, u.status FROM couriers c JOIN users u ON u.id = c.user_id WHERE c.gps_key = ?`, key);
  if (!c || c.status !== 'active') return new Response('unknown device', { status: 404 });
  await rateLimit(env, 'gps' + c.uid);
  const pts = [];
  for (const l of locs.slice(0, 500)) {
    const at = Math.round(Number(l.at));
    if (!Number.isFinite(at) || at > t + 60e3 || at < t - 24 * 3600e3) continue;
    let lat, lng; try { [lat, lng] = coord(l.lat, l.lng); } catch { continue; }
    if (lat === 0 && lng === 0) continue;
    pts.push({ lat, lng, at: Math.min(at, t) });
  }
  const r = await savePoints(env, { id: c.uid, name: c.name, role: 'courier' }, c, pts);
  await run(env, 'UPDATE couriers SET gps_seen = ? WHERE user_id = ?', t, c.uid);
  return new Response(JSON.stringify({ ok: true, saved: r.saved }), { status: 200, headers: { 'content-type': 'application/json' } });
}
const newGpsKey = () => `gk_${randomHex(12)}`;
async function gpsKeyInfo(env, uid, create) {
  let c = await one(env, 'SELECT gps_key, gps_seen FROM couriers WHERE user_id = ?', uid);
  if (!c) fail(404, 'not_found', 'Livreur introuvable');
  if (create === 'new' || (create && !c.gps_key)) { await run(env, 'UPDATE couriers SET gps_key = ?, gps_seen = NULL WHERE user_id = ?', newGpsKey(), uid); c = await one(env, 'SELECT gps_key, gps_seen FROM couriers WHERE user_id = ?', uid); }
  return { key: c.gps_key, last: c.gps_seen, path: '/api/gps' };
}
async function adminGpsKey(ctx, env) {
  const r = await gpsKeyInfo(env, ctx.params.id, ctx.body.renew ? 'new' : true);
  await audit(env, ctx, 'admin_courier_gps_key', { courier: ctx.params.id, renew: !!ctx.body.renew });
  return json(r);
}
async function adminGpsKeyOff(ctx, env) {
  await run(env, 'UPDATE couriers SET gps_key = NULL, gps_seen = NULL WHERE user_id = ?', ctx.params.id);
  await audit(env, ctx, 'admin_courier_gps_off', { courier: ctx.params.id });
  return json({ ok: true });
}

async function courierRequests(ctx, env) {
  const u = ctx.user;
  const c = await courierGuard(env, u);
  const s = await settings(env);
  const lat = Number(ctx.url.searchParams.get('lat') ?? c.lat), lng = Number(ctx.url.searchParams.get('lng') ?? c.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || lat === 0) return json({ requests: [], need_location: true });
  const axe = await courierAxeState(env, u.id);
  if (!axe.free && !axe.current) return json({ requests: [], axe, off_schedule: true });
  const km = axe.free ? Number(s.request_radius_km) : null;
  const [a, b, cc, d] = axe.free ? bbox(lat, lng, km) : bbox(axe.current.center_lat, axe.current.center_lng, axe.current.radius_km);
  const rows = await all(env, `SELECT d.id, d.type, d.description, d.pickup_lat, d.pickup_lng, d.pickup_addr, d.drop_lat, d.drop_lng, d.drop_addr,
      d.distance_km, d.suggested_price, d.proposed_price, d.payment_method, d.scheduled_at, d.created_at, u.name AS client_name,
      o.price AS my_price, o.status AS my_status
    FROM deliveries d JOIN users u ON u.id = d.client_id
    LEFT JOIN offers o ON o.delivery_id = d.id AND o.courier_id = ?
    WHERE d.status = 'open' AND d.client_id != ? AND d.pickup_lat BETWEEN ? AND ? AND d.pickup_lng BETWEEN ? AND ?
      AND (d.scheduled_at IS NOT NULL OR d.created_at > ?)
    ORDER BY d.created_at DESC LIMIT 50`, u.id, u.id, a, b, cc, d, now() - Number(s.request_ttl_min) * 60e3);
  const list = rows.map((r) => ({ ...r, to_pickup_km: Math.round(haversineKm(lat, lng, r.pickup_lat, r.pickup_lng) * 100) / 100 }))
    .filter((r) => (axe.free ? r.to_pickup_km <= km : inAxe(axe.current, r.pickup_lat, r.pickup_lng)) && r.my_status !== 'withdrawn').sort((x, y) => x.to_pickup_km - y.to_pickup_km);
  const active = await one(env, "SELECT id FROM deliveries WHERE courier_id = ? AND status IN ('assigned','picked_up')", u.id);
  return json({ requests: list, active_delivery: active?.id ?? null, axe });
}

async function makeOffer(ctx, env) {
  const u = ctx.user;
  const c = await courierGuard(env, u);
  const s = await settings(env);
  if (!c.available) fail(409, 'offline', 'Passez en mode disponible pour faire une offre');
  if (c.balance < -Number(s.max_courier_debt)) fail(402, 'debt', `Solde négatif trop élevé (${c.balance} Ar). Réglez vos commissions auprès de l'administration.`);
  if (s.commission_mode === 'subscription' && !(c.subscription_until > now())) fail(402, 'subscription', 'Abonnement expiré. Renouvelez-le auprès de l\'administration.');
  const busy = await one(env, "SELECT id FROM deliveries WHERE courier_id = ? AND status IN ('assigned','picked_up')", u.id);
  if (busy) fail(409, 'busy', 'Terminez votre livraison en cours avant d\'accepter une autre');
  const d = await loadDelivery(env, ctx.params.id);
  await expireIfStale(env, d);
  if (d.status !== 'open') fail(409, 'not_open', 'La demande n\'est plus ouverte');
  if (d.client_id === u.id) fail(400, 'own', 'Impossible');
  const axe = await courierAxeState(env, u.id);
  if (!axeAllows(axe, d.pickup_lat, d.pickup_lng)) fail(403, 'out_of_axe', axe.current ? `Cette demande est hors de votre axe (${axe.current.name})` : 'Vous êtes hors de vos horaires de travail');
  const price = ctx.body.price == null ? d.proposed_price : int(ctx.body.price, { min: Number(s.min_price), max: 1_000_000, name: 'Prix' });
  const dist = c.lat != null ? haversineKm(c.lat, c.lng, d.pickup_lat, d.pickup_lng) : null;
  const eta = dist != null ? Math.max(2, Math.round((dist * 1.3 / speedKmh(s, c.vehicle)) * 60)) : null;
  await run(env, `INSERT INTO offers (delivery_id, courier_id, price, distance_km, eta_min, status, created_at) VALUES (?,?,?,?,?, 'pending', ?)
    ON CONFLICT(delivery_id, courier_id) DO UPDATE SET price = excluded.price, distance_km = excluded.distance_km, eta_min = excluded.eta_min,
    status = 'pending', created_at = excluded.created_at`, d.id, u.id, price, dist != null ? Math.round(dist * 100) / 100 : null, eta, now());
  const label = price === d.proposed_price ? `${u.name} accepte ${price.toLocaleString('fr-FR')} Ar` : `${u.name} propose ${price.toLocaleString('fr-FR')} Ar`;
  await notify(env, [d.client_id], 'offer', 'Nouvelle offre', `${label}${eta ? ` · arrivée ~${eta} min` : ''}`, d.id);
  return json({ ok: true, price }, 201);
}

async function withdrawOffer(ctx, env) {
  await run(env, "UPDATE offers SET status = 'withdrawn' WHERE delivery_id = ? AND courier_id = ? AND status = 'pending'", ctx.params.id, ctx.user.id);
  return json({ ok: true });
}

async function pickup(ctx, env) {
  const d = await loadDelivery(env, ctx.params.id);
  if (d.courier_id !== ctx.user.id) fail(403, 'forbidden', 'Accès refusé');
  if (d.status !== 'assigned') fail(409, 'bad_status', 'Statut incorrect');
  await run(env, "UPDATE deliveries SET status = 'picked_up', picked_at = ? WHERE id = ?", now(), d.id);
  await notify(env, [d.client_id], 'picked_up', '📦 Colis récupéré', 'Votre livreur est en route vers la destination.', d.id);
  await audit(env, ctx, 'delivery_pickup', { id: d.id });
  return json({ ok: true });
}

async function deliver(ctx, env) {
  const u = ctx.user;
  const d = await loadDelivery(env, ctx.params.id);
  if (d.courier_id !== u.id) fail(403, 'forbidden', 'Accès refusé');
  if (d.status !== 'picked_up') fail(409, 'bad_status', 'Confirmez d\'abord la récupération du colis');
  const pin = str(ctx.body.pin, { min: 4, max: 4, name: 'Code PIN' });
  if (!safeEqual(pin, d.pin)) {
    await audit(env, ctx, 'pin_fail', { id: d.id });
    const fails = await one(env, "SELECT COUNT(*) AS n FROM audit WHERE user_id = ? AND action = 'pin_fail' AND detail LIKE ? AND at > ?", u.id, `{"id":${d.id}}%`, now() - 3600e3);
    if (fails.n >= 5) await alertAdmins(env, 'alert', `PIN erroné ${fails.n} fois sur la livraison #${d.id} (${u.name})`, d.id, u.id);
    fail(400, 'bad_pin', 'Code PIN incorrect. Demandez le code au destinataire.');
  }
  const s = await settings(env);
  const t = now();
  const price = d.final_price ?? d.proposed_price;
  const commission = s.commission_mode === 'percent' ? Math.round((price * Number(s.commission_percent)) / 100) : 0;
  const cash = d.payment_method === 'cash';
  const flags = [];
  const c = await one(env, 'SELECT lat, lng FROM couriers WHERE user_id = ?', u.id);
  if (c?.lat != null && haversineKm(c.lat, c.lng, d.drop_lat, d.drop_lng) > 0.7) flags.push('loin_de_la_destination');
  const minMinutes = (d.distance_km / 35) * 60;
  if (d.picked_at && (t - d.picked_at) / 60e3 < minMinutes) flags.push('trajet_trop_rapide');
  const stmts = [
    q(env, `UPDATE deliveries SET status = 'delivered', delivered_at = ?, commission = ?, payment_status = ?, flagged = ? WHERE id = ?`,
      t, commission, cash ? 'paid' : 'pending', flags.length ? flags.join(',') : null, d.id),
  ];
  // Espèces : le livreur encaisse tout et doit la commission. Mobile Money : la plateforme encaisse et crédite le livreur (prix − commission).
  if (cash) {
    if (commission) {
      stmts.push(q(env, 'INSERT INTO transactions (courier_id, delivery_id, kind, amount, note, at) VALUES (?,?,?,?,?,?)', u.id, d.id, 'commission', -commission, `Commission ${s.commission_percent}% (espèces)`, t));
      stmts.push(q(env, 'UPDATE couriers SET balance = balance - ? WHERE user_id = ?', commission, u.id));
    }
  } else {
    stmts.push(q(env, 'INSERT INTO transactions (courier_id, delivery_id, kind, amount, note, at) VALUES (?,?,?,?,?,?)', u.id, d.id, 'earning', price - commission,
      `Gain ${d.payment_method} (commission ${commission} Ar déduite)`, t));
    stmts.push(q(env, 'UPDATE couriers SET balance = balance + ? WHERE user_id = ?', price - commission, u.id));
  }
  // Remise promo prise en charge par la plateforme : reversée au livreur.
  if (d.discount) {
    stmts.push(q(env, 'INSERT INTO transactions (courier_id, delivery_id, kind, amount, note, at) VALUES (?,?,?,?,?,?)', u.id, d.id, 'adjust', d.discount, `Remise promo ${d.promo_code} remboursée`, t));
    stmts.push(q(env, 'UPDATE couriers SET balance = balance + ? WHERE user_id = ?', d.discount, u.id));
  }
  await env.DB.batch(stmts);
  await notify(env, [d.client_id], 'delivered', '🎉 Livraison terminée', 'Merci ! Pensez à évaluer votre livreur.', d.id);
  if (flags.length) await alertAdmins(env, 'alert', `Livraison #${d.id} signalée : ${flags.join(', ')}`, d.id, u.id);
  await audit(env, ctx, 'delivery_done', { id: d.id, price, commission });
  return json({ ok: true, price, commission, payment_method: d.payment_method });
}

async function wallet(ctx, env) {
  const u = ctx.user;
  const c = await courierProfile(env, u.id);
  const tx = await all(env, 'SELECT * FROM transactions WHERE courier_id = ? ORDER BY at DESC LIMIT 100', u.id);
  const day0 = new Date(); day0.setUTCHours(-3, 0, 0, 0);
  const stats = await one(env, `SELECT
      COUNT(*) AS total, COALESCE(SUM(final_price),0) AS revenue, COALESCE(SUM(commission),0) AS commissions,
      COALESCE(SUM(CASE WHEN delivered_at > ? THEN final_price END),0) AS today,
      COALESCE(SUM(CASE WHEN delivered_at > ? THEN 1 END),0) AS today_count,
      COALESCE(SUM(CASE WHEN delivered_at > ? THEN final_price END),0) AS week
    FROM deliveries WHERE courier_id = ? AND status = 'delivered'`, day0.getTime(), day0.getTime(), now() - 7 * 864e5, u.id);
  const s = await settings(env);
  return json({ courier: c, transactions: tx, stats, commission_mode: s.commission_mode, commission_percent: Number(s.commission_percent),
    payment_numbers: { mvola: s.mvola_number, orange_money: s.orange_money_number, airtel_money: s.airtel_money_number } });
}

// ---------------------------------------------------------------- réclamations / SOS / notifications
async function createComplaint(ctx, env) {
  const b = ctx.body, u = ctx.user;
  const kind = b.kind === 'sos' ? 'sos' : 'complaint';
  let deliveryId = b.delivery_id ? int(b.delivery_id) : null;
  if (deliveryId) {
    const d = await loadDelivery(env, deliveryId);
    if (d.client_id !== u.id && d.courier_id !== u.id) fail(403, 'forbidden', 'Accès refusé');
  }
  const lat = Number.isFinite(Number(b.lat)) ? Number(b.lat) : null, lng = Number.isFinite(Number(b.lng)) ? Number(b.lng) : null;
  const body = str(b.body, { min: kind === 'sos' ? 0 : 3, max: 1000, name: 'Description' }) || 'SOS déclenché';
  await run(env, 'INSERT INTO complaints (delivery_id, user_id, kind, body, lat, lng, at) VALUES (?,?,?,?,?,?,?)', deliveryId, u.id, kind, `${u.name} (${u.phone}) : ${body}`, lat, lng, now());
  const admins = await all(env, "SELECT id FROM users WHERE role='admin' AND status='active'");
  await notify(env, admins.map((a) => a.id), kind, kind === 'sos' ? '🚨 SOS' : 'Nouvelle réclamation', `${u.name} : ${body}`.slice(0, 200), deliveryId);
  await audit(env, ctx, kind, { delivery: deliveryId });
  return json({ ok: true }, 201);
}

async function notifications(ctx, env) {
  const after = Number(ctx.url.searchParams.get('after') || 0);
  const rows = await all(env, 'SELECT * FROM notifications WHERE user_id = ? AND id > ? ORDER BY id DESC LIMIT 50', ctx.user.id, after);
  const unread = await one(env, 'SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read = 0', ctx.user.id);
  // Cible de chaque notification (pour l'ouvrir d'un clic) : le colis cité (ALxxxx), la course, ou un écran selon le type.
  const REF = /\bAL[A-Z0-9]{5,}\b/;
  const refs = [...new Set(rows.map((n) => (`${n.title} ${n.body || ''}`.match(REF) || [])[0]).filter(Boolean))];
  const ids = new Map();
  if (refs.length) for (const r of await all(env, `SELECT id, ref FROM shipments WHERE ref IN (${refs.map(() => '?').join(',')})`, ...refs)) ids.set(r.ref, r.id);
  const target = (n) => {
    if (n.kind.startsWith('support:')) return { type: 'support', id: Number(n.kind.slice(8)) };
    if (n.kind.startsWith('chat:')) return { type: 'chat', id: Number(n.kind.slice(5)) };
    if (n.kind === 'support') return { type: 'support' };
    const ref = (`${n.title} ${n.body || ''}`.match(REF) || [])[0];
    if (ref && ids.has(ref)) return { type: 'shipment', id: ids.get(ref) };
    if (n.delivery_id) return { type: 'delivery', id: n.delivery_id };
    if (n.kind === 'payout') return { type: 'payouts' };
    if (n.kind === 'axe') return { type: 'plan' };
    if (['sos', 'alert', 'complaint', 'incident'].includes(n.kind) || /^(⚠️ Alerte|🚨 SOS|Nouvelle réclamation)/.test(n.title)) return { type: 'alerts' };
    if (n.kind === 'shipment_pending') return { type: 'parcels' };
    if (n.kind === 'shipment_review') return { type: 'parcels' };
    return null;
  };
  return json({ notifications: rows.map((n) => ({ ...n, target: target(n) })), unread: unread.n });
}
async function readNotifications(ctx, env) {
  await run(env, 'UPDATE notifications SET read = 1 WHERE user_id = ?', ctx.user.id);
  return json({ ok: true });
}

// ---------------------------------------------------------------- administration
async function adminStats(ctx, env) {
  const day0 = new Date(); day0.setUTCHours(-3, 0, 0, 0);
  const t0 = day0.getTime() > now() ? day0.getTime() - 864e5 : day0.getTime();
  const [today, active, users, couriers, complaints, money] = await Promise.all([
    one(env, `SELECT COUNT(*) AS created, SUM(status='delivered') AS delivered, SUM(status='cancelled') AS cancelled,
      COALESCE(SUM(CASE WHEN status='delivered' THEN final_price END),0) AS revenue, COALESCE(SUM(CASE WHEN status='delivered' THEN commission END),0) AS commission
      FROM deliveries WHERE created_at >= ?`, t0),
    one(env, "SELECT SUM(status='open') AS open, SUM(status='assigned') AS assigned, SUM(status='picked_up') AS picked_up FROM deliveries WHERE status IN ('open','assigned','picked_up')"),
    one(env, "SELECT SUM(role='client') AS clients, SUM(role='courier') AS couriers, SUM(role='courier' AND status='pending') AS pending FROM users"),
    one(env, 'SELECT SUM(available=1 AND last_seen > ?) AS online FROM couriers', now() - GPS_FRESH_MS),
    one(env, "SELECT COUNT(*) AS open, SUM(kind='sos') AS sos FROM complaints WHERE status='open'"),
    one(env, `SELECT COALESCE(SUM(CASE WHEN balance < 0 THEN -balance END),0) AS owed_by_couriers, COALESCE(SUM(CASE WHEN balance > 0 THEN balance END),0) AS owed_to_couriers FROM couriers`),
  ]);
  const parcels = await one(env, `SELECT SUM(status = 'pending') AS pending, SUM(status IN ('assigned','picked_up')) AS open,
      SUM(status = 'delivered' AND done_at >= ?) AS delivered_today, COALESCE(SUM(CASE WHEN status = 'delivered' AND done_at >= ? THEN fee END),0) AS fees_today,
      COALESCE(SUM(CASE WHEN status IN ('delivered','refused') AND cash_settled_at IS NULL THEN collected END),0) AS cash_with_couriers,
      SUM(status IN ('refused','cancelled') AND picked_at IS NOT NULL AND returned_at IS NULL) AS to_return FROM shipments`, t0, t0);
  // Tsena (logiciel de vente) d'un côté, autres clients de l'autre : nombres et montants, au total et par livreur.
  const hasLinks = !!(await one(env, "SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = 'tsena_links'"));
  const src = hasLinks ? "CASE WHEN EXISTS (SELECT 1 FROM tsena_links tl WHERE tl.shipment_id = s.id) THEN 'tsena' ELSE 'client' END" : "'client'";
  const val = 'COALESCE(s.value, s.declared_value, 0)';
  const splitRows = await all(env, `SELECT ${src} AS src, s.courier_id AS cid,
      SUM(s.status = 'pending') AS todo, COALESCE(SUM(CASE WHEN s.status = 'pending' THEN ${val} END), 0) AS todo_value,
      SUM(s.status IN ('assigned','picked_up')) AS open, COALESCE(SUM(CASE WHEN s.status IN ('assigned','picked_up') THEN ${val} END), 0) AS open_value,
      SUM(s.status = 'delivered' AND s.done_at >= ?) AS done, COALESCE(SUM(CASE WHEN s.status = 'delivered' AND s.done_at >= ? THEN ${val} END), 0) AS done_value,
      COALESCE(SUM(CASE WHEN s.status = 'delivered' AND s.done_at >= ? THEN s.fee END), 0) AS fees,
      COALESCE(SUM(CASE WHEN s.status IN ('delivered','refused') AND s.cash_settled_at IS NULL THEN s.collected END), 0) AS cash
    FROM shipments s GROUP BY 1, 2`, t0, t0, t0);
  const F = ['todo', 'todo_value', 'open', 'open_value', 'done', 'done_value', 'fees', 'cash'];
  const add = (a, r) => { for (const k of F) a[k] = (a[k] || 0) + (r[k] || 0); return a; };
  const split = { tsena: {}, client: {}, total: {}, couriers: [] };
  const per = new Map();
  for (const r of splitRows) {
    add(split[r.src], r); add(split.total, r);
    if (r.cid) { if (!per.has(r.cid)) per.set(r.cid, { id: r.cid, tsena: {}, client: {}, total: {} }); const c = per.get(r.cid); add(c[r.src], r); add(c.total, r); }
  }
  if (per.size) {
    const names = await all(env, `SELECT u.id, u.name, c.vehicle FROM users u LEFT JOIN couriers c ON c.user_id = u.id WHERE u.id IN (${[...per.keys()].map(() => '?').join(',')})`, ...per.keys());
    split.couriers = [...per.values()].map((c) => ({ ...c, name: names.find((n) => n.id === c.id)?.name || '—', vehicle: names.find((n) => n.id === c.id)?.vehicle }))
      .filter((c) => c.total.open || c.total.done || c.total.cash).sort((a, b) => (b.total.open + b.total.done) - (a.total.open + a.total.done));
  }
  return json({ today, active, users, couriers, complaints, money, parcels, split });
}

async function adminLive(ctx, env) {
  const couriers = await all(env, `SELECT u.id, u.name, u.phone, c.vehicle, c.available, c.lat, c.lng, c.last_seen,
      (SELECT d.id FROM deliveries d WHERE d.courier_id = u.id AND d.status IN ('assigned','picked_up') LIMIT 1) AS delivery_id,
      (SELECT d.status FROM deliveries d WHERE d.courier_id = u.id AND d.status IN ('assigned','picked_up') LIMIT 1) AS delivery_status
    FROM users u JOIN couriers c ON c.user_id = u.id
    WHERE u.status = 'active' AND c.lat IS NOT NULL AND c.last_seen > ?`, now() - 12 * 3600e3);
  const deliveries = await all(env, `SELECT d.id, d.status, d.pickup_lat, d.pickup_lng, d.pickup_addr, d.drop_lat, d.drop_lng, d.drop_addr, d.proposed_price, d.final_price,
      d.courier_id, d.created_at, cl.name AS client_name, cu.name AS courier_name
    FROM deliveries d JOIN users cl ON cl.id = d.client_id LEFT JOIN users cu ON cu.id = d.courier_id
    WHERE d.status IN ('open','assigned','picked_up') ORDER BY d.created_at DESC LIMIT 200`);
  const sos = await all(env, "SELECT * FROM complaints WHERE status = 'open' AND kind = 'sos' ORDER BY at DESC LIMIT 20");
  const axes = await all(env, 'SELECT * FROM axes WHERE active = 1');
  if (couriers.length) {
    const slots = await all(env, `${SLOT_SQL} WHERE ca.courier_id IN (${couriers.map(() => '?').join(',')})`, ...couriers.map((c) => c.id));
    for (const c of couriers) { const st = axeState(slots.filter((x) => x.courier_id === c.id)); c.axe = st.free ? null : st.current?.name || 'hors horaires'; }
  }
  // Trajets des 3 dernières heures (allégés à ~300 points par livreur) pour voir le chemin parcouru en direct.
  const since = Number(ctx.url.searchParams.get('trail_minutes') || 180) * 60e3;
  const pts = couriers.length ? await all(env, `SELECT courier_id, lat, lng, at FROM positions WHERE at > ? AND courier_id IN (${couriers.map(() => '?').join(',')}) ORDER BY at`, now() - since, ...couriers.map((c) => c.id)) : [];
  const trails = {};
  for (const c of couriers) {
    const mine = pts.filter((p) => p.courier_id === c.id);
    const step = Math.max(1, Math.ceil(mine.length / 300));
    trails[c.id] = mine.filter((_, i) => i % step === 0 || i === mine.length - 1).map((p) => [p.lat, p.lng, p.at]);
  }
  const { upcomingTrips } = await import('./trips.js');
  const trips = (await upcomingTrips(env)).filter((t) => t.depart_at < now() + 12 * 3600e3);
  return json({ couriers, deliveries, sos, axes, trails, trips, parcels: await liveShipments(env), feed: await liveFeed(env), server_time: now() });
}

// Suppression d'un livreur. Refusée s'il a des colis en cours ou de l'argent pas encore remis.
// Sans historique : supprimé pour de bon. Avec historique (colis livrés, remises…) : archivé — compte fermé,
// numéro libéré, retiré des listes et du planning — pour que les rapports et la comptabilité restent justes.
async function adminDeleteCourier(ctx, env) {
  const id = int(ctx.params.id, { name: 'Livreur' });
  const u = await one(env, "SELECT id, name, phone, role FROM users WHERE id = ?", id) || fail(404, 'not_found', 'Compte introuvable');
  if (u.role !== 'courier') fail(400, 'invalid', 'Seuls les comptes livreurs peuvent être supprimés ici');
  const busy = await one(env, `SELECT COUNT(*) AS n FROM shipments WHERE status IN ('pending','assigned','picked_up') AND (courier_id = ?1 OR pickup_courier_id = ?1 OR delivery_courier_id = ?1)`, id);
  if (busy?.n) fail(409, 'courier_busy', `${u.name} a encore ${busy.n} colis en cours. Réattribuez-les d'abord.`);
  const cash = await one(env, `SELECT COUNT(*) AS n, COALESCE(SUM(collected - COALESCE(courier_share, 0)), 0) AS amt FROM shipments
    WHERE courier_id = ? AND status IN ('delivered','refused') AND cash_settled_at IS NULL AND COALESCE(collected, 0) > COALESCE(courier_share, 0)`, id);
  if (cash?.amt > 0) fail(409, 'courier_cash', `${u.name} doit encore remettre ${cash.amt} Ar (${cash.n} colis). Enregistrez la remise d'abord.`);
  const have = new Set((await all(env, "SELECT name FROM sqlite_master WHERE type = 'table'")).map((r) => r.name));
  const cleanup = ['sessions', 'push_subs', 'courier_axes', 'favorites', 'payout_accounts'].filter((t) => have.has(t))
    .map((t) => q(env, `DELETE FROM "${t}" WHERE ${t === 'courier_axes' ? 'courier_id' : 'user_id'} = ?`, id));
  let mode = 'deleted';
  try {
    await env.DB.batch([...cleanup, ...(have.has('audit') ? [q(env, 'UPDATE audit SET user_id = NULL WHERE user_id = ?', id)] : []),
      q(env, 'DELETE FROM couriers WHERE user_id = ?', id), q(env, 'DELETE FROM users WHERE id = ?', id)]);
  } catch (e) {
    if (!/FOREIGN KEY|constraint/i.test(String(e?.message || e))) throw e;
    mode = 'archived'; // il a un historique : on ferme le compte sans casser les rapports
    await env.DB.batch([...cleanup,
      q(env, "UPDATE users SET status = 'rejected', phone = ? WHERE id = ?", `supprime:${id}:${u.phone}`, id),
      q(env, 'UPDATE couriers SET available = 0, lat = NULL, lng = NULL, gps_key = NULL WHERE user_id = ?', id)]);
  }
  await audit(env, ctx, 'admin_courier_delete', { id, name: u.name, mode });
  return json({ ok: true, mode });
}

async function adminUsers(ctx, env) {
  const p = ctx.url.searchParams;
  const role = ['client', 'courier', 'admin'].includes(p.get('role')) ? p.get('role') : null;
  const status = p.get('status');
  const search = (p.get('q') || '').trim();
  await ensureEmailColumn(env);
  let sql = `SELECT u.id, u.phone, u.name, u.email, u.role, u.status, u.is_business, u.company, u.cancel_count, u.created_at,
      c.vehicle, c.cin, c.address, c.emergency_contact, c.doc_note, c.available, c.balance, c.rating_sum, c.rating_count, c.last_seen, c.subscription_until, c.gps_seen, (c.gps_key IS NOT NULL) AS gps_on, c.battery, c.battery_at, c.device_lock, (c.device_id IS NOT NULL) AS device_bound, c.device_label,
      (SELECT COUNT(*) FROM deliveries d WHERE (d.client_id = u.id OR d.courier_id = u.id) AND d.status='delivered') AS delivered
    FROM users u LEFT JOIN couriers c ON c.user_id = u.id WHERE 1=1`;
  const args = [];
  sql += " AND u.phone NOT LIKE 'supprime:%'"; // livreurs supprimés (archivés)
  if (role) { sql += ' AND u.role = ?'; args.push(role); }
  if (status) { sql += ' AND u.status = ?'; args.push(status); }
  if (search) { sql += ' AND (u.name LIKE ? OR u.phone LIKE ? OR u.email LIKE ?)'; args.push(`%${search}%`, `%${search}%`, `%${search}%`); }
  sql += ' ORDER BY (u.status = \'pending\') DESC, u.created_at DESC LIMIT 300';
  return json({ users: await all(env, sql, ...args) });
}

async function adminCreateUser(ctx, env) {
  const b = ctx.body;
  const role = ['client', 'courier', 'admin'].includes(b.role) ? b.role : fail(400, 'invalid', 'Rôle invalide');
  const phone = normalizePhone(b.phone);
  { const ex = await one(env, 'SELECT name, role FROM users WHERE phone = ?', phone);
    if (ex) fail(409, 'phone_taken', `Ce numéro est déjà inscrit : compte ${ex.role === 'courier' ? 'livreur' : ex.role === 'admin' ? 'administrateur' : 'client'} « ${ex.name} ». Cherchez-le dans la liste.`); }
  emailOf(b.email);
  const salt = randomHex(16);
  const staff = role === 'admin' && b.staff && b.staff !== 'admin' ? (STAFF_ROLES[b.staff] ? b.staff : fail(400, 'invalid', 'Rôle d\'équipe invalide')) : null;
  // Tout est vérifié AVANT d'écrire, puis compte + fiche livreur sont créés ensemble (batch atomique) :
  // plus de compte « à moitié créé » (utilisateur sans fiche livreur) si une étape échoue.
  const name = str(b.name, { min: 2, max: 80, name: 'Nom' });
  const hash = await hashPassword(str(b.password, { min: 6, max: 128, name: 'Mot de passe (6 caractères min.)' }), salt, iterations(env));
  const cr = role === 'courier' ? [vehicleOf(b.vehicle), str(b.cin, { min: 5, max: 30, name: 'Numéro CIN' }), str(b.address, { max: 200 }), str(b.emergency_contact, { max: 60 }), str(b.doc_note, { max: 500 })] : null;
  const t = now();
  const ops = [q(env, 'INSERT INTO users (phone, name, role, pass_hash, pass_salt, status, is_business, company, created_at, perms) VALUES (?,?,?,?,?,?,?,?,?,?)',
    phone, name, role, hash, salt, 'active', b.is_business ? 1 : 0, str(b.company, { max: 120 }) || null, t, staff)];
  if (cr) ops.push(q(env, 'INSERT INTO couriers (user_id, vehicle, cin, address, emergency_contact, doc_note, validated_at) SELECT id, ?, ?, ?, ?, ?, ? FROM users WHERE phone = ?', ...cr, t, phone));
  const [res] = await env.DB.batch(ops);
  const email = emailOf(b.email);
  if (email) { await ensureEmailColumn(env); await run(env, 'UPDATE users SET email = ? WHERE id = ?', email, res.meta.last_row_id); }
  await audit(env, ctx, 'admin_user_create', { id: res.meta.last_row_id, role, staff });
  return json({ id: res.meta.last_row_id }, 201);
}

// Équipe : comptes de l'administration, avec leur rôle et leur dernière activité (journal).
async function adminStaff(ctx, env) {
  const rows = await all(env, `SELECT u.id, u.name, u.phone, u.status, u.perms, u.created_at,
      (SELECT MAX(at) FROM audit a WHERE a.user_id = u.id) AS last_action, (SELECT COUNT(*) FROM audit a WHERE a.user_id = u.id) AS actions
    FROM users u WHERE u.role = 'admin' ORDER BY u.perms IS NOT NULL, u.name`);
  return json({ staff: rows.map((r) => ({ ...r, staff: r.perms || 'admin' })), roles: Object.fromEntries([['admin', { label: 'Administrateur (tout)', perms: null }], ...Object.entries(STAFF_ROLES)]) });
}
async function adminStaffRole(ctx, env) {
  const t = await one(env, "SELECT * FROM users WHERE id = ? AND role = 'admin'", ctx.params.id) || fail(404, 'not_found', 'Compte introuvable');
  if (t.id === ctx.user.id) fail(400, 'self', 'Vous ne pouvez pas changer votre propre rôle');
  const v = ctx.body.staff === 'admin' ? null : STAFF_ROLES[ctx.body.staff] ? ctx.body.staff : fail(400, 'invalid', 'Rôle invalide');
  await run(env, 'UPDATE users SET perms = ? WHERE id = ?', v, t.id);
  await audit(env, ctx, 'staff_role', { id: t.id, staff: v || 'admin' });
  return json({ ok: true });
}

async function adminSetStatus(ctx, env) {
  const status = ctx.body.status;
  if (!['active', 'suspended', 'rejected'].includes(status)) fail(400, 'invalid', 'Statut invalide');
  const target = await one(env, 'SELECT * FROM users WHERE id = ?', ctx.params.id);
  if (!target) fail(404, 'not_found', 'Utilisateur introuvable');
  if (target.id === ctx.user.id) fail(400, 'self', 'Vous ne pouvez pas modifier votre propre compte');
  await run(env, 'UPDATE users SET status = ? WHERE id = ?', status, target.id);
  if (status !== 'active') {
    await run(env, 'DELETE FROM sessions WHERE user_id = ?', target.id);
    await run(env, 'UPDATE couriers SET available = 0 WHERE user_id = ?', target.id);
  } else if (target.role === 'courier') {
    await run(env, 'UPDATE couriers SET validated_at = COALESCE(validated_at, ?) WHERE user_id = ?', now(), target.id);
    await notify(env, [target.id], 'validated', '✅ Compte validé', 'Vous pouvez maintenant recevoir des livraisons.');
  }
  await audit(env, ctx, 'admin_user_status', { id: target.id, status, reason: ctx.body.reason });
  return json({ ok: true });
}

async function adminDeliveries(ctx, env) {
  const p = ctx.url.searchParams;
  const status = p.get('status');
  const args = [];
  let sql = `SELECT d.*, cl.name AS client_name, cl.phone AS client_phone, cu.name AS courier_name, cu.phone AS courier_phone
    FROM deliveries d JOIN users cl ON cl.id = d.client_id LEFT JOIN users cu ON cu.id = d.courier_id WHERE 1=1`;
  if (status === 'active') sql += " AND d.status IN ('open','assigned','picked_up')";
  else if (status === 'flagged') sql += ' AND d.flagged IS NOT NULL';
  else if (status) { sql += ' AND d.status = ?'; args.push(status); }
  if (p.get('payment') === 'pending') sql += " AND d.payment_status = 'pending'";
  if (p.get('q')) { sql += ' AND (cl.name LIKE ? OR cu.name LIKE ? OR d.pickup_addr LIKE ? OR d.drop_addr LIKE ? OR d.id = ?)'; const s = `%${p.get('q')}%`; args.push(s, s, s, s, Number(p.get('q')) || 0); }
  sql += ' ORDER BY d.created_at DESC LIMIT 300';
  return json({ deliveries: await all(env, sql, ...args) });
}

async function adminPayment(ctx, env) {
  const d = await loadDelivery(env, ctx.params.id);
  const st = ctx.body.payment_status;
  if (!['paid', 'refunded', 'pending'].includes(st)) fail(400, 'invalid', 'Statut de paiement invalide');
  await run(env, 'UPDATE deliveries SET payment_status = ?, payment_ref = COALESCE(?, payment_ref) WHERE id = ?', st, str(ctx.body.ref, { max: 60 }) || null, d.id);
  await audit(env, ctx, 'admin_payment', { id: d.id, st });
  return json({ ok: true });
}

// Réglages « périphérie / récupération éloignée » (migration 0022) créés au besoin, pour pouvoir les modifier dans l'admin.
async function ensureFarSettings(env) {
  await run(env, "INSERT OR IGNORE INTO settings (key, value) VALUES ('periph_km', '8'), ('pickup_far1_km', '8'), ('pickup_far1_fee', '1000'), ('pickup_far2_km', '12'), ('pickup_far2_fee', '2000'), ('zone4_km', '15'), ('zone5_km', '25'), ('zone5_fee', '8000'), ('zone6_fee', '10000'), ('google_client_id', ''), ('price_mode', 'distance'), ('axe_city_fee', '2000'), ('axe_periph_fee', '5000'), ('periph_places', ''), ('landmarks', ''), ('vol_kg_m3', '200'), ('cat_s_m3', '0.015'), ('cat_m_m3', '0.05'), ('cat_l_m3', '0.15'), ('facebook_app_id', ''), ('facebook_app_secret', '')");
}
async function adminSettingsGet(ctx, env) {
  await ensureFarSettings(env);
  const st = Object.fromEntries(Object.entries(await settings(env)).filter(([k]) => !k.startsWith('tsena_'))); // jetons Tsena jamais renvoyés
  if (st.facebook_app_secret) st.facebook_app_secret = '••••' + st.facebook_app_secret.slice(-4); // clé secrète jamais renvoyée en entier
  return json({ settings: st, periph_default: PERIPH_PLACES, zones: await all(env, 'SELECT * FROM zones ORDER BY id'), promos: await all(env, 'SELECT * FROM promos ORDER BY code') });
}

const NUMERIC = ['commission_percent', 'subscription_monthly', 'base_fare', 'per_km', 'min_price', 'road_factor', 'request_radius_km', 'request_ttl_min',
  'bike_speed_kmh', 'moto_speed_kmh', 'position_retention_days', 'max_open_requests', 'max_courier_debt', 'axe_slot_minutes', 'default_fee', 'delivery_max_dist_m',
  'max_value', 'bike_max_kg', 'moto_max_kg', 'weight_free_kg', 'weight_step_kg', 'weight_step_fee', 'share_t1_max', 'share_t1', 'share_t2_max', 'share_t2', 'share_t3',
  'cat_s_kg', 'cat_s_cm', 'cat_s_fee', 'cat_m_kg', 'cat_m_cm', 'cat_m_fee', 'cat_l_kg', 'cat_l_cm', 'cat_l_fee', 'pickup_fee_large', 'opt_fragile', 'opt_express', 'opt_wait',
  'return_fee_percent', 'direct_km', 'direct_fee', 'late_hours', 'hold_hours', 'cash_alert_hours', 'cash_cap', 'cash_cap_hours', 'zone1_km', 'zone1_fee', 'zone2_km', 'zone2_fee', 'zone3_km', 'zone3_fee', 'zone4_fee',
  'multi_discount', 'big_value', 'big_value_pct', 'xl_min_fee', 'max_attempts', 'centre_keep_days',
  'periph_km', 'pickup_far1_km', 'pickup_far1_fee', 'pickup_far2_km', 'pickup_far2_fee', 'zone4_km', 'zone5_km', 'zone5_fee', 'zone6_fee',
  'axe_city_fee', 'axe_periph_fee', 'vol_kg_m3', 'cat_s_m3', 'cat_m_m3', 'cat_l_m3'];
async function adminSettingsPut(ctx, env) {
  await ensureFarSettings(env);
  const cur = await settings(env);
  const stmts = [];
  for (const [k, v] of Object.entries(ctx.body.settings || {})) {
    if (!(k in cur) || k.startsWith('tsena_')) continue;
    let val = String(v ?? '').trim().slice(0, ['periph_places', 'landmarks'].includes(k) ? 4000 : 200);
    if (k === 'facebook_app_secret' && val.startsWith('••••')) continue; // clé secrète masquée : inchangée
    if (k === 'facebook_app_id' && val && !/^\d{8,20}$/.test(val)) fail(400, 'invalid', 'Identifiant d\'application Facebook invalide (chiffres)');
    if (k === 'facebook_app_secret' && val && !/^[a-f0-9]{32}$/i.test(val)) fail(400, 'invalid', 'Clé secrète Facebook invalide (32 caractères)');
    if (NUMERIC.includes(k)) { const n = Number(val); if (!Number.isFinite(n) || n < 0) fail(400, 'invalid', `Valeur invalide pour ${k}`); val = String(n); }
    if (k === 'commission_mode' && !['percent', 'subscription'].includes(val)) fail(400, 'invalid', 'Mode de commission invalide');
    if (k === 'courier_can_edit_fee') val = val === '1' || val === 'true' ? '1' : '0';
    if (k === 'commission_percent' && Number(val) > 50) fail(400, 'invalid', 'Commission maximum 50 %');
    if (['delivery_photo_required', 'relay_enabled', 'scan_required', 'sms_enabled', 'zones_enabled', 'xl_enabled', 'agent_mode'].includes(k)) val = val === '1' || val === 'true' ? '1' : '0';
    if (['sms_gateway_url', 'public_url'].includes(k) && val && !/^https:\/\//.test(val)) fail(400, 'invalid', 'Adresse invalide (https://…)');
    if (k === 'turn_url' && val && !val.split(/[\s,]+/).every((x) => /^turns?:/.test(x))) fail(400, 'invalid', 'Relais invalide (turn:… ou turns:…)');
    if (k === 'return_fee_percent' && Number(val) > 100) fail(400, 'invalid', 'Pourcentage maximum 100');
    if (k === 'dispatch_mode' && !['admin', 'auto'].includes(val)) fail(400, 'invalid', 'Mode de répartition invalide');
    if (k === 'google_client_id' && val && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(val)) fail(400, 'invalid', 'Identifiant Google invalide (…apps.googleusercontent.com)');
    if (k === 'price_mode' && !['axe', 'distance'].includes(val)) fail(400, 'invalid', 'Mode de prix invalide');
    if (['am_start', 'am_end', 'pm_start', 'pm_end'].includes(k) && !validHHMM(val)) fail(400, 'invalid', `Heure invalide pour ${k} (format 08:00)`);
    stmts.push(q(env, 'UPDATE settings SET value = ? WHERE key = ?', val, k));
    // Nouvelle adresse du centre : sa position GPS sera recherchée de nouveau (relais).
    if (k === 'centre_addr' && val !== cur.centre_addr && !('centre_lat' in (ctx.body.settings || {}))) stmts.push(q(env, "UPDATE settings SET value = '' WHERE key IN ('centre_lat','centre_lng')"));
  }
  if (stmts.length) await env.DB.batch(stmts);
  await audit(env, ctx, 'admin_settings', ctx.body.settings);
  return json({ ok: true });
}

async function adminZoneSave(ctx, env) {
  const b = ctx.body;
  const [lat, lng] = coord(b.center_lat, b.center_lng);
  const radius = Number(b.radius_km);
  if (!(radius > 0 && radius <= 100)) fail(400, 'invalid', 'Rayon invalide (1–100 km)');
  if (b.id) await run(env, 'UPDATE zones SET name = ?, center_lat = ?, center_lng = ?, radius_km = ?, active = ? WHERE id = ?', str(b.name, { min: 2, max: 60, name: 'Nom' }), lat, lng, radius, b.active ? 1 : 0, b.id);
  else await run(env, 'INSERT INTO zones (name, center_lat, center_lng, radius_km, active) VALUES (?,?,?,?,1)', str(b.name, { min: 2, max: 60, name: 'Nom' }), lat, lng, radius);
  await audit(env, ctx, 'admin_zone', b);
  return json({ ok: true });
}

async function adminPromoSave(ctx, env) {
  const b = ctx.body;
  const code = str(b.code, { min: 3, max: 30, name: 'Code' }).toUpperCase().replace(/[^A-Z0-9_-]/g, '');
  await run(env, `INSERT INTO promos (code, percent, max_amount, max_uses, expires_at, active) VALUES (?,?,?,?,?,?)
    ON CONFLICT(code) DO UPDATE SET percent = excluded.percent, max_amount = excluded.max_amount, max_uses = excluded.max_uses, expires_at = excluded.expires_at, active = excluded.active`,
    code, int(b.percent, { min: 1, max: 100, name: 'Pourcentage' }), b.max_amount ? int(b.max_amount, { min: 0 }) : null,
    b.max_uses ? int(b.max_uses, { min: 1 }) : null, b.expires_at ? int(b.expires_at) : null, b.active === false ? 0 : 1);
  await audit(env, ctx, 'admin_promo', { code });
  return json({ ok: true });
}

async function adminComplaints(ctx, env) {
  const st = ctx.url.searchParams.get('status') || 'open';
  return json({ complaints: await all(env, `SELECT c.*, u.name AS user_name, u.phone AS user_phone, u.role AS user_role FROM complaints c
    LEFT JOIN users u ON u.id = c.user_id WHERE c.status = ? ORDER BY (c.kind = 'sos') DESC, c.at DESC LIMIT 200`, st === 'resolved' ? 'resolved' : 'open') });
}
async function adminResolveComplaint(ctx, env) {
  await run(env, "UPDATE complaints SET status = 'resolved', resolution = ?, resolved_at = ? WHERE id = ?", str(ctx.body.resolution, { max: 500 }), now(), ctx.params.id);
  await audit(env, ctx, 'admin_complaint_resolve', { id: ctx.params.id });
  return json({ ok: true });
}

async function adminTransactions(ctx, env) {
  const cid = ctx.url.searchParams.get('courier_id');
  const rows = await all(env, `SELECT t.*, u.name AS courier_name FROM transactions t JOIN users u ON u.id = t.courier_id
    ${cid ? 'WHERE t.courier_id = ?' : ''} ORDER BY t.at DESC LIMIT 300`, ...(cid ? [Number(cid)] : []));
  return json({ transactions: rows });
}

async function adminAddTransaction(ctx, env) {
  const b = ctx.body;
  const kind = ['payout', 'deposit', 'subscription', 'adjust', 'refund'].includes(b.kind) ? b.kind : fail(400, 'invalid', 'Type invalide');
  const courier = await one(env, 'SELECT * FROM couriers WHERE user_id = ?', int(b.courier_id));
  if (!courier) fail(404, 'not_found', 'Livreur introuvable');
  let amount = int(b.amount, { min: -10_000_000, max: 10_000_000, name: 'Montant' });
  // payout : la plateforme paie le livreur (solde diminue) ; deposit / subscription : le livreur verse à la plateforme (dette diminue).
  if (kind === 'payout') amount = -Math.abs(amount);
  if (kind === 'deposit') amount = Math.abs(amount);
  const stmts = [q(env, 'INSERT INTO transactions (courier_id, kind, amount, note, created_by, at) VALUES (?,?,?,?,?,?)', courier.user_id, kind,
    kind === 'subscription' ? 0 : amount, str(b.note, { max: 200 }) || (kind === 'subscription' ? `Abonnement ${Math.abs(amount)} Ar` : null), ctx.user.id, now())];
  if (kind === 'subscription') {
    const months = int(b.months || 1, { min: 1, max: 12, name: 'Mois' });
    const from = Math.max(now(), courier.subscription_until || 0);
    stmts.push(q(env, 'UPDATE couriers SET subscription_until = ? WHERE user_id = ?', from + months * 30 * 864e5, courier.user_id));
  } else {
    stmts.push(q(env, 'UPDATE couriers SET balance = balance + ? WHERE user_id = ?', amount, courier.user_id));
  }
  await env.DB.batch(stmts);
  await audit(env, ctx, 'admin_transaction', { courier: courier.user_id, kind, amount });
  return json({ ok: true }, 201);
}

const PERIODS = { day: '%Y-%m-%d', week: '%Y-S%W', month: '%Y-%m', year: '%Y' };
async function adminReports(ctx, env) {
  const p = ctx.url.searchParams;
  const period = PERIODS[p.get('period')] ? p.get('period') : 'day';
  const from = Number(p.get('from') || now() - 30 * 864e5), to = Number(p.get('to') || now());
  const fmt = PERIODS[period];
  const series = await all(env, `SELECT strftime('${fmt}', created_at / 1000, 'unixepoch', '+3 hours') AS label,
      COUNT(*) AS created, SUM(status = 'delivered') AS delivered, SUM(status = 'cancelled') AS cancelled, SUM(status = 'expired') AS expired,
      COALESCE(SUM(CASE WHEN status = 'delivered' THEN final_price END), 0) AS revenue,
      COALESCE(SUM(CASE WHEN status = 'delivered' THEN commission END), 0) AS commission,
      ROUND(AVG(CASE WHEN status = 'delivered' THEN distance_km END), 2) AS avg_km,
      ROUND(AVG(CASE WHEN status = 'delivered' THEN final_price END)) AS avg_price
    FROM deliveries WHERE created_at BETWEEN ? AND ? GROUP BY label ORDER BY label`, from, to);
  const topCouriers = await all(env, `SELECT u.name, COUNT(*) AS n, SUM(d.final_price) AS revenue, ROUND(AVG(d.rating), 1) AS rating
    FROM deliveries d JOIN users u ON u.id = d.courier_id WHERE d.status = 'delivered' AND d.created_at BETWEEN ? AND ? GROUP BY u.id ORDER BY n DESC LIMIT 10`, from, to);
  const payments = await all(env, `SELECT payment_method, COUNT(*) AS n, SUM(final_price) AS amount FROM deliveries WHERE status = 'delivered' AND created_at BETWEEN ? AND ? GROUP BY payment_method`, from, to);
  const types = await all(env, 'SELECT type, COUNT(*) AS n FROM deliveries WHERE created_at BETWEEN ? AND ? GROUP BY type', from, to);
  return json({ period, from, to, series, topCouriers, payments, types });
}

async function adminExport(ctx, env) {
  const p = ctx.url.searchParams;
  const kind = p.get('type') || 'deliveries';
  const from = Number(p.get('from') || 0), to = Number(p.get('to') || now());
  let body, name;
  if (kind === 'transactions') {
    const rows = await all(env, 'SELECT t.*, u.name AS courier_name, u.phone FROM transactions t JOIN users u ON u.id = t.courier_id WHERE t.at BETWEEN ? AND ? ORDER BY t.at', from, to);
    body = csv(rows, [{ label: 'Date', get: (r) => fmtDate(r.at) }, { label: 'Livreur', key: 'courier_name' }, { label: 'Téléphone', key: 'phone' },
      { label: 'Type', key: 'kind' }, { label: 'Montant (Ar)', key: 'amount' }, { label: 'Livraison', key: 'delivery_id' }, { label: 'Note', key: 'note' }]);
    name = 'transactions';
  } else if (kind === 'users') {
    const rows = await all(env, 'SELECT u.*, c.cin, c.balance FROM users u LEFT JOIN couriers c ON c.user_id = u.id ORDER BY u.id');
    body = csv(rows, [{ label: 'ID', key: 'id' }, { label: 'Nom', key: 'name' }, { label: 'Téléphone', key: 'phone' }, { label: 'Rôle', key: 'role' },
      { label: 'Statut', key: 'status' }, { label: 'Entreprise', key: 'company' }, { label: 'CIN', key: 'cin' }, { label: 'Solde', key: 'balance' }, { label: 'Inscrit le', get: (r) => fmtDate(r.created_at) }]);
    name = 'utilisateurs';
  } else {
    const rows = await all(env, `SELECT d.*, cl.name AS client_name, cu.name AS courier_name FROM deliveries d JOIN users cl ON cl.id = d.client_id
      LEFT JOIN users cu ON cu.id = d.courier_id WHERE d.created_at BETWEEN ? AND ? ORDER BY d.created_at`, from, to);
    body = csv(rows, [{ label: 'N°', key: 'id' }, { label: 'Date', get: (r) => fmtDate(r.created_at) }, { label: 'Client', key: 'client_name' },
      { label: 'Livreur', key: 'courier_name' }, { label: 'Type', key: 'type' }, { label: 'Départ', key: 'pickup_addr' }, { label: 'Arrivée', key: 'drop_addr' },
      { label: 'Distance (km)', key: 'distance_km' }, { label: 'Prix proposé', key: 'proposed_price' }, { label: 'Prix final', key: 'final_price' },
      { label: 'Remise', key: 'discount' }, { label: 'Commission', key: 'commission' }, { label: 'Paiement', key: 'payment_method' },
      { label: 'Statut paiement', key: 'payment_status' }, { label: 'Statut', key: 'status' }, { label: 'Livrée le', get: (r) => fmtDate(r.delivered_at) },
      { label: 'Note', key: 'rating' }, { label: 'Signalement', key: 'flagged' }]);
    name = 'livraisons';
  }
  await audit(env, ctx, 'admin_export', { kind });
  return new Response(body, { headers: { 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="alefa-${name}-${new Date().toISOString().slice(0, 10)}.csv"`, 'Cache-Control': 'no-store' } });
}

async function adminTrack(ctx, env) {
  const cid = int(ctx.url.searchParams.get('courier_id'));
  const from = Number(ctx.url.searchParams.get('from') || now() - 864e5), to = Number(ctx.url.searchParams.get('to') || now());
  return json({ positions: await all(env, 'SELECT lat, lng, at, delivery_id FROM positions WHERE courier_id = ? AND at BETWEEN ? AND ? ORDER BY at LIMIT 5000', cid, from, to) });
}

async function adminAxes(ctx, env) {
  const axes = await all(env, 'SELECT a.*, (SELECT COUNT(DISTINCT courier_id) FROM courier_axes ca WHERE ca.axe_id = a.id) AS couriers FROM axes a ORDER BY a.name');
  return json({ axes, slot_minutes: Number((await settings(env)).axe_slot_minutes || 60) });
}
async function adminAxeSave(ctx, env) {
  const b = ctx.body;
  const [lat, lng] = coord(b.center_lat, b.center_lng);
  const radius = Number(b.radius_km);
  if (!(radius >= 0.2 && radius <= 50)) fail(400, 'invalid', 'Rayon invalide (0,2 – 50 km)');
  const name = str(b.name, { min: 2, max: 60, name: 'Nom de l\'axe' });
  const color = /^#[0-9a-f]{6}$/i.test(b.color || '') ? b.color : '#1a6fa3';
  const fee = b.fee === '' || b.fee == null ? null : int(b.fee, { min: 0, max: 1_000_000, name: 'Frais de l\'axe' });
  if (b.id) await run(env, 'UPDATE axes SET name = ?, center_lat = ?, center_lng = ?, radius_km = ?, color = ?, active = ?, fee = ? WHERE id = ?', name, lat, lng, radius, color, b.active === false ? 0 : 1, fee, int(b.id));
  else await run(env, 'INSERT INTO axes (name, center_lat, center_lng, radius_km, color, fee) VALUES (?,?,?,?,?,?)', name, lat, lng, radius, color, fee);
  await audit(env, ctx, 'admin_axe', { name });
  return json({ ok: true });
}
async function adminAxeDelete(ctx, env) {
  await run(env, 'DELETE FROM axes WHERE id = ?', ctx.params.id);
  await audit(env, ctx, 'admin_axe_delete', { id: ctx.params.id });
  return json({ ok: true });
}
// Planning simple : matin et après-midi (créneaux des Paramètres), un axe par case.
const hhmmMin = (v, d) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(v || '')); return m ? Number(m[1]) * 60 + Number(m[2]) : d; };
function dayWindows(st) {
  return { am: [hhmmMin(st.am_start, 480), hhmmMin(st.am_end, 720)], pm: [hhmmMin(st.pm_start, 780), hhmmMin(st.pm_end, 1020)] };
}
async function adminAxesBoard(ctx, env) {
  const st = await settings(env);
  const [axes, couriers, slots] = await Promise.all([
    all(env, 'SELECT id, name, color, active, center_lat, center_lng, radius_km FROM axes ORDER BY name'),
    all(env, `SELECT u.id, u.name, u.status, c.vehicle, c.available FROM users u JOIN couriers c ON c.user_id = u.id WHERE u.role = 'courier' AND u.status IN ('active', 'pending') ORDER BY u.name`),
    all(env, 'SELECT courier_id, axe_id, start_min, end_min, days FROM courier_axes ORDER BY start_min'),
  ]);
  const w = dayWindows(st);
  const by = {};
  for (const x of slots) (by[x.courier_id] ||= []).push(x);
  return json({
    axes, windows: w,
    couriers: couriers.map((c) => {
      const mine = by[c.id] || [], at = (k) => mine.find((x) => x.start_min === w[k][0] && x.end_min === w[k][1]);
      const am = at('am'), pm = at('pm');
      return { ...c, am: am?.axe_id || null, pm: pm?.axe_id || null, days: (am || pm)?.days || '123456',
        other: mine.filter((x) => x !== am && x !== pm).length };
    }),
  });
}
async function adminCourierAxesQuick(ctx, env) {
  const cid = ctx.params.id, b = ctx.body;
  if (!(await one(env, 'SELECT user_id FROM couriers WHERE user_id = ?', cid))) fail(404, 'not_found', 'Livreur introuvable');
  const st = await settings(env), w = dayWindows(st);
  const days = String(b.days ?? '123456').replace(/[^1-7]/g, '');
  if (!days) fail(400, 'invalid', 'Choisissez au moins un jour');
  const cLat = Number(st.centre_lat), cLng = Number(st.centre_lng), centre = st.centre_lat && st.centre_lng && Number.isFinite(cLat) && Number.isFinite(cLng);
  const stmts = [q(env, 'DELETE FROM courier_axes WHERE courier_id = ? AND ((start_min = ? AND end_min = ?) OR (start_min = ? AND end_min = ?))', cid, w.am[0], w.am[1], w.pm[0], w.pm[1])];
  for (const k of ['am', 'pm']) {
    if (b[k] == null || b[k] === '') continue;
    const a = await one(env, 'SELECT id, name, center_lat, center_lng FROM axes WHERE id = ?', int(b[k], { name: 'Axe' }));
    if (!a) fail(404, 'not_found', 'Axe introuvable');
    // Trajet par défaut : du centre Colis.mg vers le cœur de l'axe (les colis proches de ce chemin lui sont confiés)
    const route = centre ? JSON.stringify([[cLat, cLng], [a.center_lat, a.center_lng]]) : null;
    const km = centre ? Math.round(haversineKm(cLat, cLng, a.center_lat, a.center_lng) * 1.3 * 100) / 100 : null;
    stmts.push(q(env, `INSERT INTO courier_axes (courier_id, axe_id, start_min, end_min, days, from_addr, from_lat, from_lng, to_addr, to_lat, to_lng, route, km)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, cid, a.id, w[k][0], w[k][1], days,
      centre ? 'Centre Colis.mg' : null, centre ? cLat : null, centre ? cLng : null, centre ? a.name : null, centre ? a.center_lat : null, centre ? a.center_lng : null, route, km));
  }
  await env.DB.batch(stmts);
  await notify(env, [cid], 'axe', 'Planning mis à jour', 'Vos axes de travail ont été modifiés par l\'administration.');
  await audit(env, ctx, 'admin_courier_axes_quick', { courier: cid, am: b.am || null, pm: b.pm || null, days });
  return json({ ok: true });
}
async function adminCourierAxesGet(ctx, env) {
  const slots = await all(env, `${SLOT_SQL} WHERE ca.courier_id = ? ORDER BY ca.start_min`, ctx.params.id);
  return json({ slots, state: axeState(slots) });
}
function slotPlace(v, label) {
  if (!v || (v.lat == null && !v.address)) return null;
  const lat = Number(v.lat), lng = Number(v.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) fail(400, 'invalid', `${label} : choisissez le lieu dans la liste (position GPS manquante)`);
  return { addr: str(v.address || '', { max: 200 }) || `${lat.toFixed(4)}, ${lng.toFixed(4)}`, lat, lng };
}
async function adminCourierAxesPut(ctx, env) {
  const cid = ctx.params.id;
  if (!(await one(env, 'SELECT user_id FROM couriers WHERE user_id = ?', cid))) fail(404, 'not_found', 'Livreur introuvable');
  const slots = Array.isArray(ctx.body.slots) ? ctx.body.slots.slice(0, 96) : [];
  const stmts = [q(env, 'DELETE FROM courier_axes WHERE courier_id = ?', cid)];
  for (const x of slots) {
    const start = int(x.start_min, { min: 0, max: 1439, name: 'Heure de début' }), end = int(x.end_min, { min: 1, max: 1440, name: 'Heure de fin' });
    if (end <= start) fail(400, 'invalid', 'L\'heure de fin doit être après l\'heure de début');
    const days = String(x.days || '1234567').replace(/[^1-7]/g, '') || '1234567';
    const p = slotPlace(x.from, 'Départ'), d = slotPlace(x.to, 'Arrivée');
    if (!!p !== !!d) fail(400, 'invalid', 'Indiquez le lieu de départ ET le lieu d\'arrivée du créneau');
    let route = null, km = null;
    if (p) {
      route = Array.isArray(x.route) ? simplify(x.route) : [];
      if (route.length < 2) route = [[p.lat, p.lng], [d.lat, d.lng]];
      km = Number.isFinite(+x.km) && +x.km > 0 ? Math.round(+x.km * 100) / 100 : Math.round(haversineKm(p.lat, p.lng, d.lat, d.lng) * 1.3 * 100) / 100;
    }
    stmts.push(q(env, `INSERT INTO courier_axes (courier_id, axe_id, start_min, end_min, days, from_addr, from_lat, from_lng, to_addr, to_lat, to_lng, route, km)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, cid, int(x.axe_id), start, end, days,
      p?.addr ?? null, p?.lat ?? null, p?.lng ?? null, d?.addr ?? null, d?.lat ?? null, d?.lng ?? null, route ? JSON.stringify(route) : null, km));
  }
  await env.DB.batch(stmts);
  await notify(env, [cid], 'axe', 'Planning mis à jour', 'Vos axes de travail ont été modifiés par l\'administration.');
  await audit(env, ctx, 'admin_courier_axes', { courier: cid, slots: slots.length });
  return json({ ok: true });
}
async function adminSetVehicle(ctx, env) {
  const v = ctx.body.vehicle;
  if (!VEHICLES.includes(v)) fail(400, 'invalid', 'Véhicule : velo ou moto');
  const c = await one(env, 'SELECT user_id FROM couriers WHERE user_id = ?', ctx.params.id);
  if (!c) fail(404, 'not_found', 'Livreur introuvable');
  await run(env, 'UPDATE couriers SET vehicle = ? WHERE user_id = ?', v, c.user_id);
  await audit(env, ctx, 'admin_courier_vehicle', { id: c.user_id, vehicle: v });
  return json({ ok: true, vehicle: v });
}
async function adminResetPassword(ctx, env) {
  const target = await one(env, 'SELECT id FROM users WHERE id = ?', ctx.params.id);
  if (!target) fail(404, 'not_found', 'Utilisateur introuvable');
  const salt = randomHex(16);
  await run(env, 'UPDATE users SET pass_hash = ?, pass_salt = ?, failed_logins = 0, locked_until = NULL WHERE id = ?',
    await hashPassword(str(ctx.body.password, { min: 6, max: 128, name: 'Mot de passe (6 caractères min.)' }), salt, iterations(env)), salt, target.id);
  await run(env, 'DELETE FROM sessions WHERE user_id = ?', target.id);
  await audit(env, ctx, 'admin_password_reset', { id: target.id });
  return json({ ok: true });
}

// L'administration corrige le nom ou le numéro d'un livreur ou d'un client (le numéro sert d'identifiant de connexion).
async function adminEditUser(ctx, env) {
  const u = await one(env, 'SELECT id, name, phone, role FROM users WHERE id = ?', ctx.params.id);
  if (!u) fail(404, 'not_found', 'Utilisateur introuvable');
  const name = ctx.body.name != null ? str(ctx.body.name, { min: 2, max: 80, name: 'Nom' }) : u.name;
  const phone = ctx.body.phone ? normalizePhone(ctx.body.phone) : u.phone;
  if (phone !== u.phone && await one(env, 'SELECT id FROM users WHERE phone = ? AND id != ?', phone, u.id)) fail(409, 'phone_taken', 'Ce numéro est déjà utilisé par un autre compte');
  if (u.role === 'courier' && ctx.body.cin !== undefined) str(ctx.body.cin, { min: 5, max: 30, name: 'Numéro CIN' });
  emailOf(ctx.body.email);
  await run(env, 'UPDATE users SET name = ?, phone = ? WHERE id = ?', name, phone, u.id);
  if (ctx.body.email !== undefined) { await ensureEmailColumn(env); await run(env, 'UPDATE users SET email = ? WHERE id = ?', emailOf(ctx.body.email), u.id); }
  // Livreur : numéro CIN modifiable
  if (u.role === 'courier' && ctx.body.cin !== undefined) await run(env, 'UPDATE couriers SET cin = ? WHERE user_id = ?', str(ctx.body.cin, { min: 5, max: 30, name: 'Numéro CIN' }), u.id);
  if (phone !== u.phone) await run(env, 'DELETE FROM sessions WHERE user_id = ?', u.id); // reconnexion avec le nouveau numéro
  await audit(env, ctx, 'admin_user_edit', { id: u.id, name: name !== u.name ? name : undefined, phone: phone !== u.phone ? { from: u.phone, to: phone } : undefined });
  return json({ ok: true, user: { id: u.id, name, phone } });
}

async function adminAudit(ctx, env) {
  return json({ audit: await all(env, 'SELECT a.*, u.name AS user_name FROM audit a LEFT JOIN users u ON u.id = a.user_id ORDER BY a.id DESC LIMIT 300') });
}

// ---------------------------------------------------------------- Central IA (assistant d'analyse)
// Données envoyées au Central IA par l'interface d'administration (bouton 🤖) : 365 derniers jours, heure de Madagascar,
// sans téléphones ni codes PIN. Réservé à l'administrateur complet (règle « system »).
const CIA_ACTIONS = {
  login: 'Connexion', delivery_create: 'Livraison créée', delivery_cancel: 'Livraison annulée', delivery_pickup: 'Livraison récupérée',
  delivery_done: 'Livraison terminée', offer_accept: 'Offre acceptée', offer_take: 'Offre prise', pin_fail: 'PIN erroné',
  shipment_create: 'Colis créé', shipment_cancel: 'Colis annulé', shipment_reject: 'Colis refusé', shipment_assign: 'Colis attribué',
  shipment_fee: 'Frais du colis modifiés', shipment_approve: 'Colis validé', shipment_plan: 'Tournée planifiée', shipment_import: 'Colis importés',
  admin_payment: 'Paiement modifié', admin_transaction: 'Transaction livreur ajoutée', admin_password_reset: 'Mot de passe réinitialisé', admin_reset: 'Remise à zéro des données', admin_backup: 'Sauvegarde téléchargée',
  admin_user_status: 'Statut de compte modifié', admin_user_create: 'Compte créé', admin_settings: 'Paramètres modifiés',
  admin_promo: 'Code promo modifié', admin_zone: 'Zone modifiée', admin_export: 'Export des données', cash_settle: 'Caisse réglée',
  vendor_pay: 'Paiement vendeur', staff_role: 'Rôle d\'équipe modifié', admin_courier_vehicle: 'Véhicule livreur modifié',
  password_change: 'Mot de passe changé', phone_change: 'Téléphone changé', courier_depart: 'Départ du livreur',
};
const ciaDate = (ms) => (ms ? new Date(Number(ms) + 3 * 3600e3).toISOString() : '');  // Madagascar = UTC+3
const ciaDay = (ms) => ciaDate(ms).slice(0, 10);
const ciaHour = (ms) => ciaDate(ms).slice(11, 16);
const ciaMin = (a, b) => (a && b && b >= a ? Math.round((b - a) / 60e3) : null);

async function adminCentralIA(ctx, env) {
  const since = now() - 365 * 864e5;
  const st = await settings(env);
  const [dl, sh, cu, tx, co, au, ps, cl, vp, cs, ax, eq, sm] = await Promise.all([
    all(env, `SELECT d.*, cl.name AS client_name, cu.name AS courier_name FROM deliveries d JOIN users cl ON cl.id = d.client_id
      LEFT JOIN users cu ON cu.id = d.courier_id WHERE d.created_at >= ? ORDER BY d.id DESC LIMIT 20000`, since),
    all(env, `SELECT s.*, cu.name AS courier_name, pc.name AS pickup_courier_name, dc.name AS delivery_courier_name FROM shipments s
      LEFT JOIN users cu ON cu.id = s.courier_id LEFT JOIN users pc ON pc.id = s.pickup_courier_id LEFT JOIN users dc ON dc.id = s.delivery_courier_id
      WHERE s.created_at >= ? ORDER BY s.id DESC LIMIT 20000`, since),
    all(env, `SELECT u.id, u.name, u.status, u.created_at, c.vehicle, c.available, c.balance, c.rating_sum, c.rating_count, c.last_seen, c.lat, c.lng,
      (SELECT COUNT(*) FROM deliveries d WHERE d.courier_id = u.id AND d.status = 'delivered') AS livrees,
      (SELECT COUNT(*) FROM shipments s WHERE s.courier_id = u.id AND s.status = 'delivered') AS colis_livres
      FROM users u JOIN couriers c ON c.user_id = u.id WHERE u.role = 'courier'`),
    all(env, `SELECT t.*, u.name AS courier_name FROM transactions t JOIN users u ON u.id = t.courier_id WHERE t.at >= ? ORDER BY t.id DESC LIMIT 20000`, since),
    all(env, `SELECT c.kind, c.status, c.at, c.resolved_at, c.delivery_id, u.name AS user_name, u.role AS user_role FROM complaints c
      LEFT JOIN users u ON u.id = c.user_id WHERE c.at >= ? ORDER BY c.id LIMIT 20000`, since),
    all(env, `SELECT a.action, a.detail, a.at, u.name AS user_name FROM audit a LEFT JOIN users u ON u.id = a.user_id
      WHERE a.at >= ? ORDER BY a.id DESC LIMIT 20000`, since),
    // Présence des livreurs : une ligne par minute où le GPS du livreur a envoyé sa position (en service), 3 derniers jours
    all(env, `SELECT u.name, p.at FROM (SELECT courier_id, MIN(at) AS at FROM positions WHERE at >= ? GROUP BY courier_id, at / 60000) p
      JOIN users u ON u.id = p.courier_id ORDER BY p.at LIMIT 60000`, now() - 3 * 864e5),
    all(env, `SELECT u.name, u.status, u.is_business, u.company, u.created_at, COUNT(s.id) AS n, SUM(CASE WHEN s.status = 'delivered' THEN 1 ELSE 0 END) AS livres,
      SUM(CASE WHEN s.status = 'delivered' THEN s.fee ELSE 0 END) AS frais, SUM(COALESCE(s.value, s.declared_value, 0)) AS valeur, MAX(s.created_at) AS dernier
      FROM users u LEFT JOIN shipments s ON s.sender_id = u.id WHERE u.role = 'client' GROUP BY u.id LIMIT 20000`),
    all(env, `SELECT v.amount, v.note, v.at, u.name, d.method FROM vendor_payouts v JOIN users u ON u.id = v.user_id
      LEFT JOIN vendor_payout_details d ON d.payout_id = v.id WHERE v.at >= ? ORDER BY v.id DESC LIMIT 20000`, since).catch(() => []),
    all(env, `SELECT c.amount, c.shipments, c.note, c.at, u.name FROM cash_settlements c JOIN users u ON u.id = c.courier_id WHERE c.at >= ? ORDER BY c.id DESC LIMIT 20000`, since).catch(() => []),
    all(env, `SELECT u.name, a.name AS axe, ca.start_min, ca.end_min, ca.days, ca.from_addr, ca.to_addr, ca.km FROM courier_axes ca JOIN users u ON u.id = ca.courier_id
      LEFT JOIN axes a ON a.id = ca.axe_id ORDER BY u.name, ca.start_min`).catch(() => []),
    all(env, `SELECT name, perms, status FROM users WHERE role = 'admin'`),
    all(env, `SELECT m.at, m.from_centre, u.name, u.role FROM support_messages m JOIN users u ON u.id = m.user_id WHERE m.at >= ? ORDER BY m.id LIMIT 20000`, since).catch(() => []),
  ]);
  const t0 = now();
  const quart = (a) => String(a || '').split(',')[0].trim().slice(0, 60);
  const hhmm = (m) => (m == null ? '' : `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`);
  const JOURS = ['dim', 'lun', 'mar', 'mer', 'jeu', 'ven', 'sam'];
  // Où est chaque livreur : dernière position GPS, adresse connue la plus proche (adresses des colis), mission en cours
  const places = [];
  for (const s of sh) {
    if (s.pickup_lat != null) places.push([s.pickup_lat, s.pickup_lng, quart(s.pickup_addr)]);
    if (s.drop_lat != null) places.push([s.drop_lat, s.drop_lng, quart(s.drop_addr)]);
  }
  const cLat = Number(st.centre_lat), cLng = Number(st.centre_lng), hasCentre = !!st.centre_lat && !!st.centre_lng;
  const near = (lat, lng) => {
    let best = null;
    for (const [a, b, n] of places) { if (!n) continue; const d = haversineKm(lat, lng, a, b); if (!best || d < best.d) best = { d, n }; }
    if (hasCentre) { const d = haversineKm(lat, lng, cLat, cLng); if (d < 0.3 && (!best || d < best.d)) best = { d, n: 'Centre Colis.mg (Ampandrana)' }; }
    return best && best.d <= 2 ? `${best.d < 0.15 ? 'à' : 'près de'} ${best.n} (${Math.round(best.d * 1000)} m)` : '';
  };
  const STEP = { assigned: 'à récupérer', picked_up: 'en route' };
  const missions = (id) => sh.filter((s) => ['assigned', 'picked_up'].includes(s.status) && [s.courier_id, s.pickup_courier_id, s.delivery_courier_id].includes(id));
  const datasets = {
    livraisons: dl.map((d) => ({
      id: d.id, date: ciaDay(d.created_at), heure: ciaHour(d.created_at), client: d.client_name || '', livreur: d.courier_name || '',
      type: d.type, distance_km: d.distance_km, prix_conseille: d.suggested_price, prix_propose: d.proposed_price, prix_final: d.final_price || 0,
      remise: d.discount || 0, commission: d.commission || 0, paiement: d.payment_method, statut_paiement: d.payment_status, statut: d.status,
      attente_livreur_min: ciaMin(d.created_at, d.assigned_at), duree_livraison_min: ciaMin(d.picked_at, d.delivered_at),
      duree_totale_min: ciaMin(d.created_at, d.delivered_at), annule_par: d.cancelled_by || '', motif_annulation: d.cancel_reason || '',
      annule_le: d.cancelled_at ? `${ciaDay(d.cancelled_at)} ${ciaHour(d.cancelled_at)}` : '', note: d.rating || null, signalement: d.flagged || '',
    })),
    colis: sh.map((s) => ({
      ref: s.ref, date: ciaDay(s.created_at), heure: ciaHour(s.created_at), source: s.source, expediteur: s.sender_name || '',
      destinataire: s.recipient_name || '', livreur: s.courier_name || '', statut: s.status, etape: s.stage || '', categorie: s.category || '',
      quantite: s.qty || 1, frais: s.fee || 0, frais_retour: s.return_fee || 0, valeur: s.value || s.declared_value || 0, encaisse: s.collected || 0,
      part_centre: s.centre_share || 0, part_livreur: s.courier_share || 0, express: s.express ? 1 : 0, fragile: s.fragile ? 1 : 0,
      province: s.province ? 1 : 0, ville: s.dest_city || '', distance_km: s.distance_km || null, tentatives: s.attempts || 0,
      distance_remise_m: s.delivered_dist_m ?? null, duree_totale_min: ciaMin(s.created_at, s.done_at), motif: s.outcome_note || '',
      livre_le: s.done_at ? ciaDay(s.done_at) : '',
      type: s.kind || 'colis', quartier_depart: quart(s.pickup_addr), quartier_arrivee: quart(s.drop_addr),
      livreur_recuperation: s.pickup_courier_name || (s.relay ? '' : s.courier_name || ''), livreur_livraison: s.delivery_courier_name || (s.relay ? '' : s.courier_name || ''),
      relais: s.relay ? 1 : 0, cooperative: s.coop_name || '', poids_kg: s.weight_kg || null,
      paiement: s.value_paid ? 'déjà payée (Mobile Money)' : (s.value || s.declared_value) ? 'à encaisser' : 'rien à encaisser',
      caisse_reglee: s.cash_settled_at ? 1 : 0, vendeur_paye: s.vendor_paid_at ? 1 : 0,
      recupere_le: s.picked_at ? `${ciaDay(s.picked_at)} ${ciaHour(s.picked_at)}` : '', au_centre_le: s.centre_in_at ? `${ciaDay(s.centre_in_at)} ${ciaHour(s.centre_in_at)}` : '',
      heure_livraison: s.done_at ? ciaHour(s.done_at) : '',
      creneau_recuperation: s.pickup_from ? `${ciaDay(s.pickup_from)} ${ciaHour(s.pickup_from)}-${ciaHour(s.pickup_to)}` : '',
      creneau_livraison: s.deliver_from ? `${ciaDay(s.deliver_from)} ${ciaHour(s.deliver_from)}-${ciaHour(s.deliver_to)}` : '',
      attente_programmation_min: ciaMin(s.created_at, s.assigned_at || s.accepted_at), duree_recuperation_min: ciaMin(s.created_at, s.picked_at),
      duree_livraison_min: ciaMin(s.picked_at, s.done_at),
      ...(() => { const r = ['delivered', 'cancelled', 'returned', 'refused'].includes(s.status) ? null : lateReason(s, t0, Number(st.late_hours || 24), Number(st.hold_hours ?? 3)); return { en_retard: r ? 1 : 0, retard: r || '' }; })(),
    })),
    clients: cl.map((c) => ({ nom: c.name, boutique: c.is_business ? 1 : 0, entreprise: c.company || '', statut: c.status, inscrit_le: ciaDay(c.created_at),
      nb_colis: c.n || 0, nb_livres: c.livres || 0, total_frais: c.frais || 0, total_valeur: c.valeur || 0, dernier_envoi: c.dernier ? ciaDay(c.dernier) : '' })),
    versements: vp.map((v) => ({ date: ciaDay(v.at), heure: ciaHour(v.at), vendeur: v.name, montant: v.amount, mode: v.method || 'espèces', note: String(v.note || '').slice(0, 200) })),
    remises_caisse: cs.map((c) => ({ date: ciaDay(c.at), heure: ciaHour(c.at), livreur: c.name, montant: c.amount,
      nb_colis: (() => { try { return JSON.parse(c.shipments || '[]').length; } catch { return 0; } })(), note: String(c.note || '').slice(0, 200) })),
    planning: ax.map((a) => ({ livreur: a.name, axe: a.axe || '', jours: String(a.days || '').split(',').filter(Boolean).map((d) => JOURS[Number(d)] || d).join(' ') || 'tous',
      debut: hhmm(a.start_min), fin: hhmm(a.end_min), depart: a.from_addr || '', arrivee: a.to_addr || '', km: a.km || null })),
    equipe: eq.map((e) => ({ nom: e.name, role: e.perms ? (STAFF_ROLES[e.perms]?.label || e.perms) : 'Administrateur', droits: e.perms ? (STAFF_ROLES[e.perms]?.perms || []).join(', ') : 'tout', statut: e.status })),
    service_client: sm.map((m) => ({ date: ciaDay(m.at), heure: ciaHour(m.at), personne: m.name, role: m.role, sens: m.from_centre ? 'centre' : 'client' })),
    tarifs: tarifRows(st),
    livreurs: cu.map((c) => ({
      nom: c.name, statut: c.status, vehicule: c.vehicle, disponible: c.available ? 1 : 0, solde: c.balance || 0,
      note_moyenne: c.rating_count ? Math.round((c.rating_sum / c.rating_count) * 10) / 10 : null, nb_notes: c.rating_count || 0,
      livraisons: c.livrees || 0, colis_livres: c.colis_livres || 0, dernier_vu: c.last_seen ? `${ciaDay(c.last_seen)} ${ciaHour(c.last_seen)}` : '',
      inscrit_le: ciaDay(c.created_at),
      ...(() => {
        const ok = c.lat != null && c.lng != null && c.last_seen, age = ok ? Math.round((t0 - c.last_seen) / 60e3) : null, m = missions(c.id);
        return { en_service: c.available && age != null && age <= 10 ? 1 : 0, position_heure: ok ? `${ciaDay(c.last_seen)} ${ciaHour(c.last_seen)}` : '',
          position_il_y_a_min: age, pres_de: ok ? near(c.lat, c.lng) : '', distance_centre_km: ok && hasCentre ? Math.round(haversineKm(c.lat, c.lng, cLat, cLng) * 10) / 10 : null,
          latitude: ok ? Math.round(c.lat * 1e5) / 1e5 : null, longitude: ok ? Math.round(c.lng * 1e5) / 1e5 : null,
          lien_carte: ok ? `https://www.google.com/maps?q=${c.lat.toFixed(5)},${c.lng.toFixed(5)}` : '',
          colis_en_cours: m.length, mission: m.slice(0, 3).map((s) => `${s.ref} ${STEP[s.status] || s.status} → ${quart(s.drop_addr)}`).join(' ; ') };
      })(),
    })),
    transactions: tx.map((t) => ({ date: ciaDay(t.at), heure: ciaHour(t.at), livreur: t.courier_name, type: t.kind, montant: t.amount, livraison: t.delivery_id || null, note: t.note || '' })),
    reclamations: co.map((c) => ({ date: ciaDay(c.at), heure: ciaHour(c.at), type: c.kind, statut: c.status, personne: c.user_name || '', role: c.user_role || '',
      livraison: c.delivery_id || null, delai_resolution_min: ciaMin(c.at, c.resolved_at) })),
    journal: au.map((a) => ({ date: ciaDay(a.at), heure: ciaHour(a.at), utilisateur: a.user_name || '', action: CIA_ACTIONS[a.action] || a.action,
      details: String(a.detail || '').slice(0, 300) })),
    presence: ps.map((p) => ({ date: ciaDay(p.at), heure: ciaHour(p.at), utilisateur: p.name, nom: p.name, etat: 'actif', appareil: 'gps' })),
  };
  return json({ datasets, connaissances: buildKnowledge(st) });
}

// Grille des tarifs en vigueur, en lignes (analyse « Tarifs » du Central IA).
function tarifRows(st) {
  const n = (k, d) => (st[k] === undefined || st[k] === '' ? d : Number(st[k]));
  const rows = [];
  const r = (rubrique, element, valeur, precision = '') => rows.push({ ordre: rows.length + 1, rubrique, element, valeur, precision });
  if (st.zones_enabled === '1') {
    r('Zone de distance', 'Zone 1', n('zone1_fee', 2000), `jusqu'à ${n('zone1_km', 3)} km`);
    r('Zone de distance', 'Zone 2', n('zone2_fee', 3000), `${n('zone1_km', 3)} à ${n('zone2_km', 7)} km`);
    r('Zone de distance', 'Zone 3', n('zone3_fee', 4000), `${n('zone2_km', 7)} à ${n('zone3_km', 12)} km`);
    r('Zone de distance', 'Périphérie', n('zone4_fee', 5000), `${n('zone3_km', 12)} à ${n('zone4_km', 15)} km`);
    r('Zone de distance', 'Zone éloignée', n('zone5_fee', 8000), `${n('zone4_km', 15)} à ${n('zone5_km', 25)} km`);
    r('Zone de distance', 'Zone très éloignée', n('zone6_fee', 10000), `plus de ${n('zone5_km', 25)} km`);
  } else r('Frais', 'Frais par défaut', n('default_fee', 3000), 'selon l\'axe');
  if (n('periph_km', 8) > 0) r('Périphérie', 'Livraison loin du centre', n('zone4_fee', 5000), `minimum si la livraison est à plus de ${n('periph_km', 8)} km du centre Colis.mg (ou le tarif de la zone éloignée / très éloignée du lieu de livraison)`);
  r('Récupération', 'Récupération éloignée', n('pickup_far1_fee', 1000), `à plus de ${n('pickup_far1_km', 8)} km du centre Colis.mg`);
  r('Récupération', 'Récupération très éloignée', n('pickup_far2_fee', 2000), `à plus de ${n('pickup_far2_km', 12)} km du centre Colis.mg`);
  for (const k of ['s', 'm', 'l']) r('Taille', k.toUpperCase(), n(`cat_${k}_fee`, 0), `jusqu'à ${n(`cat_${k}_kg`, 0)} kg, ${n(`cat_${k}_cm`, 0)} cm${st[`cat_${k}_ex`] ? ` (${st[`cat_${k}_ex`]})` : ''}`);
  r('Option', 'Fragile', n('opt_fragile', 1000)); r('Option', 'Express (dans l\'heure)', n('opt_express', 2000)); r('Option', 'Attente > 10 min', n('opt_wait', 500));
  r('Option', 'Plusieurs colis même adresse', -n('multi_discount', 50), '% de réduction à partir du 2e');
  r('Option', 'Encaissement grosse valeur', n('big_value_pct', 1), `% au-delà de ${n('big_value', 200000)} Ar`);
  r('Récupération', 'Colis L', n('pickup_fee_large', 2000), 'ou dépôt gratuit au centre');
  r('Retour', 'Retour à l\'expéditeur', n('return_fee_percent', 50), '% des frais');
  r('Part du centre', `Frais jusqu'à ${n('share_t1_max', 4000)} Ar`, n('share_t1', 1000));
  r('Part du centre', `Frais jusqu'à ${n('share_t2_max', 8000)} Ar`, n('share_t2', 2000));
  r('Part du centre', 'Frais au-delà', n('share_t3', 3000));
  r('Limite', 'Vélo (kg)', n('bike_max_kg', 15)); r('Limite', 'Moto (kg)', n('moto_max_kg', 30)); r('Limite', 'Valeur sans validation (Ar)', n('max_value', 300000));
  r('Caisse', 'Plafond d\'argent chez un livreur', n('cash_cap', 200000), `${n('cash_cap_hours', 48)} h maximum`);
  return rows;
}

// ---------------------------------------------------------------- tâches planifiées
export async function maintenance(env) {
  const s = await settings(env);
  const keep = Number(s.position_retention_days || 30) * 864e5;
  await env.DB.batch([
    q(env, 'DELETE FROM positions WHERE at < ?', now() - keep),
    q(env, 'DELETE FROM sessions WHERE expires_at < ?', now()),
    q(env, 'DELETE FROM notifications WHERE at < ?', now() - 60 * 864e5),
    q(env, "UPDATE deliveries SET status = 'expired' WHERE status = 'open' AND scheduled_at IS NULL AND created_at < ?", now() - Number(s.request_ttl_min) * 60e3),
    q(env, "UPDATE deliveries SET status = 'expired' WHERE status = 'open' AND scheduled_at IS NOT NULL AND scheduled_at < ?", now() - 3600e3),
    q(env, 'UPDATE couriers SET available = 0 WHERE available = 1 AND last_seen < ?', now() - 30 * 60e3),
  ]);
  await import('./trips.js').then((m) => m.purgeLogs(env)).catch(() => {});
}

// ---------------------------------------------------------------- routeur
const R = [];
const route = (method, path, roles, handler) => {
  const keys = [];
  const re = new RegExp('^' + path.replace(/:(\w+)/g, (_, k) => (keys.push(k), k === 'ref' ? '([A-Za-z0-9_-]{4,40})' : '(\\d+)')) + '$');
  R.push({ method, re, keys, roles, handler });
};
const ANY = ['client', 'courier', 'admin'];

route('GET', '/api/health', null, async (ctx, env) => json({ ok: true, version: env.APP_VERSION || 'dev', time: now() }));
route('GET', '/api/config', null, publicConfig);
route('POST', '/api/auth/register', null, register);
route('POST', '/api/auth/login', null, login);
route('POST', '/api/auth/google', null, googleAuth);
route('POST', '/api/auth/facebook', null, facebookAuth);
route('GET', '/api/admin/couriers/:id/device', ['admin'], adminDeviceGet);
route('POST', '/api/admin/couriers/:id/device', ['admin'], adminDeviceSet);
route('POST', '/api/admin/couriers/:id/lost', ['admin'], adminDeviceLost);
route('POST', '/api/auth/logout', ANY, logout);
route('GET', '/api/me', ANY, me);
route('POST', '/api/terms/accept', ['client'], acceptTerms);
route('PATCH', '/api/me', ANY, updateMe);
route('POST', '/api/quote', ANY, quote);
route('GET', '/api/couriers/nearby', ['client', 'admin'], clientNearby);
route('GET', '/api/deliveries', ANY, myDeliveries);
route('POST', '/api/deliveries', ['client'], createDelivery);
route('GET', '/api/deliveries/:id', ANY, getDelivery);
route('POST', '/api/deliveries/:id/raise', ['client'], raisePrice);
route('POST', '/api/deliveries/:id/accept', ['client'], acceptOffer);
route('POST', '/api/deliveries/:id/cancel', ANY, cancelDelivery);
route('POST', '/api/deliveries/:id/rate', ['client'], rateDelivery);
route('POST', '/api/deliveries/:id/messages', ANY, postMessage);
route('POST', '/api/deliveries/:id/offer', ['courier'], makeOffer);
route('POST', '/api/deliveries/:id/withdraw', ['courier'], withdrawOffer);
route('POST', '/api/deliveries/:id/pickup', ['courier'], pickup);
route('POST', '/api/deliveries/:id/deliver', ['courier'], deliver);
route('GET', '/api/favorites', ANY, listFavorites);
route('POST', '/api/favorites', ANY, addFavorite);
route('DELETE', '/api/favorites/:id', ANY, deleteFavorite);
route('POST', '/api/courier/availability', ['courier'], setAvailability);
registerResetRoutes(route);
registerPushRoutes(route);
route('POST', '/api/courier/location', ['courier'], postLocation);
route('POST', '/api/courier/locations', ['courier'], postLocations);
route('GET', '/api/courier/gps-key', ['courier'], async (ctx, env) => json(await gpsKeyInfo(env, ctx.user.id, false)));
route('POST', '/api/courier/gps-key', ['courier'], async (ctx, env) => json(await gpsKeyInfo(env, ctx.user.id, ctx.body.renew ? 'new' : true)));
route('POST', '/api/admin/couriers/:id/gps-key', ['admin'], adminGpsKey);
route('DELETE', '/api/admin/couriers/:id/gps-key', ['admin'], adminGpsKeyOff);
route('GET', '/api/courier/requests', ['courier'], courierRequests);
route('GET', '/api/courier/wallet', ['courier'], wallet);
route('POST', '/api/complaints', ANY, createComplaint);
route('GET', '/api/notifications', ANY, notifications);
route('POST', '/api/notifications/read', ANY, readNotifications);
route('GET', '/api/admin/stats', ['admin'], adminStats);
route('GET', '/api/admin/live', ['admin'], adminLive);
route('GET', '/api/admin/users', ['admin'], adminUsers);
route('POST', '/api/admin/users', ['admin'], adminCreateUser);
route('DELETE', '/api/admin/couriers/:id', ['admin'], adminDeleteCourier);
route('GET', '/api/admin/staff', ['admin'], adminStaff);
route('PATCH', '/api/admin/staff/:id', ['admin'], adminStaffRole);
route('POST', '/api/admin/users/:id/status', ['admin'], adminSetStatus);
route('GET', '/api/admin/deliveries', ['admin'], adminDeliveries);
route('POST', '/api/admin/deliveries/:id/payment', ['admin'], adminPayment);
route('GET', '/api/admin/settings', ['admin'], adminSettingsGet);
route('PUT', '/api/admin/settings', ['admin'], adminSettingsPut);
route('POST', '/api/admin/zones', ['admin'], adminZoneSave);
route('POST', '/api/admin/promos', ['admin'], adminPromoSave);
route('GET', '/api/admin/complaints', ['admin'], adminComplaints);
route('POST', '/api/admin/complaints/:id/resolve', ['admin'], adminResolveComplaint);
route('GET', '/api/admin/transactions', ['admin'], adminTransactions);
route('POST', '/api/admin/transactions', ['admin'], adminAddTransaction);
route('GET', '/api/admin/reports', ['admin'], adminReports);
route('GET', '/api/admin/export', ['admin'], adminExport);
route('GET', '/api/admin/track', ['admin'], adminTrack);
route('GET', '/api/admin/audit', ['admin'], adminAudit);
route('GET', '/api/admin/centralia', ['admin'], adminCentralIA);
route('GET', '/api/admin/axes', ['admin'], adminAxes);
route('POST', '/api/admin/axes', ['admin'], adminAxeSave);
route('DELETE', '/api/admin/axes/:id', ['admin'], adminAxeDelete);
route('GET', '/api/admin/couriers/:id/axes', ['admin'], adminCourierAxesGet);
route('PUT', '/api/admin/couriers/:id/axes', ['admin'], adminCourierAxesPut);
route('GET', '/api/admin/axes/board', ['admin'], adminAxesBoard);
route('PUT', '/api/admin/couriers/:id/axes/quick', ['admin'], adminCourierAxesQuick);
route('POST', '/api/admin/users/:id/password', ['admin'], adminResetPassword);
route('POST', '/api/admin/users/:id/profile', ['admin'], adminEditUser);
route('POST', '/api/admin/users/:id/vehicle', ['admin'], adminSetVehicle);

registerShipmentRoutes(route);
registerTsenaRoutes(route);
registerTripRoutes(route);
registerSupportRoutes(route);
registerSmsRoutes(route);
registerTalkRoutes(route);

// API publique v1 : appelée par les logiciels de vente (souvent côté serveur, CORS ouvert pour les intégrations web).
const CORS = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-API-Key, Idempotency-Key', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS', 'Access-Control-Max-Age': '86400' };

export async function handleApi(req, env) {
  const isV1 = new URL(req.url).pathname.startsWith('/api/v1/');
  if (isV1 && req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  const res = await handleApiInner(req, env);
  if (!isV1) return res;
  const r = new Response(res.body, res);
  for (const [k, v] of Object.entries(CORS)) r.headers.set(k, v);
  return r;
}

async function handleApiInner(req, env) {
  const url = new URL(req.url);
  const ctx = { url, ip: req.headers.get('cf-connecting-ip') || '', params: {}, body: {} };
  try {
    // GPS permanent : application de suivi du téléphone (clé du livreur, pas de session ni de JSON imposé)
    if (url.pathname === '/api/gps' && ['GET', 'POST'].includes(req.method)) return await gpsTracker(req, env, url);
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method)) {
      // Protection CSRF : les écritures exigent un en-tête JSON (impossible via un formulaire tiers).
      if (!(req.headers.get('content-type') || '').includes('application/json') && req.method !== 'DELETE') fail(415, 'json_required', 'JSON requis');
      // Les envois avec photo (récupération d'un colis) peuvent peser jusqu'à ~1,2 Mo ; le reste est limité à 64 Ko.
      ctx.body = await readJson(req, /\/(pickup|photo)$/.test(url.pathname) ? 1_300_000 : 64 * 1024);
    }
    const r = R.find((x) => x.method === req.method && x.re.test(url.pathname));
    if (!r) fail(404, 'not_found', 'Route inconnue');
    const m = url.pathname.match(r.re);
    r.keys.forEach((k, i) => (ctx.params[k] = k === 'ref' ? m[i + 1] : Number(m[i + 1])));
    if (r.roles === 'merchant') {
      ctx.merchant = await authenticateMerchant(req, env);
      if (!ctx.merchant) fail(401, 'bad_api_key', 'Clé API invalide ou désactivée');
      await rateLimit(env, 'm' + ctx.merchant.id);
      ctx.idempotencyKey = (req.headers.get('idempotency-key') || '').slice(0, 60) || null;
    } else if (r.roles) {
      ctx.user = await authenticate(req, env);
      if (!ctx.user) fail(401, 'unauthenticated', 'Session expirée, reconnectez-vous');
      if (!r.roles.includes(ctx.user.role)) fail(403, 'forbidden', 'Accès refusé');
      if (ctx.user.role === 'admin') checkStaff(ctx.user, req.method, url.pathname);
    }
    return await r.handler(ctx, env);
  } catch (e) {
    if (e instanceof HttpError) return json({ error: e.code, message: e.message }, e.status);
    console.error(e?.stack || e);
    return json({ error: 'server_error', message: 'Erreur serveur, réessayez' }, 500);
  }
}

export default {
  async fetch(req, env, ectx) {
    const url = new URL(req.url);
    if (url.pathname.startsWith('/api/')) {
      const res = await handleApi(req, env);
      const p = takePending(); // notifications push : envoyées après la réponse
      if (p.length) ectx?.waitUntil?.(Promise.allSettled(p));
      return res;
    }
    const res = await env.ASSETS.fetch(req);
    return withSecurityHeaders(res);
  },
  // Chaque minute : synchronisation Tsena ; une fois par heure : maintenance.
  async scheduled(event, env, ctx) {
    ctx.waitUntil(syncTsena(env).catch((e) => console.error('tsena', e))
      .then(() => import('./shipments.js')).then((m) => m.reassignPending(env).then(() => m.alertLate(env)).then(() => m.alertHolds(env))).catch((e) => console.error('reassign', e))
      .then(() => Promise.allSettled(takePending())));
    if (new Date(event.scheduledTime || Date.now()).getUTCMinutes() === 17) ctx.waitUntil(maintenance(env));
  },
};
