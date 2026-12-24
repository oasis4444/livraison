// Trajets des livreurs et affectation « sur le chemin » :
// un colis est confié au livreur dont l'itinéraire passe près du point de récupération PUIS près du point de livraison
// (sens du trajet), dans ses horaires, sans dépasser sa capacité, avec le plus petit détour.
// + lien de suivi public, journal des échanges et limitation de l'API.
import { fail, json, str, int, now, haversineKm, normalizePhone, speedKmh } from './lib.js';
import { one, all, run, settings } from './worker.js';

const MAX_PTS = 200;

// ---------------------------------------------------------------- géométrie
// Distance (m) d'un point à un segment, en projection locale (suffisant à l'échelle d'une ville).
function segDist(p, a, b) {
  const kx = 111320 * Math.cos((p[0] * Math.PI) / 180), ky = 110540;
  const ax = (a[1] - p[1]) * kx, ay = (a[0] - p[0]) * ky, bx = (b[1] - p[1]) * kx, by = (b[0] - p[0]) * ky;
  const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
  const t = L ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L)) : 0;
  return { d: Math.hypot(ax + t * dx, ay + t * dy), t };
}
// Position la plus proche sur l'itinéraire : distance et avancement (indice fractionnaire).
export function nearest(route, p) {
  let best = { d: Infinity, pos: 0 };
  for (let i = 0; i < route.length - 1; i++) {
    const r = segDist(p, route[i], route[i + 1]);
    if (r.d < best.d) best = { d: r.d, pos: i + r.t };
  }
  if (route.length === 1) best = { d: haversineKm(p[0], p[1], route[0][0], route[0][1]) * 1000, pos: 0 };
  return best;
}
export function simplify(coords) {
  const pts = coords.filter((c) => Array.isArray(c) && Number.isFinite(+c[0]) && Number.isFinite(+c[1])).map((c) => [+(+c[0]).toFixed(5), +(+c[1]).toFixed(5)]);
  if (pts.length <= MAX_PTS) return pts;
  const step = (pts.length - 1) / (MAX_PTS - 1);
  return Array.from({ length: MAX_PTS }, (_, i) => pts[Math.round(i * step)]);
}

// ---------------------------------------------------------------- compatibilité colis ↔ trajet
// Renvoie le meilleur trajet compatible (ou null). `exclude` : livreurs ayant déjà refusé.
export async function matchTrip(env, s, { exclude = [] } = {}) {
  if (s.drop_lat == null) return null;
  const st = await settings(env);
  const corridor = Number(st.trip_corridor_m || 700);
  const trips = await all(env, `SELECT t.*, u.name AS courier_name, c.lat AS clat, c.lng AS clng, c.last_seen AS cseen,
      (SELECT COUNT(*) FROM shipments x WHERE x.trip_id = t.id AND x.status IN ('assigned','picked_up')) AS load
    FROM courier_trips t JOIN users u ON u.id = t.courier_id LEFT JOIN couriers c ON c.user_id = t.courier_id
    WHERE t.status = 'planned' AND t.end_at > ? AND u.status = 'active'`, now());
  let best = null;
  for (const t of trips) {
    if (exclude.includes(t.courier_id) || t.load >= t.capacity) continue;
    const route = JSON.parse(t.route);
    const D = nearest(route, [s.drop_lat, s.drop_lng]);
    if (D.d > corridor) continue;
    let P = { d: 0, pos: 0 };
    if (s.pickup_lat != null) {
      P = nearest(route, [s.pickup_lat, s.pickup_lng]);
      if (P.d > corridor || P.pos > D.pos + 0.05) continue; // hors couloir ou à contresens
    }
    // Trajet déjà commencé : la récupération doit encore être devant le livreur.
    if (t.depart_at <= now() && t.clat != null && now() - (t.cseen || 0) < 15 * 60e3) {
      const C = nearest(route, [t.clat, t.clng]);
      if ((s.pickup_lat != null ? P.pos : D.pos) < C.pos - 0.05) continue;
    }
    const wait = Math.max(0, (t.depart_at - now()) / 60e3);
    const score = 2 * (P.d + D.d) + wait * 20; // détour aller-retour (m) + préférence pour le plus proche dans le temps
    if (!best || score < best.score) best = { score, trip: t, detour_m: Math.round(2 * (P.d + D.d)) };
  }
  if (!best) return null;
  const t = best.trip;
  return { courier_id: t.courier_id, trip_id: t.id, departure_at: t.depart_at, axe: `${t.from_addr.split(',')[0]} → ${t.to_addr.split(',')[0]}`,
    courier: t.courier_name.split(' ')[0], detour_m: best.detour_m };
}

