// Nouvel envoi (espace client) en 5 étapes :
//   1. lieu de récupération (texte, ex. « Anosy ») — ou magasin pour un achat à récupérer ;
//   2. précision sur la carte (repère déplaçable) et validation du lieu ;
//   3. destinataire : lieu (texte + carte) et contacts ;
//   4. le colis (sans montant à payer) et l'horaire souhaité ;
//   5. discussion avec l'agent, qui confirme le prix et les horaires.
// La demande est créée à la fin de l'étape 4 (POST /api/shipments) ; le prix affiché ensuite est estimatif.
import { state, api, esc, ar, toast, toastErr, geocode, reverse, describePlace, getPosition, makeMap, upsertMarker, icons, phoneFmt, time } from './core.js';

const L2 = (fr, mg) => (state.lang === 'mg' ? mg : fr);
const TANA = [-18.9100, 47.5250];
const KINDS = [['colis', 'Colis', 'Colis', 'Vêtements, objets, cartons', 'Akanjo, entana, baoritra', '📦'], ['document', 'Document', 'Taratasy', 'Enveloppe, dossier, papiers', 'Valopy, antontan-taratasy', '📄']];
const WHEN = [['soon', 'Au plus tôt', 'Haingana indrindra', '🕘'], ['am', 'Ce matin', 'Anio maraina', '🌤️'], ['pm', 'Cet après-midi', 'Anio tolakandro', '🌇'], ['tomorrow', 'Demain', 'Rahampitso', '📅'], ['express', 'Express (dans l\'heure)', 'Express (ao anatin\'ny ora iray)', '⚡']];
const dt = (ms) => new Date(ms).toLocaleString('fr-FR', { weekday: 'short', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });

