var __defProp = Object.defineProperty;
var __name = (target, value) => __defProp(target, "name", { value, configurable: true });

// src/auth.js
var certCache = { at: 0, keys: [] };
function b64urlToBytes(s) {
  s = s.replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  return Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
}
__name(b64urlToBytes, "b64urlToBytes");
async function keys(team, env) {
  if (Date.now() - certCache.at < 36e5 && certCache.keys.length) return certCache.keys;
  const r = await fetch(env.TEST_ACCESS_CERTS || `https://${team}/cdn-cgi/access/certs`);
  const j = await r.json();
  certCache = { at: Date.now(), keys: j.keys || [] };
  return certCache.keys;
}
__name(keys, "keys");
async function verifyAccess(request, env) {
  if (env.DEV_OHNE_LOGIN === "1") return { email: "dev@lokal" };
  const team = (env.ACCESS_TEAM_DOMAIN || "").replace(/^https?:\/\//, "").replace(/\/$/, "");
  if (!team || !env.ACCESS_AUD) return null;
  const jwt = request.headers.get("Cf-Access-Jwt-Assertion");
  if (!jwt) return null;
  const [h, p, sig] = jwt.split(".");
  if (!sig) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlToBytes(h)));
    const payload = JSON.parse(new TextDecoder().decode(b64urlToBytes(p)));
    const jwk = (await keys(team, env)).find((k) => k.kid === header.kid);
    if (!jwk) return null;
    const key = await crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]);
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, b64urlToBytes(sig), new TextEncoder().encode(`${h}.${p}`));
    if (!ok) return null;
    const aud = Array.isArray(payload.aud) ? payload.aud : [payload.aud];
    if (!aud.includes(env.ACCESS_AUD)) return null;
    if (payload.exp && payload.exp * 1e3 < Date.now()) return null;
    if (payload.iss && payload.iss !== `https://${team}`) return null;
    return { email: payload.email || "?" };
  } catch {
    return null;
  }
}
__name(verifyAccess, "verifyAccess");

// src/schema.js
var SCHEMA = [
  // Rohdaten von Amazon (nur was fuer die Erkennung gebraucht wird)
  `CREATE TABLE IF NOT EXISTS ledger_adj ( k TEXT PRIMARY KEY, day TEXT NOT NULL, fnsku TEXT NOT NULL, sku TEXT, asin TEXT, title TEXT,
     reason TEXT NOT NULL, qty INTEGER NOT NULL, fc TEXT, country TEXT, region TEXT NOT NULL, ref TEXT )`,
  "CREATE INDEX IF NOT EXISTS idx_ledger_adj ON ledger_adj(region, fnsku, day)",
  "CREATE TABLE IF NOT EXISTS units_shipped ( fnsku TEXT NOT NULL, country TEXT NOT NULL, day TEXT NOT NULL, units INTEGER NOT NULL, PRIMARY KEY (fnsku, country, day) )",
  `CREATE TABLE IF NOT EXISTS reimbursements ( k TEXT PRIMARY KEY, id TEXT NOT NULL, day TEXT NOT NULL, case_id TEXT, order_id TEXT, reason TEXT,
     sku TEXT, fnsku TEXT, asin TEXT, title TEXT, currency TEXT, per_unit REAL, total REAL, qty_cash INTEGER, qty_inv INTEGER, qty_total INTEGER, mp TEXT )`,
  "CREATE INDEX IF NOT EXISTS idx_reimb_fnsku ON reimbursements(fnsku, reason)",
  "CREATE INDEX IF NOT EXISTS idx_reimb_order ON reimbursements(order_id)",
  "CREATE INDEX IF NOT EXISTS idx_reimb_case ON reimbursements(case_id)",
  `CREATE TABLE IF NOT EXISTS returns ( k TEXT PRIMARY KEY, day TEXT NOT NULL, order_id TEXT NOT NULL, sku TEXT, fnsku TEXT, asin TEXT, qty INTEGER NOT NULL,
     disposition TEXT, reason TEXT, status TEXT, lpn TEXT )`,
  "CREATE INDEX IF NOT EXISTS idx_returns_order ON returns(order_id, sku)",
  `CREATE TABLE IF NOT EXISTS refunds ( k TEXT PRIMARY KEY, day TEXT NOT NULL, order_id TEXT NOT NULL, sku TEXT NOT NULL, qty INTEGER NOT NULL,
     amount REAL, currency TEXT, mp TEXT )`,
  "CREATE INDEX IF NOT EXISTS idx_refunds_order ON refunds(order_id, sku)",
  `CREATE TABLE IF NOT EXISTS fee_preview ( sku TEXT NOT NULL, store TEXT NOT NULL, fnsku TEXT, asin TEXT, title TEXT, longest REAL, median REAL, shortest REAL,
     dim_unit TEXT, weight REAL, weight_unit TEXT, size_tier TEXT, fee REAL, currency TEXT, updated TEXT, PRIMARY KEY (sku, store) )`,
  `CREATE TABLE IF NOT EXISTS shipments ( id TEXT PRIMARY KEY, name TEXT, status TEXT, fc TEXT, mp TEXT, first_seen TEXT NOT NULL, closed_seen TEXT,
     updated TEXT NOT NULL, items TEXT NOT NULL DEFAULT '[]' )`,
  // Eigene Daten
  "CREATE TABLE IF NOT EXISTS products ( sku TEXT PRIMARY KEY, title TEXT, cogs_eur REAL, len_cm REAL, wid_cm REAL, hei_cm REAL, weight_g REAL, own_fee TEXT, updated TEXT )",
  `CREATE TABLE IF NOT EXISTS documents ( id INTEGER PRIMARY KEY AUTOINCREMENT, kind TEXT NOT NULL, shipment_id TEXT, invoice_id INTEGER, filename TEXT NOT NULL,
     content_type TEXT, size INTEGER, r2_key TEXT NOT NULL, created TEXT NOT NULL, created_by TEXT )`,
  "CREATE INDEX IF NOT EXISTS idx_docs_ship ON documents(shipment_id)",
  "CREATE TABLE IF NOT EXISTS invoices ( id INTEGER PRIMARY KEY AUTOINCREMENT, supplier TEXT, number TEXT, day TEXT, note TEXT, created TEXT NOT NULL )",
  "CREATE TABLE IF NOT EXISTS invoice_shipments ( invoice_id INTEGER NOT NULL, shipment_id TEXT NOT NULL, PRIMARY KEY (invoice_id, shipment_id) )",
  // Faelle
  `CREATE TABLE IF NOT EXISTS cases ( key TEXT PRIMARY KEY, type TEXT NOT NULL, region TEXT, mp TEXT, ref TEXT, sku TEXT, fnsku TEXT, asin TEXT, title TEXT,
     qty INTEGER, amount_eur REAL, currency TEXT, opens TEXT, deadline TEXT, details TEXT NOT NULL DEFAULT '{}',
     status TEXT NOT NULL DEFAULT 'neu', amazon_case_id TEXT, submitted_at TEXT, reimbursed_eur REAL, reimbursed_at TEXT, note TEXT,
     last_mail TEXT, demo INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL, updated TEXT NOT NULL, notified INTEGER NOT NULL DEFAULT 0 )`,
  "CREATE INDEX IF NOT EXISTS idx_cases_status ON cases(status, deadline)",
  "CREATE INDEX IF NOT EXISTS idx_cases_amz ON cases(amazon_case_id)",
  "CREATE TABLE IF NOT EXISTS external_claims ( k TEXT PRIMARY KEY, source TEXT NOT NULL, refs TEXT NOT NULL, raw TEXT, created TEXT NOT NULL )",
  // Posteingang (weitergeleitete Amazon-Mails), Einstellungen, Protokoll
  "CREATE TABLE IF NOT EXISTS inbox ( id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, mail_from TEXT, subject TEXT, case_id TEXT, verdict TEXT, snippet TEXT )",
  "CREATE TABLE IF NOT EXISTS settings ( key TEXT PRIMARY KEY, value TEXT NOT NULL )",
  "CREATE TABLE IF NOT EXISTS log ( id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, level TEXT NOT NULL, msg TEXT NOT NULL )"
];
var ready = false;
async function ensureSchema(env) {
  if (ready) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  ready = true;
}
__name(ensureSchema, "ensureSchema");

// src/db.js
var now = /* @__PURE__ */ __name(() => (/* @__PURE__ */ new Date()).toISOString(), "now");
var ToolError = class extends Error {
  static {
    __name(this, "ToolError");
  }
};
async function getSetting(env, key, fallback = null) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row ? JSON.parse(row.value) : fallback;
}
__name(getSetting, "getSetting");
async function setSetting(env, key, value) {
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").bind(key, JSON.stringify(value)).run();
}
__name(setSetting, "setSetting");
async function log(env, level, msg) {
  console.log(`[${level}] ${msg}`);
  try {
    await env.DB.prepare("INSERT INTO log (ts, level, msg) VALUES (?, ?, ?)").bind(now(), level, String(msg).slice(0, 2e3)).run();
    await env.DB.prepare("DELETE FROM log WHERE id < (SELECT MAX(id) - 3000 FROM log)").run();
  } catch (e) {
    console.log("log failed", e);
  }
}
__name(log, "log");
async function batchRun(env, statements, size = 80) {
  for (let i = 0; i < statements.length; i += size) await env.DB.batch(statements.slice(i, i + size));
}
__name(batchRun, "batchRun");
async function all(env, sql, ...binds) {
  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  return results;
}
__name(all, "all");

