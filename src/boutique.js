// Boutique merch en ligne : catalogue, commandes, paiement HelloAsso Checkout, suivi admin.
// Le paiement n'est jamais cru sur parole : chaque confirmation (retour du client ou notification)
// est revérifiée côté serveur auprès de l'API HelloAsso.

export const SCHEMA_BOUTIQUE = `CREATE TABLE IF NOT EXISTS commandes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, numero TEXT UNIQUE, cle TEXT NOT NULL,
  prenom TEXT NOT NULL, nom TEXT NOT NULL, email TEXT NOT NULL, tel TEXT DEFAULT '',
  lignes TEXT NOT NULL, sous_total INTEGER NOT NULL, port INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL,
  livraison TEXT NOT NULL, adresse TEXT DEFAULT '', statut TEXT NOT NULL DEFAULT 'attente',
  ha_intent TEXT, ha_order TEXT, paye_le TEXT, suivi TEXT DEFAULT '', note TEXT DEFAULT '',
  cree_le INTEGER NOT NULL, maj_le INTEGER NOT NULL)`;

export const REGLAGES_DEFAUT = {
  ouverte: false,
  festival: true,
  avant: false,
  poste: false,
  info_festival: "Au stand merch pendant le festival, sur présentation de ton numéro de commande.",
  info_avant: "",
  port_base: 6,
  port_sup: 1.5,
};

export const STATUTS = {
  attente: "En attente de paiement",
  payee: "Payée",
  prete: "Prête",
  remise: "Remise",
  expediee: "Expédiée",
  annulee: "Annulée",
  remboursee: "Remboursée",
};
const VENDUES = ["payee", "prete", "remise", "expediee"];
const RESERVE_MIN = 30; // une commande non payée bloque le stock 30 minutes
const LIVRAISONS = { festival: "Retrait au festival", avant: "Retrait avant le festival", poste: "Envoi par La Poste" };

const cents = (euros) => Math.round((Number(euros) || 0) * 100);
export const euros = (c) => (c / 100).toFixed(2).replace(".", ",").replace(",00", "") + " €";

/* ---------- HelloAsso ---------- */
export const haActif = (env) => !!(env.HELLOASSO_CLIENT_ID && env.HELLOASSO_CLIENT_SECRET && env.HELLOASSO_SLUG);
// HELLOASSO_API ne sert qu'aux tests locaux (faux serveur HelloAsso)
const haRacine = (env) => env.HELLOASSO_API || (env.HELLOASSO_SANDBOX === "1" ? "https://api.helloasso-sandbox.com" : "https://api.helloasso.com");
let jetonHA = { cle: "", valeur: "", fin: 0 };
async function haJeton(env) {
  const cle = env.HELLOASSO_CLIENT_ID + haRacine(env);
  if (jetonHA.cle === cle && jetonHA.fin > Date.now() + 60e3) return jetonHA.valeur;
  const r = await fetch(haRacine(env) + "/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: env.HELLOASSO_CLIENT_ID, client_secret: env.HELLOASSO_CLIENT_SECRET }),
  });
  if (!r.ok) { console.error("HelloAsso jeton", r.status, await r.text()); throw new Error("helloasso-auth"); }
  const d = await r.json();
  jetonHA = { cle, valeur: d.access_token, fin: Date.now() + (Number(d.expires_in) || 1800) * 1000 };
  return jetonHA.valeur;
}
async function ha(env, chemin, init = {}) {
  const t = await haJeton(env);
  const r = await fetch(`${haRacine(env)}/v5/organizations/${encodeURIComponent(env.HELLOASSO_SLUG)}${chemin}`, {
    ...init,
    headers: { authorization: `Bearer ${t}`, "content-type": "application/json", ...(init.headers || {}) },
  });
  const texte = await r.text();
  if (!r.ok) { console.error("HelloAsso", chemin, r.status, texte.slice(0, 500)); throw new Error("helloasso-" + r.status); }
  return texte ? JSON.parse(texte) : {};
}

