// Freitags-Mail (Resend) und Auswertung weitergeleiteter Amazon-Mails (Email Routing)
import { now, log, all } from "./db.js";
import { TYPE_LABEL } from "./claims.js";
import { daysBetween, today } from "./amazon.js";

const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const eur = (n) => (n == null ? "–" : n.toLocaleString("de-DE", { style: "currency", currency: "EUR" }));

export async function sendMail(env, subject, html) {
  if (!env.RESEND_API_KEY) return { ok: false, error: "RESEND_API_KEY fehlt bei Cloudflare." };
  if (!env.NOTIFY_EMAIL) return { ok: false, error: "NOTIFY_EMAIL fehlt." };
  const r = await fetch(env.TEST_RESEND_URL || "https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: "Bearer " + env.RESEND_API_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({
      from: env.NOTIFY_FROM || "Canzt Erstattung <onboarding@resend.dev>",
      to: env.NOTIFY_EMAIL.split(",").map((s) => s.trim()).filter(Boolean),
      subject, html,
    }),
  });
  if (r.ok) return { ok: true };
  return { ok: false, error: `HTTP ${r.status}: ${(await r.text()).slice(0, 300)}` };
}

// Was gehoert in die Freitags-Mail? Nur wenn etwas zu tun ist.
export async function digestContent(env) {
  const t = today();
  const neu = await all(env, "SELECT * FROM cases WHERE status = 'neu' AND notified = 0 AND demo = 0 AND amount_eur >= ? ORDER BY deadline", Number(env.MAIL_MIN_EUR || 10));
  const eilig = await all(env, "SELECT * FROM cases WHERE status IN ('neu','freigegeben') AND deadline IS NOT NULL AND demo = 0 ORDER BY deadline")
    .then((r) => r.filter((c) => daysBetween(t, c.deadline) <= 14 && (c.amount_eur || 0) >= Number(env.MAIL_MIN_EUR || 10)));
  const ohneBelege = await all(env, `SELECT c.* FROM cases c WHERE c.type = 'inbound' AND c.status IN ('neu','freigegeben') AND c.demo = 0 AND c.amount_eur >= 10
      AND (NOT EXISTS (SELECT 1 FROM documents d WHERE d.shipment_id = c.ref AND d.kind = 'pod')
        OR NOT EXISTS (SELECT 1 FROM invoice_shipments i WHERE i.shipment_id = c.ref))`);
  const rueckfragen = await all(env, "SELECT * FROM cases WHERE status = 'rueckfrage' AND demo = 0");
  const haengen = await all(env, "SELECT * FROM cases WHERE status = 'eingereicht' AND demo = 0 AND submitted_at < datetime('now','-14 days') ORDER BY submitted_at");
  const erstattet = await all(env, "SELECT * FROM cases WHERE status = 'erstattet' AND demo = 0 AND reimbursed_at >= date('now','-8 days')");
  return { neu, eilig, ohneBelege, rueckfragen, haengen, erstattet };
}

