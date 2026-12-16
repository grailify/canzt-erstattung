// Amazon Selling Partner API (nur lesend): Berichte, Finanzereignisse, Inbound-Sendungen
import { ToolError, getSetting, setSetting } from "./db.js";

export const spapiConfigured = (env) => !!(env.SPAPI_CLIENT_ID && env.SPAPI_CLIENT_SECRET && env.SPAPI_REFRESH_TOKEN);

const endpoint = (env) => env.TEST_SPAPI_URL || "https://sellingpartnerapi-eu.amazon.com";
const lwaUrl = (env) => env.TEST_LWA_URL || "https://api.amazon.com/auth/o2/token";

async function accessToken(env) {
  const c = await getSetting(env, "token:lwa");
  if (c && c.exp > Date.now() + 120000) return c.token;
  const r = await fetch(lwaUrl(env), {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "refresh_token", refresh_token: env.SPAPI_REFRESH_TOKEN,
      client_id: env.SPAPI_CLIENT_ID, client_secret: env.SPAPI_CLIENT_SECRET,
    }),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.access_token) throw new ToolError(`Amazon-Anmeldung (LWA) fehlgeschlagen: HTTP ${r.status} ${j.error || ""} ${j.error_description || ""}`.trim());
  await setSetting(env, "token:lwa", { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 });
  return j.access_token;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Ein SP-API-Aufruf mit Wiederholung bei Drosselung (HTTP 429) und kurzzeitigen Fehlern
export async function sp(env, method, path, { query, body } = {}) {
  const url = new URL(endpoint(env) + path);
  for (const [k, v] of Object.entries(query || {})) if (v !== undefined && v !== null) url.searchParams.set(k, Array.isArray(v) ? v.join(",") : v);
  for (let attempt = 0; attempt < 5; attempt++) {
    const r = await fetch(url, {
      method,
      headers: { "x-amz-access-token": await accessToken(env), "Content-Type": "application/json", "User-Agent": "canzt-erstattung/1.0 (Language=JavaScript)" },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (r.status === 429 || r.status >= 500) {
      if (attempt === 4) { const e = new ToolError(`Amazon antwortet mit HTTP ${r.status} (${path}). Der nächste Durchlauf versucht es erneut.`); e.status = r.status; throw e; }
      await sleep(env.TEST_SPAPI_URL ? 10 : 3000 * (attempt + 1));
      continue;
    }
    const text = await r.text();
    let j = {}; try { j = text ? JSON.parse(text) : {}; } catch { j = { raw: text.slice(0, 500) }; }
    if (!r.ok) {
      const msg = (j.errors || []).map((e) => `${e.code}: ${e.message}`).join("; ") || text.slice(0, 300);
      if (r.status === 403) throw new ToolError(`Keine Berechtigung bei Amazon für ${path} (${msg}). Prüfen, ob die App die nötige Rolle hat und autorisiert ist.`);
      const e = new ToolError(`Amazon-Fehler HTTP ${r.status} bei ${path}: ${msg}`); e.status = r.status; throw e;
    }
    return j;
  }
}

// ---- Reports API 2021-06-30 ----
export async function createReport(env, reportType, marketplaceIds, start, end) {
  const body = { reportType, marketplaceIds };
  if (start) body.dataStartTime = start;
  if (end) body.dataEndTime = end;
  const j = await sp(env, "POST", "/reports/2021-06-30/reports", { body });
  return j.reportId;
}

export async function getReport(env, reportId) {
  return sp(env, "GET", `/reports/2021-06-30/reports/${reportId}`);
}

export async function downloadReport(env, documentId) {
  const doc = await sp(env, "GET", `/reports/2021-06-30/documents/${documentId}`);
  const r = await fetch(doc.url);
  if (!r.ok) throw new ToolError(`Berichtsdatei konnte nicht geladen werden (HTTP ${r.status}).`);
  let stream = r.body;
  if (doc.compressionAlgorithm === "GZIP") stream = stream.pipeThrough(new DecompressionStream("gzip"));
  const buf = new Uint8Array(await new Response(stream).arrayBuffer());
  // EU-Berichte kommen teils in Windows-1252 statt UTF-8
  const utf = new TextDecoder("utf-8").decode(buf);
  return utf.includes("�") ? new TextDecoder("windows-1252").decode(buf) : utf;
}

// ---- Finanzen: Erstattungen an Kunden (RefundEventList) ----
export async function refundEvents(env, after, before, nextToken) {
  const query = nextToken ? { NextToken: nextToken } : { PostedAfter: after, PostedBefore: before, MaxResultsPerPage: 100 };
  const j = await sp(env, "GET", "/finances/v0/financialEvents", { query });
  const p = j.payload || {};
  return { events: p.FinancialEvents?.RefundEventList || [], shipments: p.FinancialEvents?.ShipmentEventList || [], next: p.NextToken || null };
}

// ---- Inbound-Sendungen (Fulfillment Inbound v0) ----
const SHIP_STATUS = ["WORKING", "SHIPPED", "RECEIVING", "CANCELLED", "DELETED", "CLOSED", "ERROR", "IN_TRANSIT", "DELIVERED", "CHECKED_IN"];

export async function listShipments(env, marketplaceId, after, before, nextToken) {
  const query = nextToken
    ? { QueryType: "NEXT_TOKEN", NextToken: nextToken, MarketplaceId: marketplaceId }
    : { QueryType: "DATE_RANGE", LastUpdatedAfter: after, LastUpdatedBefore: before, ShipmentStatusList: SHIP_STATUS, MarketplaceId: marketplaceId };
  const j = await sp(env, "GET", "/fba/inbound/v0/shipments", { query });
  return { shipments: j.payload?.ShipmentData || [], next: j.payload?.NextToken || null };
}

// Artikel aller Sendungen, die im Zeitraum aktualisiert wurden (jede Zeile enthaelt die ShipmentId)
export async function shipmentItemsByDate(env, marketplaceId, after, before, nextToken) {
  const query = nextToken
    ? { QueryType: "NEXT_TOKEN", NextToken: nextToken, MarketplaceId: marketplaceId }
    : { QueryType: "DATE_RANGE", LastUpdatedAfter: after, LastUpdatedBefore: before, MarketplaceId: marketplaceId };
  const j = await sp(env, "GET", "/fba/inbound/v0/shipmentItems", { query });
  return { items: j.payload?.ItemData || [], next: j.payload?.NextToken || null };
}

export async function shipmentItems(env, marketplaceId, shipmentId) {
  const items = [];
  let next = null;
  do {
    const query = next ? { QueryType: "NEXT_TOKEN", NextToken: next, MarketplaceId: marketplaceId } : { MarketplaceId: marketplaceId };
    const j = await sp(env, "GET", `/fba/inbound/v0/shipments/${encodeURIComponent(shipmentId)}/items`, { query });
    items.push(...(j.payload?.ItemData || []));
    next = j.payload?.NextToken || null;
  } while (next);
  return items;
}