/* ---------- Stock ---------- */
async function quantitesEnLigne(env, { avecReserves }) {
  const depuis = Date.now() - RESERVE_MIN * 60e3;
  const { results } = await env.DB.prepare(
    `SELECT lignes FROM commandes WHERE statut IN (${VENDUES.map(() => "?").join(",")})${avecReserves ? " OR (statut = 'attente' AND cree_le > ?)" : ""}`
  ).bind(...VENDUES, ...(avecReserves ? [depuis] : [])).all();
  const q = {};
  for (const r of results) for (const l of JSON.parse(r.lignes)) q[l.id] = (q[l.id] || 0) + l.qte;
  return q;
}
// Articles vendus en ligne (payés), par identifiant d'article merch : sert à l'admin et au stock du stand
export const venduEnLigne = (env) => quantitesEnLigne(env, { avecReserves: false });
export async function caEnLigne(env) {
  const r = await env.DB.prepare(`SELECT COALESCE(SUM(sous_total), 0) s FROM commandes WHERE statut IN (${VENDUES.map(() => "?").join(",")})`).bind(...VENDUES).first();
  return (r?.s || 0) / 100;
}

function reglages(params) {
  return { ...REGLAGES_DEFAUT, ...(params.boutique || {}) };
}
function fraisPort(reg, nbArticles) {
  if (!nbArticles) return 0;
  return cents(reg.port_base) + cents(reg.port_sup) * (nbArticles - 1);
}

/* ---------- E-mails ---------- */
function recapTexte(c) {
  const lignes = JSON.parse(c.lignes).map((l) => `• ${l.qte} × ${l.article}${l.var ? " " + l.var : ""}${l.taille && l.taille !== "Unique" ? ", taille " + l.taille : ""} : ${euros(l.pu * l.qte)}`);
  return [...lignes, c.port ? `• Envoi : ${euros(c.port)}` : "", `Total payé : ${euros(c.total)}`].filter(Boolean).join("\n");
}
function modalites(c, reg) {
  if (c.livraison === "festival") return reg.info_festival || REGLAGES_DEFAUT.info_festival;
  if (c.livraison === "avant") return reg.info_avant || "On te recontacte pour convenir du retrait.";
  const a = JSON.parse(c.adresse || "{}");
  return `Envoi par La Poste à :\n${[a.ligne1, a.ligne2, `${a.cp || ""} ${a.ville || ""}`].filter((x) => x && x.trim()).join("\n")}`;
}

