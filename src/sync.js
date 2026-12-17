// Wochenlauf: Berichte bei Amazon anfordern, abholen, speichern, Faelle erkennen
import { ToolError, now, log, getSetting, setSetting, batchRun, all } from "./db.js";
import { MARKETPLACES, mpCode, parseTsv, num, day, regionOf, addDays, today } from "./amazon.js";
import { spapiConfigured, createReport, getReport, downloadReport, refundEvents, listShipments, shipmentItemsByDate } from "./spapi.js";
import { detectCases, mergeRules, DEFAULT_RULES } from "./detect.js";
import { sendDigest } from "./mail.js";

export const DEFAULT_CONFIG = {
  reportMarketplaces: ["DE", "UK"],             // Lager-/Erstattungsberichte (EU-Lagernetz ueber DE, UK getrennt)
  feeMarketplaces: ["DE", "FR", "IT", "ES", "UK"],
  inboundMarketplaces: ["DE", "UK"],
  initialDays: 270,                              // erster Lauf: 9 Monate zurueck
  weeklyDays: 40,                                // danach: letzte 40 Tage (ueberlappend)
  rules: DEFAULT_RULES,
};
export async function loadConfig(env) {
  const c = await getSetting(env, "config");
  return { ...DEFAULT_CONFIG, ...(c || {}), rules: mergeRules(c?.rules) };
}

const REPORTS = {
  ledger: "GET_LEDGER_DETAIL_VIEW_DATA",
  reimb: "GET_FBA_REIMBURSEMENTS_DATA",
  returns: "GET_FBA_FULFILLMENT_CUSTOMER_RETURNS_DATA",
  fees: "GET_FBA_ESTIMATED_FBA_FEES_TXT_DATA",
};

function windows(from, to, size = 30) {
  const out = [];
  for (let s = from; s < to; s = addDays(s, size)) {
    const e = addDays(s, size) < to ? addDays(s, size) : to;
    out.push([s, e]);
  }
  return out;
}

// Neuen Lauf anlegen (Freitag per Cron oder per Knopf)
export async function startRun(env, trigger) {
  if (!spapiConfigured(env)) throw new ToolError("Die Amazon-Zugangsdaten (SPAPI_CLIENT_ID, SPAPI_CLIENT_SECRET, SPAPI_REFRESH_TOKEN) fehlen noch bei Cloudflare.");
  const cur = await getSetting(env, "run");
  if (cur && !cur.done && Date.now() - Date.parse(cur.started) < 24 * 3600e3) return cur;
  const cfg = await loadConfig(env);
  const initial = !(await getSetting(env, "initial_done"));
  const to = today();
  const from = addDays(to, -(initial ? cfg.initialDays : cfg.weeklyDays));
  const jobs = [];
  for (const mp of cfg.reportMarketplaces) {
    jobs.push({ kind: "ledger", mp, s: from, e: to, st: "pending" }); // ein Bericht fuer den ganzen Zeitraum
    for (const kind of ["reimb", "returns"]) for (const [s, e] of windows(from, to, 90)) jobs.push({ kind, mp, s, e, st: "pending" });
  }
  for (const mp of cfg.feeMarketplaces) jobs.push({ kind: "fees", mp, st: "pending" });
  for (const [s, e] of windows(from, to)) jobs.push({ kind: "refunds", s, e, st: "pending" });
  for (const mp of cfg.inboundMarketplaces) jobs.push({ kind: "inbound", mp, s: from, e: to, st: "pending" });
  const run = { id: crypto.randomUUID(), trigger, initial, from, to, started: now(), jobs, done: false };
  await setSetting(env, "run", run);
  await log(env, "info", `Abruf gestartet (${trigger}${initial ? ", erster Lauf über 9 Monate" : ""}): ${jobs.length} Teilschritte`);
  return run;
}