// src/spapi.js
var spapiConfigured = /* @__PURE__ */ __name((env) => !!(env.SPAPI_CLIENT_ID && env.SPAPI_CLIENT_SECRET && env.SPAPI_REFRESH_TOKEN), "spapiConfigured");
var endpoint = /* @__PURE__ */ __name((env) => env.TEST_SPAPI_URL || "https://sellingpartnerapi-eu.amazon.com", "endpoint");
var lwaUrl = /* @__PURE__ */ __name((env) => env.TEST_LWA_URL || "https://api.amazon.com/auth/o2/token", "lwaUrl");
async function accessToken(env) {
  const c = await getSetting(env, "token:lwa");
  if (c && c.exp > Date.now() + 12e4) return c.token;
  const r = await fetch(lwaUrl(env), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: env.SPAPI_REFRESH_TOKEN,
      client_id: env.SPAPI_CLIENT_ID,
      client_secret: env.SPAPI_CLIENT_SECRET
    })
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new ToolError(`Amazon-Anmeldung (LWA) fehlgeschlagen: HTTP ${r.status} ${j.error || ""} ${j.error_description || ""}`.trim());
  await setSetting(env, "token:lwa", { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1e3 });
  return j.access_token;
}
__name(accessToken, "accessToken");
var sleep = /* @__PURE__ */ __name((ms) => new Promise((r) => setTimeout(r, ms)), "sleep");
async function sp(env, method, path, { query, body } = {}) {
  const url = new URL(endpoint(env) + path);
  for (const [k, v] of Object.entries(query || {})) if (v !== void 0 && v !== null) url.searchParams.set(k, Array.isArray(v) ? v.join(",") : v);
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(url, {
      method,
      headers: { "x-amz-access-token": await accessToken(env), "Content-Type": "application/json", "User-Agent": "canzt-erstattung/1.0 (Language=JavaScript)" },
      body: body ? JSON.stringify(body) : void 0
    });
    if (r.status === 429 || r.status >= 500) {
      if (attempt === 3) throw new ToolError(`Amazon antwortet mit HTTP ${r.status} (${path}). Der n\xE4chste Durchlauf versucht es erneut.`);
      await sleep(env.TEST_SPAPI_URL ? 10 : 2e3 * (attempt + 1));
      continue;
    }
    const text = await r.text();
    let j = {};
    try {
      j = text ? JSON.parse(text) : {};
    } catch {
      j = { raw: text.slice(0, 500) };
    }
    if (!r.ok) {
      const msg = (j.errors || []).map((e) => `${e.code}: ${e.message}`).join("; ") || text.slice(0, 300);
      if (r.status === 403) throw new ToolError(`Keine Berechtigung bei Amazon f\xFCr ${path} (${msg}). Pr\xFCfen, ob die App die n\xF6tige Rolle hat und autorisiert ist.`);
      throw new ToolError(`Amazon-Fehler HTTP ${r.status} bei ${path}: ${msg}`);
    }
    return j;
  }
}
__name(sp, "sp");
async function createReport(env, reportType, marketplaceIds, start, end) {
  const body = { reportType, marketplaceIds };
  if (start) body.dataStartTime = start;
  if (end) body.dataEndTime = end;
  const j = await sp(env, "POST", "/reports/2021-06-30/reports", { body });
  return j.reportId;
}
__name(createReport, "createReport");
async function getReport(env, reportId) {
  return sp(env, "GET", `/reports/2021-06-30/reports/${reportId}`);
}
__name(getReport, "getReport");
async function downloadReport(env, documentId) {
  const doc = await sp(env, "GET", `/reports/2021-06-30/documents/${documentId}`);
  const r = await fetch(doc.url);
  if (!r.ok) throw new ToolError(`Berichtsdatei konnte nicht geladen werden (HTTP ${r.status}).`);
  let stream = r.body;
  if (doc.compressionAlgorithm === "GZIP") stream = stream.pipeThrough(new DecompressionStream("gzip"));
  const buf = new Uint8Array(await new Response(stream).arrayBuffer());
  const utf = new TextDecoder("utf-8").decode(buf);
  return utf.includes("\uFFFD") ? new TextDecoder("windows-1252").decode(buf) : utf;
}
__name(downloadReport, "downloadReport");
async function refundEvents(env, after, before, nextToken) {
  const query = nextToken ? { NextToken: nextToken } : { PostedAfter: after, PostedBefore: before, MaxResultsPerPage: 100 };
  const j = await sp(env, "GET", "/finances/v0/financialEvents", { query });
  const p = j.payload || {};
  return { events: p.FinancialEvents?.RefundEventList || [], next: p.NextToken || null };
}
__name(refundEvents, "refundEvents");
var SHIP_STATUS = ["WORKING", "SHIPPED", "RECEIVING", "CANCELLED", "DELETED", "CLOSED", "ERROR", "IN_TRANSIT", "DELIVERED", "CHECKED_IN"];
async function listShipments(env, marketplaceId, after, before, nextToken) {
  const query = nextToken ? { QueryType: "NEXT_TOKEN", NextToken: nextToken, MarketplaceId: marketplaceId } : { QueryType: "DATE_RANGE", LastUpdatedAfter: after, LastUpdatedBefore: before, ShipmentStatusList: SHIP_STATUS, MarketplaceId: marketplaceId };
  const j = await sp(env, "GET", "/fba/inbound/v0/shipments", { query });
  return { shipments: j.payload?.ShipmentData || [], next: j.payload?.NextToken || null };
}
__name(listShipments, "listShipments");
async function shipmentItems(env, marketplaceId, shipmentId) {
  const items = [];
  let next = null;
  do {
    const query = next ? { QueryType: "NEXT_TOKEN", NextToken: next, MarketplaceId: marketplaceId } : { MarketplaceId: marketplaceId };
    const j = await sp(env, "GET", `/fba/inbound/v0/shipments/${encodeURIComponent(shipmentId)}/items`, { query });
    items.push(...j.payload?.ItemData || []);
    next = j.payload?.NextToken || null;
  } while (next);
  return items;
}
__name(shipmentItems, "shipmentItems");

// src/amazon.js
var MARKETPLACES = {
  DE: { id: "A1PA6795UKMFR9", domain: "amazon.de", sc: "https://sellercentral.amazon.de", currency: "EUR", region: "EU" },
  FR: { id: "A13V1IB3VIYZZH", domain: "amazon.fr", sc: "https://sellercentral.amazon.fr", currency: "EUR", region: "EU" },
  IT: { id: "APJ6JRA9NG5V4", domain: "amazon.it", sc: "https://sellercentral.amazon.it", currency: "EUR", region: "EU" },
  ES: { id: "A1RKKUPIHCS9HS", domain: "amazon.es", sc: "https://sellercentral.amazon.es", currency: "EUR", region: "EU" },
  NL: { id: "A1805IZSGTT6HS", domain: "amazon.nl", sc: "https://sellercentral.amazon.nl", currency: "EUR", region: "EU" },
  BE: { id: "AMEN7PMS3EDWL", domain: "amazon.com.be", sc: "https://sellercentral.amazon.com.be", currency: "EUR", region: "EU" },
  IE: { id: "A28R8C7NBKEWEA", domain: "amazon.ie", sc: "https://sellercentral.amazon.ie", currency: "EUR", region: "EU" },
  SE: { id: "A2NODRKZP88ZB9", domain: "amazon.se", sc: "https://sellercentral.amazon.se", currency: "SEK", region: "EU" },
  PL: { id: "A1C3SOZRARQ6R3", domain: "amazon.pl", sc: "https://sellercentral.amazon.pl", currency: "PLN", region: "EU" },
  UK: { id: "A1F83G8C2ARO7P", domain: "amazon.co.uk", sc: "https://sellercentral.amazon.co.uk", currency: "GBP", region: "UK" }
};
var BY_ID = Object.fromEntries(Object.entries(MARKETPLACES).map(([k, v]) => [v.id, k]));
function mpCode(s) {
  if (!s) return null;
  const t = String(s).trim().toLowerCase();
  if (t === "gb" || t === "uk") return "UK";
  const up = t.toUpperCase();
  if (MARKETPLACES[up]) return up;
  for (const [k, v] of Object.entries(MARKETPLACES)) if (t === v.domain || t.endsWith(v.domain) || t === "www." + v.domain) return k;
  return BY_ID[s] || null;
}
__name(mpCode, "mpCode");
var regionOf = /* @__PURE__ */ __name((country) => ["GB", "UK"].includes(String(country || "").toUpperCase()) ? "UK" : "EU", "regionOf");
var norm = /* @__PURE__ */ __name((h) => String(h || "").toLowerCase().replace(/[^a-z0-9]/g, ""), "norm");
function parseTsv(text) {
  const lines = String(text || "").replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.length);
  if (!lines.length) return [];
  const head = lines[0].split("	").map(norm);
  return lines.slice(1).map((line) => {
    const cells = line.split("	");
    const row = {};
    head.forEach((h, i) => {
      row[h] = (cells[i] ?? "").replace(/^"|"$/g, "").trim();
    });
    return row;
  });
}
__name(parseTsv, "parseTsv");
function num(v) {
  if (v === void 0 || v === null || v === "") return 0;
  let s = String(v).trim();
  if (/^-?\d{1,3}(\.\d{3})*,\d+$/.test(s) || /^-?\d+,\d+$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");
  else s = s.replace(/,/g, "");
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}
__name(num, "num");
function day(v) {
  if (!v) return null;
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})/);
  if (m) {
    const [a, b] = s.includes(".") ? [m[1], m[2]] : [m[2], m[1]];
    return `${m[3]}-${b.padStart(2, "0")}-${a.padStart(2, "0")}`;
  }
  const d = new Date(s);
  return isNaN(d) ? null : d.toISOString().slice(0, 10);
}
__name(day, "day");
var addDays = /* @__PURE__ */ __name((d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10), "addDays");
var daysBetween = /* @__PURE__ */ __name((a, b) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 864e5), "daysBetween");
var today = /* @__PURE__ */ __name(() => (/* @__PURE__ */ new Date()).toISOString().slice(0, 10), "today");

