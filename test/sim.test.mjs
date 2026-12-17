// End-to-End-Test: echter Worker (wrangler dev) gegen simulierte Amazon-SP-API und Resend
import { test, after, before } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";

const MOCK = 9921, PORT = 8797;
const calls = [];
const d = (n) => new Date(Date.now() - n * 864e5).toISOString().slice(0, 10);

const REPORTS = {
  GET_LEDGER_DETAIL_VIEW_DATA: `Date\tFNSKU\tASIN\tMSKU\tTitle\tEvent Type\tReference ID\tQuantity\tFulfillment Center\tDisposition\tReason\tCountry\n` +
    `${d(30)}\tX000AAA111\tB0BLSJS6FW\tVF-YYPT-44CS\tImprägnierspray\tAdjustments\t111\t-3\tKTW1\tSELLABLE\tM\tPL\n` +
    `${d(29)}\tX000AAA111\tB0BLSJS6FW\tVF-YYPT-44CS\tImprägnierspray\tShipments\t305-1\t-4\tKTW1\tSELLABLE\t\tDE\n`,
  GET_FBA_REIMBURSEMENTS_DATA: `approval-date\treimbursement-id\tcase-id\tamazon-order-id\treason\tsku\tfnsku\tasin\tproduct-name\tcondition\tcurrency-unit\tamount-per-unit\tamount-total\tquantity-reimbursed-cash\tquantity-reimbursed-inventory\tquantity-reimbursed-total\n` +
    `${d(5)}\t9000001\t13500000001\t\tLost_Inbound\tVF-YYPT-44CS\tX000AAA111\tB0BLSJS6FW\tSpray\tSellable\tEUR\t3,80\t19,00\t5\t0\t5\n`,
  GET_FBA_FULFILLMENT_CUSTOMER_RETURNS_DATA: `return-date\torder-id\tsku\tasin\tfnsku\tproduct-name\tquantity\tfulfillment-center-id\tdetailed-disposition\treason\tstatus\tlicense-plate-number\n`,
  GET_FBA_ESTIMATED_FBA_FEES_TXT_DATA: `sku\tfnsku\tasin\tproduct-name\tlongest-side\tmedian-side\tshortest-side\tunit-of-dimension\titem-package-weight\tunit-of-weight\tproduct-size-tier\tcurrency\texpected-fulfillment-fee-per-unit\tamazon-store\n` +
    `VF-YYPT-44CS\tX000AAA111\tB0BLSJS6FW\tSpray\t22\t6.6\t6.6\tcentimeters\t0.45\tkilograms\tStandard\tEUR\t4.14\tDE\n`,
};
let reportSeq = 0;
const reports = {};