// Einen Teil des Laufs abarbeiten (wird alle 10 Minuten aufgerufen)
export async function tick(env, budgetMs = 8 * 60e3) {
  const run = await getSetting(env, "run");
  if (!run || run.done) return null;
  // Sperre: nie zwei Durchlaeufe gleichzeitig
  const lock = await getSetting(env, "tick_lock");
  if (lock && Date.now() - lock < budgetMs + 90e3) return run;
  await setSetting(env, "tick_lock", Date.now());
  // Haengt ein Teilschritt laenger als 6 Stunden (z. B. dauerhafte Drosselung), wird er uebersprungen,
  // damit die Faelle trotzdem berechnet werden. Der naechste Freitagslauf holt die Daten nach.
  if (Date.now() - Date.parse(run.started) > 6 * 3600e3) {
    for (const j of run.jobs) if (j.st !== "done" && j.st !== "failed") { j.st = "failed"; j.err = `übersprungen nach 6 Stunden: ${j.err || "keine Antwort von Amazon"}`; }
  }
  // Aeltere Laeufe: offene Bestandsprotokoll-Monate je Marktplatz zu einem Bericht zusammenfassen
  for (const mp of [...new Set(run.jobs.filter((j) => j.kind === "ledger" && j.st === "pending").map((j) => j.mp))]) {
    const open = run.jobs.filter((j) => j.kind === "ledger" && j.mp === mp && j.st === "pending");
    if (open.length > 1) {
      run.jobs = run.jobs.filter((j) => !open.includes(j));
      run.jobs.push({ kind: "ledger", mp, s: open.map((j) => j.s).sort()[0], e: open.map((j) => j.e).sort().pop(), st: "pending" });
    }
  }
  const t0 = Date.now();
  const deadline = t0 + budgetMs;
  let created = 0;
  const throttled = [];
  await setSetting(env, "last_tick", { ts: now(), phase: "gestartet" });
  for (const job of run.jobs) {
    if (Date.now() - t0 > budgetMs) break;
    if (job.st === "done" || job.st === "failed") continue;
    try {
      if (job.kind === "refunds") { await doRefunds(env, job, deadline); }
      else if (job.kind === "inbound") { await doInbound(env, job, deadline); }
      else if (job.st === "pending") {
        if (created >= 8) continue; // Amazon: etwa ein neuer Bericht pro Minute
        const mpId = MARKETPLACES[job.mp].id;
        const withDates = job.kind !== "fees";
        job.reportId = await createReport(env, REPORTS[job.kind], [mpId], withDates ? job.s + "T00:00:00Z" : null, withDates ? job.e + "T00:00:00Z" : null);
        job.st = "requested"; created++;
      } else if (job.st === "requested") {
        const r = await getReport(env, job.reportId);
        if (r.processingStatus === "DONE") {
          const text = await downloadReport(env, r.reportDocumentId);
          job.rows = await ingest(env, job, parseTsv(text));
          job.st = "done";
        } else if (r.processingStatus === "CANCELLED") { job.st = "done"; job.rows = 0; } // keine Daten im Zeitraum
        else if (r.processingStatus === "FATAL") { job.st = "failed"; job.err = "Amazon konnte den Bericht nicht erstellen"; }
      }
    } catch (e) {
      job.err = e.message;
      if (e.status === 429) {
        // Drosselung durch Amazon: kein Fehlversuch, in diesem Durchlauf keine neuen Berichte mehr
        throttled.push(`${job.kind} ${job.mp || ""}`.trim());
        if (job.st === "pending" && !["refunds", "inbound"].includes(job.kind)) created = 99;
        await setSetting(env, "run", run);
        continue;
      }
      if (/TTL|next token/i.test(e.message)) { job.next = null; await setSetting(env, "run", run); continue; } // Seiten-Token abgelaufen: Zeitraum neu beginnen
      job.tries = (job.tries || 0) + 1;
      if (job.tries >= 5) job.st = "failed";
      await log(env, "fehler", `${job.kind} ${job.mp || ""} ${job.s || ""}: ${e.message}`);
      if (/LWA|Berechtigung/.test(e.message)) break;
    }
    await setSetting(env, "run", run);
  }
  const open = run.jobs.filter((j) => j.st !== "done" && j.st !== "failed").length;
  await setSetting(env, "last_tick", { ts: now(), open, created, throttled, ms: Date.now() - t0 });
  if (throttled.length) await log(env, "info", `Amazon drosselt (${throttled.join(", ")}) – nächster Versuch in 10 Minuten. Offen: ${open}`);
  if (!open) await finishRun(env, run);
  else await setSetting(env, "run", run);
  await setSetting(env, "tick_lock", 0);
  return run;
}

