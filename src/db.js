import { PLANS, PLAN_DAYS, effectivePlan, paymentPlan } from "./plans.js";

const FREE_DAILY_OPERATIONS = PLANS.free.standard;
const PREMIUM_DAILY_OPERATIONS = PLANS.plus.standard;

const coreTablesByDb = new WeakMap();
const registeredUsers = new Set();

function utcDate() { return new Date().toISOString().slice(0, 10); }
function isAdmin(chatId, env) { const adminId = String(env?.ADMIN_TELEGRAM_ID || "8279507478"); return Boolean(adminId && String(chatId) === adminId); }

async function ensureCoreTables(db) {
  if (coreTablesByDb.has(db)) return coreTablesByDb.get(db);
  const coreTablesPromise = (async () => {
    await db.prepare(`CREATE TABLE IF NOT EXISTS users (id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_id TEXT NOT NULL UNIQUE, username TEXT, first_name TEXT, language TEXT DEFAULT 'en', plan TEXT NOT NULL DEFAULT 'free', premium_until TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
    await db.prepare(`CREATE TABLE IF NOT EXISTS subscriptions (id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_id TEXT NOT NULL, plan TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'active', stars_amount INTEGER, started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, expires_at TEXT, telegram_charge_id TEXT)`).run();
    try { await db.prepare(`ALTER TABLE subscriptions ADD COLUMN telegram_charge_id TEXT`).run(); } catch (_) {}
    await db.prepare(`CREATE TABLE IF NOT EXISTS usage (id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_id TEXT NOT NULL, action TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
    await db.prepare(`CREATE TABLE IF NOT EXISTS daily_photos (id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_id TEXT NOT NULL, photo_date TEXT NOT NULL, file_id TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP, UNIQUE(telegram_id, photo_date, file_id))`).run();
    await db.prepare(`CREATE TABLE IF NOT EXISTS admin_sessions (telegram_id TEXT PRIMARY KEY, target_telegram_id TEXT, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
    await db.prepare(`CREATE TABLE IF NOT EXISTS ai_usage (id INTEGER PRIMARY KEY AUTOINCREMENT, telegram_id TEXT NOT NULL, action TEXT NOT NULL, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
    await db.prepare(`CREATE TABLE IF NOT EXISTS source_images (telegram_id TEXT PRIMARY KEY, file_id TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
    await db.prepare(`CREATE TABLE IF NOT EXISTS exact_size_preferences (telegram_id TEXT PRIMARY KEY, mode TEXT NOT NULL DEFAULT 'pad', updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_usage_user_created ON usage(telegram_id, created_at)`).run();
    await db.prepare(`CREATE INDEX IF NOT EXISTS idx_ai_usage_user_created ON ai_usage(telegram_id, created_at)`).run();
    await db.prepare(`CREATE TABLE IF NOT EXISTS plan_payments (charge_id TEXT PRIMARY KEY, telegram_id TEXT NOT NULL, plan TEXT NOT NULL, stars_amount INTEGER NOT NULL, invoice_payload TEXT NOT NULL, applied INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
  })().catch(error => {
    coreTablesByDb.delete(db);
    throw error;
  });
  coreTablesByDb.set(db, coreTablesPromise);
  return coreTablesPromise;
}

async function ensureUser(db, chatId, user = {}) {
  await ensureCoreTables(db);
  const id = String(chatId);
  await db.prepare(`INSERT INTO users (telegram_id, username, first_name, language) VALUES (?, ?, ?, ?) ON CONFLICT(telegram_id) DO UPDATE SET username = COALESCE(excluded.username, users.username), first_name = COALESCE(excluded.first_name, users.first_name), language = COALESCE(excluded.language, users.language), updated_at = CURRENT_TIMESTAMP`).bind(id, user.username || null, user.first_name || null, user.language || null).run();
}

async function getUser(db, chatId) { return db.prepare("SELECT telegram_id, username, first_name, language, plan, premium_until FROM users WHERE telegram_id = ?").bind(String(chatId)).first(); }
function hasPremium(user) { return effectivePlan(user) !== "free"; }

export async function registerUser(env, chatId, user = {}) {
  if (!env.DB) return;
  const id = String(chatId);
  if (registeredUsers.has(id)) return;
  registeredUsers.add(id);
  try {
    await ensureUser(env.DB, id, user);
  } catch (error) {
    registeredUsers.delete(id);
    throw error;
  }
}

export async function getEntitlement(env, chatId) {
  if (isAdmin(chatId, env)) return { plan: "ultra", admin: true, until: null };
  if (!env.DB) throw new Error("Subscription database unavailable");
  await ensureCoreTables(env.DB);
  let user = await getUser(env.DB, chatId);
  if (!user) { await ensureUser(env.DB, chatId); user = await getUser(env.DB, chatId); }
  const plan = effectivePlan(user);
  return { plan, admin: false, until: plan === "free" ? null : user?.premium_until ?? null };
}

// Quotas reserve an operation using one conditional INSERT, so concurrent clicks cannot
// all read the same old counter and bypass the limit. Existing usage tables remain intact.
async function consume(env, chatId, action, category) {
  if (!env.DB) return { allowed: false, reason: "unavailable", plan: "free", limit: 0 };
  const entitlement = await getEntitlement(env, chatId);
  const { plan, admin } = entitlement;
  if (admin) return { allowed: true, plan, admin: true, premium: true, limit: Infinity, used: 0, remaining: Infinity };
  const limit = PLANS[plan][category];
  if (limit === 0) return { allowed: false, reason: "tier", plan, admin: false, premium: plan !== "free", limit, used: 0, remaining: 0 };
  const table = category === "standard" ? "usage" : "ai_usage";
  const type = category === "background" ? " AND action='remove-bg'" : category === "advanced" ? " AND action!='remove-bg'" : "";
  const id = String(chatId), day = `${utcDate()}%`;
  const result = await env.DB.prepare(`INSERT INTO ${table} (telegram_id,action,created_at) SELECT ?,?,CURRENT_TIMESTAMP WHERE (SELECT COUNT(*) FROM ${table} WHERE telegram_id=? AND created_at LIKE ?${type}) < ?`).bind(id, String(action), id, day, limit).run();
  const allowed = Number(result?.meta?.changes || 0) > 0;
  const count = await env.DB.prepare(`SELECT COUNT(*) AS count FROM ${table} WHERE telegram_id=? AND created_at LIKE ?${type}`).bind(id, day).first();
  const used = Number(count?.count || 0);
  return { allowed, reason: allowed ? null : "daily", plan, premium: plan !== "free", admin: false, limit, used, remaining: Math.max(0, limit-used) };
}
export async function consumeOperation(env, chatId, action) { return consume(env, chatId, action || "image", "standard"); }
export async function consumeAiOperation(env, chatId, action) { return consume(env, chatId, action || "ai", action === "remove-bg" ? "background" : "advanced"); }

export async function getExactSizeMode(env, chatId) {
  if (!env.DB || !chatId) return "pad";
  await ensureCoreTables(env.DB);
  const row = await env.DB.prepare("SELECT mode FROM exact_size_preferences WHERE telegram_id=?").bind(String(chatId)).first();
  return row?.mode === "crop" ? "crop" : "pad";
}

export async function setExactSizeMode(env, chatId, mode) {
  if (!env.DB || !chatId) return "pad";
  const safeMode = mode === "crop" ? "crop" : "pad";
  await ensureCoreTables(env.DB);
  await env.DB.prepare("INSERT INTO exact_size_preferences (telegram_id,mode,updated_at) VALUES (?,?,CURRENT_TIMESTAMP) ON CONFLICT(telegram_id) DO UPDATE SET mode=excluded.mode,updated_at=CURRENT_TIMESTAMP").bind(String(chatId), safeMode).run();
  return safeMode;
}

export async function consumePhoto(env, chatId, fileId, user = {}) {
  if (!env.DB || !chatId || !fileId) return { allowed: true, skipped: true };
  await ensureCoreTables(env.DB);
  await env.DB.prepare("INSERT OR IGNORE INTO daily_photos (telegram_id, photo_date, file_id) VALUES (?, ?, ?)").bind(String(chatId), utcDate(), String(fileId)).run();
  return { allowed: true, skipped: false };
}
export async function findUserByIdentifier(env, identifier) { if (!env.DB) return null; await ensureCoreTables(env.DB); const value = String(identifier || "").trim(); if (/^\d{5,15}$/.test(value)) return getUser(env.DB, value); const username = value.replace(/^@/, "").toLowerCase(); if (!username) return null; return env.DB.prepare("SELECT telegram_id, username, first_name, language, plan, premium_until FROM users WHERE LOWER(username)=?").bind(username).first(); }
export async function setAdminTarget(env, adminChatId, targetTelegramId) { if (!env.DB) return; await ensureCoreTables(env.DB); await env.DB.prepare("INSERT INTO admin_sessions (telegram_id,target_telegram_id) VALUES (?,?) ON CONFLICT(telegram_id) DO UPDATE SET target_telegram_id=excluded.target_telegram_id, created_at=CURRENT_TIMESTAMP").bind(String(adminChatId), String(targetTelegramId)).run(); }
export async function getAdminTarget(env, adminChatId) { if (!env.DB) return null; await ensureCoreTables(env.DB); const row = await env.DB.prepare("SELECT target_telegram_id FROM admin_sessions WHERE telegram_id=?").bind(String(adminChatId)).first(); return row?.target_telegram_id || null; }
export async function clearAdminTarget(env, adminChatId) { if (!env.DB) return; await ensureCoreTables(env.DB); await env.DB.prepare("DELETE FROM admin_sessions WHERE telegram_id=?").bind(String(adminChatId)).run(); }

// Admin grants replace the specified user's tier and expiry; granting Free resets access.
// Numeric Telegram IDs can be provisioned before the user first opens the bot.
export async function grantPlan(env, chatId, plan, days = PLAN_DAYS) {
  if (!env.DB || !Object.hasOwn(PLANS, plan)) throw new Error("Invalid plan or unavailable database");
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > 365000)) throw new Error("Invalid duration");
  if (isAdmin(chatId, env)) return { plan: "ultra", until: null, admin: true };
  await ensureUser(env.DB, chatId);
  const id = String(chatId), until = plan === "free" || days === null ? null : new Date(Date.now() + days * 86400000).toISOString();
  const statements = [env.DB.prepare("UPDATE users SET plan=?, premium_until=?,updated_at=CURRENT_TIMESTAMP WHERE telegram_id=?").bind(plan, until, id), env.DB.prepare("UPDATE subscriptions SET status='revoked' WHERE telegram_id=? AND status='active'").bind(id)];
  if (plan !== "free") statements.push(env.DB.prepare("INSERT INTO subscriptions (telegram_id,plan,status,stars_amount,expires_at,telegram_charge_id) VALUES (?,?,'active',0,?,NULL)").bind(id,plan,until));
  await env.DB.batch(statements);
  return { plan, until, admin: false };
}

// Paid renewal extends the current active tier; an upgrade preserves remaining paid time.
// The charge receipt and entitlement update are atomic and idempotent, including retries.
export async function activatePayment(env, chatId, plan, payment) {
  if (!env.DB || !["plus","ultra"].includes(plan) || paymentPlan(payment,chatId) !== plan || !payment.telegram_payment_charge_id) throw new Error("Invalid payment");
  await ensureUser(env.DB, chatId);
  const id = String(chatId), charge = String(payment.telegram_payment_charge_id), paidAmount = payment.total_amount;
  const gate = `EXISTS (SELECT 1 FROM plan_payments WHERE charge_id=? AND telegram_id=? AND applied=0)`;
  // ISO timestamps for compatibility with existing user rows. Never shorten an eternal grant,
  // and never silently downgrade an already-active Ultra if an older Plus invoice was paid.
  const active = `(plan IN ('premium','plus','ultra') AND (premium_until IS NULL OR julianday(premium_until)>julianday('now')))`;
  const until = `CASE WHEN ${active} AND premium_until IS NULL THEN NULL ELSE strftime('%Y-%m-%dT%H:%M:%fZ',MAX(julianday('now'),COALESCE(julianday(premium_until),0))+${PLAN_DAYS}) END`;
  const nextPlan = `CASE WHEN ${active} AND plan='ultra' THEN 'ultra' ELSE ? END`;
  const statements = [
    env.DB.prepare("INSERT OR IGNORE INTO plan_payments (charge_id,telegram_id,plan,stars_amount,invoice_payload) SELECT ?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM subscriptions WHERE telegram_charge_id=?)").bind(charge,id,plan,paidAmount,String(payment.invoice_payload),charge),
    env.DB.prepare(`UPDATE users SET plan=${nextPlan},premium_until=${until},updated_at=CURRENT_TIMESTAMP WHERE telegram_id=? AND ${gate}`).bind(plan,id,charge,id),
    env.DB.prepare(`INSERT INTO subscriptions (telegram_id,plan,status,stars_amount,expires_at,telegram_charge_id) SELECT telegram_id,plan,'active',?,premium_until,? FROM users WHERE telegram_id=? AND ${gate}`).bind(paidAmount,charge,id,charge,id),
    env.DB.prepare("UPDATE plan_payments SET applied=1 WHERE charge_id=? AND telegram_id=? AND applied=0").bind(charge,id)
  ];
  const result = await env.DB.batch(statements);
  const entitlement = await getEntitlement(env, chatId);
  return { ...entitlement, duplicate: Number(result[0]?.meta?.changes || 0) === 0 };
}
export async function getUsage(env, chatId) {
  const entitlement = await getEntitlement(env, chatId);
  if (entitlement.admin) return { ...entitlement, used: 0, remaining: Infinity, limit: Infinity, premium: true };
  const limit = PLANS[entitlement.plan].standard;
  const row = await env.DB.prepare("SELECT COUNT(*) AS count FROM usage WHERE telegram_id=? AND created_at LIKE ?").bind(String(chatId), `${utcDate()}%`).first();
  const used = Number(row?.count || 0);
  return { ...entitlement, used, remaining: Math.max(0, limit - used), limit, premium: entitlement.plan !== "free" };
}
export async function getAdminStats(env) {
  if (!env.DB) return null;
  await ensureCoreTables(env.DB);
  const active = `(premium_until IS NULL OR julianday(premium_until)>julianday('now'))`;
  const totals = await env.DB.prepare(`SELECT COUNT(*) AS users, SUM(CASE WHEN plan IN ('premium','plus') AND ${active} THEN 1 ELSE 0 END) AS plus, SUM(CASE WHEN plan='ultra' AND ${active} THEN 1 ELSE 0 END) AS ultra FROM users`).first();
  const today = utcDate();
  const todayPhotos = await env.DB.prepare("SELECT COUNT(*) AS count FROM daily_photos WHERE photo_date=?").bind(today).first();
  const todayOperations = await env.DB.prepare("SELECT COUNT(*) AS count FROM usage WHERE created_at LIKE ?").bind(`${today}%`).first();
  const todayAi = await env.DB.prepare("SELECT COUNT(*) AS count FROM ai_usage WHERE created_at LIKE ?").bind(`${today}%`).first();
  const recent = await env.DB.prepare("SELECT telegram_id, username, first_name, plan, premium_until, created_at FROM users ORDER BY created_at DESC LIMIT 20").all();
  return { users: Number(totals?.users || 0), plus: Number(totals?.plus || 0), ultra: Number(totals?.ultra || 0), todayPhotos: Number(todayPhotos?.count || 0), todayOperations: Number(todayOperations?.count || 0), todayAi: Number(todayAi?.count || 0), recent: recent?.results || [] };
}
export { FREE_DAILY_OPERATIONS, PREMIUM_DAILY_OPERATIONS, isAdmin, hasPremium };