// Datenbank-Helfer (Cloudflare D1)
export const now = () => new Date().toISOString();

export class ToolError extends Error {}

export async function getSetting(env, key, fallback = null) {
  const row = await env.DB.prepare("SELECT value FROM settings WHERE key = ?").bind(key).first();
  return row ? JSON.parse(row.value) : fallback;
}

export async function setSetting(env, key, value) {
  await env.DB.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(key, JSON.stringify(value)).run();
}

export async function log(env, level, msg) {
  console.log(`[${level}] ${msg}`);
  try {
    await env.DB.prepare("INSERT INTO log (ts, level, msg) VALUES (?, ?, ?)").bind(now(), level, String(msg).slice(0, 2000)).run();
    await env.DB.prepare("DELETE FROM log WHERE id < (SELECT MAX(id) - 3000 FROM log)").run();
  } catch (e) { console.log("log failed", e); }
}

// Viele Zeilen in Paketen schreiben (D1 erlaubt begrenzte Batch-Groessen)
export async function batchRun(env, statements, size = 80) {
  for (let i = 0; i < statements.length; i += size) await env.DB.batch(statements.slice(i, i + size));
}

export async function all(env, sql, ...binds) {
  const { results } = await env.DB.prepare(sql).bind(...binds).all();
  return results;
}
