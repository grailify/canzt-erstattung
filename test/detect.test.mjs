// Tests der Fall-Erkennung, der Antragstexte, des Bericht-Parsers und der Mail-Auswertung
import { test } from "node:test";
import assert from "node:assert/strict";
import { detectCases } from "../src/detect.js";
import { claimText, submitInfo } from "../src/claims.js";
import { parseTsv, num, day, mpCode } from "../src/amazon.js";
import { parseMail } from "../src/mail.js";

const T = "2026-12-16";
const base = (over = {}) => ({
  today: T, products: { "VF-1": { cogs_eur: 4, len_cm: 22, wid_cm: 6.6, hei_cm: 6.6, weight_g: 455, own_fee: { DE: 4.0 } } },
  skuByFnsku: { X1: "VF-1" }, fnskuBySku: { "VF-1": "X1" }, unitsShipped: {}, externalRefs: new Set(),
  ledgerAdj: [], reimbursements: [], returns: [], refunds: [], shipments: [], feePreview: [], ...over,
});

test("Lagerverlust: offene M-Buchungen nach Wartezeit werden ein Fall, Funde werden verrechnet", () => {
  const d = base({ ledgerAdj: [
    { day: "2026-11-01", fnsku: "X1", sku: "VF-1", reason: "M", qty: -3, region: "EU", fc: "KTW1", country: "PL" },
    { day: "2026-11-05", fnsku: "X1", sku: "VF-1", reason: "F", qty: 1, region: "EU", fc: "KTW1", country: "PL" },
    { day: "2026-12-10", fnsku: "X1", sku: "VF-1", reason: "M", qty: -5, region: "EU", fc: "KTW1", country: "PL" }, // noch in Wartezeit
  ] });
  const c = detectCases(d).filter((x) => x.type === "lost");
  assert.equal(c.length, 1);
  assert.equal(c[0].qty, 2);
  assert.equal(c[0].amount_eur, 8);
  assert.equal(c[0].deadline, "2026-12-31");
});

test("Lagerverlust: von Amazon bereits erstattete Einheiten zählen nicht", () => {
  const d = base({
    ledgerAdj: [{ day: "2026-11-01", fnsku: "X1", sku: "VF-1", reason: "M", qty: -2, region: "EU" }],
    reimbursements: [{ reason: "Lost_Warehouse", fnsku: "X1", qty_total: 2, currency: "EUR" }],
  });
  assert.equal(detectCases(d).filter((x) => x.type === "lost").length, 0);
});

test("Lagerverlust: abgelaufene Frist (60 Tage) erzeugt keinen Fall", () => {
  const d = base({ ledgerAdj: [{ day: "2026-09-01", fnsku: "X1", sku: "VF-1", reason: "M", qty: -4, region: "EU" }] });
  assert.equal(detectCases(d).length, 0);
});

test("Rücksendung: Erstattung ohne Rückgabe im Fenster 45–105 Tage", () => {
  const d = base({
    refunds: [
      { order_id: "305-1", sku: "VF-1", qty: 1, amount: 16.99, currency: "EUR", mp: "DE", day: "2026-10-20" },
      { order_id: "305-2", sku: "VF-1", qty: 1, amount: 16.99, currency: "EUR", mp: "DE", day: "2026-10-20" },
      { order_id: "305-3", sku: "VF-1", qty: 1, amount: 16.99, currency: "EUR", mp: "DE", day: "2026-12-01" }, // zu frueh
    ],
    returns: [{ order_id: "305-2", sku: "VF-1", qty: 1 }],
  });
  const c = detectCases(d).filter((x) => x.type === "return");
  assert.deepEqual(c.map((x) => x.ref), ["305-1"]);
  assert.equal(c[0].amount_eur, 4); // Einstandskosten
  assert.equal(c[0].opens, "2026-12-04");
});

test("Inbound: Fehlmenge bei geschlossener Sendung", () => {
  const d = base({ shipments: [{ id: "FBA15X", status: "CLOSED", first_seen: "2026-11-01T00:00:00Z", closed_seen: "2026-11-20T00:00:00Z", mp: "DE", fc: "DTM2",
    items: [{ sku: "VF-1", fnsku: "X1", shipped: 240, received: 216 }, { sku: "B-2", fnsku: "X2", shipped: 10, received: 11 }] }] });
  const c = detectCases(d).filter((x) => x.type === "inbound");
  assert.equal(c.length, 1);
  assert.equal(c[0].qty, 24);
  assert.equal(c[0].amount_eur, 96);
  assert.equal(c[0].details.over.length, 1);
  assert.equal(c[0].deadline, null, "ohne Erstelldatum keine erfundene Frist");
  const d2 = base({ shipments: [{ id: "FBA15Y", name: "FBA STA (16.09.2026 10:15)-WRO5", status: "CLOSED", first_seen: "2026-12-16T00:00:00Z", mp: "DE", items: [{ sku: "VF-1", shipped: 10, received: 5 }] }] });
  assert.equal(detectCases(d2)[0].opens, "2026-09-16");
});

