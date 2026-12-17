// Fall-Erkennung: reine Rechenlogik ohne Datenbank (gut testbar)
import { addDays, daysBetween, regionOf } from "./amazon.js";

export const DEFAULT_RULES = {
  minAmountEur: 10,         // kleinere Faelle werden nicht angelegt (Edgar, 17.12.2026: Aufwand lohnt sich erst ab 10 EUR)
  lostWaitDays: 21,         // so lange warten, ob Amazon die Ware findet oder selbst erstattet
  claimWindowDays: 60,      // Frist Lager-Faelle: 60 Tage nach Verlust/Schaden
  returnsFromDays: 45,      // Ruecksendungen: fruehestens 45 Tage nach Kunden-Erstattung
  returnsToDays: 105,       // ... spaetestens 105 Tage danach
  inboundWaitDays: 30,      // Sendung im Wareneingang: 30 Tage warten
  inboundWindowDays: 270,   // Frist Inbound (9 Monate)
  gapWindowDays: 60,        // Einspruch gegen zu niedrige Erstattung
  gapTolerancePct: 5,
  dimTolerancePct: 10,
  weightToleranceG: 20,
  feeOrderWindowDays: 90,   // Gebuehren-Faelle: Bestellungen der letzten 90 Tage
  feeOrderTolerance: 0.05,  // Abweichung vom ueblichen Satz, ab der eine Bestellung zaehlt
  feeOrderMinOrders: 5,
  // Aus: Abweichungen pro Bestellung entstehen meist durch das Lieferland (z. B. Amazon.de-Bestellungen nach
  // Oesterreich kosten mehr). Ohne Lieferland (Kundendaten, die wir bewusst nicht abrufen) sind das keine
  // belastbaren Faelle. Geprueft am 17.12.2026 an Stichproben in Seller Central.
  feeOrderEnabled: false,     // so viele Bestellungen braucht ein Monat, um den ueblichen Satz zu bestimmen
  lostCodes: ["M"],
  foundCodes: ["F"],
  damagedCodes: ["6", "E"],
  fx: { EUR: 1, GBP: 1.17, SEK: 0.087, PLN: 0.23 },
};

export const mergeRules = (r) => ({ ...DEFAULT_RULES, ...(r || {}), fx: { ...DEFAULT_RULES.fx, ...((r || {}).fx || {}) } });

const round2 = (n) => Math.round(n * 100) / 100;
const toEur = (amount, currency, rules) => round2(amount * (rules.fx[String(currency || "EUR").toUpperCase()] ?? 1));

