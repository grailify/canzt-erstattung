// Tests der Fall-Erkennung, der Antragstexte, des Bericht-Parsers und der Mail-Auswertung
import { test } from "node:test";
import assert from "node:assert/strict";
import { detectCases as detectAll, feeStep } from "../src/detect.js";
// Die meisten Tests pruefen die Erkennung an sich, daher hier ohne 10-Euro-Grenze
const detectCases = (d, r) => detectAll(d, { minAmountEur: 1, ...(r || {}) });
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
    reimbursements: [{ reason: "Lost_Warehouse", fnsku: "X1", day: "2026-11-25", qty_total: 2, currency: "EUR" }],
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

test("Gebühr: Amazon-Maße schieben das Produkt in eine teurere Stufe", () => {
  const d = base({
    products: { "VF-1": { cogs_eur: 4, len_cm: 22, wid_cm: 6.6, hei_cm: 5.5, weight_g: 455 } },
    feePreview: [{ sku: "VF-1", store: "DE", fnsku: "X1", longest: 24.1, median: 7.2, shortest: 7.0, dim_unit: "centimeters", weight: 0.52, weight_unit: "kilograms", fee: 4.21, currency: "EUR" }],
    unitsShipped: { "X1|DE": 140, "X1|FR": 60 },
  });
  d.feePreview.push({ ...d.feePreview[0], store: "FR" });
  const c = detectCases(d).filter((x) => x.type === "fee");
  assert.equal(c.length, 1, "ein Fall je SKU und Region");
  assert.equal(c[0].qty, 200);
  assert.deepEqual(c[0].details.marketplaces, ["DE", "FR"]);
  assert.match(c[0].details.own.step, /Extragrosser Umschlag/);
  assert.match(c[0].details.amazon.step, /Kleines Paket/);
});