test("Inbound: von Helium 10 bereits eingereichte Sendung wird ausgelassen", () => {
  const d = base({ externalRefs: new Set(["FBA15X"]), shipments: [{ id: "FBA15X", status: "CLOSED", first_seen: "2026-11-01T00:00:00Z", mp: "DE", items: [{ sku: "VF-1", shipped: 10, received: 5 }] }] });
  assert.equal(detectCases(d).length, 0);
});

test("Zu niedrige Erstattung gegenüber Einstandskosten (inkl. GBP-Umrechnung)", () => {
  const d = base({ reimbursements: [
    { id: "R1", day: "2026-12-01", reason: "Lost_Warehouse", sku: "VF-1", per_unit: 1.5, currency: "GBP", qty_cash: 4, qty_total: 4 },
    { id: "R2", day: "2026-12-01", reason: "Lost_Warehouse", sku: "VF-1", per_unit: 3.9, currency: "EUR", qty_cash: 4, qty_total: 4 },
  ] });
  const c = detectCases(d).filter((x) => x.type === "gap");
  assert.deepEqual(c.map((x) => x.ref), ["R1"]);
  assert.equal(c[0].region, "UK");
});

test("Gebühr: Amazon misst größer als tatsächlich", () => {
  const d = base({
    feePreview: [{ sku: "VF-1", store: "DE", fnsku: "X1", longest: 24.1, median: 7.2, shortest: 7.0, dim_unit: "centimeters", weight: 0.52, weight_unit: "kilograms", fee: 4.21, currency: "EUR" }],
    unitsShipped: { "X1|DE": 140, "X1|FR": 60 },
  });
  d.feePreview.push({ ...d.feePreview[0], store: "FR" });
  const c = detectCases(d).filter((x) => x.type === "fee");
  assert.equal(c.length, 1, "ein Fall je SKU und Region");
  assert.equal(c[0].qty, 200);
  assert.deepEqual(c[0].details.marketplaces, ["DE", "FR"]);
});

test("Gebühr: ohne Maße wird nur das Gewicht geprüft", () => {
  const d = base({
    products: { "VF-1": { cogs_eur: 4, weight_g: 400 } },
    feePreview: [{ sku: "VF-1", store: "DE", fnsku: "X1", longest: 30, median: 9, shortest: 9, dim_unit: "cm", weight: 405, weight_unit: "grams", fee: 4.21, currency: "EUR" }],
  });
  assert.equal(detectCases(d).filter((x) => x.type === "fee").length, 0);
  d.feePreview[0].weight = 520;
  assert.equal(detectCases(d).filter((x) => x.type === "fee").length, 1);
});

test("Gebühr pro Bestellung: Ausreißer über dem üblichen Satz werden ein Fall", () => {
  const rows = [];
  for (let i = 0; i < 6; i++) rows.push({ day: "2026-12-0" + (i + 1), order_id: "407-" + i, sku: "VF-1", mp: "IT", qty: 1, fee_unit: 3.76, currency: "EUR" });
  rows.push({ day: "2026-12-08", order_id: "407-X", sku: "VF-1", mp: "IT", qty: 2, fee_unit: 6.95, currency: "EUR" });
  rows.push({ day: "2026-12-09", order_id: "407-Y", sku: "VF-1", mp: "IT", qty: 1, fee_unit: 3.79, currency: "EUR" }); // innerhalb Toleranz
  const c = detectCases(base({ orderFees: rows }), { feeOrderEnabled: true }).filter((x) => x.type === "feeorder");
  assert.equal(c.length, 1);
  assert.equal(c[0].details.usual_fee, 3.76);
  assert.deepEqual(c[0].details.orders.map((o) => o.order_id), ["407-X"]);
  assert.equal(c[0].amount_eur, 6.38);
  assert.match(claimText(c[0]), /407-X .*charged 6.95 EUR/);
});

test("Gebühr pro Bestellung: zu wenige Bestellungen im Monat ergeben keinen Fall", () => {
  const rows = [{ day: "2026-12-01", order_id: "a", sku: "VF-1", mp: "IT", qty: 1, fee_unit: 3.76 }, { day: "2026-12-02", order_id: "b", sku: "VF-1", mp: "IT", qty: 1, fee_unit: 6.95 }];
  assert.equal(detectCases(base({ orderFees: rows })).length, 0);
});

test("Mindestbetrag: kleine Fälle werden nicht angelegt", () => {
  const d = base({ ledgerAdj: [{ day: "2026-11-01", fnsku: "X1", sku: "VF-1", reason: "M", qty: -1, region: "EU" }] });
  assert.equal(detectCases(d, { minAmountEur: 5 }).length, 0);
  assert.equal(detectCases(d, { minAmountEur: 3 }).length, 1);
});