// Lagerverlust und -schaden: Ereignisse der Reihe nach mit Funden/Erstattungen verrechnen
function warehouseCases(kind, d, rules) {
  const codes = kind === "lost" ? rules.lostCodes : rules.damagedCodes;
  const reimbReasons = kind === "lost" ? ["lost_warehouse"] : ["damaged_warehouse"];
  const groups = new Map();
  for (const a of d.ledgerAdj) {
    const g = `${a.region}|${a.fnsku}`;
    if (!groups.has(g)) groups.set(g, { region: a.region, fnsku: a.fnsku, events: [], offset: 0, sku: a.sku, asin: a.asin, title: a.title });
    const grp = groups.get(g);
    if (codes.includes(a.reason) && a.qty < 0) grp.events.push({ day: a.day, qty: -a.qty, fc: a.fc, country: a.country, ref: a.ref });
    if (kind === "lost" && rules.foundCodes.includes(a.reason) && a.qty > 0) (grp.found ||= []).push({ day: a.day, qty: a.qty });
    grp.sku = grp.sku || a.sku; grp.asin = grp.asin || a.asin; grp.title = grp.title || a.title;
  }
  for (const r of d.reimbursements) {
    if (!reimbReasons.includes(String(r.reason || "").toLowerCase())) continue;
    const g = groups.get(`${regionOf(r.currency === "GBP" ? "GB" : "DE")}|${r.fnsku}`);
    if (g) (g.credits ||= []).push({ day: r.day, qty: r.qty_total || 0 });
  }
  const out = [];
  for (const g of groups.values()) {
    if (!g.events.length) continue;
    g.events.sort((a, b) => a.day.localeCompare(b.day));
    // Gutschriften: Erstattungen (und bei Verlust Funde) – nur solche, die nicht vor dem Ereignis liegen.
    const credits = [...(g.credits || []), ...(g.found || [])].map((c) => ({ ...c })).sort((a, b) => a.day.localeCompare(b.day));
    const near = (a, b) => Math.abs(daysBetween(a, b)) <= 3;
    let lostPool = 0;
    if (kind === "lost") {
      // Amazon verrechnet bei Verlusten alle Funde und Erstattungen derselben FNSKU miteinander – egal ob
      // vorher oder nachher gefunden (Lagerbestandsbuch Okt. 2026: 78 gefunden, 43 verloren = kein Anspruch).
      // Daher hier saldieren: zuerst die aeltesten Verluste ausgleichen.
      lostPool = credits.reduce((a, c) => a + c.qty, 0);
      for (const c of credits) c.qty = 0;
    }
    const rest = g.events.map((e) => ({ ...e, left: e.qty }));
    if (kind === "lost") for (const e of rest) { const t = Math.min(lostPool, e.left); lostPool -= t; e.left -= t; }
    // 1. Runde: Gutschrift am selben Tag (+/- 3 Tage) – so bucht Amazon Lagerschaeden meist
    for (const e of rest) for (const c of credits) {
      if (!e.left) break;
      if (c.qty > 0 && near(e.day, c.day)) { const t = Math.min(c.qty, e.left); c.qty -= t; e.left -= t; }
    }
    // 2. Runde: spaetere Gutschriften der Reihe nach
    for (const e of rest) for (const c of credits) {
      if (!e.left) break;
      if (c.qty > 0 && c.day >= addDays(e.day, -3)) { const t = Math.min(c.qty, e.left); c.qty -= t; e.left -= t; }
    }
    const open = rest.filter((e) => e.left > 0).map(({ left, ...e }) => ({ ...e, qty: left }));
    const claimable = open.filter((e) => daysBetween(e.day, d.today) >= rules.lostWaitDays && addDays(e.day, rules.claimWindowDays) >= d.today);
    if (!claimable.length) continue;
    const qty = claimable.reduce((s, e) => s + e.qty, 0);
    const sku = g.sku || d.skuByFnsku[g.fnsku];
    const cogs = d.products[sku]?.cogs_eur;
    out.push({
      key: `${kind}|${g.region}|${g.fnsku}|${claimable[0].day}`,
      type: kind, region: g.region, mp: g.region === "UK" ? "UK" : "DE", ref: g.fnsku,
      sku, fnsku: g.fnsku, asin: g.asin, title: g.title, qty,
      amount_eur: cogs ? round2(cogs * qty) : null, currency: "EUR",
      opens: claimable[0].day, deadline: addDays(claimable[0].day, rules.claimWindowDays),
      details: { events: claimable, cogs_eur: cogs ?? null },
    });
  }
  return out;
}

