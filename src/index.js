// Canzt Erstattungs-Tool – Einstiegspunkt (Cloudflare Worker)
import { verifyAccess } from "./auth.js";
import { ensureSchema } from "./schema.js";
import { ToolError, now, log, getSetting, setSetting, all } from "./db.js";
import { spapiConfigured } from "./spapi.js";
import { startRun, tick, evaluate, loadConfig, DEFAULT_CONFIG } from "./sync.js";
import { mergeRules } from "./detect.js";
import { submitInfo, TYPE_LABEL } from "./claims.js";
import { sendMail, sendDigest, handleIncoming } from "./mail.js";
import { seedDemo } from "./demo.js";
import { num } from "./amazon.js";
import PAGE from "./ui.html";

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });

const SECURITY_HEADERS = {
  "X-Frame-Options": "DENY",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
};

const STATUS_GROUPS = {
  offen: ["neu", "freigegeben"],
  eingereicht: ["eingereicht", "rueckfrage"],
  abgeschlossen: ["erstattet", "abgelehnt", "verworfen", "erledigt"],
};
const ALLOWED_TYPES = ["application/pdf", "image/png", "image/jpeg", "image/webp"];
const MAX_UPLOAD = 20 * 1024 * 1024;

async function docsFor(env, shipmentId) {
  const docs = await all(env, "SELECT id, kind, filename, size, created FROM documents WHERE shipment_id = ? ORDER BY id", shipmentId);
  const invoices = await all(env, `SELECT i.id, i.supplier, i.number, i.day, d.id AS doc_id, d.filename FROM invoice_shipments s JOIN invoices i ON i.id = s.invoice_id
     LEFT JOIN documents d ON d.invoice_id = i.id WHERE s.shipment_id = ?`, shipmentId);
  return { docs, invoices };
}

