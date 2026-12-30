// Single source of truth for access, displayed prices, and daily quotas (UTC).
export const PLANS = Object.freeze({
  free: Object.freeze({ name: "Free", stars: 0, standard: 5, background: 1, advanced: 0 }),
  plus: Object.freeze({ name: "Plus", stars: 250, standard: 3000, background: 3000, advanced: 0 }),
  ultra: Object.freeze({ name: "Ultra", stars: 500, standard: 3000, background: 3000, advanced: 10 })
});
export const PLAN_DAYS = 30;
export const isRussian = code => /^(ru|uk|be)/i.test(String(code || ""));
export function effectivePlan(user, now = Date.now()) {
  const plan = user?.plan === "premium" ? "plus" : user?.plan;
  if (plan !== "plus" && plan !== "ultra") return "free";
  if (user.premium_until === null || user.premium_until === undefined) return plan;
  const expiry = Date.parse(user.premium_until);
  return Number.isFinite(expiry) && expiry > now ? plan : "free";
}
export function planButtons(ru) {
  return { inline_keyboard: [[{ text: "⭐ Plus · 250 ⭐", callback_data: "plan:plus" }], [{ text: "💎 Ultra · 500 ⭐", callback_data: "plan:ultra" }]] };
}
export function limitNotice(result, ru) {
  const text = result.reason === "tier" ? (ru ? "🔒 Доступно только в Ultra. AI-апскейл и удаление водяных знаков — 500 ⭐ на 30 дней." : "🔒 Ultra only. AI Upscale and Watermark Removal — 500 ⭐ for 30 days.") : result.reason === "unavailable" ? (ru ? "⚠️ Не удалось проверить тариф. Попробуйте позже." : "⚠️ Could not verify your plan. Please try again later.") : (ru ? `🔒 ${PLANS[result.plan]?.name || "Free"}: дневной лимит (${result.limit}) исчерпан. Обновится в 00:00 UTC.` : `🔒 ${PLANS[result.plan]?.name || "Free"}: daily limit (${result.limit}) reached. Resets at 00:00 UTC.`);
  return { text, reply_markup: result.reason === "tier" ? { inline_keyboard: [[{text:"💎 Ultra · 500 ⭐",callback_data:"plan:ultra"}]] } : { inline_keyboard: [[{text:ru?"⭐ Тарифы":"⭐ Plans",callback_data:"premium"}]] } };
}
// Payloads bind invoices to the buyer and price. Accept already-issued legacy 250-Star invoices.
export function paymentPlan(data, userId) {
  if (data?.currency !== "XTR" || !Number.isInteger(data.total_amount)) return null;
  const match = String(data.invoice_payload || "").match(/^ipx-(plus|ultra|premium)-30d-(\d{1,16})-(\d{10,16})(?:-[a-f0-9]{8})?$/);
  if (!match || match[2] !== String(userId)) return null;
  const plan = match[1] === "premium" ? "plus" : match[1];
  return data.total_amount === PLANS[plan].stars ? plan : null;
}