// ---------------------------------------------------------------- trajets (livreur)
const publicTrip = (t) => ({ id: t.id, courier_id: t.courier_id, courier: t.courier_name ? t.courier_name.split(' ')[0] : undefined, depart_at: t.depart_at, end_at: t.end_at,
  from: { address: t.from_addr, lat: t.from_lat, lng: t.from_lng }, to: { address: t.to_addr, lat: t.to_lat, lng: t.to_lng },
  route: JSON.parse(t.route), km: t.km, capacity: t.capacity, load: t.load ?? undefined, status: t.status });

export async function upcomingTrips(env, { courierId = null } = {}) {
  const rows = await all(env, `SELECT t.*, u.name AS courier_name,
      (SELECT COUNT(*) FROM shipments x WHERE x.trip_id = t.id AND x.status IN ('assigned','picked_up')) AS load
    FROM courier_trips t JOIN users u ON u.id = t.courier_id
    WHERE t.status = 'planned' AND t.end_at > ? ${courierId ? 'AND t.courier_id = ?' : ''} ORDER BY t.depart_at LIMIT 100`, ...(courierId ? [now(), courierId] : [now()]));
  return rows.map(publicTrip);
}

function point(o, name) {
  const lat = Number(o?.lat), lng = Number(o?.lng);
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) fail(400, 'invalid', `Position de ${name} manquante`);
  return [lat, lng];
}

// Trajets saisis par le centre (admin) pour un livreur.
async function adminCreateTrip(ctx, env) {
  const c = await one(env, "SELECT id FROM users WHERE id = ? AND role = 'courier'", ctx.params.id);
  if (!c) fail(404, 'not_found', 'Livreur introuvable');
  return createTrip(ctx, env, c.id);
}
async function adminCourierTrips(ctx, env) { return json({ trips: await upcomingTrips(env, { courierId: Number(ctx.params.id) }) }); }

async function createTrip(ctx, env, cid) {
  const b = ctx.body;
  const from = point(b.from, 'départ'), to = point(b.to, 'destination');
  const depart = int(b.depart_at, { min: now() - 3600e3, max: now() + 8 * 864e5, name: 'Heure de départ' });
  let route = simplify(Array.isArray(b.route) && b.route.length >= 2 ? b.route : [from, to]);
  if (route.length < 2) route = [from, to];
  let km = 0; for (let i = 1; i < route.length; i++) km += haversineKm(route[i - 1][0], route[i - 1][1], route[i][0], route[i][1]);
  const minutes = b.duration_min ? int(b.duration_min, { min: 5, max: 600 }) : Math.round((km / 12) * 60 * 1.3 + 30); // vélo ~12 km/h + arrêts
  const end = depart + minutes * 60e3;
  // Pas deux trajets qui se chevauchent pour un même livreur.
  const clash = await one(env, "SELECT id FROM courier_trips WHERE courier_id = ? AND status = 'planned' AND depart_at < ? AND end_at > ?", cid, end, depart);
  if (clash) fail(409, 'trip_overlap', 'Ce trajet chevauche un autre de vos trajets');
  const r = await run(env, `INSERT INTO courier_trips (courier_id, depart_at, end_at, from_addr, from_lat, from_lng, to_addr, to_lat, to_lng, route, km, capacity, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`, cid, depart, end, str(b.from.address, { min: 2, max: 160, name: 'Adresse de départ' }), from[0], from[1],
    str(b.to.address, { min: 2, max: 160, name: 'Destination' }), to[0], to[1], JSON.stringify(route), Math.round(km * 10) / 10,
    int(b.capacity ?? 10, { min: 1, max: 60, name: 'Capacité' }), now());
  // Les colis en attente qui tombent sur ce trajet lui sont proposés tout de suite.
  const { reassignPending } = await import('./shipments.js');
  const assigned = await reassignPending(env);
  return json({ trip: publicTrip(await one(env, 'SELECT * FROM courier_trips WHERE id = ?', r.meta.last_row_id)), assigned }, 201);
}