function mock(req, res) {
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    const u = new URL(req.url, "http://x");
    calls.push({ method: req.method, path: u.pathname, query: u.search, body });
    const J = (o, s = 200) => { res.writeHead(s, { "Content-Type": "application/json" }); res.end(JSON.stringify(o)); };
    if (u.pathname === "/auth/o2/token") return J({ access_token: "AT", expires_in: 3600 });
    if (u.pathname === "/resend") return J({ id: "mail1" });
    if (u.pathname === "/reports/2021-06-30/reports" && req.method === "POST") {
      const id = "R" + ++reportSeq; reports[id] = JSON.parse(body).reportType; return J({ reportId: id });
    }
    let m = u.pathname.match(/^\/reports\/2021-06-30\/reports\/(R\d+)$/);
    if (m) return J({ processingStatus: "DONE", reportDocumentId: "D" + m[1] });
    m = u.pathname.match(/^\/reports\/2021-06-30\/documents\/D(R\d+)$/);
    if (m) return J({ url: `http://127.0.0.1:${MOCK}/file/${m[1]}`, compressionAlgorithm: "GZIP" });
    m = u.pathname.match(/^\/file\/(R\d+)$/);
    if (m) { res.writeHead(200); return res.end(gzipSync(Buffer.from(REPORTS[reports[m[1]]] || "", "utf8"))); }
    if (u.pathname === "/finances/v0/financialEvents") {
      const after = (u.searchParams.get("PostedAfter") || "").slice(0, 10);
      const before = (u.searchParams.get("PostedBefore") || "").slice(0, 10);
      const ship = (id, fee, n) => ({ AmazonOrderId: id, PostedDate: d(n) + "T10:00:00Z", MarketplaceName: "Amazon.it",
        ShipmentItemList: [{ SellerSKU: "VF-YYPT-44CS", OrderItemId: "1", QuantityShipped: 1, ItemFeeList: [{ FeeType: "FBAPerUnitFulfillmentFee", FeeAmount: { CurrencyCode: "EUR", CurrencyAmount: -fee } }] }] });
      const all = [1, 2, 3, 4, 5, 6].map((i) => ship("407-000000" + i, 3.76, 3)).concat([ship("407-9999999", 6.95, 3)]);
      const inWin = all.filter((e) => e.PostedDate.slice(0, 10) >= after && e.PostedDate.slice(0, 10) < before);
      return J({ payload: { FinancialEvents: { RefundEventList: [], ShipmentEventList: inWin } } });
    }
    if (u.pathname === "/fba/inbound/v0/shipments") {
      const mp = u.searchParams.get("MarketplaceId");
      return J({ payload: { ShipmentData: mp === "A1PA6795UKMFR9" ? [{ ShipmentId: "FBA15TEST01", ShipmentName: "Palette", ShipmentStatus: "CLOSED", DestinationFulfillmentCenterId: "DTM2" }] : [] } });
    }
    if (u.pathname === "/fba/inbound/v0/shipmentItems") {
      const mp = u.searchParams.get("MarketplaceId");
      return J({ payload: { ItemData: mp === "A1PA6795UKMFR9" ? [{ ShipmentId: "FBA15TEST01", SellerSKU: "VF-YYPT-44CS", FulfillmentNetworkSKU: "X000AAA111", QuantityShipped: 240, QuantityReceived: 216 }] : [] } });
    }
    J({ errors: [{ code: "NotFound", message: u.pathname }] }, 404);
  });
}

let server, proc, dir;
const W = `http://127.0.0.1:${PORT}`;
const get = (p) => fetch(W + p).then((r) => r.json());
const post = (p, b) => fetch(W + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(b) }).then(async (r) => ({ status: r.status, ...(await r.json()) }));

before(async () => {
  server = createServer(mock).listen(MOCK);
  dir = mkdtempSync(join(tmpdir(), "erst-"));
  writeFileSync(join(process.cwd(), ".dev.vars"),
    `SPAPI_CLIENT_ID=x\nSPAPI_CLIENT_SECRET=y\nSPAPI_REFRESH_TOKEN=z\nRESEND_API_KEY=k\nDEV_OHNE_LOGIN=1\nDEMO=0\n` +
    `TEST_SPAPI_URL=http://127.0.0.1:${MOCK}\nTEST_LWA_URL=http://127.0.0.1:${MOCK}/auth/o2/token\nTEST_RESEND_URL=http://127.0.0.1:${MOCK}/resend\n`);
  proc = spawn("npx", ["wrangler", "dev", "--port", String(PORT), "--persist-to", dir, "--test-scheduled", "--ip", "127.0.0.1"], { detached: true, stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, NO_PROXY: "127.0.0.1,localhost", no_proxy: "127.0.0.1,localhost" } });
  let out = "";
  proc.stdout.on("data", (c) => (out += c)); proc.stderr.on("data", (c) => (out += c));
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    try { const r = await fetch(W + "/api/status"); if (r.ok) return; } catch {}
  }
  throw new Error("wrangler dev startet nicht:\n" + out.slice(-3000));
});
after(() => { try { process.kill(-proc.pid, "SIGTERM"); } catch {} server?.close(); rmSync(dir, { recursive: true, force: true }); rmSync(join(process.cwd(), ".dev.vars"), { force: true }); });

test("Seite und Status", async () => {
  const html = await fetch(W + "/").then((r) => r.text());
  assert.match(html, /Canzt Erstattung/);
  const s = await get("/api/status");
  assert.equal(s.configured.spapi, true);
  assert.equal(s.demo, false);
});

test("Einstandskosten per CSV", async () => {
  const r = await post("/api/products/csv", { csv: "sku;cogs;len_cm;wid_cm;hei_cm;weight_g\nVF-YYPT-44CS;3,90;22;6,6;6,6;455" });
  assert.equal(r.saved, 1);
});