// Kunde hat Geld zurueck, Ware kam nicht zurueck, keine Erstattung von Amazon
function returnCases(d, rules) {
  const refunds = new Map();
  for (const r of d.refunds) {
    // Nur Erstattungen des Artikelpreises zaehlen. Betrag 0 heisst: nur Versandkosten o. Ae. erstattet,
    // der Kunde behaelt den Artikel bezahlt – dafuer gibt es keine Erstattung von Amazon (geprueft 17.12.2026).
    if (!(Math.abs(r.amount || 0) > 0)) continue;
    const k = `${r.order_id}|${r.sku}`;
    const x = refunds.get(k) || { order_id: r.order_id, sku: r.sku, qty: 0, amount: 0, currency: r.currency, mp: r.mp, day: r.day };
    x.qty += Math.abs(r.qty || 0) || 1;
    x.amount += Math.abs(r.amount || 0);
    if (r.day < x.day) x.day = r.day;
    refunds.set(k, x);
  }
  const returned = new Map();
  for (const r of d.returns) returned.set(`${r.order_id}|${r.sku}`, (returned.get(`${r.order_id}|${r.sku}`) || 0) + (r.qty || 0));
  const reimbursed = new Map();
  for (const r of d.reimbursements) {
    if (!r.order_id) continue;
    for (const k of [`${r.order_id}|${r.sku}`, `${r.order_id}|*`]) reimbursed.set(k, (reimbursed.get(k) || 0) + (r.qty_total || 0));
  }
  const out = [];
  for (const [k, x] of refunds) {
    const missing = x.qty - (returned.get(k) || 0) - (reimbursed.get(k) || reimbursed.get(`${x.order_id}|*`) || 0);
    if (missing <= 0) continue;
    const opens = addDays(x.day, rules.returnsFromDays);
    const deadline = addDays(x.day, rules.returnsToDays);
    if (d.today < opens || d.today > deadline) continue;
    const perUnitRefund = x.qty ? x.amount / x.qty : 0;
    const cogs = d.products[x.sku]?.cogs_eur;
    const est = cogs ?? toEur(perUnitRefund, x.currency, rules);
    out.push({
      key: `return|${x.order_id}|${x.sku}`,
      type: "return", region: x.mp === "UK" ? "UK" : "EU", mp: x.mp || "DE", ref: x.order_id,
      sku: x.sku, fnsku: d.fnskuBySku[x.sku] || null, asin: d.products[x.sku]?.asin || null, title: d.products[x.sku]?.title || null,
      qty: missing, amount_eur: est ? round2(est * missing) : null, currency: "EUR", opens, deadline,
      details: { refund_day: x.day, refunded_qty: x.qty, returned_qty: returned.get(k) || 0, refund_amount: round2(x.amount), refund_currency: x.currency, cogs_eur: cogs ?? null },
    });
  }
  return out;
}