async function myTrips(ctx, env) { return json({ trips: await upcomingTrips(env, { courierId: ctx.user.id }) }); }

async function cancelTrip(ctx, env) {
  const t = await one(env, 'SELECT * FROM courier_trips WHERE id = ?', ctx.params.id);
  if (!t || (ctx.user.role === 'courier' && t.courier_id !== ctx.user.id)) fail(404, 'not_found', 'Trajet introuvable');
  const busy = await one(env, "SELECT COUNT(*) AS n FROM shipments WHERE trip_id = ? AND status = 'picked_up'", t.id);
  if (busy.n) fail(409, 'trip_busy', 'Des colis récupérés sont encore sur ce trajet');
  await run(env, "UPDATE courier_trips SET status = 'cancelled' WHERE id = ?", t.id);
  const { releaseTrip } = await import('./shipments.js');
  const moved = await releaseTrip(env, t.id, ctx.user);
  return json({ ok: true, moved });
}

// ---------------------------------------------------------------- suivi public (lien envoyé au destinataire / logiciel de vente)
async function trackPublic(ctx, env) {
  const { stepOf, STEP_LABELS, whereNow, teamOf, CREW_SQL } = await import('./shipments.js');
  const s = await one(env, `SELECT s.*, u.name AS courier_name, u.phone AS courier_phone, json_object('clat', c.lat, 'clng', c.lng, 'cseen', c.last_seen, 'vehicle', c.vehicle) AS cpos, ${CREW_SQL} AS crew
    FROM shipments s LEFT JOIN users u ON u.id = s.courier_id LEFT JOIN couriers c ON c.user_id = s.courier_id WHERE s.track_token = ?`, ctx.params.ref);
  if (!s) fail(404, 'not_found', 'Lien de suivi invalide');
  Object.assign(s, JSON.parse(s.cpos || '{}')); delete s.cpos; // position du livreur groupée (limite D1 : 100 colonnes)
  const step = stepOf(s);
  // La position du livreur n'est visible que pendant la livraison (en route vers le destinataire), jamais avant ni après.
  const delivering = s.status === 'picked_up' && (!s.relay || (s.leg === 'delivery' && !!s.centre_out_at));
  const live = delivering && s.clat != null && now() - (s.cseen || 0) < 10 * 60e3;
  // Livreur sans réseau : on garde sa DERNIÈRE position connue (avec l'heure), au lieu de la cacher et de repartir du point
  // de retrait. Seulement si elle date de la livraison en cours (pas d'une position d'avant la mission), 12 h au plus.
  const startedAt = (s.relay ? s.centre_out_at : s.picked_at) || 0;
  const lastKnown = delivering && s.clat != null && s.cseen && s.cseen >= startedAt - 5 * 60e3 && now() - s.cseen < 12 * 3600e3;
  let eta = null;
  if (live && s.drop_lat != null && (!s.relay || s.centre_out_at)) { // pas d'heure d'arrivée tant que le colis va au centre
    const km = (s.status === 'assigned' && s.pickup_lat != null ? haversineKm(s.clat, s.clng, s.pickup_lat, s.pickup_lng) + haversineKm(s.pickup_lat, s.pickup_lng, s.drop_lat, s.drop_lng)
      : haversineKm(s.clat, s.clng, s.drop_lat, s.drop_lng)) * 1.3;
    eta = now() + Math.round((km / speedKmh(await settings(env), s.vehicle)) * 60 + (s.status === 'assigned' ? 5 : 0)) * 60e3;
  }
  // Le livreur n'est montré qu'après sa confirmation ; son téléphone et le code quand il est en route vers le destinataire.
  const confirmed = !!s.accepted_at || !!s.stage || ['picked_up', 'delivered', 'refused'].includes(s.status);
  const onDelivery = s.status === 'picked_up' && (!s.relay || (s.leg === 'delivery' && !!s.centre_out_at));
  const ev = await all(env, "SELECT status, MIN(at) AS at FROM shipment_events WHERE shipment_id = ? AND status IN ('en_route','centre_out','nearby') GROUP BY status", s.id);
  const evAt = (k) => ev.find((e) => e.status === k)?.at ?? null;
  const timeline = [
    { k: 'received', label: 'Commande reçue', at: s.created_at },
    { k: 'picked', label: 'Récupéré chez l\'expéditeur', at: s.picked_at ?? null },
    ...(s.relay ? [{ k: 'centre', label: 'Au centre', at: s.centre_in_at ?? null }] : []),
    { k: 'delivery', label: 'En livraison', at: (s.relay ? s.centre_out_at : evAt('en_route') ?? evAt('nearby') ?? (s.picked_at && !s.relay ? s.picked_at : null)) ?? null },
    { k: 'delivered', label: s.status === 'refused' ? 'Refusé — retour à l\'expéditeur' : 'Livré', at: ['delivered', 'refused'].includes(s.status) ? s.done_at : null },
  ];
  const st = await settings(env);
  const { nextWindows } = await import('./rules.js');
  const canResched = !['delivered', 'refused', 'cancelled'].includes(s.status) && !s.courier_confirmed_at && !s.express;
  const opts = canResched ? nextWindows(st, Math.max(now(), s.pickup_to || 0), 6) : [];
  return json({ ref: s.ref, external_ref: s.external_ref, step, step_label: STEP_LABELS[step], recipient: s.recipient_name.split(' ')[0], drop: s.drop_lat != null ? [s.drop_lat, s.drop_lng] : null,
    pickup: s.pickup_lat != null ? [s.pickup_lat, s.pickup_lng] : null, courier: confirmed && s.courier_name ? s.courier_name.split(' ')[0] : null, vehicle: confirmed && s.courier_name ? (s.vehicle || 'velo') : null,
    courier_phone: confirmed && onDelivery ? s.courier_phone : null, pin: onDelivery && !s.courier_confirmed_at ? s.pin : null, on_delivery: onDelivery, timeline,
    reschedule: opts.map((w) => ({ from: w.from, to: w.to, part: w.part })), category: s.category, fragile: !!s.fragile, express: !!s.express,
    position: live || lastKnown ? [s.clat, s.clng] : null, position_at: live || lastKnown ? s.cseen : null, position_live: !!live, eta, departure_at: s.departure_at, done_at: s.done_at,
    can_confirm: s.status === 'picked_up' && (!s.relay || (s.leg === 'delivery' && !!s.centre_out_at)) && !s.recipient_confirmed_at, confirmed: !!s.recipient_confirmed_at,
    relay: !!s.relay, contents: s.description || null, size: s.dim_l ? `${s.dim_l}×${s.dim_w}×${s.dim_h} cm` : null,
    // Où est le colis, et qui l'a récupéré / qui le livre (prénoms seulement, après confirmation du livreur)
    where: whereNow(s), team: (() => {
      const tm = teamOf(s), first = (p) => (p ? { name: (p.name || '').split(' ')[0], vehicle: p.vehicle, at: p.at } : null);
      return confirmed ? { pickup: first(tm.pickup), delivery: first(tm.delivery), same: tm.same, relay: tm.relay } : { pickup: null, delivery: null, same: false, relay: tm.relay, hidden: true };
    })(),
    // à payer au livreur : marchandise (sauf si déjà payée par Mobile Money) + frais ; rien pour un envoi en province
    amount_to_pay: s.province ? 0 : s.value_paid ? s.wait_fee || 0 : (s.value ?? s.declared_value) + s.fee, value_paid: !!s.value_paid,
    value: s.province || s.value_paid ? 0 : s.value ?? s.declared_value, fee: s.province || s.value_paid ? s.wait_fee || 0 : s.fee,
    windows: s.deliver_from ? { pickup: [s.pickup_from, s.pickup_to], delivery: [s.deliver_from, s.deliver_to] } : null,
    province: s.province ? { city: s.dest_city, coop: s.coop_name, plate: s.status === 'delivered' || s.courier_confirmed_at ? s.coop_plate : null,
      driver_phone: s.courier_confirmed_at ? s.coop_driver_phone : null, fee: s.courier_confirmed_at ? s.coop_fee : null, fee_status: s.courier_confirmed_at ? s.coop_fee_status : null } : null });
}

