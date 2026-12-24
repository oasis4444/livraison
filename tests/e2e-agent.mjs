// Test de bout en bout : commandes centralisées chez l'agent (envoi en 5 étapes, achat à récupérer, poste de l'agent, confirmation prix + horaires).
// Leaflet, les tuiles et le géocodage sont remplacés par des bouchons (environnement sans Internet).
// Usage : node tests/e2e.mjs   (nécessite playwright et un serveur lancé par ce script)
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';

// Onglets de l'espace livreur : menu latéral (ordinateur) ou barre du bas (téléphone) ; sinon via « Plus ».
async function ctab(p, k) {
  const sel = `[data-act=tab][data-t=${k}] >> visible=true`;
  if (await p.locator(sel).count()) return p.click(sel);
  await p.click('[data-act=menu] >> visible=true'); await p.click(`.sp-sheet [data-k=${k}]`);
}
const require = createRequire(import.meta.url);
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

const PORT = 8799, BASE = `http://localhost:${PORT}`, DB = '/tmp/alefa-e2e-agent.db';
rmSync(DB, { force: true }); mkdirSync('tests/screens', { recursive: true });
const server = spawn('node', ['--no-warnings', 'tools/dev-server.mjs'], { env: { ...process.env, PORT, DB_FILE: DB }, stdio: 'inherit' });
await new Promise((r) => setTimeout(r, 1200));
const sql = execFileSync('node', ['tools/create-admin.mjs', '0340000000', 'Admin Alefa', 'admin12345']).toString();
const { DatabaseSync } = await import('node:sqlite');
new DatabaseSync(DB).exec(sql + "\nUPDATE settings SET value = '0' WHERE key IN ('direct_km', 'zones_enabled');\nUPDATE settings SET value = '1' WHERE key = 'agent_mode';\nUPDATE settings SET value = 'axe' WHERE key = 'price_mode';\nUPDATE settings SET value = 'Ampandrana, en face Ambassade de Libye' || char(10) || 'Itaosy Andranonahoatra, Shop Liantsoa' WHERE key = 'landmarks';"); // répartition par l'admin (réglage par défaut), tarif normal

const LEAFLET_STUB = `
(() => {
  const mkLayer = (extra = {}) => { const o = { addTo(m) { m?._layers?.add(o); return o; }, remove() { return o; }, on() { return o; }, off() { return o; }, bindTooltip() { return o; }, ...extra }; return o; };
  const b = (pts) => ({ pad() { return this; }, pts });
  window.L = {
    map(el, o) { const m = { _c: o.center, _layers: new Set(), setView(c) { m._c = Array.isArray(c) ? c : [c.lat, c.lng]; return m; }, getCenter() { return { lat: m._c[0], lng: m._c[1] }; },
      fitBounds() { return m; }, invalidateSize() {}, remove() {}, on() { return m; }, off() { return m; }, hasLayer() { return true; }, removeLayer() { return m; }, attributionControl: { setPrefix() {} } }; el.dataset.stubmap = '1'; window.__maps = (window.__maps || []).concat(m); return m; },
    tileLayer() { return mkLayer(); }, divIcon(o) { return o; },
    marker(ll, o) { let p = ll; const mk = mkLayer({ setLatLng(x) { p = x; return mk; }, getLatLng() { return { lat: p[0] ?? p.lat, lng: p[1] ?? p.lng }; }, setIcon() { return mk; }, icon: o.icon }); return mk; },
    polyline(c) { return mkLayer({ getBounds: () => b(c), setLatLngs() {} }); }, layerGroup(a) { return mkLayer(); }, latLngBounds: b,
    circle() { return mkLayer({ setLatLng() {}, setRadius() {}, setStyle() {} }); }, featureGroup() { return { getBounds: () => b([]) }; },
  };
})();`;


const browser = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream'] }); // micro simulé pour les appels
const errors = [];
const watch = (p, name) => { p.on('pageerror', (e) => errors.push(`${name}: ${e.message}`)); p.on('console', (m) => m.type() === 'error' && !/Failed to load resource|ERR_FAILED/.test(m.text()) && errors.push(`${name} console: ${m.text()}`)); };

