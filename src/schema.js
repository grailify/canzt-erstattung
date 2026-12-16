// Datenbank-Tabellen – werden beim ersten Start automatisch angelegt
const SCHEMA = [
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
  `CREATE TABLE IF NOT EXISTS order_fees ( k TEXT PRIMARY KEY, day TEXT NOT NULL, order_id TEXT NOT NULL, sku TEXT NOT NULL, mp TEXT NOT NULL,
     qty INTEGER NOT NULL, fee_unit REAL NOT NULL, currency TEXT )`,
  "CREATE INDEX IF NOT EXISTS idx_order_fees ON order_fees(sku, mp, day)",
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
  "CREATE TABLE IF NOT EXISTS log ( id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, level TEXT NOT NULL, msg TEXT NOT NULL )",
];

let ready = false;
export async function ensureSchema(env) {
  if (ready) return;
  await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
  ready = true;
}