test("Gebühr: Abweichung in derselben Stufe ist kein Fall (echte Fälle vom 17.12.2026)", () => {
  const cases = [
    // Spray: Amazon 19,9x6,1x5,9 / 300 g, eigene Hoehe faelschlich 4,2
    { own: [19.9, 6.1, 4.2, 300], amz: [19.9, 6.1, 5.9, 300] },
    // Reiniger Set: Amazon 22,2x18x4,5 / 240 g, eigen 20,2x16,2x4,9 / 270 g
    { own: [20.2, 16.2, 4.9, 270], amz: [22.2, 18, 4.5, 240] },
    // Black Box: gleiche Masse, Amazon 1210 g statt 1150 g
    { own: [30.7, 26.2, 6.6, 1150], amz: [30.7, 26.2, 6.6, 1210] },
  ];
  for (const x of cases) {
    const d = base({
      products: { "VF-1": { cogs_eur: 4, len_cm: x.own[0], wid_cm: x.own[1], hei_cm: x.own[2], weight_g: x.own[3] } },
      feePreview: [{ sku: "VF-1", store: "DE", fnsku: "X1", longest: x.amz[0], median: x.amz[1], shortest: x.amz[2], dim_unit: "cm", weight: x.amz[3], weight_unit: "grams" }],
      unitsShipped: { "X1|DE": 500 },
    });
    assert.equal(detectCases(d).filter((c) => c.type === "fee").length, 0, JSON.stringify(x));
  }
  assert.equal(feeStep([30.7, 26.2, 6.6], 1150).label, feeStep([30.7, 26.2, 6.6], 1210).label);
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
  assert.match(s.url, /sellercentral\.amazon\.de\/fba\/inbound-shipment\/summary\/FBA15\w+\/contents/);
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
    reimbursements: [{ reason: "Lost_Inbound", case_id: "C2", fnsku: "X1", day: "2026-09-01", qty_total: 59 }, { reason: "Lost_Inbound", case_id: "C1", fnsku: "X1", day: "2026-01-01", qty_total: 50 }],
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

test("Lagerschaden: Erstattung am selben Tag wird dem richtigen Ereignis zugeordnet (Fall vom 17.12.2026)", () => {
  const ev = (day) => ({ day, fnsku: "X1", sku: "VF-1", reason: "E", qty: -1, region: "EU" });
  const d = base({
    today: "2026-11-30",
    ledgerAdj: [ev("2026-10-20"), ev("2026-10-22"), ev("2026-11-11")],
    reimbursements: [
      { reason: "Damaged_Warehouse", fnsku: "X1", day: "2026-10-20", qty_total: 1, currency: "EUR" },
      { reason: "Damaged_Warehouse", fnsku: "X1", day: "2026-11-11", qty_total: 1, currency: "EUR" },
      { reason: "Damaged_Warehouse", fnsku: "X1", day: "2026-03-01", qty_total: 5, currency: "EUR" },
    ],
  });
  const c = detectCases(d).filter((x) => x.type === "damaged");
  assert.equal(c.length, 1);
  assert.equal(c[0].qty, 1);
  assert.equal(c[0].details.events[0].day, "2026-10-22", "alte Erstattungen aus dem Maerz decken keine Oktober-Schaeden");
});

test("Standard: Fälle unter 10 Euro werden nicht angelegt", () => {
  const d = base({ ledgerAdj: [{ day: "2026-11-01", fnsku: "X1", sku: "VF-1", reason: "M", qty: -2, region: "EU" }] });
  assert.equal(detectAll(d).length, 0, "2 x 4 EUR = 8 EUR");
  d.ledgerAdj[0].qty = -3;
  assert.equal(detectAll(d).length, 1, "3 x 4 EUR = 12 EUR");
});

test("Inbound: Sendungsdatum im Namen ist Tag/Monat/Jahr", () => {
  const mk = (name) => base({ shipments: [{ id: "FBA15Q", name, status: "CLOSED", first_seen: "2026-12-16T00:00:00Z", mp: "DE", items: [{ sku: "VF-1", shipped: 10, received: 5 }] }] });
  assert.equal(detectCases(mk("FBA STA (25/06/2026 08:06)-HAJ1"))[0].opens, "2026-06-25");
  assert.equal(detectCases(mk("FBA STA (02/03/2026 10:04)-LBA4"))[0].opens, "2026-03-02");
  assert.equal(detectCases(mk("FBA STA (16.09.2026 10:15)-WRO5"))[0].opens, "2026-09-16");
});

test("Lagerverlust: Funde vor dem Verlust zählen auch (Fall Reiniger Set, Okt. 2026)", () => {
  const d = base({
    today: "2026-12-17",
    ledgerAdj: [
      { day: "2026-10-12", fnsku: "X1", sku: "VF-1", reason: "F", qty: 48, region: "EU" },
      { day: "2026-10-23", fnsku: "X1", sku: "VF-1", reason: "M", qty: -43, region: "EU" },
      { day: "2026-10-28", fnsku: "X1", sku: "VF-1", reason: "F", qty: 24, region: "EU" },
    ],
  });
  assert.equal(detectCases(d).filter((x) => x.type === "lost").length, 0);
});

test("Inbound: Amazon-Fall wird der passenden Sendung zugeordnet (FBA15LYM6Y69, Fall 13221695222)", () => {
  const items = (a) => a.map(([sku, fnsku, shipped, received]) => ({ sku, fnsku, shipped, received }));
  const d = base({
    today: "2026-12-17",
    products: { A: { cogs_eur: 1.39 }, B: { cogs_eur: 1.45 }, H: { cogs_eur: 2.04 } },
    shipments: [
      { id: "FBA15LSMX8NY", name: "FBA STA (18/05/2026 07:00)-HAJ1", status: "CLOSED", first_seen: "2026-12-16T00:00:00Z", mp: "DE", items: items([["H", "XH", 100, 85]]) },
      { id: "FBA15LYM6Y69", name: "FBA STA (25/06/2026 07:48)-BER8", status: "CLOSED", first_seen: "2026-12-16T00:00:00Z", mp: "DE",
        items: items([["A", "XA", 300, 296], ["B", "XB", 864, 863], ["H", "XH", 2304, 2229]]) },
    ],
    reimbursements: [
      // Fall fuer eine andere (aeltere, hier nicht vorhandene) Sendung – darf nichts verrechnen
      { reason: "Lost_Inbound", case_id: "13085898452", day: "2026-07-25", fnsku: "XH", qty_total: 45, currency: "EUR" },
      { reason: "Lost_Inbound", case_id: "13085898452", day: "2026-07-25", fnsku: "XW", qty_total: 47, currency: "EUR" },
      // Fall zu FBA15LSMX8NY
      { reason: "Lost_Inbound", case_id: "12961530602", day: "2026-07-12", fnsku: "XH", qty_total: 15, currency: "EUR" },
      // Fall zu FBA15LYM6Y69
      { reason: "Lost_Inbound", case_id: "13221695222", day: "2026-09-01", fnsku: "XA", qty_total: 4, currency: "EUR" },
      { reason: "Lost_Inbound", case_id: "13221695222", day: "2026-09-01", fnsku: "XB", qty_total: 1, currency: "EUR" },
      { reason: "Lost_Inbound", case_id: "13221695222", day: "2026-09-01", fnsku: "XH", qty_total: 55, currency: "EUR" },
    ],
  });
  const c = detectCases(d).filter((x) => x.type === "inbound");
  assert.deepEqual(c.map((x) => [x.ref, x.qty]), [["FBA15LYM6Y69", 20]]);
});