// Nouvel envoi en 5 étapes : lieu (GPS) → précision carte → destinataire (point placé sur la carte) → colis → agent.
async function sendNew(p, o = {}) {
  await p.waitForSelector('.wz-body [data-a=pickup]');
  if (!o.keepPickup) { await p.click('[data-gps]'); await p.waitForFunction(() => document.querySelector('[data-a=pickup]').value.length > 3); }
  if (o.shot1) await p.screenshot({ path: o.shot1 });
  await p.click('[data-next]'); await p.waitForSelector('[data-plabel]'); await p.waitForTimeout(300);
  if (o.shot2) await p.screenshot({ path: o.shot2 });
  await p.click('[data-next]'); await p.waitForSelector('[data-k=rname]');
  await p.fill('[data-k=rname]', o.rname || 'Koto'); await p.fill('[data-k=rphone]', o.rphone || '034 77 777 77');
  if (o.drop !== false) { await p.fill('[data-a=drop]', o.drop || 'Behoririka'); await p.waitForSelector('[data-s=drop] button'); await p.click('[data-s=drop] button >> nth=0'); await p.waitForTimeout(200); }
  if (o.prov) { await p.click('.wz-toggle:has([data-k=prov])'); await p.fill('[data-k=city]', o.prov.city); await p.fill('[data-k=coop]', o.prov.coop); }
  if (o.shot3) await p.screenshot({ path: o.shot3 });
  await p.click('[data-next]');
  try { await p.waitForSelector('[data-k=desc]', { timeout: 8000 }); } catch { await p.screenshot({ path: 'tests/screens/_debug-step3.png' }); throw new Error('étape 3 : ' + JSON.stringify(await p.evaluate(() => ({ L: !!window.L, panes: document.querySelectorAll('[data-map] .leaflet-pane').length, mk: document.querySelectorAll('[data-map] .leaflet-marker-icon').length, h: document.querySelector('[data-map]').offsetHeight, toasts: [...document.querySelectorAll('[class*=toast]')].map((x) => x.textContent) })))); }
  if (o.check) await o.check(p);
  if (o.kind) await p.click(`[data-kind=${o.kind}]`);
  await p.fill('[data-k=desc]', o.desc || 'Chaussures'); await p.click(`[data-cat=${o.cat || 'S'}]`);
  if (o.pay) { await p.click(`[data-pay=${o.pay}]`); await p.fill('[data-k=value]', String(o.value)); }
  if (o.shot4) await p.screenshot({ path: o.shot4, fullPage: true });
  await p.click('[data-ok]'); await p.waitForSelector('.wz-sent');
  await p.waitForSelector('.wz-pinrow b');
  if (o.shot5) { await p.waitForTimeout(600); await p.screenshot({ path: o.shot5, fullPage: true }); }
  return (await p.textContent('.wz-sent h2')).split('·').pop().trim();
}
const step = async (name, fn) => { process.stdout.write(`• ${name} … `); await fn(); console.log('ok'); };
async function ctx(geo, vw = { width: 400, height: 860 }) {
  const c = await browser.newContext({ viewport: vw, ...(geo ? { geolocation: geo, permissions: ["geolocation"] } : {}), locale: "fr-FR" });
  await c.route('https://unpkg.com/**', (r) => r.request().url().endsWith('.js') ? r.fulfill({ contentType: 'text/javascript', body: LEAFLET_STUB }) : r.fulfill({ contentType: 'text/css', body: '' }));
  await c.route('https://nominatim.openstreetmap.org/**', (r) => r.request().url().includes('/reverse')
    ? r.fulfill({ json: { address: { road: 'Rue Andrianampoinimerina', suburb: 'Analakely' } } })
    : r.fulfill({ json: [/ivandry/i.test(decodeURIComponent(r.request().url())) ? { display_name: 'Ivandry, Antananarivo, Madagascar', lat: '-18.8752', lon: '47.5328' }
      : /analakely/i.test(decodeURIComponent(r.request().url())) ? { display_name: 'Analakely, Antananarivo, Madagascar', lat: '-18.9055', lon: '47.5255' }
      : { display_name: 'Behoririka, Antananarivo, Madagascar', lat: '-18.9020', lon: '47.5170' }] }));
  await c.route('https://routing.openstreetmap.de/**', (r) => r.abort());
  await c.route('https://photon.komoot.io/**', (r) => r.abort());
  await c.route('https://fonts.googleapis.com/**', (r) => r.fulfill({ contentType: 'text/css', body: '' }));
  return c;
}
const api = async (method, path, body, headers = {}) => { const r = await fetch(BASE + path, { method, headers: { 'content-type': 'application/json', ...headers }, body: body ? JSON.stringify(body) : undefined }); return { status: r.status, data: await r.json() }; };


