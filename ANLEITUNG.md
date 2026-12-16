# Canzt Erstattungs-Tool – Anleitung

## Was das Tool macht

- Holt **jeden Freitag um 06:00 Uhr** über die Amazon-SP-API (nur lesend) diese Berichte ab:
  - Bestandsprotokoll (Inventory Ledger)
  - Erstattungen
  - Kundenrücksendungen
  - Gebührenvorschau
  - Kunden-Erstattungen
  - Inbound-Sendungen
- Erkennt daraus sechs Fallarten, jeweils mit geschätztem Betrag und Frist:
  - **Verloren im Lager**: Buchungen mit Kennung M, die weder wiedergefunden (F) noch erstattet wurden. Nach 21 Tagen Wartezeit, Frist 60 Tage.
  - **Beschädigt im Lager**: Kennungen 6 und E, die Amazon nicht erstattet hat.
  - **Rücksendung ohne Erstattung**: Der Kunde hat sein Geld bekommen, die Ware ist nicht zurückgekommen, Amazon hat nicht erstattet. Einreichen geht zwischen Tag 45 und Tag 105 nach der Kunden-Erstattung.
  - **Inbound-Fehlmenge**: Bei der Sendung ist weniger angekommen als verschickt. Frist 9 Monate.
  - **Erstattung zu niedrig**: Amazon hat weniger erstattet, als die Einstandskosten betragen.
  - **Gebühr zu hoch**: Amazon hat das Produkt größer oder schwerer vermessen, als es ist.
- Fälle unter 1 € werden nicht angelegt (einstellbar unter „Abruf & Einstellungen → Regeln“).
- Freitagmorgen kommt eine Mail an admin@grailify.com, **aber nur wenn etwas zu tun ist**.
- Pro Fall liefert das Tool den Antragstext auf Englisch, den Weg in Seller Central und die Belege.
- Eingereicht wird **von Hand**. Amazon bietet keine Schnittstelle zum Anlegen von Fällen.
- Antworten von Amazon (weitergeleitete Mails) und der Erstattungsbericht setzen den Status automatisch.

## Bedienung im Alltag

1. Freitagsmail kommt → das Tool öffnen.
2. **Fälle → Offen**: Fall prüfen, dann **Freigeben** oder **Verwerfen**.
3. Nach der Freigabe erscheinen Anleitung, Link zu Seller Central und Text. **Text kopieren** und in Seller Central einreichen.
4. Die Fall-ID, die Seller Central anzeigt, eintragen und auf **Als eingereicht markieren** klicken.
5. Der Rest läuft automatisch: Bei Rückfragen wechselt der Fall auf „Rückfrage“. Sobald Amazon zahlt, steht er auf „Erstattet“, mit dem Betrag aus dem Erstattungsbericht.

**Belege**
- **Sendungen & Belege**: Sobald Raben zugestellt hat, den Zustellnachweis hochladen, bei Bedarf auch den Screenshot des Liefertermins.
- **Rechnungen**: Die Lieferantenrechnung einmal pro Bestellung hochladen und die Sendungsnummern eintragen.
- **Produkte**: Einstandskosten und echte Maße einmal als CSV einfügen. Danach nur ändern, wenn sich etwas ändert.

## Einrichtung (einmalig)

1. **Cloudflare**: Datenbank `canzt-erstattung` und Bucket `canzt-erstattung-belege` sind angelegt (siehe `wrangler.toml`).
2. **Worker mit GitHub verbinden**:
   - *Workers & Pages → Create → Import a repository* → `grailify/canzt-erstattung`.
   - Deploy command: `npx wrangler deploy`.
3. **Secrets** im Worker unter *Settings → Variables and Secrets* als **Secret** eintragen. Nie in den Chat kopieren.

| Name | Woher |
|---|---|
| `SPAPI_CLIENT_ID`, `SPAPI_CLIENT_SECRET` | Solution Provider Portal → App `canzt-erstattung` → LWA-Anmeldedaten |
| `SPAPI_REFRESH_TOKEN` | Solution Provider Portal → App autorisieren (Region Europa) |
| `RESEND_API_KEY` | resend.com (Konto admin@grailify.com) |

4. **Adresse und Login**:
   - Im Worker unter *Domains & Routes* die Adresse `erstattung.edquadrat.com` hinzufügen.
   - **Cloudflare Access** aktivieren, Regel *Emails: admin@grailify.com*.
   - Den **AUD-Tag** an Claude schicken. Er kommt in `wrangler.toml` (`ACCESS_AUD`).
5. **Optional – Amazon-Mails weiterleiten** (derzeit nicht eingerichtet: Rückfragen/Ablehnungen setzt ihr per Hand, Erstattungen erkennt das Tool über den Erstattungsbericht; die Freitags-Mail listet Fälle, die seit über 14 Tagen ohne Erstattung eingereicht sind). Falls später gewünscht, **nicht** die Hauptdomain nehmen (edquadrat.com hat eigene Postfächer), sondern eine Subdomain wie `post.edquadrat.com`:
   - *edquadrat.com → Email → Email Routing*: Adresse `faelle@post.edquadrat.com` → **Send to a Worker** → `canzt-erstattung`.
   - In admin@grailify.com eine Weiterleitung an faelle@post.edquadrat.com einrichten, gefiltert auf Mails von Amazon Seller Support.
   - Der Bestätigungscode von Gmail erscheint im Tool unter *Abruf & Einstellungen → Posteingang*.
6. **Umstellen auf echte Daten**:
   - In `wrangler.toml` `DEMO = "0"` setzen. Claude macht das.
   - Unter *Abruf & Einstellungen* auf **Jetzt abrufen** klicken. Der erste Lauf geht 9 Monate zurück und dauert etwa 1–2 Stunden, weil Amazon Berichte nur langsam herausgibt.
7. **Helium 10 ablösen**:
   - Den Fall-Export aus Helium 10 (*Claim Cases → Export Data*) unter *Abruf & Einstellungen* einfügen.
   - Danach Helium 10 kündigen.

## Technik (für Claude bzw. Entwickler)

- `src/index.js`: Seiten, Schnittstellen, Cron (Freitag 05:00 UTC startet den Lauf, alle 10 Minuten wird weitergearbeitet), E-Mail-Empfang
- `src/sync.js`: Ablauf eines Abrufs (Berichte anfordern, abholen und speichern), Fälle in die Datenbank schreiben, Abgleich mit Erstattungen
- `src/detect.js`: Erkennungsregeln als reine Rechenlogik, gut testbar
- `src/claims.js`: Antragstexte (Englisch) und Wege in Seller Central. Wenn Amazon Menüs umbenennt, hier anpassen.
- `src/spapi.js`: SP-API (LWA-Token, Reports 2021-06-30, Finances v0, Fulfillment Inbound v0)
- `src/mail.js`: Freitags-Mail (Resend) und Auswertung eingehender Amazon-Mails
- `src/ui.html`: Oberfläche
- Tests: `npm test`. Das spielt die Regeln durch und startet einen echten Worker gegen simulierte Amazon-APIs.