test("Antragstexte sind Englisch und enthalten die Referenzen", () => {
  const c = { type: "inbound", mp: "DE", ref: "FBA15X", qty: 24, details: { fc: "DTM2", short: [{ sku: "VF-1", fnsku: "X1", shipped: 240, received: 216, missing: 24 }], over: [] } };
  const t = claimText(c);
  assert.match(t, /Shipment FBA15X/);
  assert.match(t, /missing 24/);
  const s = submitInfo(c, {});
  assert.match(s.url, /sellercentral\.amazon\.de\/fba\/inbound-queue/);
  assert.ok(s.steps.length >= 3);
  assert.match(submitInfo({ type: "fee", mp: "UK", details: { amazon: {}, own: {} } }, {}).url, /amazon\.co\.uk/);
});

test("Bericht-Parser: Spaltennamen, Zahlen und Datumsformate", () => {
  const rows = parseTsv("Date\tFNSKU\tEvent Type\tQuantity\tReason\n2026-11-01\tX1\tAdjustments\t-2\tM\n");
  assert.equal(rows[0].eventtype, "Adjustments");
  assert.equal(num("1.234,56"), 1234.56);
  assert.equal(num("1,234.56"), 1234.56);
  assert.equal(num("-2"), -2);
  assert.equal(day("31.10.2026"), "2026-10-31");
  assert.equal(day("2026-11-01T08:00:00+00:00"), "2026-11-01");
  assert.equal(mpCode("Amazon.co.uk"), "UK");
  assert.equal(mpCode("amazon.de"), "DE");
});

test("Mail-Auswertung: Fall-ID und Ergebnis erkennen", () => {
  const raw = "From: Amazon Seller Support <seller-notification@amazon.de>\r\nSubject: =?UTF-8?Q?Ihr_Fall_wurde_bearbeitet?=\r\nContent-Type: text/plain\r\n\r\nCase ID: 13513874852\r\nWe have issued a reimbursement for 3 units.\r\n";
  const m = parseMail(raw);
  assert.equal(m.caseId, "13513874852");
  assert.equal(m.verdict, "erstattet");
  assert.equal(m.subject, "Ihr Fall wurde bearbeitet");
  const m2 = parseMail("From: x@amazon.de\r\nSubject: Re: Fall-ID 12345678901\r\n\r\nWir benötigen weitere Informationen, bitte senden Sie die Rechnung.");
  assert.equal(m2.caseId, "12345678901");
  assert.equal(m2.verdict, "rueckfrage");
  const v = parseMail("From: Gmail Team <forwarding-noreply@google.com>\r\nSubject: Gmail Forwarding Confirmation\r\n\r\nConfirmation code: 123456789\r\n");
  assert.equal(v.verdict, "bestaetigung");
  assert.equal(v.verify, "123456789");
});

test("Inbound: bereits erstattete Einheiten zaehlen nicht als fehlend", () => {
  const d = base({
    shipments: [{ id: "FBA15Z", name: "FBA STA (25.06.2026 10:15)-DTM2", status: "CLOSED", first_seen: "2026-12-16T00:00:00Z", mp: "DE",
      items: [{ sku: "VF-1", fnsku: "X1", shipped: 100, received: 20 }] }],
    reimbursements: [{ reason: "Lost_Inbound", fnsku: "X1", day: "2026-09-01", qty_total: 59 }, { reason: "Lost_Inbound", fnsku: "X1", day: "2026-01-01", qty_total: 50 }],
  });
  const c = detectCases(d).filter((x) => x.type === "inbound");
  assert.equal(c.length, 1);
  assert.equal(c[0].qty, 21, "80 fehlend minus 59 nach Sendungsdatum erstattet (die Januar-Erstattung zaehlt nicht)");
});

test("Gebühr pro Bestellung ist standardmäßig aus", () => {
  const rows = Array.from({ length: 10 }, (_, i) => ({ order_id: "O" + i, day: "2026-11-0" + (i % 9 + 1), sku: "VF-1", mp: "DE", qty: 1, fee_unit: i < 2 ? 3.82 : 3.36, currency: "EUR" }));
  assert.equal(detectCases(base({ orderFees: rows })).filter((x) => x.type === "feeorder").length, 0);
});

test("Rücksendung: reine Versandkosten-Erstattung (Artikelbetrag 0) ist kein Fall", () => {
  const d = base({ today: "2026-12-17", refunds: [{ day: "2026-10-01", order_id: "404-1", sku: "VF-1", qty: 1, amount: 0, currency: "EUR", mp: "IT" }] });
  assert.equal(detectCases(d).filter((x) => x.type === "return").length, 0);
});