const admin = await (await ctx(null, { width: 1440, height: 900 })).newPage(); watch(admin, 'admin');
const client = await (await ctx({ latitude: -18.9055, longitude: 47.5255 })).newPage(); watch(client, 'client');
const login = async (phone, password) => (await api('POST', '/api/auth/login', { phone, password })).data.token;
try {
  await step('client : inscription puis « Récupérer un achat » en 5 étapes', async () => {
    await client.goto(BASE + '/#inscription');
    await client.fill('[name=name]', 'Rova Rakoto'); await client.fill('[name=phone]', '033 11 122 33'); await client.fill('[name=password]', 'secret12'); await client.check('[data-accept]'); await client.click('[type=submit]');
    await client.click('.sp-tab [data-nav=new]'); await client.waitForSelector('[data-mode=achat]');
    await client.click('[data-mode=achat]');
    await client.fill('[data-k=shop]', 'Boutique Hery'); await client.fill('[data-k=shopPhone]', '032 99 988 77');
    await client.click('[data-shoppaid=topay]'); await client.fill('[data-k=shopAmount]', '45000');
    await client.click('[data-gps]'); await client.waitForFunction(() => document.querySelector('[data-a=pickup]').value.length > 3);
    await client.fill('[data-k=order]', 'T-208');
    await client.screenshot({ path: 'tests/screens/60-achat-1-magasin.png', fullPage: true });
    await client.click('[data-next]'); await client.waitForSelector('[data-plabel]');
    await client.fill('[data-k=pnote]', 'Grande boutique en face de la poste');
    await client.screenshot({ path: 'tests/screens/61-achat-2-precision.png', fullPage: true });
    await client.click('[data-next]'); await client.waitForSelector('.wz-toggle:has([data-k=self])');
    await client.click('.wz-toggle:has([data-k=self])');
    if ((await client.inputValue('[data-k=rname]')) !== 'Rova Rakoto') throw new Error('destinataire = moi');
    await client.fill('[data-a=drop]', 'Itaosy Andranonahoatra'); await client.waitForSelector('[data-s=drop] button'); await client.click('[data-s=drop] button >> nth=-1');
    await client.fill('[data-k=dnote]', 'à côté de Shop Liantsoa, portail vert');
    await client.screenshot({ path: 'tests/screens/62-achat-3-destinataire.png', fullPage: true });
    await client.click('[data-next]'); await client.waitForSelector('[data-k=desc]');
    if (await client.locator('.wz-body >> text=/\\d[\\d ]* Ar/').count()) throw new Error('pas de montant à l\'étape colis');
    await client.fill('[data-k=desc]', 'Chaussures et sac'); await client.click('[data-cat=S]');
    await client.click('.wz-dims summary'); await client.fill('[data-k=dl]', '50'); await client.fill('[data-k=dw]', '40'); await client.fill('[data-k=dh]', '30'); await client.fill('[data-k=kg]', '2');
    await client.waitForSelector('.wz-volinfo >> text=12 kg'); await client.waitForSelector('[data-cat=L].on'); await client.click('[data-when=pm]'); await client.fill('[data-k=whenTxt]', 'après 14 h');
    await client.screenshot({ path: 'tests/screens/63-achat-4-colis.png', fullPage: true });
    await client.click('[data-ok]'); await client.waitForSelector('.wz-wait');
    await client.waitForSelector('.wz-est >> text=À partir de');
    await client.waitForSelector('.wz-msg >> text=Nouvelle demande');
    await client.fill('[data-chatin]', 'Bonjour, je peux payer le magasin par MVola si besoin'); await client.click('.wz-chat-f button');
    await client.waitForSelector('.wz-msg.me >> text=MVola');
    await client.screenshot({ path: 'tests/screens/64-achat-5-agent.png', fullPage: true });
  });
  await step('agent : poste de l\'agent, commande et message à répondre, numéros bien visibles', async () => {
    await admin.goto(BASE + '/#connexion');
    await admin.fill('[name=phone]', '034 00 000 00'); await admin.fill('[name=password]', 'admin12345'); await admin.click('[type=submit]');
    await admin.waitForSelector('[data-v=agent]'); await admin.click('[data-v=agent]');
    await admin.waitForSelector('.ag-card >> text=Achat'); await admin.waitForSelector('.ag-card .ph-num >> text=033 11 122 33');
    await admin.waitForSelector('[data-ag-msg] .ag-row >> text=Rova');
    await admin.waitForTimeout(400);
    await admin.screenshot({ path: 'tests/screens/65-agent-poste.png', fullPage: true });
  });
  await step('agent : discussion avec le client puis confirmation du prix et des horaires', async () => {
    await admin.click('.ag-card [data-ag-chat]'); await admin.waitForSelector('.modal >> text=MVola');
    await admin.fill('.modal [data-cbody]', 'Bonjour Rova, d\'accord. Le livreur paie 45 000 Ar au magasin et vous les rembourse à la livraison.'); await admin.click('.modal [data-csend]');
    await admin.waitForSelector('.modal >> text=rembourse');
    await admin.screenshot({ path: 'tests/screens/66-agent-discussion.png' });
    await admin.click('.modal-back >> nth=-1 >> [data-x]');
    await admin.click('.ag-card [data-ag-open]'); await admin.waitForSelector('.ag-confirm');
    await admin.waitForSelector('.ag-contacts .ph-num');
    await admin.fill('[data-afee]', '5000'); await admin.fill('[data-anote]', 'Le livreur vous appelle 10 min avant.');
    await admin.screenshot({ path: 'tests/screens/67-agent-confirmer.png' });
    await admin.click('[data-aok]'); await admin.waitForSelector('text=Confirmé au client');
  });
  await step('agent : tuile « À récupérer » cliquable, colis sur la carte, modification rapide', async () => {
    while (await admin.locator('.modal-back').count()) { await admin.click('.modal-back >> nth=-1 >> [data-x]'); await admin.waitForTimeout(150); }
    await admin.click('[data-ag-go=pick]'); await admin.waitForSelector('[data-ag-chip] >> text=À récupérer');
    await admin.waitForSelector('[data-ag-pick] .ag-row'); await admin.click('[data-ag-pick] .ag-row');
    await admin.waitForSelector('.ag-drawer [data-qf]');
    await admin.fill('.ag-drawer [name=fee]', '5500'); await admin.fill('.ag-drawer [name=da]', 'Itaosy Andranonahoatra (à côté de Shop Liantsoa, portail vert, 2e maison)');
    await admin.screenshot({ path: 'tests/screens/69-agent-modif-rapide.png' });
    await admin.click('.ag-drawer [type=submit]'); await admin.waitForSelector('text=/Enregistré : .*prix.*adresse de livraison/');
    await admin.click('.ag-drawer [data-ag-x]'); await admin.click('[data-ag-all]');
  });
  await step('client : prix et horaires confirmés dans la discussion', async () => {
    await client.waitForSelector('.wz-ok >> text=/5 [05]00/', { timeout: 15000 });
    await client.waitForSelector('.wz-msg.them >> text=confirmé');
    await client.screenshot({ path: 'tests/screens/68-client-confirme.png', fullPage: true });
  });
} catch (e) { console.log('\n✗ ' + e.message); process.exitCode = 1; }
if (errors.length) { console.log('\nErreurs JS :\n' + errors.join('\n')); process.exitCode = 1; } else console.log('\nAucune erreur JavaScript ✔');
await browser.close(); server.kill();
