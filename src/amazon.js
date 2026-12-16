// Amazon-Stammdaten: Marktplaetze, Regionen, Bericht-Parser

export const MARKETPLACES = {
  DE: { id: "A1PA6795UKMFR9", domain: "amazon.de", sc: "https://sellercentral.amazon.de", currency: "EUR", region: "EU" },
  FR: { id: "A13V1IB3VIYZZH", domain: "amazon.fr", sc: "https://sellercentral.amazon.fr", currency: "EUR", region: "EU" },
  IT: { id: "APJ6JRA9NG5V4", domain: "amazon.it", sc: "https://sellercentral.amazon.it", currency: "EUR", region: "EU" },
  ES: { id: "A1RKKUPIHCS9HS", domain: "amazon.es", sc: "https://sellercentral.amazon.es", currency: "EUR", region: "EU" },
  NL: { id: "A1805IZSGTT6HS", domain: "amazon.nl", sc: "https://sellercentral.amazon.nl", currency: "EUR", region: "EU" },
  BE: { id: "AMEN7PMS3EDWL", domain: "amazon.com.be", sc: "https://sellercentral.amazon.com.be", currency: "EUR", region: "EU" },
  IE: { id: "A28R8C7NBKEWEA", domain: "amazon.ie", sc: "https://sellercentral.amazon.ie", currency: "EUR", region: "EU" },
  SE: { id: "A2NODRKZP88ZB9", domain: "amazon.se", sc: "https://sellercentral.amazon.se", currency: "SEK", region: "EU" },
  PL: { id: "A1C3SOZRARQ6R3", domain: "amazon.pl", sc: "https://sellercentral.amazon.pl", currency: "PLN", region: "EU" },
  UK: { id: "A1F83G8C2ARO7P", domain: "amazon.co.uk", sc: "https://sellercentral.amazon.co.uk", currency: "GBP", region: "UK" },
};

const BY_ID = Object.fromEntries(Object.entries(MARKETPLACES).map(([k, v]) => [v.id, k]));
export const mpById = (id) => BY_ID[id] || null;

// "Amazon.de", "amazon.co.uk", "DE", "GB" -> "DE" / "UK"
export function mpCode(s) {
  if (!s) return null;
  const t = String(s).trim().toLowerCase();
  if (t === "gb" || t === "uk") return "UK";
  const up = t.toUpperCase();
  if (MARKETPLACES[up]) return up;
  for (const [k, v] of Object.entries(MARKETPLACES)) if (t === v.domain || t.endsWith(v.domain) || t === "www." + v.domain) return k;
  return BY_ID[s] || null;
}

// Land einer Ledger-Zeile -> Region (UK getrennt vom EU-Lagernetz)
export const regionOf = (country) => (["GB", "UK"].includes(String(country || "").toUpperCase()) ? "UK" : "EU");

// Spaltennamen vereinheitlichen: "Event Type" -> "eventtype", "approval-date" -> "approvaldate"
const norm = (h) => String(h || "").toLowerCase().replace(/[^a-z0-9]/g, "");

export function parseTsv(text) {
  const lines = String(text || "").replace(/^﻿/, "").split(/\r?\n/).filter((l) => l.length);
  if (!lines.length) return [];
  const head = lines[0].split("\t").map(norm);
  return lines.slice(1).map((line) => {
    const cells = line.split("\t");
    const row = {};
    head.forEach((h, i) => { row[h] = (cells[i] ?? "").replace(/^"|"$/g, "").trim(); });
    return row;
  });
}

// Zahlen in Berichten: "1.234,56" (EU) oder "1,234.56" (UK) oder "12.5"
export function num(v) {
  if (v === undefined || v === null || v === "") return 0;
  let s = String(v).trim();
  if (/^-?\d{1,3}(\.\d{3})*,\d+$/.test(s) || /^-?\d+,\d+$/.test(s)) s = s.replace(/\./g, "").replace(",", ".");
  else s = s.replace(/,/g, "");
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

// Datum aus Berichten -> "YYYY-MM-DD"
export function day(v) {
  if (!v) return null;
  const s = String(v).trim();
  let m = s.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = s.match(/^(\d{1,2})[./](\d{1,2})[./](\d{4})/); // 31.10.2026 oder 10/31/2026 (nicht eindeutig) – Punkt = deutsch
  if (m) {
    const [a, b] = s.includes(".") ? [m[1], m[2]] : [m[2], m[1]];
    return `${m[3]}-${b.padStart(2, "0")}-${a.padStart(2, "0")}`;
  }
  const d = new Date(s);
  return isNaN(d) ? null : d.toISOString().slice(0, 10);
}

export const addDays = (d, n) => new Date(Date.parse(d + "T00:00:00Z") + n * 86400000).toISOString().slice(0, 10);
export const daysBetween = (a, b) => Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / 86400000);
export const today = () => new Date().toISOString().slice(0, 10);