async function listCases(env, group) {
  const states = STATUS_GROUPS[group];
  const rows = states
    ? await all(env, `SELECT * FROM cases WHERE status IN (${states.map(() => "?").join(",")}) ORDER BY CASE WHEN deadline IS NULL THEN 1 ELSE 0 END, deadline, amount_eur DESC`, ...states)
    : await all(env, "SELECT * FROM cases ORDER BY updated DESC LIMIT 500");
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

async function caseAction(env, user, b) {
  const c = await env.DB.prepare("SELECT * FROM cases WHERE key = ?").bind(b.key).first();
  if (!c) throw new ToolError("Fall nicht gefunden.");
  const set = async (fields) => {
    const keys = Object.keys(fields);
    await env.DB.prepare(`UPDATE cases SET ${keys.map((k) => `${k} = ?`).join(", ")}, updated = ? WHERE key = ?`).bind(...keys.map((k) => fields[k]), now(), b.key).run();
  };
  switch (b.action) {
    case "approve":
      if (c.status !== "neu") throw new ToolError("Nur neue Fälle können freigegeben werden.");
      await set({ status: "freigegeben" }); break;
    case "reject":
      await set({ status: "verworfen", note: (b.note || "verworfen").slice(0, 500) }); break;
    case "reopen":
      await set({ status: "neu" }); break;
    case "submit": {
      const id = String(b.amazon_case_id || "").replace(/\D/g, "");
      if (id.length < 6) throw new ToolError("Bitte die Fall-ID aus Seller Central eintragen (nur Ziffern).");
      await set({ status: "eingereicht", amazon_case_id: id, submitted_at: now() }); break;
    }
    case "set_status": {
      const allowed = ["eingereicht", "rueckfrage", "erstattet", "abgelehnt", "verworfen"];
      if (!allowed.includes(b.status)) throw new ToolError("Unbekannter Status.");
      const fields = { status: b.status };
      if (b.status === "erstattet") { fields.reimbursed_eur = b.amount != null && b.amount !== "" ? num(b.amount) : c.reimbursed_eur; fields.reimbursed_at = now().slice(0, 10); }
      if (b.note) fields.note = String(b.note).slice(0, 500);
      await set(fields); break;
    }
    default: throw new ToolError("Unbekannte Aktion.");
  }
  await log(env, "info", `${user.email}: Fall ${b.key} → ${b.action}${b.status ? " " + b.status : ""}`);
  return { ok: true };
}

async function upload(env, user, request) {
  if (!env.BELEGE) throw new ToolError("Der Dateispeicher (R2) ist noch nicht verbunden.");
  const form = await request.formData();
  const file = form.get("file");
  if (!file || typeof file === "string") throw new ToolError("Keine Datei erhalten.");
  if (file.size > MAX_UPLOAD) throw new ToolError("Datei zu groß (max. 20 MB).");
  if (!ALLOWED_TYPES.includes(file.type)) throw new ToolError("Nur PDF, PNG, JPG oder WEBP.");
  const kind = String(form.get("kind") || "");
  if (!["pod", "termin", "invoice", "sonstiges"].includes(kind)) throw new ToolError("Unbekannte Belegart.");
  const shipmentId = form.get("shipment_id") ? String(form.get("shipment_id")).trim() : null;
  let invoiceId = null;
  if (kind === "invoice") {
    const r = await env.DB.prepare("INSERT INTO invoices (supplier, number, day, note, created) VALUES (?,?,?,?,?)")
      .bind(String(form.get("supplier") || "").slice(0, 120), String(form.get("number") || "").slice(0, 60), String(form.get("day") || "").slice(0, 10) || null,
        String(form.get("note") || "").slice(0, 300), now()).run();
    invoiceId = r.meta.last_row_id;
    const ships = String(form.get("shipments") || "").split(/[\s,;]+/).filter(Boolean);
    if (shipmentId) ships.push(shipmentId);
    for (const s of new Set(ships)) await env.DB.prepare("INSERT OR IGNORE INTO invoice_shipments (invoice_id, shipment_id) VALUES (?,?)").bind(invoiceId, s).run();
  } else if (!shipmentId) throw new ToolError("Zu welcher Sendung gehört der Beleg?");
  const safe = file.name.replace(/[^\w.\-]+/g, "_").slice(-120);
  const key = `${kind}/${shipmentId || "rechnung-" + invoiceId}/${Date.now()}-${safe}`;
  await env.BELEGE.put(key, file.stream(), { httpMetadata: { contentType: file.type } });
  const r = await env.DB.prepare("INSERT INTO documents (kind, shipment_id, invoice_id, filename, content_type, size, r2_key, created, created_by) VALUES (?,?,?,?,?,?,?,?,?)")
    .bind(kind, kind === "invoice" ? null : shipmentId, invoiceId, safe, file.type, file.size, key, now(), user.email).run();
  await log(env, "info", `${user.email}: Beleg hochgeladen (${kind}, ${shipmentId || "Rechnung " + invoiceId}): ${safe}`);
  return { ok: true, id: r.meta.last_row_id, invoice_id: invoiceId };
}

// Einstandskosten und Masse per CSV (Trenner ; oder , oder Tab, Dezimalkomma erlaubt)
function parseProductsCsv(text) {
  const lines = String(text || "").split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) throw new ToolError("Die CSV braucht eine Kopfzeile und mindestens eine Zeile.");
  const sep = lines[0].includes("\t") ? "\t" : lines[0].split(";").length > lines[0].split(",").length ? ";" : ",";
  const head = lines[0].split(sep).map((h) => h.trim().toLowerCase().replace(/["']/g, ""));
  const col = (...names) => head.findIndex((h) => names.some((n) => h === n || h.startsWith(n)));
  const ix = { sku: col("sku", "msku"), title: col("title", "titel", "name", "produkt"), cogs: col("cogs", "einstand", "ek", "kosten", "cost"),
    len: col("len", "länge", "laenge", "l_cm"), wid: col("wid", "breite", "b_cm"), hei: col("hei", "höhe", "hoehe", "h_cm"), weight: col("weight", "gewicht") };
  if (ix.sku < 0) throw new ToolError("Spalte „sku“ fehlt in der Kopfzeile.");
  const feeCols = head.map((h, i) => [h, i]).filter(([h]) => /^(fee|gebühr|gebuehr)[_ ]?[a-z]{2}$/.test(h));
  return lines.slice(1).map((l) => {
    const c = l.split(sep).map((x) => x.trim().replace(/^"|"$/g, ""));
    const v = (i) => (i >= 0 && c[i] !== "" ? num(c[i]) : null);
    const fees = {};
    for (const [h, i] of feeCols) if (c[i]) fees[h.slice(-2).toUpperCase()] = num(c[i]);
    return { sku: c[ix.sku], title: ix.title >= 0 ? c[ix.title] : null, cogs_eur: v(ix.cogs), len_cm: v(ix.len), wid_cm: v(ix.wid), hei_cm: v(ix.hei), weight_g: v(ix.weight),
      own_fee: Object.keys(fees).length ? fees : null };
  }).filter((p) => p.sku);
}

async function saveProducts(env, list) {
  for (const p of list) {
    await env.DB.prepare(`INSERT INTO products (sku, title, cogs_eur, len_cm, wid_cm, hei_cm, weight_g, own_fee, updated) VALUES (?,?,?,?,?,?,?,?,?)
      ON CONFLICT(sku) DO UPDATE SET title=COALESCE(excluded.title, title), cogs_eur=COALESCE(excluded.cogs_eur, cogs_eur), len_cm=COALESCE(excluded.len_cm, len_cm),
      wid_cm=COALESCE(excluded.wid_cm, wid_cm), hei_cm=COALESCE(excluded.hei_cm, hei_cm), weight_g=COALESCE(excluded.weight_g, weight_g),
      own_fee=COALESCE(excluded.own_fee, own_fee), updated=excluded.updated`)
      .bind(String(p.sku).slice(0, 80), p.title || null, p.cogs_eur ?? null, p.len_cm ?? null, p.wid_cm ?? null, p.hei_cm ?? null, p.weight_g ?? null,
        p.own_fee ? JSON.stringify(p.own_fee) : null, now()).run();
  }
  return list.length;
}

// Helium-10-Export: alle Sendungs-, Bestell- und FNSKU-Nummern merken, damit nichts doppelt eingereicht wird
async function importExternal(env, source, text) {
  const lines = String(text || "").split(/\r?\n/).filter((l) => l.trim());
  let n = 0;
  for (const line of lines.slice(1)) {
    const refs = new Set([...line.matchAll(/FBA[0-9A-Z]{8,}|\d{3}-\d{7}-\d{7}|X00[0-9A-Z]{7}|B0[0-9A-Z]{8}/g)].map((m) => m[0]));
    if (!refs.size) continue;
    const k = source + "|" + [...refs].sort().join(",");
    await env.DB.prepare("INSERT OR IGNORE INTO external_claims (k, source, refs, raw, created) VALUES (?,?,?,?,?)").bind(k, source, JSON.stringify([...refs]), line.slice(0, 1000), now()).run();
    n++;
  }
  return n;
}

async function handle(request, env, user) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (method === "GET" && (path === "/" || path === "/index.html")) {
    return new Response(PAGE, { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", ...SECURITY_HEADERS } });
  }
  if (method === "POST") {
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin) return json({ error: "Ungültige Herkunft" }, 403);
  }
  if (method === "POST" && path === "/api/upload") return json(await upload(env, user, request));
  const body = method === "POST" ? await request.json().catch(() => ({})) : {};

  if (method === "GET" && path === "/api/status") {
    const counts = Object.fromEntries((await all(env, "SELECT status, COUNT(*) AS n, SUM(COALESCE(amount_eur,0)) AS eur FROM cases GROUP BY status")).map((r) => [r.status, r]));
    const recovered = await env.DB.prepare("SELECT SUM(reimbursed_eur) AS eur FROM cases WHERE status = 'erstattet'").first();
    const run = await getSetting(env, "run");
    return json({
      user: user.email, demo: !spapiConfigured(env) && env.DEMO === "1",
      configured: { spapi: spapiConfigured(env), mail: !!env.RESEND_API_KEY, belege: !!env.BELEGE },
      counts, recovered_eur: recovered?.eur || 0,
      run: run ? { started: run.started, done: run.done, finished: run.finished, initial: run.initial, total: run.jobs.length,
        fertig: run.jobs.filter((j) => j.st === "done").length, fehler: run.jobs.filter((j) => j.st === "failed").map((j) => `${j.kind} ${j.mp || ""} ${j.s || ""}: ${j.err || ""}`) } : null,
      last_run: await getSetting(env, "last_run"),
      products: (await env.DB.prepare("SELECT COUNT(*) AS n, SUM(CASE WHEN cogs_eur IS NULL THEN 1 ELSE 0 END) AS ohne FROM products").first()),
    });
  }
  if (method === "GET" && path === "/api/cases") return json({ cases: await listCases(env, url.searchParams.get("group") || "offen") });
  if (method === "POST" && path === "/api/cases/action") return json(await caseAction(env, user, body));

  if (method === "GET" && path === "/api/shipments") {
    const rows = await all(env, "SELECT * FROM shipments WHERE status NOT IN ('CANCELLED','DELETED') ORDER BY first_seen DESC LIMIT 200");
    const out = [];
    for (const s of rows) {
      const items = JSON.parse(s.items);
      out.push({ ...s, items, shipped: items.reduce((a, b) => a + (b.shipped || 0), 0), received: items.reduce((a, b) => a + (b.received || 0), 0), ...(await docsFor(env, s.id)) });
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
    if (d.invoice_id) { await env.DB.prepare("DELETE FROM invoice_shipments WHERE invoice_id = ?").bind(d.invoice_id).run(); await env.DB.prepare("DELETE FROM invoices WHERE id = ?").bind(d.invoice_id).run(); }
    await log(env, "info", `${user.email}: Beleg gelöscht: ${d.filename}`);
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

  if (method === "POST" && path === "/api/run/start") { await startRun(env, `Knopf (${user.email})`); return json({ run: await tick(env, 20e3) }); }
  if (method === "POST" && path === "/api/run/evaluate") return json(await evaluate(env));
  if (method === "POST" && path === "/api/import/h10") {
    const n = await importExternal(env, "helium10", body.csv);
    await log(env, "info", `${user.email}: Helium-10-Export importiert (${n} Fälle)`);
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
    const next = { ...cur, ...body, rules: mergeRules({ ...cur.rules, ...(body.rules || {}) }) };
    for (const k of ["reportMarketplaces", "feeMarketplaces", "inboundMarketplaces"]) if (!Array.isArray(next[k])) next[k] = DEFAULT_CONFIG[k];
    await setSetting(env, "config", next);
    await log(env, "info", `${user.email}: Einstellungen gespeichert`);
    return json(next);
  }
  return json({ error: "Nicht gefunden" }, 404);
}

export default {
  async fetch(request, env, ctx) {
    await ensureSchema(env);
    const user = await verifyAccess(request, env);
    if (!user) {
      return new Response("Kein Zugriff. Der Login-Schutz (Cloudflare Access) ist nicht eingerichtet oder die Anmeldung fehlt.", {
        status: 403, headers: { "Content-Type": "text/plain; charset=utf-8" },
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
    const job = async () => {
      if (event.cron === "0 5 * * FRI") {
        if (!spapiConfigured(env)) { await log(env, "warnung", "Freitagslauf übersprungen: Amazon-Zugangsdaten fehlen."); return; }
        await startRun(env, "Freitag");
      }
      await tick(env);
    };
    // Kein waitUntil: der Cron-Aufruf laeuft so lange, bis der Durchlauf fertig ist (max. 15 Minuten)
    await job().catch((e) => log(env, "fehler", "Cron: " + (e.stack || e.message)));
  },

  // Weitergeleitete Amazon-Mails (Cloudflare Email Routing → dieser Worker)
  async email(message, env, ctx) {
    await ensureSchema(env);
    const raw = await new Response(message.raw).text();
    await handleIncoming(env, raw.slice(0, 2_000_000));
  },
};