// src/detect.js
var DEFAULT_RULES = {
  minAmountEur: 3,
  // kleinere Faelle werden nicht angelegt
  lostWaitDays: 21,
  // so lange warten, ob Amazon die Ware findet oder selbst erstattet
  claimWindowDays: 60,
  // Frist Lager-Faelle: 60 Tage nach Verlust/Schaden
  returnsFromDays: 45,
  // Ruecksendungen: fruehestens 45 Tage nach Kunden-Erstattung
  returnsToDays: 105,
  // ... spaetestens 105 Tage danach
  inboundWaitDays: 30,
  // Sendung im Wareneingang: 30 Tage warten
  inboundWindowDays: 270,
  // Frist Inbound (9 Monate)
  gapWindowDays: 60,
  // Einspruch gegen zu niedrige Erstattung
  gapTolerancePct: 5,
  dimTolerancePct: 10,
  weightToleranceG: 20,
  lostCodes: ["M"],
  foundCodes: ["F"],
  damagedCodes: ["6", "E"],
  fx: { EUR: 1, GBP: 1.17, SEK: 0.087, PLN: 0.23 }
};
var mergeRules = /* @__PURE__ */ __name((r) => ({ ...DEFAULT_RULES, ...r || {}, fx: { ...DEFAULT_RULES.fx, ...(r || {}).fx || {} } }), "mergeRules");
var round2 = /* @__PURE__ */ __name((n) => Math.round(n * 100) / 100, "round2");
var toEur = /* @__PURE__ */ __name((amount, currency, rules) => round2(amount * (rules.fx[String(currency || "EUR").toUpperCase()] ?? 1)), "toEur");
function warehouseCases(kind, d, rules) {
  const codes = kind === "lost" ? rules.lostCodes : rules.damagedCodes;
  const reimbReasons = kind === "lost" ? ["lost_warehouse"] : ["damaged_warehouse"];
  const groups = /* @__PURE__ */ new Map();
  for (const a of d.ledgerAdj) {
    const g = `${a.region}|${a.fnsku}`;
    if (!groups.has(g)) groups.set(g, { region: a.region, fnsku: a.fnsku, events: [], offset: 0, sku: a.sku, asin: a.asin, title: a.title });
    const grp = groups.get(g);
    if (codes.includes(a.reason) && a.qty < 0) grp.events.push({ day: a.day, qty: -a.qty, fc: a.fc, country: a.country, ref: a.ref });
    if (kind === "lost" && rules.foundCodes.includes(a.reason) && a.qty > 0) grp.offset += a.qty;
    grp.sku = grp.sku || a.sku;
    grp.asin = grp.asin || a.asin;
    grp.title = grp.title || a.title;
  }
  for (const r of d.reimbursements) {
    if (!reimbReasons.includes(String(r.reason || "").toLowerCase())) continue;
    const g = groups.get(`${regionOf(r.currency === "GBP" ? "GB" : "DE")}|${r.fnsku}`);
    if (g) g.offset += r.qty_total || 0;
  }
  const out = [];
  for (const g of groups.values()) {
    if (!g.events.length) continue;
    g.events.sort((a, b) => a.day.localeCompare(b.day));
    let pool = g.offset;
    const open = [];
    for (const e of g.events) {
      const used = Math.min(pool, e.qty);
      pool -= used;
      if (e.qty - used > 0) open.push({ ...e, qty: e.qty - used });
    }
    const claimable = open.filter((e) => daysBetween(e.day, d.today) >= rules.lostWaitDays && addDays(e.day, rules.claimWindowDays) >= d.today);
    if (!claimable.length) continue;
    const qty = claimable.reduce((s, e) => s + e.qty, 0);
    const sku = g.sku || d.skuByFnsku[g.fnsku];
    const cogs = d.products[sku]?.cogs_eur;
    out.push({
      key: `${kind}|${g.region}|${g.fnsku}|${claimable[0].day}`,
      type: kind,
      region: g.region,
      mp: g.region === "UK" ? "UK" : "DE",
      ref: g.fnsku,
      sku,
      fnsku: g.fnsku,
      asin: g.asin,
      title: g.title,
      qty,
      amount_eur: cogs ? round2(cogs * qty) : null,
      currency: "EUR",
      opens: claimable[0].day,
      deadline: addDays(claimable[0].day, rules.claimWindowDays),
      details: { events: claimable, cogs_eur: cogs ?? null, offset_units: g.offset }
    });
  }
  return out;
}
__name(warehouseCases, "warehouseCases");
function returnCases(d, rules) {
  const refunds = /* @__PURE__ */ new Map();
  for (const r of d.refunds) {
    const k = `${r.order_id}|${r.sku}`;
    const x = refunds.get(k) || { order_id: r.order_id, sku: r.sku, qty: 0, amount: 0, currency: r.currency, mp: r.mp, day: r.day };
    x.qty += Math.abs(r.qty || 0) || 1;
    x.amount += Math.abs(r.amount || 0);
    if (r.day < x.day) x.day = r.day;
    refunds.set(k, x);
  }
  const returned = /* @__PURE__ */ new Map();
  for (const r of d.returns) returned.set(`${r.order_id}|${r.sku}`, (returned.get(`${r.order_id}|${r.sku}`) || 0) + (r.qty || 0));
  const reimbursed = /* @__PURE__ */ new Map();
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
      type: "return",
      region: x.mp === "UK" ? "UK" : "EU",
      mp: x.mp || "DE",
      ref: x.order_id,
      sku: x.sku,
      fnsku: d.fnskuBySku[x.sku] || null,
      asin: d.products[x.sku]?.asin || null,
      title: d.products[x.sku]?.title || null,
      qty: missing,
      amount_eur: est ? round2(est * missing) : null,
      currency: "EUR",
      opens,
      deadline,
      details: { refund_day: x.day, refunded_qty: x.qty, returned_qty: returned.get(k) || 0, refund_amount: round2(x.amount), refund_currency: x.currency, cogs_eur: cogs ?? null }
    });
  }
  return out;
}
__name(returnCases, "returnCases");
function inboundCases(d, rules) {
  const out = [];
  for (const s of d.shipments) {
    const done = s.status === "CLOSED" || ["RECEIVING", "CHECKED_IN", "DELIVERED"].includes(s.status) && daysBetween(s.first_seen.slice(0, 10), d.today) >= rules.inboundWaitDays;
    if (!done) continue;
    const short = [], over = [];
    for (const it of s.items || []) {
      const diff = (it.shipped || 0) - (it.received || 0);
      if (diff > 0) short.push({ ...it, missing: diff });
      if (diff < 0) over.push({ ...it, extra: -diff });
    }
    if (!short.length) continue;
    const qty = short.reduce((a, b) => a + b.missing, 0);
    let amount = 0, priced = true;
    for (const it of short) {
      const c = d.products[it.sku]?.cogs_eur;
      if (c) amount += c * it.missing;
      else priced = false;
    }
    const base = (s.closed_seen || s.first_seen).slice(0, 10);
    out.push({
      key: `inbound|${s.id}`,
      type: "inbound",
      region: s.mp === "UK" ? "UK" : "EU",
      mp: s.mp || "DE",
      ref: s.id,
      sku: short.length === 1 ? short[0].sku : null,
      fnsku: short.length === 1 ? short[0].fnsku : null,
      asin: null,
      title: s.name || s.id,
      qty,
      amount_eur: priced || amount ? round2(amount) : null,
      currency: "EUR",
      opens: base,
      deadline: addDays(base, rules.inboundWindowDays),
      details: { shipment: s.id, status: s.status, fc: s.fc, short, over, needs_docs: ["pod", "invoice"] }
    });
  }
  return out;
}
__name(inboundCases, "inboundCases");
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
      key: `gap|${r.id}|${r.sku}`,
      type: "gap",
      region: r.currency === "GBP" ? "UK" : "EU",
      mp: r.mp || (r.currency === "GBP" ? "UK" : "DE"),
      ref: r.id,
      sku: r.sku,
      fnsku: r.fnsku,
      asin: r.asin,
      title: r.title,
      qty: r.qty_cash,
      amount_eur: round2((cogs - perEur) * r.qty_cash),
      currency: "EUR",
      opens: r.day,
      deadline,
      details: { reimbursement_id: r.id, amazon_case_id: r.case_id || null, reason: r.reason, per_unit: r.per_unit, per_unit_currency: r.currency, per_unit_eur: perEur, cogs_eur: cogs }
    });
  }
  return out;
}
__name(gapCases, "gapCases");
var toCm = /* @__PURE__ */ __name((v, unit) => /inch/i.test(unit || "") ? v * 2.54 : /^mm|millim/i.test(unit || "") ? v / 10 : v, "toCm");
var toG = /* @__PURE__ */ __name((v, unit) => /pound|lb/i.test(unit || "") ? v * 453.592 : /ounce|oz/i.test(unit || "") ? v * 28.3495 : /^kg|kilo/i.test(unit || "") ? v * 1e3 : v, "toG");
function feeCases(d, rules) {
  const out = [];
  for (const f of d.feePreview) {
    const p = d.products[f.sku];
    if (!p || !p.len_cm || !p.weight_g) continue;
    const own = [p.len_cm, p.wid_cm || 0, p.hei_cm || 0].sort((a, b) => b - a);
    const amz = [f.longest, f.median, f.shortest].map((v) => toCm(v || 0, f.dim_unit));
    const wAmz = toG(f.weight || 0, f.weight_unit);
    const tooBig = amz.some((v, i) => own[i] && v > own[i] * (1 + rules.dimTolerancePct / 100));
    const tooHeavy = wAmz > p.weight_g + rules.weightToleranceG;
    if (!tooBig && !tooHeavy) continue;
    const country = f.store;
    const units = d.unitsShipped[`${f.fnsku}|${country === "UK" ? "GB" : country}`] || 0;
    const ownFee = p.own_fee ? Number(p.own_fee[country] ?? p.own_fee.default) : null;
    const amount = ownFee != null && f.fee ? round2(Math.max(0, toEur(f.fee - ownFee, f.currency, rules)) * units) : null;
    out.push({
      key: `fee|${country}|${f.sku}`,
      type: "fee",
      region: country === "UK" ? "UK" : "EU",
      mp: country,
      ref: f.sku,
      sku: f.sku,
      fnsku: f.fnsku,
      asin: f.asin,
      title: f.title,
      qty: units,
      amount_eur: amount,
      currency: "EUR",
      opens: d.today,
      deadline: null,
      details: {
        amazon: { dims_cm: amz.map(round2), weight_g: Math.round(wAmz), size_tier: f.size_tier, fee: f.fee, currency: f.currency },
        own: { dims_cm: own, weight_g: p.weight_g, fee: ownFee },
        units_90d: units
      }
    });
  }
  return out;
}
__name(feeCases, "feeCases");
function detectCases(d, rulesIn) {
  const rules = mergeRules(rulesIn);
  const all2 = [
    ...warehouseCases("lost", d, rules),
    ...warehouseCases("damaged", d, rules),
    ...returnCases(d, rules),
    ...inboundCases(d, rules),
    ...gapCases(d, rules),
    ...feeCases(d, rules)
  ];
  const ext = d.externalRefs || /* @__PURE__ */ new Set();
  return all2.filter((c) => {
    if (ext.has(c.ref) || c.type === "return" && ext.has(c.ref)) return false;
    if (c.amount_eur == null) return c.type === "fee" || c.type === "inbound";
    return c.amount_eur >= rules.minAmountEur;
  });
}
__name(detectCases, "detectCases");