// « Je ne suis pas disponible / changer l'heure » : le destinataire choisit un autre créneau de livraison.
async function trackReschedule(ctx, env) {
  const s = await one(env, 'SELECT * FROM shipments WHERE track_token = ?', ctx.params.ref);
  if (!s) fail(404, 'not_found', 'Lien de suivi invalide');
  if (['delivered', 'refused', 'cancelled'].includes(s.status) || s.courier_confirmed_at) fail(409, 'too_late', 'Le colis est déjà remis');
  await rateLimit(env, 'resched' + s.id);
  const st = await settings(env);
  const { nextWindows } = await import('./rules.js');
  const w = nextWindows(st, Math.max(now(), s.pickup_to || 0), 6).find((x) => x.from === Number(ctx.body.deliver_at));
  if (!w) fail(400, 'invalid', 'Créneau indisponible');
  await run(env, 'UPDATE shipments SET deliver_from = ?, deliver_to = ? WHERE id = ?', w.from, w.to, s.id);
  const hm = (t) => new Date(t + 3 * 3600e3).toISOString().slice(11, 16), day = new Date(w.from + 3 * 3600e3).toISOString().slice(5, 10).split('-').reverse().join('/');
  const note = `Le destinataire n'est pas disponible : nouvelle livraison le ${day} ${hm(w.from)}–${hm(w.to)}`;
  await run(env, 'INSERT INTO shipment_events (shipment_id, status, note, at) VALUES (?,?,?,?)', s.id, 'rescheduled', note, now());
  const admins = await all(env, "SELECT id FROM users WHERE role = 'admin' AND status = 'active'");
  const { notify } = await import('./worker.js');
  await notify(env, [...admins.map((a) => a.id), s.courier_id, s.sender_id].filter(Boolean), 'shipment', `🕘 ${s.ref} : nouvelle heure de livraison`, note);
  return json({ ok: true, delivery: [w.from, w.to] });
}