export async function sendDigest(env, { force = false } = {}) {
  const d = await digestContent(env);
  const todo = d.neu.length + d.eilig.length + d.ohneBelege.length + d.rueckfragen.length + d.haengen.length;
  if (!todo && !force) { await log(env, "info", "Freitags-Mail: nichts zu tun, keine Mail verschickt"); return { sent: false }; }
  const row = (c, extra = "") => `<tr><td style="padding:6px 8px;border-bottom:1px solid #eee">${esc(TYPE_LABEL[c.type])}<br><span style="color:#777">${esc(c.mp)} · ${esc(c.ref)}</span></td>
    <td style="padding:6px 8px;border-bottom:1px solid #eee">${esc(c.title || c.sku || "")}</td>
    <td style="padding:6px 8px;border-bottom:1px solid #eee;text-align:right">${eur(c.amount_eur)}</td>
    <td style="padding:6px 8px;border-bottom:1px solid #eee">${c.deadline ? "Frist " + esc(c.deadline) : ""}${extra}</td></tr>`;
  const block = (title, rows, fn = (c) => row(c)) => rows.length
    ? `<h3 style="font-size:15px;margin:18px 0 6px">${title} (${rows.length})</h3><table style="border-collapse:collapse;width:100%;font-size:13px">${rows.map(fn).join("")}</table>` : "";
  const sum = d.neu.reduce((s, c) => s + (c.amount_eur || 0), 0);
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222;max-width:720px">
    <p>Hallo Edgar,</p>
    <p>der Wochenabruf ist fertig. ${d.neu.length ? `Es gibt <b>${d.neu.length} neue Fälle</b> mit zusammen etwa <b>${eur(sum)}</b>.` : ""}</p>
    ${block("Neue Fälle zur Freigabe", d.neu)}
    ${block("Frist läuft in 14 Tagen oder weniger ab", d.eilig)}
    ${block("Inbound-Fälle: Belege fehlen", d.ohneBelege, (c) => row(c, "<br><b>Zustellnachweis oder Rechnung hochladen</b>"))}
    ${block("Amazon hat nachgefragt", d.rueckfragen, (c) => row(c, c.amazon_case_id ? `<br>Fall ${esc(c.amazon_case_id)}` : ""))}
    ${block("Seit über 14 Tagen eingereicht, noch keine Erstattung – bitte in Seller Central nachsehen", d.haengen, (c) => row(c, `<br>Fall ${esc(c.amazon_case_id)}, eingereicht ${esc((c.submitted_at || "").slice(0, 10))}`))}
    ${block("Diese Woche erstattet", d.erstattet, (c) => row(c, `<br>erstattet: ${eur(c.reimbursed_eur)}`))}
    ${env.TOOL_URL ? `<p style="margin-top:22px"><a href="${esc(env.TOOL_URL)}" style="background:#a8752b;color:#fff;padding:10px 16px;border-radius:6px;text-decoration:none;display:inline-block">Zum Erstattungs-Tool</a></p>` : ""}
  </div>`;
  const subject = d.neu.length ? `Erstattungen: ${d.neu.length} neue Fälle (${eur(sum)})` : "Erstattungen: bitte prüfen";
  const r = await sendMail(env, subject, html);
  if (!r.ok) throw new Error(r.error);
  if (d.neu.length) await env.DB.prepare(`UPDATE cases SET notified = 1 WHERE key IN (${d.neu.map(() => "?").join(",")})`).bind(...d.neu.map((c) => c.key)).run();
  await log(env, "info", `Freitags-Mail an ${env.NOTIFY_EMAIL} verschickt (${d.neu.length} neue Fälle)`);
  return { sent: true };
}

// ---------- Eingehende Mails (an faelle@edquadrat.com weitergeleitet) ----------
function decodeWords(s) {
  return String(s || "").replace(/=\?([^?]+)\?([BbQq])\?([^?]*)\?=/g, (_, cs, enc, txt) => {
    try {
      const bytes = enc.toUpperCase() === "B"
        ? Uint8Array.from(atob(txt), (c) => c.charCodeAt(0))
        : Uint8Array.from(txt.replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi, (m, h) => String.fromCharCode(parseInt(h, 16))), (c) => c.charCodeAt(0));
      return new TextDecoder(cs.toLowerCase().includes("8859") ? "iso-8859-1" : "utf-8").decode(bytes);
    } catch { return txt; }
  });
}

export function parseMail(raw) {
  const [headPart] = raw.split(/\r?\n\r?\n/);
  const head = headPart.replace(/\r?\n[ \t]+/g, " ");
  const h = (name) => (head.match(new RegExp(`^${name}:\\s*(.*)$`, "im")) || [])[1] || "";
  // Textteile lesbar machen: quoted-printable und base64
  let body = raw.slice(headPart.length).replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/g, (m, x) => String.fromCharCode(parseInt(x, 16)));
  body += "\n" + [...raw.matchAll(/Content-Transfer-Encoding:\s*base64\s*\r?\n(?:[^\r\n]+\r?\n)*\r?\n([A-Za-z0-9+/=\r\n]+)/gi)]
    .map((m) => { try { return new TextDecoder().decode(Uint8Array.from(atob(m[1].replace(/\s/g, "")), (c) => c.charCodeAt(0))); } catch { return ""; } }).join("\n");
  const text = body.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
  const subject = decodeWords(h("Subject"));
  const from = decodeWords(h("From"));
  const all = subject + " " + text;
  const caseId = (all.match(/(?:case|fall|caso|cas|sprawa)[\s-]*(?:id|nr\.?|number|nummer|número|numéro)?[\s:#]*(\d{8,12})/i) || [])[1] || null;
  const verify = (all.match(/(?:confirmation code|Bestätigungscode)[^0-9]{0,40}(\d{6,10})/i) || [])[1] || null;
  let verdict = "antwort";
  if (/we have (?:issued|processed) (?:a |the )?reimbursement|reimbursement (?:has been|was) (?:issued|processed)|wir haben (?:eine |die )?erstattung|erstattung (?:wurde|ist) (?:veranlasst|ausgestellt|bearbeitet)/i.test(all)) verdict = "erstattet";
  else if (/not eligible|unable to (?:reimburse|issue)|cannot (?:reimburse|issue)|denied|nicht berechtigt|können (?:wir )?(?:keine|nicht) .{0,30}erstatt|abgelehnt/i.test(all)) verdict = "abgelehnt";
  else if (/(?:need|require|provide) (?:more|additional|the following) (?:information|details|documents)|benötigen (?:weitere|zusätzliche)|bitte (?:senden|reichen) sie/i.test(all)) verdict = "rueckfrage";
  if (verify) verdict = "bestaetigung";
  return { subject, from, caseId, verdict, verify, snippet: text.slice(0, 600) };
}

const ALLOWED = /amazon\.(?:de|co\.uk|fr|it|es|nl|se|pl|com\.be|ie|com)|forwarding-noreply@google\.com|mail-noreply@google\.com/i;

export async function handleIncoming(env, raw) {
  const m = parseMail(raw);
  if (!ALLOWED.test(m.from) && !ALLOWED.test(raw.slice(0, 4000))) {
    await log(env, "warnung", `Mail von unbekanntem Absender ignoriert: ${m.from}`);
    return m;
  }
  await env.DB.prepare("INSERT INTO inbox (ts, mail_from, subject, case_id, verdict, snippet) VALUES (?,?,?,?,?,?)")
    .bind(now(), m.from.slice(0, 200), m.subject.slice(0, 300), m.caseId, m.verdict, (m.verify ? `Bestätigungscode: ${m.verify} — ` : "") + m.snippet).run();
  if (m.caseId) {
    const c = await env.DB.prepare("SELECT key, status FROM cases WHERE amazon_case_id = ?").bind(m.caseId).first();
    if (c && !["erstattet", "verworfen"].includes(c.status)) {
      const map = { erstattet: "erstattet", abgelehnt: "abgelehnt", rueckfrage: "rueckfrage" };
      const status = map[m.verdict] || c.status;
      await env.DB.prepare("UPDATE cases SET status = ?, last_mail = ?, updated = ? WHERE key = ?")
        .bind(status, `${now().slice(0, 10)}: ${m.subject}`.slice(0, 300), now(), c.key).run();
      await log(env, "info", `Amazon-Mail zu Fall ${m.caseId}: ${m.verdict}`);
    }
  }
  return m;
}