// src/claims.js
var TYPE_LABEL = {
  lost: "Verloren im Lager",
  damaged: "Besch\xE4digt im Lager",
  return: "R\xFCcksendung ohne Erstattung",
  inbound: "Inbound-Fehlmenge",
  gap: "Erstattung zu niedrig",
  fee: "Geb\xFChr zu hoch (Nachmessung)"
};
var SUPPORT = "/help/hub/support";
var STEPS = {
  lost: [
    "Seller Central \xF6ffnen (Link unten) \u2192 oben rechts \u201EHilfe\u201C \u2192 \u201ESupport erhalten\u201C.",
    "\u201EFulfillment by Amazon\u201C w\xE4hlen \u2192 \u201ELagerbestand im Logistikzentrum verloren oder besch\xE4digt\u201C (engl. \u201ELost and damaged inventory\u201C).",
    "FNSKU und Datum aus diesem Fall angeben, den Text unten einf\xFCgen und absenden."
  ],
  damaged: null,
  // wie lost
  return: [
    "Seller Central \xF6ffnen (Link unten) \u2192 \u201EHilfe\u201C \u2192 \u201ESupport erhalten\u201C.",
    "\u201EFulfillment by Amazon\u201C \u2192 \u201EKundenr\xFCcksendung nicht erhalten / FBA customer return reimbursement\u201C.",
    "Bestellnummer eintragen, den Text unten einf\xFCgen und absenden."
  ],
  inbound: [
    "Seller Central \xF6ffnen (Link unten) \u2192 \u201ELagerbestand\u201C \u2192 \u201ESendungen verwalten\u201C.",
    "Die Sendung mit der ID aus diesem Fall \xF6ffnen \u2192 Reiter \u201EAbgleichen\u201C (engl. \u201EReconcile\u201C).",
    "Bei den fehlenden Artikeln \u201EFehlt \u2013 bitte nachforschen\u201C w\xE4hlen, Zustellnachweis und Rechnung hochladen (Download-Links unten) und den Text unten in das Kommentarfeld einf\xFCgen."
  ],
  gap: [
    "Seller Central \xF6ffnen (Link unten) \u2192 \u201EHilfe\u201C \u2192 \u201ESupport erhalten\u201C.",
    "\u201EFulfillment by Amazon\u201C \u2192 \u201EErstattung erneut pr\xFCfen lassen\u201C (engl. \u201ERequest a reimbursement re-evaluation\u201C).",
    "Erstattungs-ID angeben, Rechnung als Nachweis der Einstandskosten anh\xE4ngen und den Text unten einf\xFCgen."
  ],
  fee: [
    "Seller Central \xF6ffnen (Link unten) \u2192 \u201EHilfe\u201C \u2192 \u201ESupport erhalten\u201C.",
    "\u201EFulfillment by Amazon\u201C \u2192 \u201EAnderes FBA-Problem untersuchen\u201C \u2192 \u201EErstattung f\xFCr Produktgewicht und -abmessungen best\xE4tigen/anfordern\u201C.",
    "SKU/ASIN angeben, den Text unten einf\xFCgen und um Nachmessung bitten. Ein Foto des Produkts mit Ma\xDFband und auf der Waage erh\xF6ht die Chancen."
  ]
};
var scBase = /* @__PURE__ */ __name((c, env) => MARKETPLACES[c.mp]?.sc || env?.SELLER_CENTRAL || "https://sellercentral.amazon.de", "scBase");
function submitInfo(c, env) {
  const base = scBase(c, env);
  const url = c.type === "inbound" ? `${base}/fba/inbound-queue/index.html` : base + SUPPORT;
  return { url, steps: STEPS[c.type] || STEPS.lost, text: claimText(c) };
}
__name(submitInfo, "submitInfo");
var list = /* @__PURE__ */ __name((rows) => rows.map((r) => `- ${r}`).join("\n"), "list");
var eur = /* @__PURE__ */ __name((n) => n == null ? "n/a" : `EUR ${Number(n).toFixed(2)}`, "eur");
function claimText(c) {
  const d = c.details || {};
  const id = [c.sku && `SKU ${c.sku}`, c.fnsku && `FNSKU ${c.fnsku}`, c.asin && `ASIN ${c.asin}`].filter(Boolean).join(", ");
  switch (c.type) {
    case "lost":
    case "damaged": {
      const what = c.type === "lost" ? "lost (adjustment code M) and have not been found" : "damaged in your fulfillment centre";
      return `Hello Seller Support,

According to our Inventory Ledger, the following units of ${id} were ${what}. We have not received a reimbursement for them.

${list((d.events || []).map((e) => `${e.day}: ${e.qty} unit(s), fulfillment centre ${e.fc || "n/a"}${e.ref ? `, reference ${e.ref}` : ""}`))}

Total units outstanding: ${c.qty}

Please investigate and reimburse these units in line with the FBA inventory reimbursement policy.

Thank you,
edquadrat GmbH`;
    }
    case "return":
      return `Hello Seller Support,

For order ${c.ref} (${id}) the customer was refunded on ${d.refund_day} for ${d.refunded_qty} unit(s). According to our FBA customer returns report, ${d.returned_qty} unit(s) were returned to your fulfillment network, and we have not received a reimbursement for the remaining ${c.qty} unit(s).

More than ${45} days have passed since the refund. Please investigate and reimburse the unreturned unit(s) in line with the FBA customer returns reimbursement policy.

Thank you,
edquadrat GmbH`;
    case "inbound":
      return `Hello Seller Support,

Shipment ${c.ref} was delivered to fulfillment centre ${d.fc || "n/a"}, but fewer units were received than we shipped:

${list((d.short || []).map((s) => `${s.sku || s.fnsku}${s.fnsku ? ` (FNSKU ${s.fnsku})` : ""}: shipped ${s.shipped}, received ${s.received}, missing ${s.missing}`))}
${(d.over || []).length ? `
For completeness, these items were received above the shipped quantity:
${list(d.over.map((s) => `${s.sku || s.fnsku}: shipped ${s.shipped}, received ${s.received}`))}
` : ""}
Attached are the carrier's proof of delivery and our supplier invoice as proof of inventory ownership. The box contents and quantities match our shipping plan.

Please research the missing units and either locate them or reimburse us.

Thank you,
edquadrat GmbH`;
    case "gap":
      return `Hello Seller Support,

We would like to request a re-evaluation of reimbursement ${d.reimbursement_id}${d.amazon_case_id ? ` (case ${d.amazon_case_id})` : ""} for ${id}.

The reimbursement was ${d.per_unit} ${d.per_unit_currency} per unit for ${c.qty} unit(s). Our documented cost for this product is ${eur(d.cogs_eur)} per unit, as shown on the attached supplier invoice.

Please re-evaluate the reimbursement amount based on our actual cost.

Thank you,
edquadrat GmbH`;
    case "fee": {
      const a = d.amazon || {}, o = d.own || {};
      return `Hello Seller Support,

The FBA fulfilment fee for ${id} on ${MARKETPLACES[c.mp]?.domain || c.mp} appears to be based on incorrect dimensions or weight.

Amazon's current measurements: ${(a.dims_cm || []).join(" x ")} cm, ${a.weight_g} g (size tier: ${a.size_tier || "n/a"}, fee ${a.fee ?? "n/a"} ${a.currency || ""}).
Actual packaged product: ${(o.dims_cm || []).join(" x ")} cm, ${o.weight_g} g.

Please remeasure this product and reimburse any fulfilment fees that were charged in excess based on the incorrect measurements.

Thank you,
edquadrat GmbH`;
    }
    default:
      return "";
  }
}
__name(claimText, "claimText");