// « Suivre mon colis » : numéro du colis (ALxxxx) ou de la commande du logiciel de vente (L-00004, C-A0001)
// + numéro de téléphone du destinataire ou de l'expéditeur → page de suivi. Limité pour éviter les essais en série.
async function trackFind(ctx, env) {
  const ip = ctx.ip || 'x';
  await rateLimit(env, 'find' + ip);
  const p = ctx.url.searchParams;
  const ref = str(p.get('ref'), { min: 3, max: 60, name: 'Numéro du colis' }).trim().toUpperCase();
  let phone; try { phone = normalizePhone(p.get('phone')); } catch { fail(400, 'invalid', 'Numéro de téléphone invalide'); }
  const s = await one(env, `SELECT track_token FROM shipments WHERE (UPPER(ref) = ? OR UPPER(external_ref) = ?) AND (recipient_phone = ? OR sender_phone = ?) ORDER BY id DESC LIMIT 1`, ref, ref, phone, phone);
  if (!s) fail(404, 'not_found', 'Aucun colis avec ce numéro et ce téléphone');
  return json({ token: s.track_token });
}

// Bouton « J'ai reçu mon colis » du lien de suivi (sans compte) : seulement quand le livreur a le colis.
async function trackConfirm(ctx, env) {
  await rateLimit(env, 't' + ctx.params.ref);
  const s = await one(env, 'SELECT * FROM shipments WHERE track_token = ?', ctx.params.ref);
  if (!s) fail(404, 'not_found', 'Lien de suivi invalide');
  if (s.status === 'delivered') return json({ ok: true, delivered: true });
  if (s.status !== 'picked_up') fail(409, 'bad_status', 'Le livreur n\'a pas encore votre colis');
  const { recipientReceived } = await import('./shipments.js');
  const delivered = s.recipient_confirmed_at ? false : await recipientReceived(env, s, 'link', null, 'Le destinataire a appuyé sur « J\'ai reçu » (lien de suivi) · code transmis au livreur');
  return json({ ok: true, delivered });
}

