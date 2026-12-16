// Beispielfaelle, solange die SP-API noch nicht eingerichtet ist (werden beim ersten echten Abruf geloescht)
import { now } from "./db.js";
import { addDays, today } from "./amazon.js";

export function demoCases() {
  const t = today();
  return [
    { key: "demo|inbound", type: "inbound", region: "EU", mp: "DE", ref: "FBA15DEMO001", title: "Beispiel: Palette Raben, Dezember",
      qty: 24, amount_eur: 126.5, opens: addDays(t, -20), deadline: addDays(t, 250),
      details: { shipment: "FBA15DEMO001", status: "CLOSED", fc: "DTM2", needs_docs: ["pod", "invoice"],
        short: [{ sku: "VF-YYPT-44CS", fnsku: "X000DEMO01", shipped: 240, received: 216, missing: 24 }], over: [] } },
    { key: "demo|return", type: "return", region: "EU", mp: "DE", ref: "305-4750514-0812306", sku: "VF-YYPT-44CS", asin: "B0BLSJS6FW",
      title: "Canzt Imprägnierspray Schuhe 400ml", qty: 1, amount_eur: 14.28, opens: addDays(t, -2), deadline: addDays(t, 58),
      details: { refund_day: addDays(t, -47), refunded_qty: 1, returned_qty: 0, refund_amount: 16.99, refund_currency: "EUR", cogs_eur: null } },
    { key: "demo|lost", type: "lost", region: "EU", mp: "DE", ref: "X000DEMO02", sku: "VF-YYPT-44CS", fnsku: "X000DEMO02", asin: "B0BLSJS6FW",
      title: "Canzt Imprägnierspray Schuhe 400ml", qty: 2, amount_eur: 7.8, opens: addDays(t, -34), deadline: addDays(t, 26),
      details: { events: [{ day: addDays(t, -34), qty: 2, fc: "KTW1", country: "PL", ref: "DEMO" }], cogs_eur: 3.9, offset_units: 0 } },
    { key: "demo|fee", type: "fee", region: "EU", mp: "IT", ref: "VF-YYPT-44CS", sku: "VF-YYPT-44CS", asin: "B0BLSJS6FW",
      title: "Canzt Imprägnierspray Schuhe 400ml", qty: 140, amount_eur: 9.8, opens: t, deadline: null,
      details: { amazon: { dims_cm: [24.1, 7.2, 7.0], weight_g: 520, size_tier: "Standard-Paket", fee: 4.21, currency: "EUR" },
        own: { dims_cm: [22.0, 6.6, 6.6], weight_g: 455, fee: 4.14 }, units_90d: 140 } },
  ].map((c) => ({ sku: null, fnsku: null, asin: null, currency: "EUR", ...c }));
}

export async function seedDemo(env) {
  const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM cases").first();
  if (n.n > 0) return;
  for (const c of demoCases()) {
    await env.DB.prepare(`INSERT OR IGNORE INTO cases (key, type, region, mp, ref, sku, fnsku, asin, title, qty, amount_eur, currency, opens, deadline, details, status, demo, created, updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'neu',1,?,?)`)
      .bind(c.key, c.type, c.region, c.mp, c.ref, c.sku, c.fnsku, c.asin, c.title, c.qty, c.amount_eur, c.currency, c.opens, c.deadline, JSON.stringify(c.details), now(), now()).run();
  }
  await env.DB.prepare(`INSERT OR IGNORE INTO shipments (id, name, status, fc, mp, first_seen, closed_seen, updated, items) VALUES (?,?,?,?,?,?,?,?,?)`)
    .bind("FBA15DEMO001", "Beispiel: Palette Raben, Dezember", "CLOSED", "DTM2", "DE", now(), now(), now(),
      JSON.stringify([{ sku: "VF-YYPT-44CS", fnsku: "X000DEMO01", shipped: 240, received: 216 }])).run();
}
