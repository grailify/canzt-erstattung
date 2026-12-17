// Antragstexte (Englisch) und Anleitung, wo in Seller Central eingereicht wird
import { MARKETPLACES } from "./amazon.js";

export const TYPE_LABEL = {
  lost: "Verloren im Lager",
  damaged: "Beschädigt im Lager",
  return: "Rücksendung ohne Erstattung",
  inbound: "Inbound-Fehlmenge",
  gap: "Erstattung zu niedrig",
  fee: "Gebühr zu hoch (Nachmessung)",
  feeorder: "Gebühr zu hoch (Bestellungen)",
};

// Pfade in Seller Central. Amazon aendert die Menues gelegentlich – dann hier anpassen.
const SUPPORT = "/help/hub/support";
const STEPS = {
  lost: [
    "Seller Central öffnen (Link unten) → oben rechts „Hilfe“ → „Support erhalten“.",
    "„Fulfillment by Amazon“ wählen → „Lagerbestand im Logistikzentrum verloren oder beschädigt“ (engl. „Lost and damaged inventory“).",
    "FNSKU und Datum aus diesem Fall angeben, den Text unten einfügen und absenden.",
  ],
  damaged: null, // wie lost
  return: [
    "Seller Central öffnen (Link unten) → „Hilfe“ → „Support erhalten“.",
    "„Fulfillment by Amazon“ → „Kundenrücksendung nicht erhalten / FBA customer return reimbursement“.",
    "Bestellnummer eintragen, den Text unten einfügen und absenden.",
  ],
  inbound: [
    "Link unten öffnen: Er führt direkt zur Sendungsübersicht, Reiter „Inhalte“.",
    "Zuerst prüfen: Nur weitermachen, wenn in der Spalte „Abweichung“ noch eine negative Zahl steht und beim Status nicht schon „Fall übermittelt“ (bzw. bei Helium 10 noch nichts läuft). Steht dort 0, im Tool „Kein Fall“ wählen.",
    "Bei den fehlenden Artikeln das Problem melden (Nachforschung anfordern), Zustellnachweis und Rechnung hochladen (Download-Links unten) und den Text unten einfügen. Die Stückzahl aus Seller Central nehmen, falls sie von diesem Fall abweicht.",
  ],
  gap: [
    "Seller Central öffnen (Link unten) → „Hilfe“ → „Support erhalten“.",
    "„Fulfillment by Amazon“ → „Erstattung erneut prüfen lassen“ (engl. „Request a reimbursement re-evaluation“).",
    "Erstattungs-ID angeben, Rechnung als Nachweis der Einstandskosten anhängen und den Text unten einfügen.",
  ],
  fee: [
    "Seller Central öffnen (Link unten) → „Hilfe“ → „Support erhalten“.",
    "„Fulfillment by Amazon“ → „Anderes FBA-Problem untersuchen“ → „Erstattung für Produktgewicht und -abmessungen bestätigen/anfordern“.",
    "SKU/ASIN angeben, den Text unten einfügen und um Nachmessung bitten. Ein Foto des Produkts mit Maßband und auf der Waage erhöht die Chancen.",
  ],
  feeorder: [
    "Seller Central des Marktplatzes öffnen (Link unten) → „Hilfe“ → „Support erhalten“.",
    "„Fulfillment by Amazon“ → „Anderes FBA-Problem untersuchen“ → „Erstattung für Produktgewicht und -abmessungen bestätigen/anfordern“ bzw. „FBA-Gebühren“.",
    "SKU angeben, den Text unten mit der Bestellliste einfügen und absenden.",
  ],
};

const scBase = (c, env) => (MARKETPLACES[c.mp]?.sc || env?.SELLER_CENTRAL || "https://sellercentral.amazon.de");

export function submitInfo(c, env) {
  const base = scBase(c, env);
  const url = c.type === "inbound" ? `${base}/fba/inbound-shipment/summary/${encodeURIComponent(c.ref)}/contents` : base + SUPPORT;
  return { url, steps: STEPS[c.type] || STEPS.lost, text: claimText(c) };
}

const list = (rows) => rows.map((r) => `- ${r}`).join("\n");
const eur = (n) => (n == null ? "n/a" : `EUR ${Number(n).toFixed(2)}`);

export function claimText(c) {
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
${(d.over || []).length ? `\nFor completeness, these items were received above the shipped quantity:\n${list(d.over.map((s) => `${s.sku || s.fnsku}: shipped ${s.shipped}, received ${s.received}`))}\n` : ""}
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
Actual packaged product: ${(o.dims_cm || []).length ? (o.dims_cm.join(" x ") + " cm, ") : ""}${o.weight_g} g.

Please remeasure this product and reimburse any fulfilment fees that were charged in excess based on the incorrect measurements.

Thank you,
edquadrat GmbH`;
    }
    case "feeorder":
      return `Hello Seller Support,

For ${id} on ${MARKETPLACES[c.mp]?.domain || c.mp}, the FBA fulfilment fee is normally ${d.usual_fee} ${d.currency} per unit. For the following orders in ${d.month} a higher fulfilment fee was charged, although the product, its packaging and its dimensions did not change:

${list((d.orders || []).map((o) => `${o.order_id} (${o.day}): ${o.qty} unit(s), charged ${o.fee} ${d.currency} per unit, overcharge ${o.diff.toFixed(2)} ${d.currency}`))}

Total overcharge: ${(d.orders || []).reduce((a, o) => a + o.diff, 0).toFixed(2)} ${d.currency}

Please review these fee calculations and reimburse the difference.

Thank you,
edquadrat GmbH`;
    default:
      return "";
  }
}