// src/mail.js
var esc = /* @__PURE__ */ __name((s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]), "esc");
var eur2 = /* @__PURE__ */ __name((n) => n == null ? "\u2013" : n.toLocaleString("de-DE", { style: "currency", currency: "EUR" }), "eur");
async function sendMail(env, subject, html) {
  if (!env.RESEND_API_KEY) return { ok: false, error: "RESEND_API_KEY fehlt bei Cloudflare." };
  if (!env.NOTIFY_EMAIL) return { ok: false, error: "NOTIFY_EMAIL fehlt." };
  const r = await fetch(env.TEST_RESEND_URL || "https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: env.NOTIFY_FROM || "Canzt Erstattung <onboarding@resend.dev>",
      to: env.NOTIFY_EMAIL.split(",").map((s) => s.trim()).filter(Boolean),
      subject,
      html
    })
  });
  if (r.ok) return { ok: true };
  return { ok: false, error: `HTTP ${r.status}: ${(await r.text()).slice(0, 300)}` };
}
__name(sendMail, "sendMail");
async function digestContent(env) {
  const t = today();
  const neu = await all(env, "SELECT * FROM cases WHERE status = 'neu' AND notified = 0 AND demo = 0 ORDER BY deadline");
  const eilig = await all(env, "SELECT * FROM cases WHERE status IN ('neu','freigegeben') AND deadline IS NOT NULL AND demo = 0 ORDER BY deadline").then((r) => r.filter((c) => daysBetween(t, c.deadline) <= 14));
  const ohneBelege = await all(env, `SELECT c.* FROM cases c WHERE c.type = 'inbound' AND c.status IN ('neu','freigegeben') AND c.demo = 0
      AND (NOT EXISTS (SELECT 1 FROM documents d WHERE d.shipment_id = c.ref AND d.kind = 'pod')
        OR NOT EXISTS (SELECT 1 FROM invoice_shipments i WHERE i.shipment_id = c.ref))`);
  const rueckfragen = await all(env, "SELECT * FROM cases WHERE status = 'rueckfrage' AND demo = 0");
  const erstattet = await all(env, "SELECT * FROM cases WHERE status = 'erstattet' AND demo = 0 AND reimbursed_at >= date('now','-8 days')");
  return { neu, eilig, ohneBelege, rueckfragen, erstattet };
}
__name(digestContent, "digestContent");
async function sendDigest(env, { force = false } = {}) {
  const d = await digestContent(env);
  const todo = d.neu.length + d.eilig.length + d.ohneBelege.length + d.rueckfragen.length;
  if (!todo && !force) {
    await log(env, "info", "Freitags-Mail: nichts zu tun, keine Mail verschickt");
    return { sent: false };
  }
  const row = /* @__PURE__ */ __name((c, extra = "") => `<tr><td style="padding:6px 8px;border-bottom:1px solid #eee">${esc(TYPE_LABEL[c.type])}<br><span style="color:#777">${esc(c.mp)} \xB7 ${esc(c.ref)}</span></td>
    <td style="padding:6px 8px;border-bottom:1px solid #eee">${esc(c.title || c.sku || "")}</td>
    <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">${eur2(c.amount_eur)}</td>
    <td style="padding:6px 8px;border-bottom:1px solid #eee">${c.deadline ? "Frist " + esc(c.deadline) : ""}${extra}</td></tr>`, "row");
  const block = /* @__PURE__ */ __name((title, rows, fn = (c) => row(c)) => rows.length ? `<h3 style="font-size:15px;margin:18px 0 6px">${title} (${rows.length})</h3><table style="border-collapse:collapse;width:100%;font-size:13px">${rows.map(fn).join("")}</table>` : "", "block");
  const sum = d.neu.reduce((s, c) => s + (c.amount_eur || 0), 0);
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222;max-width:720px">
    <p>Hallo Edgar,</p>
    <p>der Wochenabruf ist fertig. ${d.neu.length ? `Es gibt <b>${d.neu.length} neue F\xE4lle</b> mit zusammen etwa <b>${eur2(sum)}</b>.` : ""}</p>
    ${block("Neue F\xE4lle zur Freigabe", d.neu)}
    ${block("Frist l\xE4uft in 14 Tagen oder weniger ab", d.eilig)}
    ${block("Inbound-F\xE4lle: Belege fehlen", d.ohneBelege, (c) => row(c, "<br><b>Zustellnachweis oder Rechnung hochladen</b>"))}
    ${block("Amazon hat nachgefragt", d.rueckfragen, (c) => row(c, c.amazon_case_id ? `<br>Fall ${esc(c.amazon_case_id)}` : ""))}
    ${block("Diese Woche erstattet", d.erstattet, (c) => row(c, `<br>erstattet: ${eur2(c.reimbursed_eur)}`))}
    ${env.TOOL_URL ? `<p style="margin-top:22px"><a href="${esc(env.TOOL_URL)}" style="background:#a8752b;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;display:inline-block">Zum Erstattungs-Tool</a></p>` : ""}
  </div>`;
  const subject = d.neu.length ? `Erstattungen: ${d.neu.length} neue F\xE4lle (${eur2(sum)})` : "Erstattungen: bitte pr\xFCfen";
  const r = await sendMail(env, subject, html);
  if (!r.ok) throw new Error(r.error);
  if (d.neu.length) await env.DB.prepare(`UPDATE cases SET notified = 1 WHERE key IN (${d.neu.map(() => "?").join(",")})`).bind(...d.neu.map((c) => c.key)).run();
  await log(env, "info", `Freitags-Mail an ${env.NOTIFY_EMAIL} verschickt (${d.neu.length} neue F\xE4lle)`);
  return { sent: true };
}
__name(sendDigest, "sendDigest");
function decodeWords(s) {
  return String(s || "").replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, cs, enc, txt) => {
    try {
      const bytes = enc.toUpperCase() === "B" ? Uint8Array.from(atob(txt), (c) => c.charCodeAt(0)) : Uint8Array.from(txt.replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16))), (c) => c.charCodeAt(0));
      return new TextDecoder(cs.toLowerCase().includes("8859") ? "iso-8859-1" : "utf-8").decode(bytes);
    } catch {
      return txt;
    }
  });
}
__name(decodeWords, "decodeWords");
function parseMail(raw) {
  const [headPart] = raw.split(/\r?\n\r?\n/);
  const head = headPart.replace(/\r?\n[ \t]+/g, " ");
  const h = /* @__PURE__ */ __name((name) => (head.match(new RegExp(`^${name}:\\s*(.*)$`, "im")) || [])[1] || "", "h");
  let body = raw.slice(headPart.length).replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/g, (m, x) => String.fromCharCode(parseInt(x, 16)));
  body += "\n" + [...raw.matchAll(/Content-Transfer-Encoding:\s*base64\s*\r?\n(?:[^\r\n]+\r?\n)*\r?\n([A-Za-z0-9+/=\r\n]+)/gi)].map((m) => {
    try {
      return new TextDecoder().decode(Uint8Array.from(atob(m[1].replace(/\s/g, "")), (c) => c.charCodeAt(0)));
    } catch {
      return "";
    }
  }).join("\n");
  const text = body.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
  const subject = decodeWords(h("Subject"));
  const from = decodeWords(h("From"));
  const all2 = subject + " " + text;
  const caseId = (all2.match(/(?:case|fall|caso|cas|sprawa)[\s-]*(?:id|nr\.?|number|nummer|número|numéro)?[\s:#]*(\d{8,12})/i) || [])[1] || null;
  const verify = (all2.match(/(?:confirmation code|Bestätigungscode)[^0-9]{0,40}(\d{6,10})/i) || [])[1] || null;
  let verdict = "antwort";
  if (/we have (?:issued|processed) (?:a |the )?reimbursement|reimbursement (?:has been|was) (?:issued|processed)|wir haben (?:eine |die )?erstattung|erstattung (?:wurde|ist) (?:veranlasst|ausgestellt|bearbeitet)/i.test(all2)) verdict = "erstattet";
  else if (/not eligible|unable to (?:reimburse|issue)|cannot (?:reimburse|issue)|denied|nicht berechtigt|können (?:wir )?(?:keine|nicht) .{0,30}erstatt|abgelehnt/i.test(all2)) verdict = "abgelehnt";
  else if (/(?:need|require|provide) (?:more|additional|the following) (?:information|details|documents)|benötigen (?:weitere|zusätzliche)|bitte (?:senden|reichen) sie/i.test(all2)) verdict = "rueckfrage";
  if (verify) verdict = "bestaetigung";
  return { subject, from, caseId, verdict, verify, snippet: text.slice(0, 600) };
}
__name(parseMail, "parseMail");
var ALLOWED = /amazon\.(?:de|co\.uk|fr|it|es|nl|se|pl|com\.be|ie|com)|forwarding-noreply@google\.com|mail-noreply@google\.com/i;
async function handleIncoming(env, raw) {
  const m = parseMail(raw);
  if (!ALLOWED.test(m.from) && !ALLOWED.test(raw.slice(0, 4e3))) {
    await log(env, "warnung", `Mail von unbekanntem Absender ignoriert: ${m.from}`);
    return m;
  }
  await env.DB.prepare("INSERT INTO inbox (ts, mail_from, subject, case_id, verdict, snippet) VALUES (?,?,?,?,?,?)").bind(now(), m.from.slice(0, 200), m.subject.slice(0, 300), m.caseId, m.verdict, (m.verify ? `Best\xE4tigungscode: ${m.verify} \u2014 ` : "") + m.snippet).run();
  if (m.caseId) {
    const c = await env.DB.prepare("SELECT key, status FROM cases WHERE amazon_case_id = ?").bind(m.caseId).first();
    if (c && !["erstattet", "verworfen"].includes(c.status)) {
      const map = { erstattet: "erstattet", abgelehnt: "abgelehnt", rueckfrage: "rueckfrage" };
      const status = map[m.verdict] || c.status;
      await env.DB.prepare("UPDATE cases SET status = ?, last_mail = ?, updated = ? WHERE key = ?").bind(status, `${now().slice(0, 10)}: ${m.subject}`.slice(0, 300), now(), c.key).run();
      await log(env, "info", `Amazon-Mail zu Fall ${m.caseId}: ${m.verdict}`);
    }
  }
  return m;
}
__name(handleIncoming, "handleIncoming");

// src/sync.js
var DEFAULT_CONFIG = {
  reportMarketplaces: ["DE", "UK"],
  // Lager-/Erstattungsberichte (EU-Lagernetz ueber DE, UK getrennt)
  feeMarketplaces: ["DE", "FR", "IT", "ES", "UK"],
  inboundMarketplaces: ["DE", "UK"],
  initialDays: 270,
  // erster Lauf: 9 Monate zurueck
  weeklyDays: 40,
  // danach: letzte 40 Tage (ueberlappend)
  rules: DEFAULT_RULES
};
async function loadConfig(env) {
  const c = await getSetting(env, "config");
  return { ...DEFAULT_CONFIG, ...c || {}, rules: mergeRules(c?.rules) };
}
__name(loadConfig, "loadConfig");
var REPORTS = {
  ledger: "GET_LEDGER_DETAIL_VIEW_DATA",
  reimb: "GET_FBA_REIMBURSEMENTS_DATA",
  returns: "GET_FBA_FULFILLMENT_CUSTOMER_RETURNS_DATA",
  fees: "GET_FBA_ESTIMATED_FBA_FEES_TXT_DATA"
};
function windows(from, to, size = 30) {
  const out = [];
  for (let s = from; s < to; s = addDays(s, size)) {
    const e = addDays(s, size) < to ? addDays(s, size) : to;
    out.push([s, e]);
  }
  return out;
}
__name(windows, "windows");
async function startRun(env, trigger) {
  if (!spapiConfigured(env)) throw new ToolError("Die Amazon-Zugangsdaten (SPAPI_CLIENT_ID, SPAPI_CLIENT_SECRET, SPAPI_REFRESH_TOKEN) fehlen noch bei Cloudflare.");
  const cur = await getSetting(env, "run");
  if (cur && !cur.done && Date.now() - Date.parse(cur.started) < 24 * 36e5) return cur;
  const cfg = await loadConfig(env);
  const initial = !await getSetting(env, "initial_done");
  const to = today();
  const from = addDays(to, -(initial ? cfg.initialDays : cfg.weeklyDays));
  const jobs = [];
  for (const mp of cfg.reportMarketplaces) {
    for (const kind of ["ledger", "reimb", "returns"]) for (const [s, e] of windows(from, to)) jobs.push({ kind, mp, s, e, st: "pending" });
  }
  for (const mp of cfg.feeMarketplaces) jobs.push({ kind: "fees", mp, st: "pending" });
  for (const [s, e] of windows(from, to)) jobs.push({ kind: "refunds", s, e, st: "pending" });
  for (const mp of cfg.inboundMarketplaces) jobs.push({ kind: "inbound", mp, s: from, e: to, st: "pending" });
  const run = { id: crypto.randomUUID(), trigger, initial, from, to, started: now(), jobs, done: false };
  await setSetting(env, "run", run);
  await log(env, "info", `Abruf gestartet (${trigger}${initial ? ", erster Lauf \xFCber 9 Monate" : ""}): ${jobs.length} Teilschritte`);
  return run;
}
__name(startRun, "startRun");
async function tick(env, budgetMs = 8 * 6e4) {
  const run = await getSetting(env, "run");
  if (!run || run.done) return null;
  const t0 = Date.now();
  let created = 0;
  for (const job of run.jobs) {
    if (Date.now() - t0 > budgetMs) break;
    if (job.st === "done" || job.st === "failed") continue;
    try {
      if (job.kind === "refunds") {
        await doRefunds(env, job);
      } else if (job.kind === "inbound") {
        await doInbound(env, job);
      } else if (job.st === "pending") {
        if (created >= 10) continue;
        const mpId = MARKETPLACES[job.mp].id;
        const withDates = job.kind !== "fees";
        job.reportId = await createReport(env, REPORTS[job.kind], [mpId], withDates ? job.s + "T00:00:00Z" : null, withDates ? job.e + "T00:00:00Z" : null);
        job.st = "requested";
        created++;
      } else if (job.st === "requested") {
        const r = await getReport(env, job.reportId);
        if (r.processingStatus === "DONE") {
          const text = await downloadReport(env, r.reportDocumentId);
          job.rows = await ingest(env, job, parseTsv(text));
          job.st = "done";
        } else if (r.processingStatus === "CANCELLED") {
          job.st = "done";
          job.rows = 0;
        } else if (r.processingStatus === "FATAL") {
          job.st = "failed";
          job.err = "Amazon konnte den Bericht nicht erstellen";
        }
      }
    } catch (e) {
      job.tries = (job.tries || 0) + 1;
      job.err = e.message;
      if (job.tries >= 5) job.st = "failed";
      await log(env, "fehler", `${job.kind} ${job.mp || ""} ${job.s || ""}: ${e.message}`);
      if (/LWA|Berechtigung/.test(e.message)) break;
    }
    await setSetting(env, "run", run);
  }
  const open = run.jobs.filter((j) => j.st !== "done" && j.st !== "failed").length;
  if (!open) await finishRun(env, run);
  else await setSetting(env, "run", run);
  return run;
}
__name(tick, "tick");
async function finishRun(env, run) {
  const failed = run.jobs.filter((j) => j.st === "failed");
  if (run.initial && failed.length < run.jobs.length / 2) await setSetting(env, "initial_done", true);
  await env.DB.prepare("DELETE FROM cases WHERE demo = 1").run();
  await env.DB.prepare("DELETE FROM shipments WHERE id = 'FBA15DEMO001'").run();
  const res = await evaluate(env);
  run.done = true;
  run.finished = now();
  run.result = { ...res, failed: failed.length };
  await setSetting(env, "run", run);
  await setSetting(env, "last_run", { finished: run.finished, ...run.result });
  await log(env, failed.length ? "warnung" : "info", `Abruf fertig: ${res.neu} neue F\xE4lle, ${res.aktualisiert} aktualisiert, ${res.erstattet} als erstattet erkannt${failed.length ? `, ${failed.length} Teilschritte fehlgeschlagen` : ""}`);
  await sendDigest(env).catch((e) => log(env, "fehler", "Freitags-Mail: " + e.message));
}
__name(finishRun, "finishRun");
async function ingest(env, job, rows) {
  const st = [];
  const P = /* @__PURE__ */ __name((sql, ...b) => st.push(env.DB.prepare(sql).bind(...b)), "P");
  if (job.kind === "ledger") {
    const cfg = await loadConfig(env);
    const codes = /* @__PURE__ */ new Set([...cfg.rules.lostCodes, ...cfg.rules.foundCodes, ...cfg.rules.damagedCodes]);
    const shipped = /* @__PURE__ */ new Map();
    for (const r of rows) {
      const d = day(r.date || r.datetime);
      const fnsku = r.fnsku;
      if (!d || !fnsku) continue;
      const qty = Math.round(num(r.quantity));
      const type = (r.eventtype || "").toLowerCase();
      if (type === "adjustments" && codes.has(r.reason)) {
        const k = [d, fnsku, r.reason, r.referenceid, r.fulfillmentcenter, r.country, qty, r.disposition].join("|");
        P(
          `INSERT OR IGNORE INTO ledger_adj (k, day, fnsku, sku, asin, title, reason, qty, fc, country, region, ref) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
          k,
          d,
          fnsku,
          r.msku || null,
          r.asin || null,
          (r.title || "").slice(0, 200),
          r.reason,
          qty,
          r.fulfillmentcenter || null,
          r.country || null,
          regionOf(r.country),
          r.referenceid || null
        );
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
      P(
        `INSERT OR REPLACE INTO reimbursements (k, id, day, case_id, order_id, reason, sku, fnsku, asin, title, currency, per_unit, total, qty_cash, qty_inv, qty_total, mp)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        `${r.reimbursementid}|${r.sku}|${r.condition || ""}`,
        r.reimbursementid,
        day(r.approvaldate),
        r.caseid || null,
        r.amazonorderid || null,
        r.reason || null,
        r.sku || null,
        r.fnsku || null,
        r.asin || null,
        (r.productname || "").slice(0, 200),
        r.currencyunit || null,
        num(r.amountperunit),
        num(r.amounttotal),
        Math.round(num(r.quantityreimbursedcash)),
        Math.round(num(r.quantityreimbursedinventory)),
        Math.round(num(r.quantityreimbursedtotal)),
        r.currencyunit === "GBP" ? "UK" : job.mp
      );
    }
  } else if (job.kind === "returns") {
    for (const r of rows) {
      if (!r.orderid) continue;
      const d = day(r.returndate);
      P(
        `INSERT OR IGNORE INTO returns (k, day, order_id, sku, fnsku, asin, qty, disposition, reason, status, lpn) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        [r.orderid, r.sku, r.licenseplatenumber, d, r.quantity].join("|"),
        d,
        r.orderid,
        r.sku || null,
        r.fnsku || null,
        r.asin || null,
        Math.round(num(r.quantity)) || 1,
        r.detaileddisposition || null,
        r.reason || null,
        r.status || null,
        r.licenseplatenumber || null
      );
    }
  } else if (job.kind === "fees") {
    for (const r of rows) {
      if (!r.sku) continue;
      const store = mpCode(r.amazonstore) || job.mp;
      P(
        `INSERT OR REPLACE INTO fee_preview (sku, store, fnsku, asin, title, longest, median, shortest, dim_unit, weight, weight_unit, size_tier, fee, currency, updated)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        r.sku,
        store,
        r.fnsku || null,
        r.asin || null,
        (r.productname || "").slice(0, 200),
        num(r.longestside),
        num(r.medianside),
        num(r.shortestside),
        r.unitofdimension || null,
        num(r.itempackageweight),
        r.unitofweight || null,
        r.productsizetier || null,
        num(r.expectedfulfillmentfeeperunit || r.expectedfbafeeperunit),
        r.currency || null,
        now()
      );
    }
  }
  await batchRun(env, st);
  return rows.length;
}
__name(ingest, "ingest");
async function doRefunds(env, job) {
  for (let i = 0; i < 20; i++) {
    const { events, next } = await refundEvents(env, job.s + "T00:00:00Z", job.e + "T00:00:00Z", job.next);
    const st = [];
    for (const ev of events) {
      const mp = mpCode(ev.MarketplaceName) || "DE";
      for (const it of ev.ShipmentItemAdjustmentList || []) {
        const principal = (it.ItemChargeAdjustmentList || []).filter((c) => c.ChargeType === "Principal");
        const amount = principal.reduce((s, c) => s + Number(c.ChargeAmount?.CurrencyAmount || 0), 0);
        const currency = principal[0]?.ChargeAmount?.CurrencyCode || MARKETPLACES[mp]?.currency;
        st.push(env.DB.prepare("INSERT OR IGNORE INTO refunds (k, day, order_id, sku, qty, amount, currency, mp) VALUES (?,?,?,?,?,?,?,?)").bind(
          `${ev.AmazonOrderId}|${it.OrderAdjustmentItemId || it.SellerSKU}|${ev.PostedDate}`,
          day(ev.PostedDate),
          ev.AmazonOrderId,
          it.SellerSKU,
          Math.abs(it.QuantityShipped || 1),
          Math.abs(amount),
          currency,
          mp
        ));
      }
    }
    await batchRun(env, st);
    job.rows = (job.rows || 0) + st.length;
    job.next = next;
    if (!next) {
      job.st = "done";
      return;
    }
  }
}
__name(doRefunds, "doRefunds");
async function doInbound(env, job) {
  const mpId = MARKETPLACES[job.mp].id;
  for (let i = 0; i < 20; i++) {
    const { shipments, next } = await listShipments(env, mpId, job.s + "T00:00:00Z", job.e + "T23:59:59Z", job.next);
    for (const s of shipments) {
      const prev = await env.DB.prepare("SELECT * FROM shipments WHERE id = ?").bind(s.ShipmentId).first();
      let items = prev ? JSON.parse(prev.items) : [];
      if (!["WORKING", "CANCELLED", "DELETED"].includes(s.ShipmentStatus)) {
        items = (await shipmentItems(env, mpId, s.ShipmentId)).map((it) => ({
          sku: it.SellerSKU,
          fnsku: it.FulfillmentNetworkSKU,
          shipped: it.QuantityShipped || 0,
          received: it.QuantityReceived || 0
        }));
      }
      const closed = s.ShipmentStatus === "CLOSED" ? prev?.closed_seen || now() : prev?.closed_seen || null;
      await env.DB.prepare(`INSERT INTO shipments (id, name, status, fc, mp, first_seen, closed_seen, updated, items) VALUES (?,?,?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name, status=excluded.status, fc=excluded.fc, closed_seen=excluded.closed_seen, updated=excluded.updated, items=excluded.items`).bind(s.ShipmentId, s.ShipmentName || null, s.ShipmentStatus, s.DestinationFulfillmentCenterId || null, job.mp, prev?.first_seen || now(), closed, now(), JSON.stringify(items)).run();
    }
    job.rows = (job.rows || 0) + shipments.length;
    job.next = next;
    if (!next) {
      job.st = "done";
      return;
    }
  }
}
__name(doInbound, "doInbound");
async function evaluate(env) {
  const cfg = await loadConfig(env);
  const products = {}, skuByFnsku = {}, fnskuBySku = {};
  for (const p of await all(env, "SELECT * FROM products")) {
    products[p.sku] = { ...p, own_fee: p.own_fee ? JSON.parse(p.own_fee) : null };
  }
  for (const f of await all(env, "SELECT sku, fnsku, asin, title FROM fee_preview")) {
    if (f.fnsku) {
      skuByFnsku[f.fnsku] = f.sku;
      fnskuBySku[f.sku] = f.fnsku;
    }
    products[f.sku] = products[f.sku] || {};
    products[f.sku].asin = products[f.sku].asin || f.asin;
    products[f.sku].title = products[f.sku].title || f.title;
  }
  const since90 = addDays(today(), -90);
  const unitsShipped = {};
  for (const u of await all(env, "SELECT fnsku, country, SUM(units) AS units FROM units_shipped WHERE day >= ? GROUP BY fnsku, country", since90)) {
    unitsShipped[`${u.fnsku}|${u.country}`] = u.units;
  }
  const externalRefs = /* @__PURE__ */ new Set();
  for (const e of await all(env, "SELECT refs FROM external_claims")) for (const r of JSON.parse(e.refs)) externalRefs.add(r);
  const data = {
    today: today(),
    products,
    skuByFnsku,
    fnskuBySku,
    unitsShipped,
    externalRefs,
    ledgerAdj: await all(env, "SELECT * FROM ledger_adj"),
    reimbursements: await all(env, "SELECT * FROM reimbursements"),
    returns: await all(env, "SELECT * FROM returns"),
    refunds: await all(env, "SELECT * FROM refunds WHERE day >= ?", addDays(today(), -cfg.rules.returnsToDays - 10)),
    shipments: (await all(env, "SELECT * FROM shipments")).map((s) => ({ ...s, items: JSON.parse(s.items) })),
    feePreview: await all(env, "SELECT * FROM fee_preview")
  };
  const found = detectCases(data, cfg.rules);
  const res = await upsertCases(env, found);
  res.erstattet = await matchReimbursements(env);
  return res;
}
__name(evaluate, "evaluate");
async function upsertCases(env, found) {
  const existing = new Map((await all(env, "SELECT key, status FROM cases WHERE demo = 0")).map((r) => [r.key, r.status]));
  const st = [];
  let neu = 0, aktualisiert = 0;
  const seen = /* @__PURE__ */ new Set();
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
      st.push(env.DB.prepare(`UPDATE cases SET type=?, region=?, mp=?, ref=?, sku=?, fnsku=?, asin=?, title=?, qty=?, amount_eur=?, currency=?, opens=?, deadline=?, details=?, updated=? WHERE key=?`).bind(...vals, now(), c.key));
    }
  }
  for (const [key, status] of existing) {
    if ((status === "neu" || status === "freigegeben") && !seen.has(key)) {
      st.push(env.DB.prepare("UPDATE cases SET status='erledigt', note=COALESCE(note,'') || ?, updated=? WHERE key=?").bind("Automatisch geschlossen: Amazon hat die Ware gefunden oder selbst erstattet, oder die Frist ist abgelaufen. ", now(), key));
    }
  }
  await batchRun(env, st);
  return { neu, aktualisiert };
}
__name(upsertCases, "upsertCases");
async function matchReimbursements(env) {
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
__name(matchReimbursements, "matchReimbursements");

// src/demo.js
function demoCases() {
  const t = today();
  return [
    {
      key: "demo|inbound",
      type: "inbound",
      region: "EU",
      mp: "DE",
      ref: "FBA15DEMO001",
      title: "Beispiel: Palette Raben, Dezember",
      qty: 24,
      amount_eur: 126.5,
      opens: addDays(t, -20),
      deadline: addDays(t, 250),
      details: {
        shipment: "FBA15DEMO001",
        status: "CLOSED",
        fc: "DTM2",
        needs_docs: ["pod", "invoice"],
        short: [{ sku: "VF-YYPT-44CS", fnsku: "X000DEMO01", shipped: 240, received: 216, missing: 24 }],
        over: []
      }
    },
    {
      key: "demo|return",
      type: "return",
      region: "EU",
      mp: "DE",
      ref: "305-4750514-0812306",
      sku: "VF-YYPT-44CS",
      asin: "B0BLSJS6FW",
      title: "Canzt Impr\xE4gnierspray Schuhe 400ml",
      qty: 1,
      amount_eur: 14.28,
      opens: addDays(t, -2),
      deadline: addDays(t, 58),
      details: { refund_day: addDays(t, -47), refunded_qty: 1, returned_qty: 0, refund_amount: 16.99, refund_currency: "EUR", cogs_eur: null }
    },
    {
      key: "demo|lost",
      type: "lost",
      region: "EU",
      mp: "DE",
      ref: "X000DEMO02",
      sku: "VF-YYPT-44CS",
      fnsku: "X000DEMO02",
      asin: "B0BLSJS6FW",
      title: "Canzt Impr\xE4gnierspray Schuhe 400ml",
      qty: 2,
      amount_eur: 7.8,
      opens: addDays(t, -34),
      deadline: addDays(t, 26),
      details: { events: [{ day: addDays(t, -34), qty: 2, fc: "KTW1", country: "PL", ref: "DEMO" }], cogs_eur: 3.9, offset_units: 0 }
    },
    {
      key: "demo|fee",
      type: "fee",
      region: "EU",
      mp: "IT",
      ref: "VF-YYPT-44CS",
      sku: "VF-YYPT-44CS",
      asin: "B0BLSJS6FW",
      title: "Canzt Impr\xE4gnierspray Schuhe 400ml",
      qty: 140,
      amount_eur: 9.8,
      opens: t,
      deadline: null,
      details: {
        amazon: { dims_cm: [24.1, 7.2, 7], weight_g: 520, size_tier: "Standard-Paket", fee: 4.21, currency: "EUR" },
        own: { dims_cm: [22, 6.6, 6.6], weight_g: 455, fee: 4.14 },
        units_90d: 140
      }
    }
  ].map((c) => ({ sku: null, fnsku: null, asin: null, currency: "EUR", ...c }));
}
__name(demoCases, "demoCases");
async function seedDemo(env) {
  const n = await env.DB.prepare("SELECT COUNT(*) AS n FROM cases").first();
  if (n.n > 0) return;
  for (const c of demoCases()) {
    await env.DB.prepare(`INSERT OR IGNORE INTO cases (key, type, region, mp, ref, sku, fnsku, asin, title, qty, amount_eur, currency, opens, deadline, details, status, demo, created, updated)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'neu',1,?,?)`).bind(c.key, c.type, c.region, c.mp, c.ref, c.sku, c.fnsku, c.asin, c.title, c.qty, c.amount_eur, c.currency, c.opens, c.deadline, JSON.stringify(c.details), now(), now()).run();
  }
  await env.DB.prepare(`INSERT OR IGNORE INTO shipments (id, name, status, fc, mp, first_seen, closed_seen, updated, items) VALUES (?,?,?,?,?,?,?,?,?)`).bind(
    "FBA15DEMO001",
    "Beispiel: Palette Raben, Dezember",
    "CLOSED",
    "DTM2",
    "DE",
    now(),
    now(),
    now(),
    JSON.stringify([{ sku: "VF-YYPT-44CS", fnsku: "X000DEMO01", shipped: 240, received: 216 }])
  ).run();
}
__name(seedDemo, "seedDemo");

// src/index.js
import PAGE from "./9bb30dd99c17b91e626c12687de7a36d127b0b82-ui.html";
var json = /* @__PURE__ */ __name((data, status = 200) => new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } }), "json");
var SECURITY_HEADERS = {
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'"
};
var STATUS_GROUPS = {
  offen: ["neu", "freigegeben"],
  eingereicht: ["eingereicht", "rueckfrage"],
  abgeschlossen: ["erstattet", "abgelehnt", "verworfen", "erledigt"]
};
var ALLOWED_TYPES = ["application/pdf", "image/png", "image/jpeg", "image/webp"];
var MAX_UPLOAD = 20 * 1024 * 1024;
async function docsFor(env, shipmentId) {
  const docs = await all(env, "SELECT id, kind, filename, size, created FROM documents WHERE shipment_id = ? ORDER BY id", shipmentId);
  const invoices = await all(env, `SELECT i.id, i.supplier, i.number, i.day, d.id AS doc_id, d.filename FROM invoice_shipments s JOIN invoices i ON i.id = s.invoice_id
     LEFT JOIN documents d ON d.invoice_id = i.id WHERE s.shipment_id = ?`, shipmentId);
  return { docs, invoices };
}
__name(docsFor, "docsFor");
async function listCases(env, group) {
  const states = STATUS_GROUPS[group];
  const rows = states ? await all(env, `SELECT * FROM cases WHERE status IN (${states.map(() => "?").join(",")}) ORDER BY CASE WHEN deadline IS NULL THEN 1 ELSE 0 END, deadline, amount_eur DESC`, ...states) : await all(env, "SELECT * FROM cases ORDER BY updated DESC LIMIT 500");
  const out = [];
  for (const c of rows) {
    c.details = JSON.parse(c.details || "{}");
    c.label = TYPE_LABEL[c.type] || c.type;
    c.submit = submitInfo(c, env);
    if (c.type === "inbound") c.belege = await docsFor(env, c.ref);
    if (["gap"].includes(c.type)) c.belege = { docs: [], invoices: await all(env, "SELECT i.id, i.supplier, i.number, i.day, d.id AS doc_id, d.filename FROM invoices i LEFT JOIN documents d ON d.invoice_id = i.id ORDER BY i.day DESC LIMIT 20") };
    out.push(c);
  }
  return out;
}
__name(listCases, "listCases");
async function caseAction(env, user, b) {
  const c = await env.DB.prepare("SELECT * FROM cases WHERE key = ?").bind(b.key).first();
  if (!c) throw new ToolError("Fall nicht gefunden.");
  const set = /* @__PURE__ */ __name(async (fields) => {
    const keys2 = Object.keys(fields);
    await env.DB.prepare(`UPDATE cases SET ${keys2.map((k) => `${k} = ?`).join(", ")}, updated = ? WHERE key = ?`).bind(...keys2.map((k) => fields[k]), now(), b.key).run();
  }, "set");
  switch (b.action) {
    case "approve":
      if (c.status !== "neu") throw new ToolError("Nur neue F\xE4lle k\xF6nnen freigegeben werden.");
      await set({ status: "freigegeben" });
      break;
    case "reject":
      await set({ status: "verworfen", note: (b.note || "verworfen").slice(0, 500) });
      break;
    case "reopen":
      await set({ status: "neu" });
      break;
    case "submit": {
      const id = String(b.amazon_case_id || "").replace(/\D/g, "");
      if (id.length < 6) throw new ToolError("Bitte die Fall-ID aus Seller Central eintragen (nur Ziffern).");
      await set({ status: "eingereicht", amazon_case_id: id, submitted_at: now() });
      break;
    }
    case "set_status": {
      const allowed = ["eingereicht", "rueckfrage", "erstattet", "abgelehnt", "verworfen"];
      if (!allowed.includes(b.status)) throw new ToolError("Unbekannter Status.");
      const fields = { status: b.status };
      if (b.status === "erstattet") {
        fields.reimbursed_eur = b.amount != null && b.amount !== "" ? num(b.amount) : c.reimbursed_eur;
        fields.reimbursed_at = now().slice(0, 10);
      }
      if (b.note) fields.note = String(b.note).slice(0, 500);
      await set(fields);
      break;
    }
    default:
      throw new ToolError("Unbekannte Aktion.");
  }
  await log(env, "info", `${user.email}: Fall ${b.key} \u2192 ${b.action}${b.status ? " " + b.status : ""}`);
  return { ok: true };
}
__name(caseAction, "caseAction");
async function upload(env, user, request) {
  if (!env.BELEGE) throw new ToolError("Der Dateispeicher (R2) ist noch nicht verbunden.");
  const form = await request.formData();
  const file = form.get("file");
  if (!file || typeof file === "string") throw new ToolError("Keine Datei erhalten.");
  if (file.size > MAX_UPLOAD) throw new ToolError("Datei zu gro\xDF (max. 20 MB).");
  if (!ALLOWED_TYPES.includes(file.type)) throw new ToolError("Nur PDF, PNG, JPG oder WEBP.");
  const kind = String(form.get("kind") || "");
  if (!["pod", "termin", "invoice", "sonstiges"].includes(kind)) throw new ToolError("Unbekannte Belegart.");
  const shipmentId = form.get("shipment_id") ? String(form.get("shipment_id")).trim() : null;
  let invoiceId = null;
  if (kind === "invoice") {
    const r2 = await env.DB.prepare("INSERT INTO invoices (supplier, number, day, note, created) VALUES (?,?,?,?,?)").bind(
      String(form.get("supplier") || "").slice(0, 120),
      String(form.get("number") || "").slice(0, 60),
      String(form.get("day") || "").slice(0, 10) || null,
      String(form.get("note") || "").slice(0, 300),
      now()
    ).run();
    invoiceId = r2.meta.last_row_id;
    const ships = String(form.get("shipments") || "").split(/[\s,;]+/).filter(Boolean);
    if (shipmentId) ships.push(shipmentId);
    for (const s of new Set(ships)) await env.DB.prepare("INSERT OR IGNORE INTO invoice_shipments (invoice_id, shipment_id) VALUES (?,?)").bind(invoiceId, s).run();
  } else if (!shipmentId) throw new ToolError("Zu welcher Sendung geh\xF6rt der Beleg?");
  const safe = file.name.replace(/[^\w.\-]+/g, "_").slice(-120);
  const key = `${kind}/${shipmentId || "rechnung-" + invoiceId}/${Date.now()}-${safe}`;
  await env.BELEGE.put(key, file.stream(), { httpMetadata: { contentType: file.type } });
  const r = await env.DB.prepare("INSERT INTO documents (kind, shipment_id, invoice_id, filename, content_type, size, r2_key, created, created_by) VALUES (?,?,?,?,?,?,?,?,?)").bind(kind, kind === "invoice" ? null : shipmentId, invoiceId, safe, file.type, file.size, key, now(), user.email).run();
  await log(env, "info", `${user.email}: Beleg hochgeladen (${kind}, ${shipmentId || "Rechnung " + invoiceId}): ${safe}`);
  return { ok: true, id: r.meta.last_row_id, invoice_id: invoiceId };
}
__name(upload, "upload");
function parseProductsCsv(text) {
  const lines = String(text || "").split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new ToolError("Die CSV braucht eine Kopfzeile und mindestens eine Zeile.");
  const sep = lines[0].includes("	") ? "	" : lines[0].split(";").length > lines[0].split(",").length ? ";" : ",";
  const head = lines[0].split(sep).map((h) => h.trim().toLowerCase().replace(/["']/g, ""));
  const col = /* @__PURE__ */ __name((...names) => head.findIndex((h) => names.some((n) => h === n || h.startsWith(n))), "col");
  const ix = {
    sku: col("sku", "msku"),
    title: col("title", "titel", "name", "produkt"),
    cogs: col("cogs", "einstand", "ek", "kosten", "cost"),
    len: col("len", "l\xE4nge", "laenge", "l_cm"),
    wid: col("wid", "breite", "b_cm"),
    hei: col("hei", "h\xF6he", "hoehe", "h_cm"),
    weight: col("weight", "gewicht")
  };
  if (ix.sku < 0) throw new ToolError("Spalte \u201Esku\u201C fehlt in der Kopfzeile.");
  const feeCols = head.map((h, i) => [h, i]).filter(([h]) => /^(fee|gebühr|gebuehr)[_ ]?[a-z]{2}$/.test(h));
  return lines.slice(1).map((l) => {
    const c = l.split(sep).map((x) => x.trim().replace(/^"|"$/g, ""));
    const v = /* @__PURE__ */ __name((i) => i >= 0 && c[i] !== "" ? num(c[i]) : null, "v");
    const fees = {};
    for (const [h, i] of feeCols) if (c[i]) fees[h.slice(-2).toUpperCase()] = num(c[i]);
    return {
      sku: c[ix.sku],
      title: ix.title >= 0 ? c[ix.title] : null,
      cogs_eur: v(ix.cogs),
      len_cm: v(ix.len),
      wid_cm: v(ix.wid),
      hei_cm: v(ix.hei),
      weight_g: v(ix.weight),
      own_fee: Object.keys(fees).length ? fees : null
    };
  }).filter((p) => p.sku);
}
__name(parseProductsCsv, "parseProductsCsv");
async function saveProducts(env, list2) {
  for (const p of list2) {
    await env.DB.prepare(`INSERT INTO products (sku, title, cogs_eur, len_cm, wid_cm, hei_cm, weight_g, own_fee, updated) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(sku) DO UPDATE SET title=COALESCE(excluded.title, title), cogs_eur=COALESCE(excluded.cogs_eur, cogs_eur), len_cm=COALESCE(excluded.len_cm, len_cm),
      wid_cm=COALESCE(excluded.wid_cm, wid_cm), hei_cm=COALESCE(excluded.hei_cm, hei_cm), weight_g=COALESCE(excluded.weight_g, weight_g),
      own_fee=COALESCE(excluded.own_fee, own_fee), updated=excluded.updated`).bind(
      String(p.sku).slice(0, 80),
      p.title || null,
      p.cogs_eur ?? null,
      p.len_cm ?? null,
      p.wid_cm ?? null,
      p.hei_cm ?? null,
      p.weight_g ?? null,
      p.own_fee ? JSON.stringify(p.own_fee) : null,
      now()
    ).run();
  }
  return list2.length;
}
__name(saveProducts, "saveProducts");
async function importExternal(env, source, text) {
  const lines = String(text || "").split(/\r?\n/).filter((l) => l.trim());
  let n = 0;
  for (const line of lines.slice(1)) {
    const refs = new Set([...line.matchAll(/FBA[0-9A-Z]{8,}|\d{3}-\d{7}-\d{7}|X00[0-9A-Z]{7}|B0[0-9A-Z]{8}/g)].map((m) => m[0]));
    if (!refs.size) continue;
    const k = source + "|" + [...refs].sort().join(",");
    await env.DB.prepare("INSERT OR IGNORE INTO external_claims (k, source, refs, raw, created) VALUES (?,?,?,?,?)").bind(k, source, JSON.stringify([...refs]), line.slice(0, 1e3), now()).run();
    n++;
  }
  return n;
}
__name(importExternal, "importExternal");
async function handle(request, env, user) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;
  if (method === "GET" && (path === "/" || path === "/index.html")) {
    return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...SECURITY_HEADERS } });
  }
  if (method === "POST") {
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin) return json({ error: "Ung\xFCltige Herkunft" }, 403);
  }
  if (method === "POST" && path === "/api/upload") return json(await upload(env, user, request));
  const body = method === "POST" ? await request.json().catch(() => ({})) : {};
  if (method === "GET" && path === "/api/status") {
    const counts = Object.fromEntries((await all(env, "SELECT status, COUNT(*) AS n, SUM(COALESCE(amount_eur,0)) AS eur FROM cases GROUP BY status")).map((r) => [r.status, r]));
    const recovered = await env.DB.prepare("SELECT SUM(reimbursed_eur) AS eur FROM cases WHERE status = 'erstattet'").first();
    const run = await getSetting(env, "run");
    return json({
      user: user.email,
      demo: !spapiConfigured(env) && env.DEMO === "1",
      configured: { spapi: spapiConfigured(env), mail: !!env.RESEND_API_KEY, belege: !!env.BELEGE },
      counts,
      recovered_eur: recovered?.eur || 0,
      run: run ? {
        started: run.started,
        done: run.done,
        finished: run.finished,
        initial: run.initial,
        total: run.jobs.length,
        fertig: run.jobs.filter((j) => j.st === "done").length,
        fehler: run.jobs.filter((j) => j.st === "failed").map((j) => `${j.kind} ${j.mp || ""} ${j.s || ""}: ${j.err || ""}`)
      } : null,
      last_run: await getSetting(env, "last_run"),
      products: await env.DB.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN cogs_eur IS NULL THEN 1 ELSE 0 END) AS ohne FROM products").first()
    });
  }
  if (method === "GET" && path === "/api/cases") return json({ cases: await listCases(env, url.searchParams.get("group") || "offen") });
  if (method === "POST" && path === "/api/cases/action") return json(await caseAction(env, user, body));
  if (method === "GET" && path === "/api/shipments") {
    const rows = await all(env, "SELECT * FROM shipments WHERE status NOT IN ('CANCELLED','DELETED') ORDER BY first_seen DESC LIMIT 200");
    const out = [];
    for (const s of rows) {
      const items = JSON.parse(s.items);
      out.push({ ...s, items, shipped: items.reduce((a, b) => a + (b.shipped || 0), 0), received: items.reduce((a, b) => a + (b.received || 0), 0), ...await docsFor(env, s.id) });
    }
    return json({ shipments: out });
  }
  if (method === "GET" && path === "/api/invoices") {
    const inv = await all(env, `SELECT i.*, d.id AS doc_id, d.filename, (SELECT GROUP_CONCAT(shipment_id, ', ') FROM invoice_shipments s WHERE s.invoice_id = i.id) AS shipments
      FROM invoices i LEFT JOIN documents d ON d.invoice_id = i.id ORDER BY i.day DESC, i.id DESC`);
    return json({ invoices: inv });
  }
  if (method === "POST" && path === "/api/invoices/link") {
    const ids = String(body.shipments || "").split(/[\s,;]+/).filter(Boolean);
    await env.DB.prepare("DELETE FROM invoice_shipments WHERE invoice_id = ?").bind(body.invoice_id).run();
    for (const s of ids) await env.DB.prepare("INSERT OR IGNORE INTO invoice_shipments (invoice_id, shipment_id) VALUES (?,?)").bind(body.invoice_id, s).run();
    return json({ ok: true });
  }
  const dm = path.match(/^\/api\/doc\/(\d+)$/);
  if (method === "GET" && dm) {
    const d = await env.DB.prepare("SELECT * FROM documents WHERE id = ?").bind(Number(dm[1])).first();
    if (!d || !env.BELEGE) return json({ error: "Beleg nicht gefunden" }, 404);
    const obj = await env.BELEGE.get(d.r2_key);
    if (!obj) return json({ error: "Datei fehlt im Speicher" }, 404);
    return new Response(obj.body, { headers: { "Content-Type": d.content_type || "application/octet-stream", "Content-Disposition": `inline; filename="${d.filename}"`, "Cache-Control": "no-store" } });
  }
  if (method === "POST" && path === "/api/doc/delete") {
    const d = await env.DB.prepare("SELECT * FROM documents WHERE id = ?").bind(Number(body.id)).first();
    if (!d) throw new ToolError("Beleg nicht gefunden.");
    if (env.BELEGE) await env.BELEGE.delete(d.r2_key);
    await env.DB.prepare("DELETE FROM documents WHERE id = ?").bind(d.id).run();
    if (d.invoice_id) {
      await env.DB.prepare("DELETE FROM invoice_shipments WHERE invoice_id = ?").bind(d.invoice_id).run();
      await env.DB.prepare("DELETE FROM invoices WHERE id = ?").bind(d.invoice_id).run();
    }
    await log(env, "info", `${user.email}: Beleg gel\xF6scht: ${d.filename}`);
    return json({ ok: true });
  }
  if (method === "GET" && path === "/api/products") {
    const known = await all(env, `SELECT f.sku, MAX(f.title) AS title, MAX(f.asin) AS asin FROM fee_preview f GROUP BY f.sku`);
    const own = await all(env, "SELECT * FROM products");
    const map = new Map(own.map((p) => [p.sku, { ...p, own_fee: p.own_fee ? JSON.parse(p.own_fee) : null }]));
    for (const k of known) if (!map.has(k.sku)) map.set(k.sku, { sku: k.sku, title: k.title, asin: k.asin });
    else map.get(k.sku).asin = k.asin;
    return json({ products: [...map.values()].sort((a, b) => a.sku.localeCompare(b.sku)) });
  }
  if (method === "POST" && path === "/api/products") return json({ saved: await saveProducts(env, Array.isArray(body.products) ? body.products : []) });
  if (method === "POST" && path === "/api/products/csv") return json({ saved: await saveProducts(env, parseProductsCsv(body.csv)) });
  if (method === "POST" && path === "/api/run/start") {
    await startRun(env, `Knopf (${user.email})`);
    return json({ run: await tick(env, 2e4) });
  }
  if (method === "POST" && path === "/api/run/evaluate") return json(await evaluate(env));
  if (method === "POST" && path === "/api/import/h10") {
    const n = await importExternal(env, "helium10", body.csv);
    await log(env, "info", `${user.email}: Helium-10-Export importiert (${n} F\xE4lle)`);
    return json({ imported: n });
  }
  if (method === "GET" && path === "/api/inbox") return json({ inbox: await all(env, "SELECT * FROM inbox ORDER BY id DESC LIMIT 100") });
  if (method === "GET" && path === "/api/log") return json({ log: await all(env, "SELECT ts, level, msg FROM log ORDER BY id DESC LIMIT 300") });
  if (method === "POST" && path === "/api/testmail") {
    const r = await sendMail(env, "Test: Canzt Erstattungs-Tool", `<p style="font-family:Arial,sans-serif">Die E-Mail-Benachrichtigung funktioniert. Die Freitags-Mail kommt an diese Adresse.</p>`);
    if (!r.ok) throw new ToolError("Test-E-Mail fehlgeschlagen: " + r.error);
    return json({ ok: true, an: env.NOTIFY_EMAIL });
  }
  if (method === "POST" && path === "/api/digest") return json(await sendDigest(env, { force: true }));
  if (method === "GET" && path === "/api/config") return json(await loadConfig(env));
  if (method === "POST" && path === "/api/config") {
    const cur = await loadConfig(env);
    const next = { ...cur, ...body, rules: mergeRules({ ...cur.rules, ...body.rules || {} }) };
    for (const k of ["reportMarketplaces", "feeMarketplaces", "inboundMarketplaces"]) if (!Array.isArray(next[k])) next[k] = DEFAULT_CONFIG[k];
    await setSetting(env, "config", next);
    await log(env, "info", `${user.email}: Einstellungen gespeichert`);
    return json(next);
  }
  return json({ error: "Nicht gefunden" }, 404);
}
__name(handle, "handle");
var index_default = {
  async fetch(request, env, ctx) {
    await ensureSchema(env);
    const user = await verifyAccess(request, env);
    if (!user) {
      return new Response("Kein Zugriff. Der Login-Schutz (Cloudflare Access) ist nicht eingerichtet oder die Anmeldung fehlt.", {
        status: 403,
        headers: { "Content-Type": "text/plain; charset=utf-8" }
      });
    }
    if (env.DEMO === "1" && !spapiConfigured(env)) await seedDemo(env);
    try {
      return await handle(request, env, user);
    } catch (e) {
      if (e instanceof ToolError) return json({ error: e.message }, 400);
      await log(env, "fehler", "Unerwartet: " + (e.stack || e.message));
      return json({ error: "Unerwarteter Fehler: " + e.message }, 500);
    }
  },
  async scheduled(event, env, ctx) {
    await ensureSchema(env);
    const job = /* @__PURE__ */ __name(async () => {
      if (event.cron === "0 5 * * 5") {
        if (!spapiConfigured(env)) {
          await log(env, "warnung", "Freitagslauf \xFCbersprungen: Amazon-Zugangsdaten fehlen.");
          return;
        }
        await startRun(env, "Freitag");
      }
      await tick(env);
    }, "job");
    ctx.waitUntil(job().catch((e) => log(env, "fehler", "Cron: " + e.message)));
  },
  // Weitergeleitete Amazon-Mails (Cloudflare Email Routing → dieser Worker)
  async email(message, env, ctx) {
    await ensureSchema(env);
    const raw = await new Response(message.raw).text();
    await handleIncoming(env, raw.slice(0, 2e6));
  }
};
export {
  index_default as default
};
//# sourceMappingURL=index.js.map