export async function sendWizard(root, { prefill = null, onDone, onCancel } = {}) {
  const P = prefill || {};
  const me = state.user || {};
  const f = {
    step: 1, mode: P.mode === 'achat' ? 'achat' : 'envoi',
    pickup: null, pnote: '', drop: null, dnote: '',
    shop: '', shopPhone: '', order: '', shopPaid: 'paid', shopAmount: '',
    rname: P.nom || '', rphone: P.tel || '', self: false,
    kind: P.type || 'colis', desc: P.desc || P.description || '', cat: (P.categorie || P.category || '').toUpperCase() || '',
    fragile: false, qty: 1, dl: '', dw: '', dh: '', kg: '', near: [], value: P.valeur ? String(P.valeur).replace(/\D/g, '') : '', pay: P.valeur ? 'cash' : 'none', ref: P.ref || '',
    prov: false, city: '', coop: '', centreDrop: false, when: 'soon', whenTxt: '', created: null,
  };
  const cond = await api('GET', '/api/conditions').catch(() => null);
  const STEPS = [L2('Lieu', 'Toerana'), L2('Précision', 'Marina'), L2('Destinataire', 'Mpandray'), L2('Colis', 'Colis'), L2('Agent', 'Agent')];
  let map = null, mk = {}, poll = null;

  const shell = () => {
    clearInterval(poll);
    const mapStep = f.step === 2;
    root.innerHTML = `<div class="sp-page">
      <div class="sp-head"><h1>${f.mode === 'achat' ? L2('Récupérer un achat', 'Haka entana novidina') : L2('Nouvel envoi', 'Fandefasana vaovao')}</h1><p>${L2(`Étape ${f.step} sur 5 — ${STEPS[f.step - 1]}`, `Dingana ${f.step} amin'ny 5 — ${STEPS[f.step - 1]}`)}</p></div>
      <div class="wz-prog wz-prog5">${STEPS.map((s, i) => `<div class="${i < f.step ? 'on' : ''}"><i></i><span>${s}</span></div>`).join('')}</div>
      ${P.ref ? `<div class="sp-note">${L2('Commande reçue du logiciel de vente', 'Baiko avy amin\'ny logiciel de vente')} : <b>${esc(P.ref)}</b></div>` : ''}
      <datalist id="wz-lm">${(cond?.landmarks || []).map((x) => `<option value="${esc(x)}">`).join('')}</datalist>
      <div class="wz-grid ${mapStep ? 'with-map' : ''}"><div class="sp-card wz-body" data-body></div>${mapStep ? `<div class="sp-card wz-map"><div data-map></div><div class="wz-maphint">${L2('Déplacez le repère vert jusqu\'au point exact, en bord de route. Vous pouvez aussi toucher la carte.', 'Afindrao ny marika maitso any amin\'ny toerana marina, amoron-dalana. Azonao tsindriana koa ny sarintany.')}</div></div>` : ''}</div></div>`;
    const body = root.querySelector('[data-body]');
    body.innerHTML = [step1, step2, step3, step4, step5][f.step - 1]();
    wire(body);
    if (mapStep) initMap();
    if (f.step === 5) startChat();
    window.scrollTo?.(0, 0);
  };

  // ---------------------------------------------------------------- étape 1 : lieu de récupération (ou magasin)
  const addrInput = (k, ph) => `<div class="wz-addr"><i class="dot ${k === 'pickup' ? 'g' : 'o'}"></i><input data-a="${k}" value="${esc(f[k]?.label || (k === 'drop' ? P.adresse || '' : P.depart || ''))}" placeholder="${ph}" autocomplete="off">
    ${k === 'pickup' ? `<button type="button" data-gps title="${L2('Ma position', 'Ny toerako')}">◎</button>` : ''}<div class="wz-sug hidden" data-s="${k}"></div></div>`;
  const step1 = () => `
    <div class="wz-f"><span>${L2('Que voulez-vous faire ?', 'Inona no tianao hatao?')}</span><div class="wz-choice c2">
      <button type="button" data-mode="envoi" class="${f.mode === 'envoi' ? 'on' : ''}"><span class="wz-em">📦</span><b>${L2('Envoyer un colis', 'Handefa colis')}</b><small>${L2('Nous le récupérons et le livrons', 'Alainay ary aterinay')}</small></button>
      <button type="button" data-mode="achat" class="${f.mode === 'achat' ? 'on' : ''}"><span class="wz-em">🛍️</span><b>${L2('Récupérer un achat', 'Haka entana novidina')}</b><small>${L2('Vous avez acheté mais ne pouvez pas aller le chercher : nous le récupérons au magasin et vous le livrons', 'Nividy ianao nefa tsy afaka maka : alainay any amin\'ny fivarotana ary aterinay aminao')}</small></button></div></div>
    ${f.mode === 'achat' ? `
      <div class="wz-row"><label class="wz-f"><span>${L2('Nom du magasin ou du vendeur', 'Anaran\'ny fivarotana na mpivarotra')}</span><input data-k="shop" value="${esc(f.shop)}" placeholder="Jumbo Score, boutique Hery…"></label>
        <label class="wz-f"><span>${L2('Téléphone du magasin (facultatif)', 'Findain\'ny fivarotana (tsy voatery)')}</span><input data-k="shopPhone" type="tel" inputmode="tel" value="${esc(f.shopPhone)}" placeholder="034 12 345 67"></label></div>
      <label class="wz-f"><span>${L2('Où se trouve le magasin ?', 'Aiza ny fivarotana?')}</span>${addrInput('pickup', L2('Ex : Analakely, Tsenabe…', 'Ohatra : Analakely, Tsenabe…'))}</label>
      <label class="wz-f"><span>${L2('N° de commande ou de ticket (facultatif)', 'Laharan\'ny baiko na tapakila (tsy voatery)')}</span><input data-k="order" value="${esc(f.order)}" placeholder="CMD-1042"></label>
      <div class="wz-f"><span>${L2('L\'achat est-il déjà payé ?', 'Efa voaloa ve ny entana?')}</span><div class="wz-choice c2">
        <button type="button" data-shoppaid="paid" class="${f.shopPaid === 'paid' ? 'on' : ''}"><span class="wz-em">✅</span><b>${L2('Déjà payé', 'Efa voaloa')}</b><small>${L2('Le livreur récupère seulement', 'Maka fotsiny ny livreur')}</small></button>
        <button type="button" data-shoppaid="topay" class="${f.shopPaid === 'topay' ? 'on' : ''}"><span class="wz-em">💵</span><b>${L2('À payer au magasin', 'Aloa any amin\'ny fivarotana')}</b><small>${L2('L\'agent voit avec vous comment payer', 'Hiresaka aminao ny agent momba ny fandoavana')}</small></button></div></div>
      ${f.shopPaid === 'topay' ? `<label class="wz-f"><span>${L2('Montant à payer au magasin (Ar)', 'Vola aloa any amin\'ny fivarotana (Ar)')}</span><input data-k="shopAmount" inputmode="numeric" value="${esc(f.shopAmount)}" placeholder="45000"></label>` : ''}`
    : `<label class="wz-f"><span>${L2('Où récupérer le colis ?', 'Aiza no haka ny colis?')}</span>${addrInput('pickup', L2('Ex : Ampandrana, en face Ambassade de Libye', 'Ohatra : Ampandrana, manoloana ny Ambassade de Libye'))}</label>
      <label class="wz-f"><span>${L2('Repère connu (grande société, magasin, ambassade, église…)', 'Marika fantatra (orinasa lehibe, fivarotana, ambassade, fiangonana…)')}</span><input data-k="pnote" list="wz-lm" value="${esc(f.pnote)}" placeholder="${L2('Ex : en face Ambassade de Libye ; à côté de Shop Liantsoa', 'Ohatra : manoloana ny Ambassade de Libye ; akaikin\'ny Shop Liantsoa')}"></label>`}
    <p class="wz-note">${L2('Tapez le quartier ou une grande société proche (ex. <b>Ampandrana Ambassade de Libye</b>, <b>Itaosy Andranonahoatra Shop Liantsoa</b>), puis choisissez dans la liste. À l\'étape suivante, vous ajustez le point exact sur la carte.', 'Soraty ny fokontany na orinasa lehibe akaiky (ohatra <b>Ampandrana Ambassade de Libye</b>, <b>Itaosy Andranonahoatra Shop Liantsoa</b>), dia safidio ao amin\'ny lisitra. Amin\'ny dingana manaraka dia amboarinao eo amin\'ny sarintany ny toerana marina.')}</p>
    ${nav(false)}`;

  // ---------------------------------------------------------------- étape 2 : précision sur la carte
  const step2 = () => `
    <div class="wz-f"><span>${f.mode === 'achat' ? L2('Lieu du magasin', 'Toeran\'ny fivarotana') : L2('Lieu de récupération', 'Toerana hakana')}</span>
      <div class="wz-placed"><i class="dot g"></i><div><b data-plabel>${esc(f.pickup?.label || '')}</b><small data-pgps>${f.pickup?.lat != null ? L2('Point placé sur la carte', 'Voapetraka eo amin\'ny sarintany') : L2('Touchez la carte pour placer le point', 'Tsindrio ny sarintany hametrahana ny toerana')}</small></div></div></div>
    <label class="wz-f"><span>${L2('Adresse décrite automatiquement selon la carte (modifiable)', 'Adiresy voasoratra ho azy araka ny sarintany (azo ovaina)')}</span><input data-k="plabelEdit" value="${esc(f.pickup?.label || '')}"></label>
    <div class="wz-f" data-nearbox>${nearHtml()}</div>
    <label class="wz-f"><span>${L2('Repère pour le livreur (grande société, portail, couleur…)', 'Marika ho an\'ny livreur (orinasa lehibe, vavahady, loko…)')}</span><input data-k="pnote" list="wz-lm" value="${esc(f.pnote)}" placeholder="${L2('Ex : en face Ambassade de Libye, portail bleu', 'Ohatra : manoloana ny Ambassade de Libye, vavahady manga')}"></label>
    <p class="wz-note">${L2('Récupération <b>en bord de route</b> ou dans un bâtiment de premier plan : le livreur n\'entre pas dans les ruelles.', 'Fakana <b>amoron-dalana</b> na trano voalohany manatrika ny lalana : tsy miditra lalan-kely ny livreur.')}</p>
    <div class="wz-nav"><button type="button" class="sp-btn line" data-back>${L2('Retour', 'Hiverina')}</button><button type="button" class="sp-btn dark grow" data-next>✅ ${L2('Valider ce lieu', 'Hamafiso ity toerana ity')}</button></div>`;

  // ---------------------------------------------------------------- étape 3 : destinataire
  const step3 = () => `
    ${f.mode === 'achat' ? `<label class="wz-toggle"><input type="checkbox" data-k="self" ${f.self ? 'checked' : ''}><span><b>🙋 ${L2('C\'est moi qui reçois', 'Izaho no mandray')}</b><small>${esc(me.name || '')} · ${esc(phoneFmt(me.phone) || '')}</small></span><i></i></label>` : ''}
    <div class="wz-row"><label class="wz-f"><span>${L2('Nom du destinataire', 'Anaran\'ny mpandray')}</span><input data-k="rname" value="${esc(f.rname)}" placeholder="Rasoa"></label>
      <label class="wz-f"><span>${L2('Téléphone du destinataire', 'Findain\'ny mpandray')}</span><input data-k="rphone" type="tel" inputmode="tel" value="${esc(f.rphone)}" placeholder="034 12 345 67"></label></div>
    <label class="wz-f"><span>${f.prov ? L2('Gare de la coopérative (à Tana)', 'Fijanonan\'ny koperativa (eto Tana)') : L2('Où livrer ?', 'Aiza no hanaterana?')}</span>${addrInput('drop', L2('Ex : Ivandry, Ambohidratrimo…', 'Ohatra : Ivandry, Ambohidratrimo…'))}</label>
    <label class="wz-f"><span>${L2('Repère clair à la livraison', 'Marika mazava amin\'ny fanaterana')} <b style="color:#c2410c">*</b></span><input data-k="dnote" list="wz-lm" value="${esc(f.dnote)}" placeholder="${L2('Ex : Itaosy Andranonahoatra, à côté de Shop Liantsoa', 'Ohatra : Itaosy Andranonahoatra, akaikin\'ny Shop Liantsoa')}"></label>
    <p class="wz-note">${L2('Pas besoin de carte pour le destinataire : un repère clair suffit (grande société, magasin, église, école…). L\'agent et le livreur trouvent le lieu sur Google Maps et appellent le destinataire si besoin.', 'Tsy mila sarintany ho an\'ny mpandray : ampy ny marika mazava (orinasa, fivarotana, fiangonana, sekoly…). Ny agent sy ny livreur no mitady azy amin\'ny Google Maps ary miantso ny mpandray raha ilaina.')}</p>
    <label class="wz-toggle"><input type="checkbox" data-k="prov" ${f.prov ? 'checked' : ''}><span><b>🚌 ${L2('Envoi en province', 'Alefa any amin\'ny faritany')}</b><small>${L2('Remis à une coopérative (taxi-brousse) à Tana', 'Atolotra amin\'ny koperativa eto Tana')}</small></span><i></i></label>
    ${f.prov ? `<div class="wz-row"><label class="wz-f"><span>${L2('Ville de destination', 'Tanàna hanaterana')}</span><input data-k="city" value="${esc(f.city)}" placeholder="Fianarantsoa"></label>
      <label class="wz-f"><span>${L2('Coopérative', 'Koperativa')}</span><input data-k="coop" value="${esc(f.coop)}" placeholder="Kofmad, Sonatra…"></label></div>` : ''}
    ${nav(true)}`;

  // ---------------------------------------------------------------- étape 4 : le colis (sans montant) et l'horaire souhaité
  const step4 = () => {
    const cats = (cond?.categories || []).filter((k) => k.k !== 'XL');
    return `
    ${f.mode === 'achat' ? '' : `<div class="wz-f"><span>${L2('Type d\'envoi', 'Karazana entana')}</span><div class="wz-choice c2">${KINDS.map(([k, fr, mg, dfr, dmg, em]) => `<button type="button" data-kind="${k}" class="${f.kind === k ? 'on' : ''}"><span class="wz-em">${em}</span><b>${L2(fr, mg)}</b><small>${L2(dfr, dmg)}</small></button>`).join('')}</div></div>`}
    <label class="wz-f"><span>${f.mode === 'achat' ? L2('Qu\'avez-vous acheté ?', 'Inona no novidinao?') : L2('Que contient le colis ?', 'Inona no ao anatiny?')}</span><input data-k="desc" value="${esc(f.desc)}" placeholder="${L2('Ex : 2 robes, chaussures', 'Ohatra : akanjo 2, kiraro')}" maxlength="250"></label>
    <div class="wz-f"><span>${L2('Taille', 'Habe')} <a href="#" data-cond>${L2('Voir les conditions', 'Jereo ny fepetra')}</a></span>
      <div class="wz-choice c3">${cats.map((k) => `<button type="button" data-cat="${k.k}" class="${f.cat === k.k ? 'on' : ''}"><b class="big">${k.k}</b><small>${k.kg ? `≤ ${k.kg} kg · ≤ ${String(k.m3 ?? '').replace('.', ',')} m³` : ''}</small><small class="ex">${esc((k.ex || '').replace(/\s*—.*$/, ''))}</small></button>`).join('')}</div></div>
    <details class="wz-dims" ${f.dl || f.kg ? 'open' : ''}><summary>📏 ${L2('Je connais les mesures et le poids (plus précis)', 'Fantatro ny refy sy ny lanja (marina kokoa)')}</summary>
      <div class="wz-row4"><label class="wz-f"><span>${L2('Longueur', 'Halava')} (cm)</span><input data-k="dl" inputmode="decimal" value="${esc(f.dl)}" placeholder="40"></label>
        <label class="wz-f"><span>${L2('Largeur', 'Sakany')} (cm)</span><input data-k="dw" inputmode="decimal" value="${esc(f.dw)}" placeholder="30"></label>
        <label class="wz-f"><span>${L2('Hauteur', 'Hahavony')} (cm)</span><input data-k="dh" inputmode="decimal" value="${esc(f.dh)}" placeholder="20"></label>
        <label class="wz-f"><span>${L2('Poids', 'Lanja')} (kg)</span><input data-k="kg" inputmode="decimal" value="${esc(f.kg)}" placeholder="2"></label></div>
      <div class="wz-volinfo" data-vol>${volHtml()}</div></details>
    <div class="wz-row"><label class="wz-toggle"><input type="checkbox" data-k="fragile" ${f.fragile ? 'checked' : ''}><span><b>🥚 ${L2('Fragile', 'Mora vaky')}</b><small>${L2('Verre, écran, gâteau', 'Fitaratra, écran, mofomamy')}</small></span><i></i></label>
      <label class="wz-f"><span>${L2('Nombre de colis', 'Isan\'ny colis')}</span><input data-k="qty" type="number" min="1" max="50" value="${f.qty}"></label></div>
    ${f.cat === 'L' && f.mode !== 'achat' ? `<label class="wz-toggle"><input type="checkbox" data-k="centreDrop" ${f.centreDrop ? 'checked' : ''}><span><b>🏢 ${L2('Je dépose le colis au centre', 'Apetrako ao amin\'ny centre ny colis')}</b><small>${esc(cond?.centre_addr || 'Ampandrana')} · ${L2('pas de récupération chez vous', 'tsy alaina any aminao')}</small></span><i></i></label>` : ''}
    ${f.mode === 'achat' ? '' : `<div class="wz-f"><span>${L2('Argent à encaisser auprès du destinataire', 'Vola raisina amin\'ny mpandray')}</span><div class="wz-choice c3">
      <button type="button" data-pay="none" class="${f.pay === 'none' ? 'on' : ''}"><span class="wz-em">🎁</span><b>${L2('Rien à encaisser', 'Tsy misy raisina')}</b><small>${L2('Cadeau, document, déjà payé', 'Fanomezana, taratasy, efa voaloa')}</small></button>
      <button type="button" data-pay="cash" class="${f.pay === 'cash' ? 'on' : ''}"><span class="wz-em">💵</span><b>${L2('Encaisser la marchandise', 'Raiso ny vidin\'ny entana')}</b><small>${L2('Le livreur encaisse et Colis.mg vous reverse', 'Raisin\'ny livreur ary averina aminao')}</small></button>
      <button type="button" data-pay="mm" class="${f.pay === 'mm' ? 'on' : ''}"><span class="wz-em">📱</span><b>${L2('Déjà payée', 'Efa voaloa')}</b><small>${L2('Le client vous a payé par Mobile Money ; frais payés à la récupération', 'Efa nandoa tamin\'ny Mobile Money ; saran-dalana aloa rehefa haka')}</small></button></div></div>
    ${f.pay !== 'none' ? `<label class="wz-f"><span>${f.pay === 'mm' ? L2('Valeur de la marchandise (Ar)', 'Vidin\'ny entana (Ar)') : L2('Valeur à encaisser (Ar)', 'Vola raisina (Ar)')}</span><input data-k="value" inputmode="numeric" value="${esc(f.value)}" placeholder="25000"></label>` : ''}`}
    <div class="wz-f"><span>${L2('Quand souhaitez-vous la livraison ?', 'Rahoviana no tianao hanaterana?')}</span><div class="wz-chips">${WHEN.map(([k, fr, mg, em]) => `<button type="button" data-when="${k}" class="${f.when === k ? 'on' : ''}">${em} ${L2(fr, mg)}</button>`).join('')}</div></div>
    <label class="wz-f"><span>${L2('Précision sur l\'horaire (facultatif)', 'Fanamarihana momba ny ora (tsy voatery)')}</span><input data-k="whenTxt" value="${esc(f.whenTxt)}" placeholder="${L2('Ex : après 14 h, avant la fermeture à 17 h', 'Ohatra : aorian\'ny 14 ora, alohan\'ny 17 ora')}"></label>
    <div class="wz-agent-info">💬 ${L2('Pas de montant à payer maintenant : <b>un agent vous contacte</b> pour confirmer le prix et l\'horaire avec vous.', 'Tsy misy vola aloa izao : <b>hifandray aminao ny agent</b> hanamafy ny vidiny sy ny ora.')}</div>
    <p class="wz-note">${L2('Interdit : argent liquide, armes, produits dangereux ou illégaux, animaux vivants. En envoyant, vous acceptez les', 'Tsy azo alefa : vola, fitaovam-piadiana, entana mampidi-doza, biby velona. Amin\'ny fandefasana dia manaiky ny')} <a href="#" data-cond>${L2('conditions', 'fepetra')}</a>.</p>
    <div class="wz-nav"><button type="button" class="sp-btn line" data-back>${L2('Retour', 'Hiverina')}</button><button type="button" class="sp-btn sun grow" data-ok>💬 ${L2('Envoyer la demande à l\'agent', 'Alefaso amin\'ny agent ny fangatahana')}</button></div>`;
  };

  // ---------------------------------------------------------------- étape 5 : discussion avec l'agent
  const step5 = () => {
    const s = f.created, ph = cond?.support_phone || '';
    const wa = ph ? `https://wa.me/${ph.replace(/\D/g, '').replace(/^0/, '261')}?text=${encodeURIComponent(`Bonjour, ma demande ${s.ref}`)}` : '';
    return `<div class="wz-sent">
        <div class="wz-check">✓</div>
        <div><h2 class="wz-h2">${L2('Demande envoyée', 'Lasa ny fangatahana')} · ${esc(s.ref)}</h2>
          <p class="muted small">${esc(s.sender?.address || '')} → ${esc(s.recipient?.address || '')} · ${esc(s.recipient?.name || '')} ${esc(phoneFmt(s.recipient?.phone) || '')}</p></div></div>
      <div class="wz-status" data-status>${statusHtml(s)}</div>
      ${s.delivery_pin ? `<div class="wz-pinrow"><div><small>${L2('Code PIN à donner au destinataire', 'Kaody PIN omena ny mpandray')} (${esc(s.recipient?.name || '')})</small><b>${esc(s.delivery_pin)}</b></div>
        <a class="sp-btn line" href="sms:${esc(s.recipient?.phone || '')}?body=${encodeURIComponent(`Colis.mg : votre colis ${s.ref} arrive. Code de réception : ${s.delivery_pin}. Suivi : ${location.origin}/suivi/${s.track_token || ''}`)}">${L2('Envoyer par SMS', 'Alefaso SMS')}</a></div>` : ''}
      ${ph ? `<div class="wz-callrow"><a class="sp-btn line grow" href="tel:${esc(ph)}">📞 ${L2('Appeler l\'agent', 'Antsoy ny agent')} · ${esc(phoneFmt(ph))}</a><a class="sp-btn line grow" href="${wa}" target="_blank" rel="noopener">🟢 WhatsApp</a></div>` : ''}
      <div class="wz-chat"><div class="wz-chat-h">💬 ${L2('Discussion avec l\'agent', 'Resaka amin\'ny agent')}</div>
        <div class="wz-chat-list" data-msgs><div class="muted small">${L2('Chargement…', 'Mampiditra…')}</div></div>
        <div class="wz-chips small">${[L2('Le plus tôt possible', 'Haingana indrindra'), L2('Quel est le prix ?', 'Ohatrinona ny saran-dalana?'), L2('Je suis disponible après 14 h', 'Afaka aho aorian\'ny 14 ora')].map((x) => `<button type="button" data-quick="${esc(x)}">${esc(x)}</button>`).join('')}</div>
        <form class="wz-chat-f" data-chatf><input data-chatin placeholder="${L2('Votre message à l\'agent…', 'Ny hafatrao ho an\'ny agent…')}" maxlength="1000" autocomplete="off"><button class="sp-btn sun">${L2('Envoyer', 'Alefaso')}</button></form></div>
      <div class="wz-nav"><button type="button" class="sp-btn line grow" data-again>${L2('Nouvel envoi', 'Fandefasana vaovao')}</button><button type="button" class="sp-btn dark grow" data-see>${L2('Suivre ce colis', 'Araho ity colis ity')}</button></div>`;
  };
  const statusHtml = (s) => (s.fee_estimate
    ? `<div class="wz-wait"><span class="wz-dot"></span><div><b>${L2('En attente de l\'agent', 'Miandry ny agent')}</b><small>${L2('Il vous répond ici pour fixer le prix et l\'horaire.', 'Hamaly anao eto izy hametraka ny vidiny sy ny ora.')}</small></div>
        <div class="wz-est"><small>${s.fee_from ? L2('À partir de', 'Manomboka amin\'ny') : L2('Prix estimatif', 'Vidiny tombana')}</small><b>${s.fee_from ? '' : '~ '}${ar(s.fee)}</b><small>${L2('prix fixé avec l\'agent', 'vidiny ifanarahana amin\'ny agent')}</small></div></div>`
    : `<div class="wz-ok"><b>✅ ${L2('Envoi confirmé', 'Voamafy ny fandefasana')}</b>
        <div><span>${L2('Frais de livraison', 'Saran-dalana')}</span><b>${ar(s.fee)}</b></div>
        ${s.windows?.pickup?.[0] ? `<div><span>${L2('Récupération', 'Fakana')}</span><b>${dt(s.windows.pickup[0])} – ${time(s.windows.pickup[1])}</b></div>` : ''}
        ${s.windows?.delivery?.[0] ? `<div><span>${L2('Livraison', 'Fanaterana')}</span><b>${dt(s.windows.delivery[0])} – ${time(s.windows.delivery[1])}</b></div>` : ''}</div>`);
  const startChat = () => {
    const s = f.created, list = root.querySelector('[data-msgs]');
    const load = async () => {
      try {
        const [m, d] = await Promise.all([api('GET', '/api/support'), api('GET', `/api/shipments/${s.id}`).catch(() => null)]);
        const mine = (m.messages || []).filter((x) => x.shipment === s.ref || (x.from_centre && x.at >= (s.created_at || 0)));
        if (list) {
          const atEnd = list.scrollTop + list.clientHeight >= list.scrollHeight - 30;
          list.innerHTML = mine.map((x) => `<div class="wz-msg ${x.from_centre ? 'them' : 'me'}"><div>${esc(x.body)}</div><small>${x.from_centre ? esc(x.author?.split(' ')[0] || 'Agent') + ' · ' : ''}${time(x.at)}</small></div>`).join('') || `<div class="muted small">${L2('Écrivez à l\'agent ici.', 'Soraty eto ny hafatrao.')}</div>`;
          if (atEnd) list.scrollTop = list.scrollHeight;
        }
        const ns = d?.shipment;
        if (ns) { const box = root.querySelector('[data-status]'); if (box) box.innerHTML = statusHtml(ns); f.created = { ...s, ...ns, delivery_pin: s.delivery_pin }; }
      } catch {}
    };
    load(); poll = setInterval(() => { if (!document.body.contains(list)) return clearInterval(poll); load(); }, 5000);
    const send = async (txt) => {
      const v = String(txt || '').trim(); if (!v) return;
      try { await api('POST', '/api/support', { body: v, ref: s.ref }); load(); } catch (e) { toastErr(e); }
    };
    root.querySelector('[data-chatf]').onsubmit = (e) => { e.preventDefault(); const i = root.querySelector('[data-chatin]'); send(i.value); i.value = ''; };
    root.querySelectorAll('[data-quick]').forEach((b) => { b.onclick = () => send(b.dataset.quick); });
    root.querySelector('[data-see]').onclick = () => { clearInterval(poll); onDone?.(f.created, 'see'); };
    root.querySelector('[data-again]').onclick = () => { clearInterval(poll); sendWizard(root, { onDone, onCancel }); };
  };

  // Mesures → volume (m³), poids volumétrique, poids retenu et taille correspondante (comme le serveur).
  const measures = () => {
    const d = [f.dl, f.dw, f.dh].map((x) => Number(String(x).replace(',', '.')));
    const dims = d.every((x) => x > 0) ? d : null, w = Number(String(f.kg).replace(',', '.')) || 0;
    if (!dims && !w) return null;
    const vol = dims ? (d[0] * d[1] * d[2]) / 1e6 : null, volKg = vol != null ? vol * (cond?.vol_kg_m3 || 200) : 0, taxed = Math.max(w, volKg);
    const cats = (cond?.categories || []).filter((k) => k.k !== 'XL'), side = dims ? Math.max(...d) : 0;
    const idx = (v, key) => { if (!v) return 0; const j = cats.findIndex((c) => v <= c[key]); return j < 0 ? 3 : j; };
    const i = Math.max(idx(taxed, 'kg'), idx(vol, 'm3'), idx(side, 'cm'));
    return { dims, w, vol, volKg, taxed, cat: ['S', 'M', 'L', 'XL'][i] };
  };
  const nf = (x, n = 1) => Number(x).toLocaleString('fr-FR', { maximumFractionDigits: n });
  const volHtml = () => {
    const z = measures();
    if (!z) return `<small>${L2('Poids volumétrique = longueur × largeur × hauteur (cm) ÷ 5 000. Un colis gros mais léger compte pour son volume ; le plus grand des deux poids décide de la taille.', 'Lanja araka ny habe = halava × sakany × hahavony (cm) ÷ 5 000. Ny lehibe indrindra amin\'ny lanja roa no mamaritra ny habe.')}</small>`;
    return `${z.vol != null ? `<span>${L2('Volume', 'Habe')} <b>${nf(z.vol, 3)} m³</b></span><span>${L2('Poids volumétrique', 'Lanja araka ny habe')} <b>${nf(z.volKg)} kg</b></span>` : ''}${z.w ? `<span>${L2('Poids réel', 'Lanja tena izy')} <b>${nf(z.w)} kg</b></span>` : ''}
      <span class="wz-taxed">${L2('Poids retenu', 'Lanja raisina')} <b>${nf(z.taxed)} kg</b> → ${z.cat === 'XL' ? `<b style="color:#c2410c">${L2('trop grand', 'lehibe loatra')}</b>` : `${L2('taille', 'habe')} <b>${z.cat}</b>`}</span>`;
  };
  const nearHtml = () => (f.near?.length ? `<span>${L2('Repères proches — touchez pour l\'ajouter', 'Marika akaiky — tsindrio raha hampiana')}</span><div class="wz-chips small">${f.near.map((x) => `<button type="button" data-near="${esc(x.name)}">📍 ${esc(x.name)}${x.kind ? ` <small>${esc(x.kind)}</small>` : ''} <small>${x.m} m</small></button>`).join('')}</div>` : '');

  const nav = (back) => `<div class="wz-nav">${back ? `<button type="button" class="sp-btn line" data-back>${L2('Retour', 'Hiverina')}</button>` : onCancel ? `<button type="button" class="sp-btn line" data-cancel>${L2('Annuler', 'Foanana')}</button>` : ''}<button type="button" class="sp-btn dark grow" data-next>${L2('Continuer', 'Tohizana')}</button></div>`;

  // ---------------------------------------------------------------- carte (étapes 2 et 3)
  const initMap = async () => {
    map = makeMap(root.querySelector('[data-map]'), { zoom: 16, zoomControl: true, layers: true }); mk = {};
    if (!map) return;
    const place = async (lat, lng) => {
      f.pickup = { ...(f.pickup || {}), lat, lng };
      draw();
      const d = await describePlace(lat, lng);
      if (f.step !== 2) return;
      f.near = d.near;
      if (!f.pickup.typed) f.pickup.label = d.label;
      const pl = root.querySelector('[data-plabel]'), pe = root.querySelector('[data-k=plabelEdit]'), pg = root.querySelector('[data-pgps]'), nb = root.querySelector('[data-nearbox]');
      if (pl) pl.textContent = f.pickup.label; if (pe && !f.pickup.typed) pe.value = f.pickup.label; if (nb) nb.innerHTML = nearHtml();
      if (pg) pg.textContent = L2('Point placé sur la carte — adresse décrite automatiquement', 'Voapetraka — voasoratra ho azy ny adiresy');
    };
    const draw = () => {
      if (f.pickup?.lat == null) return;
      const m = upsertMarker(map, mk, 'pickup', [f.pickup.lat, f.pickup.lng], icons.a(), { draggable: true });
      if (m && !m._wz) { m._wz = true; m.on('dragend', () => { const p = m.getLatLng(); f.pickup.typed = false; place(p.lat, p.lng); }); }
    };
    map.on('click', (e) => { f.pickup = { ...(f.pickup || {}), typed: false }; place(e.latlng.lat, e.latlng.lng); });
    if (f.pickup?.lat == null && f.pickup?.label) { // lieu tapé sans point : on propose le point trouvé pour ce texte
      const g = (await geocode(f.pickup.label).catch(() => []))[0];
      if (g && f.step === 2) { f.pickup = { ...f.pickup, lat: g.lat, lng: g.lng }; }
    }
    draw();
    map.setView(f.pickup?.lat != null ? [f.pickup.lat, f.pickup.lng] : TANA, f.pickup?.lat != null ? 17 : 13);
    if (f.pickup?.lat != null && !f.near?.length) describePlace(f.pickup.lat, f.pickup.lng).then((d) => { if (f.step !== 2) return; f.near = d.near; const nb = root.querySelector('[data-nearbox]'); if (nb) nb.innerHTML = nearHtml(); });
  };

  // ---------------------------------------------------------------- saisie
  let tmr;
  const wire = (body) => {
    body.addEventListener('input', (e) => {
      const k = e.target.dataset.k;
      if (k === 'plabelEdit') { if (f.pickup) { f.pickup.label = e.target.value; f.pickup.typed = true; const pl = root.querySelector('[data-plabel]'); if (pl) pl.textContent = e.target.value; } return; }
      if (k) { f[k] = e.target.type === 'checkbox' ? e.target.checked : e.target.value; if (k === 'qty') f.qty = Math.max(1, Number(f.qty) || 1); }
      if (['dl', 'dw', 'dh', 'kg'].includes(k)) {
        const z = measures(), box = body.querySelector('[data-vol]'); if (box) box.innerHTML = volHtml();
        if (z && z.cat !== 'XL') { f.cat = z.cat; body.querySelectorAll('[data-cat]').forEach((b) => b.classList.toggle('on', b.dataset.cat === f.cat)); }
        return;
      }
      const a = e.target.dataset.a; if (!a) return;
      f[a] = null;
      clearTimeout(tmr);
      const box = body.querySelector(`[data-s=${a}]`), v = e.target.value.trim();
      if (v.length < 2) return box.classList.add('hidden');
      tmr = setTimeout(async () => {
        const res = await geocode(v + ', Antananarivo').catch(() => []);
        box._res = res;
        box.innerHTML = res.map((x, i) => `<button type="button" data-i="${i}"><b>${esc(x.label)}</b>${x.sub ? `<small>${esc(x.sub)}</small>` : ''}</button>`).join('') + `<button type="button" data-i="-1">${L2('Garder', 'Tazomina')} « ${esc(v)} » ${L2('et placer le point sur la carte', 'ary apetraho eo amin\'ny sarintany')}</button>`;
        box.classList.remove('hidden');
      }, 400);
    });
    body.addEventListener('change', (e) => {
      const k = e.target.dataset.k;
      if (k === 'prov') { f.prov = e.target.checked; shell(); }
      if (k === 'self') { f.self = e.target.checked; if (f.self) { f.rname = me.name || ''; f.rphone = me.phone || ''; } shell(); }
    });
    body.addEventListener('click', async (e) => {
      const sb = e.target.closest('.wz-sug button');
      if (sb) {
        const box = sb.closest('.wz-sug'), k = box.dataset.s, inp = body.querySelector(`[data-a=${k}]`), x = box._res?.[+sb.dataset.i];
        f[k] = x ? { label: x.label, lat: x.lat, lng: x.lng } : { label: inp.value.trim(), lat: null, lng: null, typed: true };
        inp.value = f[k].label; box.classList.add('hidden');
        return;
      }
      if (e.target.closest('[data-gps]')) {
        try { const [lat, lng] = await getPosition(); const label = await reverse(lat, lng); f.pickup = { label, lat, lng }; body.querySelector('[data-a=pickup]').value = label; } catch (err) { toastErr(err); }
        return;
      }
      const nr = e.target.closest('[data-near]');
      if (nr) { const inp = body.querySelector('[data-k=pnote]'); f.pnote = `${L2('Près de', 'Akaikin\'ny')} ${nr.dataset.near}${f.pnote.trim() ? ` · ${f.pnote.trim()}` : ''}`; if (inp) inp.value = f.pnote; return; }
      if (e.target.closest('[data-cond]')) { e.preventDefault(); return import('./terms.js').then((m) => m.showConditions()); }
      const pick = (attr, key) => { const b = e.target.closest(`[data-${attr}]`); if (!b) return false; f[key] = b.dataset[attr]; shell(); return true; };
      if (pick('mode', 'mode') || pick('shoppaid', 'shopPaid') || pick('kind', 'kind') || pick('cat', 'cat') || pick('pay', 'pay') || pick('when', 'when')) return;
      if (e.target.closest('[data-cancel]')) return onCancel?.();
      if (e.target.closest('[data-back]')) { f.step--; return shell(); }
      if (e.target.closest('[data-next]')) { const err = check(); if (err) return toast(err, 'err'); f.step++; return shell(); }
      if (e.target.closest('[data-ok]')) { const err = check(); if (err) return toast(err, 'err'); submit(e.target.closest('[data-ok]')); }
    });
  };
  const check = () => {
    if (f.step === 1) {
      const pk = root.querySelector('[data-a=pickup]').value.trim();
      if (f.mode === 'achat' && f.shop.trim().length < 2) return L2('Nom du magasin', 'Anaran\'ny fivarotana');
      if (pk.length < 2) return f.mode === 'achat' ? L2('Indiquez où se trouve le magasin', 'Lazao hoe aiza ny fivarotana') : L2('Indiquez où récupérer le colis (ex. Anosy)', 'Lazao hoe aiza no haka ny colis (ohatra Anosy)');
      if (!f.pickup || f.pickup.label !== pk) f.pickup = { ...(f.pickup || {}), label: pk, typed: true };
      if (f.mode === 'achat' && f.shopPaid === 'topay' && !(Number(String(f.shopAmount).replace(/\D/g, '')) > 0)) return L2('Montant à payer au magasin', 'Vola aloa any amin\'ny fivarotana');
    }
    if (f.step === 2 && f.pickup?.lat == null) return L2('Placez le point exact sur la carte (touchez la carte)', 'Apetraho eo amin\'ny sarintany ny toerana marina');
    if (f.step === 3) {
      if (f.rname.trim().length < 2) return L2('Nom du destinataire', 'Anaran\'ny mpandray');
      if (f.rphone.replace(/\D/g, '').length < 9) return L2('Téléphone du destinataire invalide', 'Diso ny laharan\'ny mpandray');
      const dr = root.querySelector('[data-a=drop]').value.trim();
      if (dr.length < 2) return L2('Indiquez où livrer', 'Lazao hoe aiza no hanaterana');
      if (!f.drop || f.drop.label !== dr) f.drop = { ...(f.drop || {}), label: dr, typed: true };
      if (f.dnote.trim().length < 3) return L2('Donnez un repère clair pour la livraison (grande société, magasin…)', 'Omeo marika mazava ho an\'ny fanaterana (orinasa, fivarotana…)');
      if (f.prov && (!f.city.trim() || !f.coop.trim())) return L2('Ville et coopérative', 'Tanàna sy koperativa');
    }
    if (f.step === 4) {
      if (f.desc.trim().length < 2) return f.mode === 'achat' ? L2('Dites ce que vous avez acheté', 'Lazao ny novidinao') : L2('Dites ce que contient le colis', 'Lazao ny ao anaty colis');
      if (!f.cat) return L2('Choisissez la taille (S, M ou L) ou donnez les mesures', 'Safidio ny habe (S, M na L) na omeo ny refy');
      const z = measures(); if (z?.cat === 'XL') return L2('Trop volumineux ou trop lourd pour un vélo ou une moto : contactez l\'agent', 'Lehibe loatra na mavesatra loatra : antsoy ny agent');
      if (f.mode !== 'achat' && f.pay !== 'none' && !(Number(f.value) > 0)) return L2('Indiquez la valeur à encaisser', 'Lazao ny vola raisina');
    }
    return null;
  };
  const submit = async (btn) => {
    btn.disabled = true;
    const achat = f.mode === 'achat', amount = Number(String(f.shopAmount).replace(/\D/g, '')) || 0;
    const whenNote = [L2(...WHEN.find((w) => w[0] === f.when).slice(1, 3)), f.whenTxt.trim()].filter(Boolean).join(' · ');
    const desc = achat
      ? `🛍️ Achat chez ${f.shop.trim()}${f.order.trim() ? ` · commande ${f.order.trim()}` : ''} · ${f.shopPaid === 'paid' ? 'déjà payé' : `à payer au magasin : ${amount} Ar`} · ${f.desc.trim()}`
      : f.desc.trim();
    try {
      const r = await api('POST', '/api/shipments', {
        pickup_addr: f.pickup.label + (f.pnote.trim() ? ` (${f.pnote.trim()})` : ''), pickup_lat: f.pickup.lat, pickup_lng: f.pickup.lng,
        sender_name: achat ? f.shop.trim() : undefined, sender_phone: achat && f.shopPhone.replace(/\D/g, '').length >= 9 ? f.shopPhone.trim() : undefined,
        recipient_name: f.rname.trim(), recipient_phone: f.rphone.trim(),
        drop_addr: f.drop.label + (f.dnote.trim() ? ` (${f.dnote.trim()})` : ''), drop_lat: f.drop.lat, drop_lng: f.drop.lng,
        declared_value: achat ? (f.shopPaid === 'topay' ? amount : 0) : f.pay !== 'none' ? Number(f.value) || 0 : 0, value_paid: !achat && f.pay === 'mm',
        centre_drop: !achat && f.cat === 'L' && f.centreDrop ? true : undefined,
        description: desc.slice(0, 300), kind: achat ? 'achat' : f.kind, qty: f.qty, category: f.cat, fragile: f.fragile || undefined,
        ...(measures()?.dims ? { size: { l: Number(f.dl.replace(',', '.')), w: Number(f.dw.replace(',', '.')), h: Number(f.dh.replace(',', '.')) } } : {}), ...(Number(String(f.kg).replace(',', '.')) > 0 ? { weight: Number(String(f.kg).replace(',', '.')) } : {}),
        external_ref: f.ref.trim() || undefined, when_note: whenNote,
        province: f.prov || undefined, dest_city: f.prov ? f.city.trim() : undefined, coop_name: f.prov ? f.coop.trim() : undefined,
      });
      f.created = { ...r.shipment, created_at: Date.now() - 5000 };
      f.step = 5; shell(); onDone?.(r.shipment, 'created');
    } catch (err) { btn.disabled = false; if (err.code !== 'terms_required') toastErr(err); }
  };
  shell();
  if (!P.depart && f.mode === 'envoi') getPosition().then(async ([lat, lng]) => { if (f.pickup || f.step !== 1) return; const label = await reverse(lat, lng); f.pickup = { label, lat, lng }; const i = root.querySelector('[data-a=pickup]'); if (i && !i.value) i.value = label; }).catch(() => {});
  if (P.adresse && P.lat && P.lng) f.drop = { label: P.adresse, lat: Number(P.lat), lng: Number(P.lng) };
}