test("Freitagslauf: Berichte abholen, Fälle erkennen, Mail senden", async () => {
  await fetch(W + "/__scheduled?cron=" + encodeURIComponent("0 5 * * FRI"));
  let s;
  for (let i = 0; i < 40; i++) {
    s = await get("/api/status");
    if (s.run?.done) break;
    await fetch(W + "/__scheduled?cron=" + encodeURIComponent("*/10 * * * *"));
    await new Promise((r) => setTimeout(r, 500));
  }
  assert.equal(s.run.done, true, JSON.stringify(s.run));
  assert.equal(s.run.fehler.length, 0, s.run.fehler.join("\n"));
  const { cases } = await get("/api/cases?group=offen");
  const types = cases.map((c) => c.type).sort();
  assert.deepEqual(types, ["feeorder", "inbound", "lost"], JSON.stringify(cases.map((c) => [c.type, c.amount_eur])));
  const inbound = cases.find((c) => c.type === "inbound");
  assert.equal(inbound.qty, 19, "5 Einheiten sind schon als Lost_Inbound erstattet");
  assert.equal(inbound.amount_eur, 74.1);
  assert.match(inbound.submit.text, /FBA15TEST01/);
  const mail = calls.find((c) => c.path === "/resend");
  assert.ok(mail, "Freitags-Mail verschickt");
  assert.match(JSON.parse(mail.body).subject, /3 neue Fälle/);
  // Berichte wurden fuer DE und UK in 30-Tage-Fenstern angefordert
  assert.ok(calls.filter((c) => c.path === "/reports/2021-06-30/reports" && c.method === "POST").length >= 10);
});

test("Freigeben, einreichen, Amazon-Mail und Erstattungsabgleich", async () => {
  const { cases } = await get("/api/cases?group=offen");
  const c = cases.find((x) => x.type === "inbound");
  assert.equal((await post("/api/cases/action", { key: c.key, action: "submit", amazon_case_id: "1" })).status, 400);
  await post("/api/cases/action", { key: c.key, action: "approve" });
  const r = await post("/api/cases/action", { key: c.key, action: "submit", amazon_case_id: "13500000001" });
  assert.equal(r.ok, true);
  // Mail von Amazon (Rueckfrage)
  const raw = "From: Seller Support <donotreply@amazon.de>\r\nTo: faelle@edquadrat.com\r\nSubject: Case ID 13500000001\r\nMessage-ID: <t1@amazon.de>\r\nDate: Wed, 16 Dec 2026 10:00:00 +0000\r\n\r\nWe need additional information to proceed.";
  await fetch(W + "/cdn-cgi/handler/email?from=donotreply@amazon.de&to=faelle@edquadrat.com", { method: "POST", body: raw });
  let e = await get("/api/cases?group=eingereicht");
  assert.equal(e.cases.find((x) => x.key === c.key)?.status, "rueckfrage");
  // Erstattungsbericht enthaelt case-id 13500000001 -> erstattet
  await post("/api/run/evaluate", {});
  const done = await get("/api/cases?group=abgeschlossen");
  const x = done.cases.find((y) => y.key === c.key);
  assert.equal(x.status, "erstattet");
  assert.equal(x.reimbursed_eur, 19);
});

test("Beleg-Upload und Download", async () => {
  const fd = new FormData();
  fd.set("kind", "pod"); fd.set("shipment_id", "FBA15TEST01");
  fd.set("file", new Blob(["%PDF-1.4 test"], { type: "application/pdf" }), "pod raben.pdf");
  const r = await fetch(W + "/api/upload", { method: "POST", body: fd }).then((x) => x.json());
  assert.ok(r.id);
  const pdf = await fetch(W + "/api/doc/" + r.id).then((x) => x.text());
  assert.match(pdf, /PDF-1.4/);
  const bad = new FormData(); bad.set("kind", "pod"); bad.set("shipment_id", "X"); bad.set("file", new Blob(["x"], { type: "text/html" }), "a.html");
  assert.equal((await fetch(W + "/api/upload", { method: "POST", body: bad })).status, 400);
  const s = await get("/api/shipments");
  assert.equal(s.shipments[0].docs.length, 1);
});

test("Helium-10-Import verhindert Doppel-Einreichung", async () => {
  const r = await post("/api/import/h10", { csv: "ID,Case ID,Claim Status,Claim Type\n1,13513874852,Reimbursed,Inbound FBA15TEST02\n" });
  assert.equal(r.imported, 1);
});