// Inbound: weniger angekommen als verschickt
// Amazon nennt in Inbound-Erstattungen keine Sendungsnummer. Daher werden bereits gezahlte Lost_Inbound-
// Einheiten je FNSKU der Reihe nach (aelteste Sendung zuerst) auf fehlende Einheiten verrechnet.
function shipmentCreated(s) {
  // Amazon schreibt im EU-Konto Tag/Monat/Jahr, z. B. "FBA STA (25/06/2026 08:06)-HAJ1" (geprueft 17.12.2026).
  // Nur wenn die zweite Zahl > 12 ist, ist es eindeutig Monat/Tag.
  const m = String(s.name || "").match(/(\d{1,2})[./](\d{1,2})[./](\d{4})/);
  if (!m) return null;
  let [a, b] = [Number(m[1]), Number(m[2])];
  const [day, month] = b > 12 ? [b, a] : [a, b];
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${m[3]}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

// Britische Logistikzentren (Kuerzel-Anfang). Alles andere zaehlt zum EU-Netz.
const UK_FC = /^(BHX|BRS|CWL|DSA|EDI|EMA|EUK|GLA|LBA|LCY|LTN|MAN|MME|NCL|XUK)/i;
const shipRegion = (s) => (UK_FC.test(String(s.fc || "")) || UK_FC.test(String(s.name || "").split("-").pop() || "") || s.mp === "UK" ? "UK" : "EU");

// Inbound-Erstattungen nennen keine Sendung, aber Amazon erstattet pro Fall (case-id) – meist eine Sendung.
// Ein Fall wird der Sendung zugeordnet, bei der ALLE seine Artikel fehlen (Beispiel: Fall 13221695222 =
// FBA15LYM6Y69 laut Seller Central, 17.12.2026). Faelle ohne passende Sendung werden nicht verrechnet;
// deshalb zeigt jeder Inbound-Fall den Link zur Sendungsuebersicht, wo Amazons eigene Abweichung steht.
function assignInboundReimbursements(d, ships) {
  const fnskuOf = (it) => it.fnsku || (d.fnskuBySku || {})[it.sku];
  const rest = new Map(); // shipmentId -> Map(fnsku -> fehlend)
  for (const s of ships) {
    const m = new Map();
    for (const it of s.items || []) { const diff = (it.shipped || 0) - (it.received || 0); if (diff > 0) m.set(fnskuOf(it), (m.get(fnskuOf(it)) || 0) + diff); }
    rest.set(s.id, m);
  }
  const groups = new Map();
  for (const r of d.reimbursements || []) {
    if (!/inbound/i.test(String(r.reason || "")) || !r.fnsku) continue;
    const k = r.case_id || r.id;
    const g = groups.get(k) || { key: k, day: r.day, region: r.currency === "GBP" ? "UK" : "EU", items: new Map() };
    if (r.day < g.day) g.day = r.day;
    g.items.set(r.fnsku, (g.items.get(r.fnsku) || 0) + (r.qty_total || 0));
    groups.set(k, g);
  }
  const paid = new Map(); // shipmentId -> Map(fnsku -> erstattet)
  for (const g of [...groups.values()].sort((a, b) => a.day.localeCompare(b.day))) {
    let best = null;
    for (const s of ships) {
      if (shipRegion(s) !== g.region) continue;
      const created = shipmentCreated(s); // ohne Datum im Namen nicht ausschliessen (first_seen = erster Abruf)
      if (created && created > g.day) continue;
      const m = rest.get(s.id);
      if (![...g.items.keys()].every((f) => (m.get(f) || 0) > 0)) continue;
      const exact = m.size === g.items.size ? 1 : 0;
      const fits = [...g.items].filter(([f, q]) => (m.get(f) || 0) >= q).length;
      const score = [exact, fits, created || ""];
      if (!best || score[0] > best.score[0] || (score[0] === best.score[0] && (score[1] > best.score[1] || (score[1] === best.score[1] && score[2] > best.score[2])))) best = { s, score };
    }
    if (!best) continue;
    const m = rest.get(best.s.id);
    const p = paid.get(best.s.id) || new Map();
    for (const [f, q] of g.items) { const t = Math.min(q, m.get(f) || 0); m.set(f, (m.get(f) || 0) - t); p.set(f, (p.get(f) || 0) + t); }
    paid.set(best.s.id, p);
  }
  return paid;
}

function inboundCases(d, rules) {
  const out = [];
  const fnskuOf = (it) => it.fnsku || (d.fnskuBySku || {})[it.sku];
  const ships = d.shipments.filter((s) => s.status !== "CANCELLED" && s.status !== "DELETED");
  const paidBy = assignInboundReimbursements(d, ships);
  for (const s of ships) {
    const done = s.status === "CLOSED" || (["RECEIVING", "CHECKED_IN", "DELIVERED"].includes(s.status) && daysBetween(s.first_seen.slice(0, 10), d.today) >= rules.inboundWaitDays);
    if (!done) continue;
    const short = [], over = [];
    const paid = new Map(paidBy.get(s.id) || []);
    for (let it of s.items || []) {
      let diff = (it.shipped || 0) - (it.received || 0);
      if (diff > 0) {
        const f = fnskuOf(it);
        const covered = Math.min(diff, paid.get(f) || 0);
        paid.set(f, (paid.get(f) || 0) - covered);
        if (covered) it = { ...it, reimbursed: covered };
        diff -= covered;
      }
      if (diff > 0) short.push({ ...it, missing: diff });
      if (diff < 0) over.push({ ...it, extra: -diff });
    }
    if (!short.length) continue;
    const qty = short.reduce((a, b) => a + b.missing, 0);
    let amount = 0, priced = true;
    for (const it of short) {
      const c = d.products[it.sku]?.cogs_eur;
      if (c) amount += c * it.missing; else priced = false;
    }
    // Amazon nennt Sendungen meist "FBA STA (16.12.2026 10:15)-WRO5" – daraus das Erstelldatum
    const created = shipmentCreated(s);
    const base = created || (s.closed_seen || s.first_seen).slice(0, 10);
    out.push({
      key: `inbound|${s.id}`, type: "inbound", region: s.mp === "UK" ? "UK" : "EU", mp: s.mp || "DE", ref: s.id,
      sku: short.length === 1 ? short[0].sku : null, fnsku: short.length === 1 ? short[0].fnsku : null, asin: null,
      title: s.name || s.id, qty, amount_eur: priced || amount ? round2(amount) : null, currency: "EUR",
      opens: base, deadline: created ? addDays(created, rules.inboundWindowDays) : null,
      details: { shipment: s.id, status: s.status, fc: s.fc, created, short, over, needs_docs: ["pod", "invoice"],
        deadline_note: created ? null : "Erstelldatum der Sendung unbekannt – Frist in Seller Central prüfen" },
    });
  }
  return out;
}

// Erstattung liegt unter den eigenen Einstandskosten
function gapCases(d, rules) {
  const out = [];
  for (const r of d.reimbursements) {
    if (!r.reason || !(r.qty_cash > 0) || !r.per_unit) continue;
    const cogs = d.products[r.sku]?.cogs_eur;
    if (!cogs) continue;
    const perEur = toEur(r.per_unit, r.currency, rules);
    if (perEur >= cogs * (1 - rules.gapTolerancePct / 100)) continue;
    const deadline = addDays(r.day, rules.gapWindowDays);
    if (deadline < d.today) continue;
    out.push({
      key: `gap|${r.id}|${r.sku}`, type: "gap", region: r.currency === "GBP" ? "UK" : "EU", mp: r.mp || (r.currency === "GBP" ? "UK" : "DE"), ref: r.id,
      sku: r.sku, fnsku: r.fnsku, asin: r.asin, title: r.title, qty: r.qty_cash,
      amount_eur: round2((cogs - perEur) * r.qty_cash), currency: "EUR", opens: r.day, deadline,
      details: { reimbursement_id: r.id, amazon_case_id: r.case_id || null, reason: r.reason, per_unit: r.per_unit, per_unit_currency: r.currency, per_unit_eur: perEur, cogs_eur: cogs },
    });
  }
  return out;
}

const toCm = (v, unit) => (/inch/i.test(unit || "") ? v * 2.54 : /^mm|millim/i.test(unit || "") ? v / 10 : v);
const toG = (v, unit) => (/pound|lb/i.test(unit || "") ? v * 453.592 : /ounce|oz/i.test(unit || "") ? v * 28.3495 : /^kg|kilo/i.test(unit || "") ? v * 1000 : v);

// Gebuehren: Amazon hat das Produkt groesser/schwerer vermessen als es ist.
// Ein Unterschied kostet nur Geld, wenn er das Produkt in eine teurere Groessen- oder Gewichtsstufe schiebt.
// Stufen nach Amazons EU-Gebuehrenuebersicht (Umschlaege nach Artikelgewicht, Pakete nach Versandgewicht
// = max(Gewicht, L*B*H/5000)). Gleiche Stufe = kein Fall (geprueft 17.12.2026: Spray, Reiniger Set, Black Box).
const EU_TIERS = [
  { name: "Leichter Umschlag", max: [33, 23, 2.5], g: 100, bands: [100] },
  { name: "Standard-Umschlag", max: [33, 23, 2.5], g: 460, bands: [210, 460] },
  { name: "Grosser Umschlag", max: [33, 23, 4], g: 960, bands: [960] },
  { name: "Extragrosser Umschlag", max: [33, 23, 6], g: 960, bands: [960] },
  { name: "Kleines Paket", max: [35, 25, 12], g: 3900, bands: [150, 400, 900, 1400, 1900, 3900], dim: true },
  { name: "Standardpaket", max: [45, 34, 26], g: 11900, bands: [150, 400, 900, 1400, 1900, 2900, 3900, 5900, 8900, 11900], dim: true },
];
export function feeStep(dims, grams) {
  const d = [...dims].sort((a, b) => b - a);
  for (let i = 0; i < EU_TIERS.length; i++) {
    const t = EU_TIERS[i];
    if (d[0] > t.max[0] || d[1] > t.max[1] || d[2] > t.max[2] || grams > t.g) continue;
    const w = t.dim ? Math.max(grams, (d[0] * d[1] * d[2]) / 5) : grams;
    const b = t.bands.findIndex((x) => w <= x);
    if (b < 0) continue;
    return { tier: i, band: b, label: `${t.name} bis ${t.bands[b]} g`, rank: i * 100 + b };
  }
  return { tier: 99, band: 0, label: "Uebergroesse", rank: 9999 };
}

function feeCases(d, rules) {
  const byKey = new Map();
  for (const f of d.feePreview) {
    const p = d.products[f.sku];
    if (!p || !p.weight_g || !p.len_cm) continue; // ohne eigene Masse keine belastbare Aussage
    const own = [p.len_cm, p.wid_cm || 0, p.hei_cm || 0];
    const amz = [f.longest, f.median, f.shortest].map((v) => toCm(v || 0, f.dim_unit));
    const wAmz = toG(f.weight || 0, f.weight_unit);
    if (!amz[0] || !wAmz) continue;
    const sOwn = feeStep(own, p.weight_g), sAmz = feeStep(amz, wAmz);
    if (sAmz.rank <= sOwn.rank) continue;
    const country = f.store;
    const region = country === "UK" ? "UK" : "EU";
    const units = d.unitsShipped[`${f.fnsku}|${country === "UK" ? "GB" : country}`] || 0;
    const k = `fee|${region}|${f.sku}`;
    const prev = byKey.get(k);
    if (prev) { prev.qty += units; prev.details.units_90d = prev.qty; prev.details.marketplaces.push(country); continue; }
    byKey.set(k, {
      key: k, type: "fee", region, mp: region === "UK" ? "UK" : "DE", ref: f.sku,
      sku: f.sku, fnsku: f.fnsku, asin: f.asin, title: f.title, qty: units, amount_eur: null, currency: "EUR",
      opens: d.today, deadline: null,
      details: { amazon: { dims_cm: amz.map(round2), weight_g: Math.round(wAmz), step: sAmz.label },
        own: { dims_cm: own, weight_g: p.weight_g, step: sOwn.label }, units_90d: units, marketplaces: [country] },
    });
  }
  return [...byKey.values()];
}

// Gebuehr pro Bestellung: hoeher als der uebliche Satz (haeufigster Wert) derselben SKU im selben Marktplatz und Monat
function orderFeeCases(d, rules) {
  const groups = new Map();
  for (const f of d.orderFees || []) {
    const k = `${f.mp}|${f.sku}|${f.day.slice(0, 7)}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(f);
  }
  const since = addDays(d.today, -rules.feeOrderWindowDays);
  const out = [];
  for (const [k, rows] of groups) {
    if (rows.length < rules.feeOrderMinOrders) continue;
    const freq = new Map();
    for (const r of rows) freq.set(r.fee_unit, (freq.get(r.fee_unit) || 0) + r.qty);
    const usual = [...freq.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0][0];
    const over = rows.filter((r) => r.fee_unit > usual + rules.feeOrderTolerance && r.day >= since).sort((a, b) => a.day.localeCompare(b.day));
    if (!over.length) continue;
    const [mp, sku, month] = k.split("|");
    const currency = over[0].currency || "EUR";
    const diff = over.reduce((a, r) => a + (r.fee_unit - usual) * r.qty, 0);
    out.push({
      key: `feeorder|${mp}|${sku}|${month}`, type: "feeorder", region: mp === "UK" ? "UK" : "EU", mp, ref: `${sku} ${month}`,
      sku, fnsku: d.fnskuBySku[sku] || null, asin: d.products[sku]?.asin || null, title: d.products[sku]?.title || null,
      qty: over.reduce((a, r) => a + r.qty, 0), amount_eur: toEur(diff, currency, rules), currency: "EUR",
      opens: over[0].day, deadline: addDays(over[0].day, rules.feeOrderWindowDays),
      details: { month, usual_fee: usual, currency, orders_in_month: rows.length,
        orders: over.map((r) => ({ order_id: r.order_id, day: r.day, qty: r.qty, fee: r.fee_unit, diff: round2((r.fee_unit - usual) * r.qty) })) },
    });
  }
  return out;
}

// Alle Faelle berechnen; bereits von Helium 10 eingereichte Referenzen werden ausgelassen
export function detectCases(d, rulesIn) {
  const rules = mergeRules(rulesIn);
  const all = [
    ...warehouseCases("lost", d, rules), ...warehouseCases("damaged", d, rules),
    ...returnCases(d, rules), ...inboundCases(d, rules), ...gapCases(d, rules), ...feeCases(d, rules), ...(rules.feeOrderEnabled ? orderFeeCases(d, rules) : []),
  ];
  const ext = d.externalRefs || new Set();
  return all.filter((c) => {
    if (ext.has(c.ref) || (c.type === "return" && ext.has(c.ref))) return false;
    if (c.amount_eur == null) return c.type === "fee" || c.type === "inbound";
    return c.amount_eur >= rules.minAmountEur;
  });
}