/* ---------- Confirmation du paiement (idempotente) ---------- */
async function confirmer(env, o, c) {
  if (!c || !c.ha_intent || !haActif(env)) return c;
  if (!["attente", ...VENDUES].includes(c.statut)) return c;
  let intent;
  try { intent = await ha(env, `/checkout-intents/${encodeURIComponent(c.ha_intent)}`); } catch { return c; }
  const order = intent && intent.order;
  if (!order) return c;
  const etats = (order.payments || []).map((p) => p.state);
  const rembourse = etats.length && etats.every((s) => s === "Refunded" || s === "Refunding");
  const paye = !etats.length || etats.some((s) => ["Authorized", "Processed", "Registered"].includes(s));
  const now = Date.now();
  if (rembourse && c.statut !== "remboursee") {
    await env.DB.prepare("UPDATE commandes SET statut = 'remboursee', maj_le = ? WHERE id = ?").bind(now, c.id).run();
    return { ...c, statut: "remboursee" };
  }
  if (c.statut !== "attente" || !paye) return c;
  const montant = order.amount && Number(order.amount.total);
  const note = montant && montant !== c.total ? `Montant HelloAsso (${euros(montant)}) différent du total de la commande. À vérifier.` : c.note;
  const res = await env.DB.prepare("UPDATE commandes SET statut = 'payee', ha_order = ?, paye_le = ?, note = ?, maj_le = ? WHERE id = ? AND statut = 'attente'")
    .bind(String(order.id || ""), new Date().toISOString(), note || "", now, c.id).run();
  const maj = { ...c, statut: "payee", ha_order: String(order.id || ""), note: note || "" };
  if (res.meta && res.meta.changes === 0) return maj; // déjà confirmée par un autre appel
  // E-mails : au client et à l'équipe (si l'envoi est configuré)
  try {
    const reg = reglages(await o.doc(env, "params"));
    const site = o.base(env);
    await o.envoyer(env, [{
      to: c.email,
      subject: `Commande ${c.numero} confirmée`,
      html: o.mailSimple(site, {
        titre: "Merci pour ta commande",
        texte: `Bonjour ${c.prenom},\n\nTon paiement est bien reçu. Voici ta commande ${c.numero} :\n\n${recapTexte(c)}\n\n${LIVRAISONS[c.livraison]} : ${modalites(c, reg)}\n\nGarde cet e-mail, ton numéro de commande te sera demandé.`,
        bouton: "Voir ma commande",
        lien: `${site}/boutique?commande=${encodeURIComponent(c.numero)}&k=${encodeURIComponent(c.cle)}`,
      }),
    }]);
    await o.mailAdmins(env, null, `Nouvelle commande merch ${c.numero}`, "Nouvelle commande merch",
      `${c.prenom} ${c.nom} a payé ${euros(c.total)}.\n\n${recapTexte(c)}\n\n${LIVRAISONS[c.livraison]}.`, "Ouvrir l'admin", `${site}/admin.html#boutique`);
  } catch (e) { console.error("mail commande", e); }
  return maj;
}

/* ---------- Routes ---------- */
function versPublic(c) {
  return {
    numero: c.numero, statut: c.statut, statut_libelle: STATUTS[c.statut] || c.statut, prenom: c.prenom,
    lignes: JSON.parse(c.lignes), sous_total: c.sous_total, port: c.port, total: c.total,
    livraison: c.livraison, livraison_libelle: LIVRAISONS[c.livraison], suivi: c.suivi || "",
  };
}
function versAdmin(c) {
  return { ...versPublic(c), id: c.id, nom: c.nom, email: c.email, tel: c.tel, adresse: JSON.parse(c.adresse || "{}"), note: c.note || "",
    ha_order: c.ha_order || "", paye_le: c.paye_le || "", cree_le: c.cree_le, maj_le: c.maj_le };
}

async function catalogue(env, o) {
  const { params, merch } = await o.docs(env, ["params", "merch"]);
  const reg = reglages(params);
  const pris = await quantitesEnLigne(env, { avecReserves: true });
  const groupes = {};
  for (const m of merch) {
    if (m.staff || !(Number(m.prix) > 0)) continue;
    const k = m.article + "|" + (m.var || "");
    const g = (groupes[k] ||= { cle: k, article: m.article, var: m.var || "", prix: Number(m.prix), tailles: [] });
    g.prix = Math.min(g.prix, Number(m.prix));
    g.tailles.push({ id: m.id, taille: m.taille || "Unique", prix: Number(m.prix), dispo: Math.max(0, (m.stock || 0) - (m.vendu || 0) - (pris[m.id] || 0)) });
  }
  const ordre = ["XS", "S", "M", "L", "XL", "XXL", "Unique"];
  const produits = Object.values(groupes).map((g) => ({ ...g, tailles: g.tailles.sort((a, b) => ordre.indexOf(a.taille) - ordre.indexOf(b.taille)) }));
  return { reg, produits, merch, pris };
}