async function finishRun(env, run) {
  const failed = run.jobs.filter((j) => j.st === "failed");
  if (run.initial && failed.length < run.jobs.length / 2) await setSetting(env, "initial_done", true);
  await env.DB.prepare("DELETE FROM cases WHERE demo = 1").run();
  await env.DB.prepare("DELETE FROM shipments WHERE id = 'FBA15DEMO001'").run();
  const res = await evaluate(env);
  run.done = true; run.finished = now(); run.result = { ...res, failed: failed.length };
  await setSetting(env, "run", run);
  await setSetting(env, "last_run", { finished: run.finished, ...run.result });
  await log(env, failed.length ? "warnung" : "info", `Abruf fertig: ${res.neu} neue Fälle, ${res.aktualisiert} aktualisiert, ${res.erstattet} als erstattet erkannt${failed.length ? `, ${failed.length} Teilschritte fehlgeschlagen` : ""}`);
  await sendDigest(env).catch((e) => log(env, "fehler", "Freitags-Mail: " + e.message));
}

// ---------- Berichte speichern ----------
async function ingest(env, job, rows) {
  const st = [];
  const P = (sql, ...b) => st.push(env.DB.prepare(sql).bind(...b));
  if (job.kind === "ledger") {
    const cfg = await loadConfig(env);
    const codes = new Set([...cfg.rules.lostCodes, ...cfg.rules.foundCodes, ...cfg.rules.damagedCodes]);
    const shipped = new Map();
    for (const r of rows) {
      const d = day(r.date || r.datetime);
      const fnsku = r.fnsku;
      if (!d || !fnsku) continue;
      const qty = Math.round(num(r.quantity));
      const type = (r.eventtype || "").toLowerCase();
      if (type === "adjustments" && codes.has(r.reason)) {
        const k = [d, fnsku, r.reason, r.referenceid, r.fulfillmentcenter, r.country, qty, r.disposition].join("|");
        P(`INSERT OR IGNORE INTO ledger_adj (k, day, fnsku, sku, asin, title, reason, qty, fc, country, region, ref) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          k, d, fnsku, r.msku || null, r.asin || null, (r.title || "").slice(0, 200), r.reason, qty, r.fulfillmentcenter || null, r.country || null, regionOf(r.country), r.referenceid || null);
      } else if (type === "shipments" && qty < 0) {
        const k = `${fnsku}|${r.country || "?"}|${d}`;
        shipped.set(k, (shipped.get(k) || 0) - qty);
      }
    }
    for (const [k, units] of shipped) {
      const [fnsku, country, d] = k.split("|");
      P("INSERT OR REPLACE INTO units_shipped (fnsku, country, day, units) VALUES (?,?,?,?)", fnsku, country, d, units);
    }
  } else if (job.kind === "reimb") {
    for (const r of rows) {
      if (!r.reimbursementid) continue;
      P(`INSERT OR REPLACE INTO reimbursements (k, id, day, case_id, order_id, reason, sku, fnsku, asin, title, currency, per_unit, total, qty_cash, qty_inv, qty_total, mp)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        `${r.reimbursementid}|${r.sku}|${r.condition || ""}`, r.reimbursementid, day(r.approvaldate), r.caseid || null, r.amazonorderid || null, r.reason || null,
        r.sku || null, r.fnsku || null, r.asin || null, (r.productname || "").slice(0, 200), r.currencyunit || null, num(r.amountperunit), num(r.amounttotal),
        Math.round(num(r.quantityreimbursedcash)), Math.round(num(r.quantityreimbursedinventory)), Math.round(num(r.quantityreimbursedtotal)),
        r.currencyunit === "GBP" ? "UK" : job.mp);
    }
  } else if (job.kind === "returns") {
    for (const r of rows) {
      if (!r.orderid) continue;
      const d = day(r.returndate);
      P(`INSERT OR IGNORE INTO returns (k, day, order_id, sku, fnsku, asin, qty, disposition, reason, status, lpn) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [r.orderid, r.sku, r.licenseplatenumber, d, r.quantity].join("|"), d, r.orderid, r.sku || null, r.fnsku || null, r.asin || null,
        Math.round(num(r.quantity)) || 1, r.detaileddisposition || null, r.reason || null, r.status || null, r.licenseplatenumber || null);
    }
  } else if (job.kind === "fees") {
    for (const r of rows) {
      if (!r.sku) continue;
      const store = mpCode(r.amazonstore) || job.mp;
      P(`INSERT OR REPLACE INTO fee_preview (sku, store, fnsku, asin, title, longest, median, shortest, dim_unit, weight, weight_unit, size_tier, fee, currency, updated)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        r.sku, store, r.fnsku || null, r.asin || null, (r.productname || "").slice(0, 200), num(r.longestside), num(r.medianside), num(r.shortestside),
        r.unitofdimension || null, num(r.itempackageweight), r.unitofweight || null, r.productsizetier || null,
        num(r.expectedfulfillmentfeeperunit || r.expecteddomesticfulfilmentfeeperunit || r.expecteddomesticfulfillmentfeeperunit || r.expectedfbafeeperunit), r.currency || null, now());
    }
  }
  await batchRun(env, st);
  return rows.length;
}

async function doRefunds(env, job, deadline = Infinity) {
  for (let i = 0; i < 200; i++) {
    if (Date.now() > deadline) return;
    if (i > 0 && !env.TEST_SPAPI_URL) await new Promise((r) => setTimeout(r, 2100));
    const { events, shipments, next } = await refundEvents(env, job.s + "T00:00:00Z", job.e + "T00:00:00Z", job.next);
    const st = [];
    // Versandgebuehr (FBA) je Bestellung und SKU
    for (const ev of shipments) {
      const mp = mpCode(ev.MarketplaceName) || "DE";
      for (const it of ev.ShipmentItemList || []) {
        const fees = (it.ItemFeeList || []).filter((f) => /^FBA(PerUnit)?Fulfillment(Fee)?$|^FBAPerUnitFulfillmentFee$/i.test(f.FeeType || ""));
        if (!fees.length || !it.SellerSKU) continue;
        const total = Math.abs(fees.reduce((a, f) => a + Number(f.FeeAmount?.CurrencyAmount || 0), 0));
        const qty = Math.max(1, Math.abs(it.QuantityShipped || 1));
        st.push(env.DB.prepare("INSERT OR IGNORE INTO order_fees (k, day, order_id, sku, mp, qty, fee_unit, currency) VALUES (?,?,?,?,?,?,?,?)")
          .bind(`${ev.AmazonOrderId}|${it.SellerSKU}|${it.OrderItemId || ""}`, day(ev.PostedDate), ev.AmazonOrderId, it.SellerSKU, mp, qty,
            Math.round((total / qty) * 100) / 100, fees[0].FeeAmount?.CurrencyCode || MARKETPLACES[mp]?.currency));
      }
    }
    for (const ev of events) {
      const mp = mpCode(ev.MarketplaceName) || "DE";
      for (const it of ev.ShipmentItemAdjustmentList || []) {
        const principal = (it.ItemChargeAdjustmentList || []).filter((c) => c.ChargeType === "Principal");
        const amount = principal.reduce((s, c) => s + Number(c.ChargeAmount?.CurrencyAmount || 0), 0);
        const currency = principal[0]?.ChargeAmount?.CurrencyCode || MARKETPLACES[mp]?.currency;
        st.push(env.DB.prepare("INSERT OR IGNORE INTO refunds (k, day, order_id, sku, qty, amount, currency, mp) VALUES (?,?,?,?,?,?,?,?)")
          .bind(`${ev.AmazonOrderId}|${it.OrderAdjustmentItemId || it.SellerSKU}|${ev.PostedDate}`, day(ev.PostedDate), ev.AmazonOrderId, it.SellerSKU,
            Math.abs(it.QuantityShipped || 1), Math.abs(amount), currency, mp));
      }
    }
    await batchRun(env, st);
    job.rows = (job.rows || 0) + st.length;
    job.next = next;
    if (!next) { job.st = "done"; return; }
  }
}

async function doInbound(env, job, deadline = Infinity) {
  const mpId = MARKETPLACES[job.mp].id;
  const after = job.s + "T00:00:00Z", before = job.e + "T23:59:59Z";
  // 1) Sendungskoepfe (Status, Lager, Name)
  if (!job.phase || job.phase === "heads") {
    for (let i = 0; i < 50; i++) {
      if (Date.now() > deadline) return;
      const { shipments, next } = await listShipments(env, mpId, after, before, job.next);
      for (const s of shipments) {
        const prev = await env.DB.prepare("SELECT first_seen, closed_seen, items FROM shipments WHERE id = ?").bind(s.ShipmentId).first();
        const closed = s.ShipmentStatus === "CLOSED" ? prev?.closed_seen || now() : prev?.closed_seen || null;
        await env.DB.prepare(`INSERT INTO shipments (id, name, status, fc, mp, first_seen, closed_seen, updated, items) VALUES (?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET name=excluded.name, status=excluded.status, fc=excluded.fc, closed_seen=excluded.closed_seen, updated=excluded.updated`)
          .bind(s.ShipmentId, s.ShipmentName || null, s.ShipmentStatus, s.DestinationFulfillmentCenterId || null, job.mp, prev?.first_seen || now(), closed, now(), prev?.items || "[]").run();
      }
      job.rows = (job.rows || 0) + shipments.length;
      job.next = next;
      if (!next) break;
      if (!env.TEST_SPAPI_URL) await new Promise((r) => setTimeout(r, 600));
    }
    if (job.next) return;
    job.phase = "items";
  }
  // 2) Artikel aller Sendungen im Zeitraum (eine Abfrage fuer viele Sendungen)
  for (let i = 0; i < 100; i++) {
    if (Date.now() > deadline) return;
    const { items, next } = await shipmentItemsByDate(env, mpId, after, before, job.next);
    const byShip = new Map();
    for (const it of items) {
      if (!it.ShipmentId) continue;
      if (!byShip.has(it.ShipmentId)) byShip.set(it.ShipmentId, []);
      byShip.get(it.ShipmentId).push({ sku: it.SellerSKU, fnsku: it.FulfillmentNetworkSKU, shipped: it.QuantityShipped || 0, received: it.QuantityReceived || 0 });
    }
    for (const [id, list] of byShip) {
      const prev = await env.DB.prepare("SELECT items FROM shipments WHERE id = ?").bind(id).first();
      if (!prev) continue;
      const merged = new Map(JSON.parse(prev.items || "[]").map((x) => [x.sku, x]));
      for (const x of list) merged.set(x.sku, x);
      await env.DB.prepare("UPDATE shipments SET items = ?, updated = ? WHERE id = ?").bind(JSON.stringify([...merged.values()]), now(), id).run();
    }
    job.next = next;
    if (!next) { job.st = "done"; return; }
    if (!env.TEST_SPAPI_URL) await new Promise((r) => setTimeout(r, 600));
  }
}

// ---------- Faelle berechnen und speichern ----------
export async function evaluate(env) {
  const cfg = await loadConfig(env);
  const products = {}, skuByFnsku = {}, fnskuBySku = {};
  for (const p of await all(env, "SELECT * FROM products")) {
    products[p.sku] = { ...p, own_fee: p.own_fee ? JSON.parse(p.own_fee) : null };
  }
  for (const f of await all(env, "SELECT sku, fnsku, asin, title FROM fee_preview")) {
    if (f.fnsku) { skuByFnsku[f.fnsku] = f.sku; fnskuBySku[f.sku] = f.fnsku; }
    products[f.sku] = products[f.sku] || {};
    products[f.sku].asin = products[f.sku].asin || f.asin;
    products[f.sku].title = products[f.sku].title || f.title;
  }
  const since90 = addDays(today(), -90);
  const unitsShipped = {};
  for (const u of await all(env, "SELECT fnsku, country, SUM(units) AS units FROM units_shipped WHERE day >= ? GROUP BY fnsku, country", since90)) {
    unitsShipped[`${u.fnsku}|${u.country}`] = u.units;
  }
  const externalRefs = new Set();
  for (const e of await all(env, "SELECT refs FROM external_claims")) for (const r of JSON.parse(e.refs)) externalRefs.add(r);
  const data = {
    today: today(), products, skuByFnsku, fnskuBySku, unitsShipped, externalRefs,
    ledgerAdj: await all(env, "SELECT * FROM ledger_adj"),
    reimbursements: await all(env, "SELECT * FROM reimbursements"),
    returns: await all(env, "SELECT * FROM returns"),
    refunds: await all(env, "SELECT * FROM refunds WHERE day >= ?", addDays(today(), -cfg.rules.returnsToDays - 10)),
    shipments: (await all(env, "SELECT * FROM shipments")).map((s) => ({ ...s, items: JSON.parse(s.items) })),
    feePreview: await all(env, "SELECT * FROM fee_preview"),
    orderFees: await all(env, "SELECT day, order_id, sku, mp, qty, fee_unit, currency FROM order_fees WHERE day >= ?", addDays(today(), -cfg.rules.feeOrderWindowDays - 31)),
  };
  const found = detectCases(data, cfg.rules);
  const res = await upsertCases(env, found);
  res.erstattet = await matchReimbursements(env);
  return res;
}

export async function upsertCases(env, found) {
  const existing = new Map((await all(env, "SELECT key, status FROM cases WHERE demo = 0")).map((r) => [r.key, r.status]));
  const st = [];
  let neu = 0, aktualisiert = 0;
  const seen = new Set();
  for (const c of found) {
    seen.add(c.key);
    const status = existing.get(c.key);
    const vals = [c.type, c.region, c.mp, c.ref, c.sku, c.fnsku, c.asin, c.title, c.qty, c.amount_eur, c.currency, c.opens, c.deadline, JSON.stringify(c.details)];
    if (!status) {
      neu++;
      st.push(env.DB.prepare(`INSERT INTO cases (key, type, region, mp, ref, sku, fnsku, asin, title, qty, amount_eur, currency, opens, deadline, details, status, created, updated)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'neu',?,?)`).bind(c.key, ...vals, now(), now()));
    } else if (status === "neu" || status === "freigegeben") {
      aktualisiert++;
      st.push(env.DB.prepare(`UPDATE cases SET type=?, region=?, mp=?, ref=?, sku=?, fnsku=?, asin=?, title=?, qty=?, amount_eur=?, currency=?, opens=?, deadline=?, details=?, updated=? WHERE key=?`)
        .bind(...vals, now(), c.key));
    }
  }
  // Offene Faelle, die nicht mehr auftauchen: Amazon hat gefunden/erstattet oder die Frist ist vorbei
  for (const [key, status] of existing) {
    if ((status === "neu" || status === "freigegeben") && !seen.has(key)) {
      st.push(env.DB.prepare("UPDATE cases SET status='erledigt', note=COALESCE(note,'') || ?, updated=? WHERE key=?")
        .bind("Automatisch geschlossen: Amazon hat die Ware gefunden oder selbst erstattet, oder die Frist ist abgelaufen. ", now(), key));
    }
  }
  await batchRun(env, st);
  return { neu, aktualisiert };
}

// Eingereichte Faelle mit dem Erstattungsbericht abgleichen (ueber die Amazon-Fall-ID)
export async function matchReimbursements(env) {
  const open = await all(env, "SELECT key, amazon_case_id FROM cases WHERE amazon_case_id IS NOT NULL AND status IN ('eingereicht','rueckfrage')");
  const cfg = await loadConfig(env);
  let n = 0;
  for (const c of open) {
    const rows = await all(env, "SELECT total, currency, day FROM reimbursements WHERE case_id = ?", c.amazon_case_id);
    if (!rows.length) continue;
    const sum = rows.reduce((s, r) => s + r.total * (cfg.rules.fx[r.currency] ?? 1), 0);
    const last = rows.map((r) => r.day).sort().pop();
    await env.DB.prepare("UPDATE cases SET status='erstattet', reimbursed_eur=?, reimbursed_at=?, updated=? WHERE key=?").bind(Math.round(sum * 100) / 100, last, now(), c.key).run();
    n++;
  }
  return n;
}
