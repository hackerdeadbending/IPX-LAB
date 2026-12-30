// The bot already has an encrypted Telegram token. Derive a separate,
// domain-bound webhook credential without exporting or persisting that token.
const encoder = new TextEncoder();
const hex = bytes => Array.from(new Uint8Array(bytes), x => x.toString(16).padStart(2, "0")).join("");

export async function deriveWebhookSecret(token, origin) {
  const key = await crypto.subtle.importKey("raw", encoder.encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, encoder.encode("ipx-lab/telegram-webhook-auth/v1:" + origin)));
}

async function telegram(token, method, body) {
  const response = await fetch("https://api.telegram.org/bot" + token + "/" + method, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error("Telegram webhook operation failed");
  return result.result;
}

// An unsigned request can only trigger this fixed, idempotent setup operation.
// Its URL, body and purported sender are never used. A D1 lease limits retries;
// no update is processed until it has the correct secret.
async function bootstrap(env, origin, secret) {
  if (!env.DB) return false;
  const fingerprint = hex(await crypto.subtle.digest("SHA-256", encoder.encode(secret)));
  const db = env.DB;
  await db.prepare("CREATE TABLE IF NOT EXISTS webhook_auth_state (fingerprint TEXT PRIMARY KEY, status TEXT NOT NULL, last_attempt INTEGER NOT NULL)").run();
  const current = await db.prepare("SELECT status FROM webhook_auth_state WHERE fingerprint=?").bind(fingerprint).first();
  if (current?.status === "ready") return true;
  const now = Math.floor(Date.now() / 1000);
  const lease = await db.prepare("INSERT INTO webhook_auth_state (fingerprint,status,last_attempt) VALUES (?,'pending',?) ON CONFLICT(fingerprint) DO UPDATE SET status='pending',last_attempt=excluded.last_attempt WHERE webhook_auth_state.status!='ready' AND webhook_auth_state.last_attempt<=?").bind(fingerprint,now,now-90).run();
  if (lease.meta?.changes !== 1) return false;
  try {
    const info = await telegram(env.TELEGRAM_BOT_TOKEN, "getWebhookInfo", {});
    // Never redirect an existing webhook or replace a custom certificate.
    const url = new URL(info.url);
    if (url.protocol !== "https:" || url.origin !== origin || url.username || url.password || info.has_custom_certificate) {
      throw new Error("Existing webhook is not eligible for automatic setup");
    }
    const body = { url: info.url, secret_token: secret, drop_pending_updates: false };
    if (Number.isInteger(info.max_connections) && info.max_connections >= 1 && info.max_connections <= 100) body.max_connections = info.max_connections;
    if (Array.isArray(info.allowed_updates) && info.allowed_updates.length) body.allowed_updates = [...new Set([...info.allowed_updates, "message", "callback_query", "pre_checkout_query"])];
    if (await telegram(env.TELEGRAM_BOT_TOKEN, "setWebhook", body) !== true) throw new Error("Telegram did not accept webhook setup");
    await db.prepare("UPDATE webhook_auth_state SET status='ready' WHERE fingerprint=?").bind(fingerprint).run();
    console.log("IPX LAB webhook registration succeeded");
  } catch {
    // Do not log errors or responses that might contain credentials or URLs.
    await db.prepare("UPDATE webhook_auth_state SET status='retry' WHERE fingerprint=? AND status!='ready'").bind(fingerprint).run();
    console.error("IPX LAB webhook registration incomplete; retry later");
  }
  return false;
}

export async function authenticateWebhook(request, env) {
  if (request.method !== "POST") return { env };
  const presented = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  const denied = () => ({ response: new Response("Unauthorized", { status: 401 }) });
  if (env.TELEGRAM_WEBHOOK_SECRET) return presented === env.TELEGRAM_WEBHOOK_SECRET ? { env } : denied();
  const origin = env.TELEGRAM_WEBHOOK_AUTO_ORIGIN;
  if (!origin) return { env }; // Legacy/manual configuration: sensitive operations still disabled.
  if (!env.TELEGRAM_BOT_TOKEN || new URL(request.url).origin !== origin) return denied();
  const secret = await deriveWebhookSecret(env.TELEGRAM_BOT_TOKEN, origin);
  if (presented === secret) return { env: { ...env, TELEGRAM_WEBHOOK_SECRET: secret } };
  try {
    const alreadyReady = await bootstrap(env, origin, secret);
    if (alreadyReady) return denied();
  } catch {
    console.error("IPX LAB webhook setup state unavailable");
  }
  // Request a Telegram retry after the new secret is installed. No handler executes.
  return { response: new Response("Webhook setup pending", { status: 503 }) };
}