export async function routeBoutique(env, req, url, o) {
  const p = url.pathname, m = req.method;

  if (p === "/api/boutique" && m === "GET") {
    const { reg, produits } = await catalogue(env, o);
    return o.json({
      ok: true, ouverte: !!reg.ouverte, paiement: haActif(env), produits,
      livraisons: Object.keys(LIVRAISONS).filter((k) => reg[k]).map((k) => ({ code: k, libelle: LIVRAISONS[k], info: k === "festival" ? reg.info_festival : k === "avant" ? reg.info_avant : "" })),
      port: { base: cents(reg.port_base), sup: cents(reg.port_sup) },
    });
  }

  if (p === "/api/boutique/commande" && m === "POST") {
    const d = await o.corps(req);
    const ip = req.headers.get("cf-connecting-ip") || "?";
    await o.freiner(env, "boutique:" + ip, 8);
    await o.noterEchec(env, "boutique:" + ip);
    const { reg, merch, pris } = await catalogue(env, o);
    if (!reg.ouverte) o.echec("La boutique en ligne est fermée pour le moment.", 403);
    if (!haActif(env)) o.echec("Le paiement en ligne n'est pas encore disponible.", 503);
    const prenom = o.txt(d.prenom, 60), nom = o.txt(d.nom, 60), email = o.txt(d.email, 200).toLowerCase(), tel = o.txt(d.tel, 30);
    if (!prenom || !nom) o.echec("Indique ton prénom et ton nom.");
    if (!o.emailOk(email)) o.echec("Saisis une adresse e-mail valide.");
    if (d.cgv !== true) o.echec("Accepte les conditions de vente pour continuer.");
    const livraison = String(d.livraison || "");
    if (!LIVRAISONS[livraison] || !reg[livraison]) o.echec("Choisis un mode de retrait.");
    let adresse = {};
    if (livraison === "poste") {
      adresse = { ligne1: o.txt(d.adresse?.ligne1, 120), ligne2: o.txt(d.adresse?.ligne2, 120), cp: o.txt(d.adresse?.cp, 10), ville: o.txt(d.adresse?.ville, 80) };
      if (!adresse.ligne1 || !/^\d{5}$/.test(adresse.cp) || !adresse.ville) o.echec("Complète l'adresse de livraison (code postal à 5 chiffres).");
    }
    const demandes = Array.isArray(d.lignes) ? d.lignes.slice(0, 30) : [];
    const lignes = [];
    for (const l of demandes) {
      const qte = Math.floor(Number(l.qte));
      if (!(qte > 0 && qte <= 20)) continue;
      const a = merch.find((x) => x.id === Number(l.id) && !x.staff && Number(x.prix) > 0);
      if (!a) o.echec("Un article de ton panier n'est plus en vente. Recharge la page.", 409);
      const dispo = (a.stock || 0) - (a.vendu || 0) - (pris[a.id] || 0) - lignes.filter((x) => x.id === a.id).reduce((s, x) => s + x.qte, 0);
      if (qte > dispo) o.echec(dispo > 0 ? `Il ne reste que ${dispo} ${a.article} en taille ${a.taille}.` : `${a.article} en taille ${a.taille} est épuisé.`, 409);
      lignes.push({ id: a.id, article: a.article, var: a.var || "", taille: a.taille || "Unique", qte, pu: cents(a.prix) });
    }
    if (!lignes.length) o.echec("Ton panier est vide.");
    const nb = lignes.reduce((s, l) => s + l.qte, 0);
    const sous = lignes.reduce((s, l) => s + l.pu * l.qte, 0);
    const port = livraison === "poste" ? fraisPort(reg, nb) : 0;
    const total = sous + port;
    const cle = o.jeton(18), now = Date.now();
    const ins = await env.DB.prepare(
      "INSERT INTO commandes (cle, prenom, nom, email, tel, lignes, sous_total, port, total, livraison, adresse, statut, cree_le, maj_le) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'attente', ?, ?)"
    ).bind(cle, prenom, nom, email, tel, JSON.stringify(lignes), sous, port, total, livraison, JSON.stringify(adresse), now, now).run();
    const id = ins.meta.last_row_id;
    const numero = "C" + String(id).padStart(4, "0");
    await env.DB.prepare("UPDATE commandes SET numero = ? WHERE id = ?").bind(numero, id).run();
    const site = o.base(env, req);
    const suivi = `${site}/boutique?commande=${encodeURIComponent(numero)}&k=${encodeURIComponent(cle)}`;
    let intent;
    try {
      intent = await ha(env, "/checkout-intents", {
        method: "POST",
        body: JSON.stringify({
          totalAmount: total, initialAmount: total, itemName: `Commande merch 2SDR ${numero}`.slice(0, 250), containsDonation: false,
          backUrl: `${site}/boutique?retour=panier`, errorUrl: `${suivi}&erreur=1`, returnUrl: suivi,
          payer: { firstName: prenom, lastName: nom, email },
          metadata: { commande: numero, id },
        }),
      });
    } catch (e) {
      await env.DB.prepare("UPDATE commandes SET statut = 'annulee', note = ?, maj_le = ? WHERE id = ?").bind("Échec de création du paiement HelloAsso.", Date.now(), id).run();
      o.echec("Le service de paiement ne répond pas. Réessaie dans un instant.", 502);
    }
    if (!intent.redirectUrl || !intent.id) o.echec("Le service de paiement a renvoyé une réponse inattendue.", 502);
    await env.DB.prepare("UPDATE commandes SET ha_intent = ? WHERE id = ?").bind(String(intent.id), id).run();
    return o.json({ ok: true, numero, paiement: intent.redirectUrl });
  }

  if (p === "/api/boutique/commande" && m === "GET") {
    const numero = url.searchParams.get("commande") || "", cle = url.searchParams.get("k") || "";
    let c = await env.DB.prepare("SELECT * FROM commandes WHERE numero = ? AND cle = ?").bind(numero, cle).first();
    if (!c) o.echec("Commande introuvable. Vérifie le lien reçu par e-mail.", 404);
    if (c.statut === "attente") c = await confirmer(env, o, c);
    // Retour d'échec de HelloAsso : si le paiement n'existe toujours pas, on libère le stock
    if (c.statut === "attente" && url.searchParams.get("erreur") === "1") {
      await env.DB.prepare("UPDATE commandes SET statut = 'annulee', note = 'Paiement non abouti.', maj_le = ? WHERE id = ? AND statut = 'attente'").bind(Date.now(), c.id).run();
      c = { ...c, statut: "annulee" };
    }
    return o.json({ ok: true, commande: versPublic(c) });
  }

  // Notification HelloAsso (à déclarer dans le back-office HelloAsso). On ne s'y fie pas : on revérifie.
  if (p === "/api/helloasso/notification" && m === "POST") {
    let d = {};
    try { d = await req.json(); } catch { /* corps vide */ }
    const meta = d.metadata || (d.data && d.data.metadata) || {};
    const intentId = (d.data && (d.data.checkoutIntentId || (d.data.order && d.data.order.checkoutIntentId))) || null;
    let c = null;
    if (meta.commande) c = await env.DB.prepare("SELECT * FROM commandes WHERE numero = ?").bind(String(meta.commande)).first();
    if (!c && intentId) c = await env.DB.prepare("SELECT * FROM commandes WHERE ha_intent = ?").bind(String(intentId)).first();
    if (c) await confirmer(env, o, c);
    return o.json({ ok: true });
  }

  /* ----- Admin ----- */
  if (p === "/api/admin/boutique" && m === "GET") {
    await o.adminConnecte(env, req);
    const params = await o.doc(env, "params");
    const { results } = await env.DB.prepare("SELECT * FROM commandes ORDER BY id DESC LIMIT 1000").all();
    return o.json({ ok: true, reglages: reglages(params), commandes: results.map(versAdmin), statuts: STATUTS, livraisons: LIVRAISONS,
      paiement: { actif: haActif(env), test: env.HELLOASSO_SANDBOX === "1", slug: env.HELLOASSO_SLUG || "" }, reserve_min: RESERVE_MIN });
  }
  if (p === "/api/admin/boutique/reglages" && m === "PUT") {
    await o.adminConnecte(env, req);
    const d = await o.corps(req);
    const params = await o.doc(env, "params");
    const n = (v, def) => (Number.isFinite(Number(v)) && Number(v) >= 0 ? Math.round(Number(v) * 100) / 100 : def);
    params.boutique = {
      ouverte: d.ouverte === true, festival: d.festival === true, avant: d.avant === true, poste: d.poste === true,
      info_festival: o.txt(d.info_festival, 400), info_avant: o.txt(d.info_avant, 400),
      port_base: n(d.port_base, REGLAGES_DEFAUT.port_base), port_sup: n(d.port_sup, REGLAGES_DEFAUT.port_sup),
    };
    if (params.boutique.ouverte && !params.boutique.festival && !params.boutique.avant && !params.boutique.poste) o.echec("Active au moins un mode de retrait avant d'ouvrir la boutique.");
    await env.DB.prepare("INSERT INTO docs (k, v) VALUES ('params', ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").bind(JSON.stringify(params)).run();
    return o.json({ ok: true, reglages: params.boutique });
  }
  let r;
  if ((r = p.match(/^\/api\/admin\/boutique\/commandes\/(\d+)$/)) && m === "PUT") {
    await o.adminConnecte(env, req);
    const d = await o.corps(req);
    const c = await env.DB.prepare("SELECT * FROM commandes WHERE id = ?").bind(+r[1]).first();
    if (!c) o.echec("Commande introuvable.", 404);
    const statut = d.statut !== undefined ? String(d.statut) : c.statut;
    if (!STATUTS[statut]) o.echec("Statut inconnu.");
    if (c.statut === "attente" && VENDUES.includes(statut)) o.echec("Cette commande n'est pas payée. Utilise « Vérifier le paiement ».");
    await env.DB.prepare("UPDATE commandes SET statut = ?, suivi = ?, note = ?, maj_le = ? WHERE id = ?")
      .bind(statut, d.suivi !== undefined ? o.txt(d.suivi, 120) : c.suivi, d.note !== undefined ? o.txt(d.note, 1000) : c.note, Date.now(), c.id).run();
    const n = await env.DB.prepare("SELECT * FROM commandes WHERE id = ?").bind(c.id).first();
    if (statut === "expediee" && c.statut !== "expediee") {
      try {
        await o.envoyer(env, [{ to: n.email, subject: `Commande ${n.numero} expédiée`, html: o.mailSimple(o.base(env, req), {
          titre: "Ta commande est partie", texte: `Bonjour ${n.prenom},\n\nTa commande ${n.numero} vient d'être envoyée par La Poste.${n.suivi ? `\n\nNuméro de suivi : ${n.suivi}` : ""}`,
          bouton: "Voir ma commande", lien: `${o.base(env, req)}/boutique?commande=${encodeURIComponent(n.numero)}&k=${encodeURIComponent(n.cle)}` }) }]);
      } catch (e) { console.error(e); }
    }
    return o.json({ ok: true, commande: versAdmin(n) });
  }
  if ((r = p.match(/^\/api\/admin\/boutique\/commandes\/(\d+)\/verifier$/)) && m === "POST") {
    await o.adminConnecte(env, req);
    const c = await env.DB.prepare("SELECT * FROM commandes WHERE id = ?").bind(+r[1]).first();
    if (!c) o.echec("Commande introuvable.", 404);
    if (!haActif(env)) o.echec("HelloAsso n'est pas configuré.", 503);
    const n = await confirmer(env, o, c);
    return o.json({ ok: true, commande: versAdmin(await env.DB.prepare("SELECT * FROM commandes WHERE id = ?").bind(n.id).first()) });
  }
  return null;
}