// ---------------------------------------------------------------- journal des échanges + limitation
export async function logSync(env, partner, direction, ref, ok, message = null) {
  try { await run(env, 'INSERT INTO sync_log (partner, direction, ref, ok, message, at) VALUES (?,?,?,?,?,?)', partner, direction, ref ? String(ref).slice(0, 60) : null, ok ? 1 : 0, message ? String(message).slice(0, 300) : null, now()); }
  catch (e) { console.warn('sync_log', e?.message); }
}
export async function rateLimit(env, key) {
  const st = await settings(env);
  const max = Number(st.api_rate_per_min || 120), bucket = `${key}:${Math.floor(now() / 60e3)}`;
  await run(env, 'INSERT INTO rate_hits (bucket, n) VALUES (?, 1) ON CONFLICT(bucket) DO UPDATE SET n = n + 1', bucket);
  const r = await one(env, 'SELECT n FROM rate_hits WHERE bucket = ?', bucket);
  if (r.n > max) fail(429, 'rate_limited', `Trop de requêtes (${max}/minute). Réessayez dans un instant.`);
}
export async function purgeLogs(env) {
  const cur = Math.floor(now() / 60e3);
  await run(env, "DELETE FROM rate_hits WHERE CAST(substr(bucket, instr(bucket, ':') + 1) AS INTEGER) < ?", cur - 2); // compteurs d'une minute
  await run(env, 'DELETE FROM sync_log WHERE at < ?', now() - 30 * 864e5);
}

async function syncLog(ctx, env) {
  const p = ctx.url.searchParams;
  const rows = await all(env, `SELECT * FROM sync_log ${p.get('errors') === '1' ? 'WHERE ok = 0' : ''} ORDER BY id DESC LIMIT 200`);
  return json({ log: rows });
}
async function adminTrips(ctx, env) { return json({ trips: await upcomingTrips(env) }); }

export function registerTripRoutes(route) {
  route('GET', '/api/courier/trips', ['courier'], myTrips);
  // Le centre (admin) saisit les trajets ; le livreur les consulte.
  route('GET', '/api/admin/couriers/:id/trips', ['admin'], adminCourierTrips);
  route('POST', '/api/admin/couriers/:id/trips', ['admin'], adminCreateTrip);
  route('POST', '/api/courier/trips/:id/cancel', ['admin'], cancelTrip);
  route('GET', '/api/admin/trips', ['admin'], adminTrips);
  route('GET', '/api/admin/sync-log', ['admin'], syncLog);
  route('GET', '/api/track-find', null, trackFind);
  route('GET', '/api/track/:ref', null, trackPublic);
  route('POST', '/api/track/:ref/confirm', null, trackConfirm);
  route('POST', '/api/track/:ref/reschedule', null, trackReschedule);
}
