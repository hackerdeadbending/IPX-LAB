import currentWorker from "./entry.js";
import { prepareImage } from "./orientation.js";
import { removeWatermark } from "./watermark.js";
import { upscalePhoto } from "./upscale.js";
import { PLANS, effectivePlan, isRussian, limitNotice, paymentPlan, planButtons } from "./plans.js";
import { consumeOperation, consumeAiOperation, registerUser, getEntitlement, grantPlan, activatePayment, findUserByIdentifier, getAdminStats, getAdminTarget, setAdminTarget, clearAdminTarget, isAdmin } from "./db.js";

const FILTERS = {
  "filter:cinema": { name: "Cinema", transform: { saturation: 0.82, contrast: 1.18, brightness: 0.96, gamma: 1.04, sharpen: 1 }, filename: "ipx-lab-cinema.jpg" },
  "filter:dark-cinema": { name: "Dark Cinema", transform: { saturation: 0.72, contrast: 1.28, brightness: 0.86, gamma: 1.08, sharpen: 1 }, filename: "ipx-lab-dark-cinema.jpg" },
  "filter:golden": { name: "Golden Hour", transform: { saturation: 1.12, contrast: 1.08, brightness: 1.05, gamma: 0.96 }, filename: "ipx-lab-golden-hour.jpg" },
  "filter:night": { name: "Night Film", transform: { saturation: 0.72, contrast: 1.22, brightness: 0.78, gamma: 1.12, sharpen: 1 }, filename: "ipx-lab-night-film.jpg" },
  "filter:warm": { name: "Warm Film", transform: { saturation: 1.06, contrast: 1.04, brightness: 1.02, gamma: 0.98 }, filename: "ipx-lab-warm-film.jpg" },
  "filter:cold": { name: "Cold Film", transform: { saturation: 0.86, contrast: 1.1, brightness: 1.01, gamma: 1.02 }, filename: "ipx-lab-cold-film.jpg" },
  "filter:vintage": { name: "Vintage Film", transform: { saturation: 0.76, contrast: 0.94, brightness: 1.02, gamma: 0.94 }, filename: "ipx-lab-vintage.jpg" },
  "filter:35mm": { name: "35mm", transform: { saturation: 0.9, contrast: 1.12, brightness: 0.98, gamma: 1.03, sharpen: 1 }, filename: "ipx-lab-35mm.jpg" },
  "filter:noir": { name: "Noir", transform: { saturation: 0, contrast: 1.32, brightness: 0.94, gamma: 1.05, sharpen: 1.5 }, filename: "ipx-lab-noir.jpg" },
  "filter:moody": { name: "Moody", transform: { saturation: 0.68, contrast: 1.2, brightness: 0.9, gamma: 1.08 }, filename: "ipx-lab-moody.jpg" },
  "filter:bw": { name: "Black & White", transform: { saturation: 0, contrast: 1.08, sharpen: 1 }, filename: "ipx-lab-black-white.jpg" },
  "filter:dramatic-bw": { name: "Dramatic B&W", transform: { saturation: 0, contrast: 1.38, brightness: 0.92, gamma: 1.08, sharpen: 1.5 }, filename: "ipx-lab-dramatic-bw.jpg" }
};

function telegramUrl(token, method) { return `https://api.telegram.org/bot${token}/${method}`; }
async function tg(token, method, body) {
  const r = await fetch(telegramUrl(token, method), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const data = await r.json();
  if (!data.ok) throw new Error(data.description || `${method} failed`);
  return data.result;
}
function isImageDocument(document) { if (!document) return false; const mime=String(document.mime_type||"").toLowerCase(); if (mime.startsWith("image/")) return true; const name=String(document.file_name||"").toLowerCase(); return /\.(jpe?g|png|webp|gif|avif|heic|heif|bmp|tiff?)$/.test(name); }
function sourceId(message) { if (message?.photo?.length) return message.photo.at(-1).file_id; if (isImageDocument(message?.document)) return message.document.file_id; return null; }
async function source(env, chatId) {
  if (!env.DB) return null;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS source_images (telegram_id TEXT PRIMARY KEY,file_id TEXT NOT NULL,updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)`).run();
  const row = await env.DB.prepare("SELECT file_id FROM source_images WHERE telegram_id=?").bind(String(chatId)).first();
  return row?.file_id || null;
}
async function showPlans(env, token, chatId, language) {
  const ru = isRussian(language), t = (en, rus) => ru ? rus : en;
  const current = await getEntitlement(env, chatId);
  const expiration = current.admin ? t("forever · administrator", "навсегда · администратор") : current.plan === "free" ? t("no subscription", "без подписки") : current.until ? current.until.slice(0,10) : t("forever", "навсегда");
  const text = t(`⭐ IPX LAB Plans
Your plan: ${PLANS[current.plan].name} (${expiration})

Free — 0 ⭐
5 standard edits/day · 1 background removal/day

Plus — 250 ⭐ / 30 days
3,000 standard edits/day · 3,000 background removals/day

Ultra — 500 ⭐ / 30 days
All Plus features + AI Upscale ×2/×4 and Watermark Removal (10 combined AI operations/day).

Paid plans last 30 days. Manual renewal. Limits reset at 00:00 UTC.`, `⭐ Тарифы IPX LAB
Ваш тариф: ${PLANS[current.plan].name} (${expiration})

Free — 0 ⭐
5 обычных обработок/день · 1 удаление фона/день

Plus — 250 ⭐ / 30 дней
3000 обычных обработок/день · 3000 удалений фона/день

Ultra — 500 ⭐ / 30 дней
Все функции Plus + AI-апскейл ×2/×4 и удаление водяных знаков (10 AI-операций суммарно/день).

Тарифы действуют 30 дней. Продление вручную. Лимиты обновляются в 00:00 UTC.`);
  await tg(token,"sendMessage",{chat_id:chatId,text,reply_markup:current.admin?{inline_keyboard:[[{text:"👑 Admin",callback_data:"admin"}]]}:planButtons(ru)});
}
async function securityNotice(token,chatId,language) {
  await tg(token,"sendMessage",{chat_id:chatId,text:isRussian(language)?"⚠️ Платные AI-функции и управление тарифами временно недоступны: не настроена защита Telegram webhook.":"⚠️ Paid AI features and plan management are temporarily unavailable until the Telegram webhook is secured."});
}
async function sendPlanInvoice(env, token, chatId, plan, language) {
  const ru = isRussian(language);
  if (!env.TELEGRAM_WEBHOOK_SECRET) return securityNotice(token,chatId,language);
  if (!env.DB || !["plus","ultra"].includes(plan)) return;
  if (!/^\d+$/.test(String(chatId))) { await tg(token,"sendMessage",{chat_id:chatId,text:ru?"Откройте личный чат с ботом для покупки.":"Open a private chat with the bot to purchase."}); return; }
  const access = await getEntitlement(env,chatId);
  if (access.admin || (access.plan === "ultra" && plan === "plus")) { await showPlans(env,token,chatId,language); return; }
  const info = PLANS[plan], nonce = crypto.randomUUID().replace(/-/g,"").slice(0,8);
  return tg(token, "sendInvoice", { chat_id:chatId,title:`IPX LAB ${info.name}`,description:ru?`${info.name} на 30 дней. ${plan === "ultra" ? "Все функции, включая AI-апскейл и удаление водяных знаков." : "До 3000 обычных обработок и удалений фона в день."}`:`${info.name} for 30 days. ${plan === "ultra" ? "All tools, including AI upscale and watermark removal." : "Up to 3000 daily standard edits and background removals."}`,payload:`ipx-${plan}-30d-${chatId}-${Date.now()}-${nonce}`,currency:"XTR",prices:[{label:`${info.name} — ${info.stars} Stars / 30 days`,amount:info.stars}],start_parameter:`ipx-${plan}` });
}
async function requireUltra(env,token,chatId,language) {
  const access=await getEntitlement(env,chatId);
  if (access.plan !== "ultra") { await tg(token,"sendMessage",{chat_id:chatId,...limitNotice({reason:"tier",plan:access.plan},isRussian(language))}); return false; }
  if (!env.TELEGRAM_WEBHOOK_SECRET) { await securityNotice(token,chatId,language); return false; }
  return true;
}
async function upscaleMenu(token,chatId,language) {
  const ru=isRussian(language);
  await tg(token,"sendMessage",{chat_id:chatId,text:ru?"✨ AI-апскейл Ultra\nESRGAN и сохранение исходной текстуры. Для крупных фото используется отдельный AI-слой. Выберите масштаб; до 24 МП и 8192 px. При необходимости масштаб автоматически уменьшается.":"✨ Ultra AI Upscale\nESRGAN with original texture preservation. Large photos use a separate AI detail layer. Choose a scale; up to 24 MP and 8192 px. Scale may be reduced automatically.",reply_markup:{inline_keyboard:[[{text:"✨ ×2",callback_data:"ai:upscale:2"},{text:"✨ ×4",callback_data:"ai:upscale:4"}],[{text:ru?"↩️ Назад":"↩️ Back",callback_data:"back"}]]}});
}
async function showFilters(token, chatId) {
  await tg(token, "sendMessage", { chat_id: chatId, text: "🎬 Filters\n\nGive your photo a cinematic, film or professional look.", reply_markup: { inline_keyboard: [[{text:"🎬 Cinema",callback_data:"filter:cinema"},{text:"🌑 Dark Cinema",callback_data:"filter:dark-cinema"}],[{text:"🌅 Golden Hour",callback_data:"filter:golden"},{text:"🌃 Night Film",callback_data:"filter:night"}],[{text:"🟠 Warm Film",callback_data:"filter:warm"},{text:"🔵 Cold Film",callback_data:"filter:cold"}],[{text:"🎞 35mm",callback_data:"filter:35mm"},{text:"📽 Vintage Film",callback_data:"filter:vintage"}],[{text:"🖤 Noir",callback_data:"filter:noir"},{text:"🌫 Moody",callback_data:"filter:moody"}],[{text:"⚫ Black & White",callback_data:"filter:bw"},{text:"🎭 Dramatic B&W",callback_data:"filter:dramatic-bw"}],[{text:"↩️ Back",callback_data:"back"}]] } });
}
async function applyFilter(env, token, chatId, action, languageCode) {
  const preset = FILTERS[action];
  if (!preset) return false;
  const currentId = await source(env, chatId);
  if (!currentId) { await tg(token, "sendMessage", {chat_id: chatId, text: "📸 Send a photo first."}); return true; }
  const quota = await consumeOperation(env, chatId, action);
  if (!quota.allowed) { await tg(token,"sendMessage",{chat_id:chatId,...limitNotice(quota,isRussian(languageCode))}); return true; }
  // Use the original filter preview only after the daily quota was reserved. A denied
  // filter request must not change the stored current photo.
  const filterBase = await env.DB.prepare("SELECT file_id FROM source_images WHERE telegram_id=?").bind(`${chatId}:filter-base`).first();
  const fileId = filterBase?.file_id || currentId;
  const file = await tg(token, "getFile", {file_id: fileId});
  const response = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`);
  if (!response.ok || !response.body) throw new Error("Unable to download current photo");
  const prepared = await prepareImage(response);
  let handle = env.IMAGES.input(prepared.stream);
  if (prepared.rotation) handle = handle.transform(prepared.rotation);
  const isPng = /\.png$/i.test(String(file.file_path || ""));
  const output = await handle.transform({fit:"scale-down", ...preset.transform}).output(isPng ? {format:"image/png"} : {format:"image/jpeg", quality:92});
  const result = output.response();
  if (!result.ok) throw new Error(`Filter failed (${result.status})`);
  const bytes = await result.arrayBuffer();
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("document", new File([bytes], isPng ? preset.filename.replace(/\.jpg$/, ".png") : preset.filename, {type: isPng ? "image/png" : "image/jpeg"}));
  form.append("caption", `🎬 ${preset.name}\n\nFilter applied. You can continue editing this result.`);
  form.append("reply_markup", JSON.stringify({inline_keyboard:[[ {text:"🎬 Filters",callback_data:"filters"},{text:"⭐ Plans",callback_data:"premium"} ],[ {text:"✂️ Remove Background",callback_data:"ai:remove-bg"} ],[ {text:/^(ru|uk|be)/i.test(String(languageCode || "")) ? "🧹 Удалить водяной знак · Ultra" : "🧹 Remove Watermark · Ultra",callback_data:"ai:remove-watermark"} ],[ {text: isRussian(languageCode)?"✨ AI-апскейл · Ultra":"✨ AI Upscale · Ultra",callback_data:"ai:upscale"} ]] }));
  form.append("disable_content_type_detection", "true");
  const sent = await fetch(telegramUrl(token,"sendDocument"), {method:"POST", body:form});
  const data = await sent.json();
  if (!data.ok) throw new Error(data.description || "Unable to send filtered image");
  const newId = data.result?.document?.file_id;
  if (newId && env.DB) await env.DB.prepare("INSERT INTO source_images (telegram_id,file_id,updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(telegram_id) DO UPDATE SET file_id=excluded.file_id,updated_at=CURRENT_TIMESTAMP").bind(String(chatId),newId).run();
  return true;
}
function mainMenuMarkup(ru,env,chatId) {
  const t = (en, ruText) => (ru ? ruText : en);
  return { inline_keyboard: [
    [{ text: t("📐 Megapixels", "📐 Изменить мегапиксели"), callback_data: "resize" }, { text: t("📏 Exact Size", "📏 Точный размер"), callback_data: "exact-size" }],
    [{ text: t("🗜️ Compress", "🗜️ Сжать"), callback_data: "compress" }, { text: t("🔄 Convert", "🔄 Конвертировать"), callback_data: "convert" }],
    [{ text: t("✂️ Crop", "✂️ Обрезать"), callback_data: "crop" }, { text: t("🛡️ Safe Share", "🛡️ Безопасный обмен"), callback_data: "safe-share" }],
    [{ text: t("🧹 Remove Metadata", "🧹 Удалить метаданные"), callback_data: "metadata" }],
    [{ text: t("ℹ️ Image Info", "ℹ️ Информация об изображении"), callback_data: "info" }],
    [{ text: "🎬 Filters", callback_data: "filters" }, { text: "⭐ Plans", callback_data: "premium" }],
    [{ text: t("✂️ Remove Background", "✂️ Удалить фон"), callback_data: "ai:remove-bg" }],
    [{ text: t("🧹 Remove Watermark · Ultra", "🧹 Удалить водяной знак · Ultra"), callback_data: "ai:remove-watermark" }],
    [{ text: t("✨ AI Upscale · Ultra", "✨ AI-апскейл · Ultra"), callback_data: "ai:upscale" }],
    ...(isAdmin(chatId,env)?[[{text:"👑 Admin",callback_data:"admin"}]]:[])
  ] };
}
async function removeBackground(env, token, chatId, languageCode) {
  const ru = /^(ru|uk|be)/i.test(String(languageCode || ""));
  const say = (en, rutext) => (ru ? rutext : en);
  const fileId = await source(env, chatId);
  if (!fileId) { await tg(token, "sendMessage", { chat_id: chatId, text: say("📸 Send a photo first.", "📸 Сначала отправьте фото.") }); return; }
  if (!env.IMAGES) throw new Error("Cloudflare Images binding is not configured");
  const usage = await consumeAiOperation(env, chatId, "remove-bg");
  if (!usage.allowed) {
    await tg(token,"sendMessage",{chat_id:chatId,...limitNotice(usage,ru)});
    return;
  }
  await tg(token, "sendMessage", { chat_id: chatId, text: say("✂️ Removing the background…", "✂️ Удаляю фон…") });
  const file = await tg(token, "getFile", { file_id: fileId });
  const response = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`);
  if (!response.ok || !response.body) throw new Error(say("Unable to download current photo", "Не удалось скачать фото"));
  const prepared = await prepareImage(response);
  let handle = env.IMAGES.input(prepared.stream);
  if (prepared.rotation) handle = handle.transform(prepared.rotation);
  const output = await handle
    .transform({ width: 2048, height: 2048, fit: "scale-down" })
    .transform({ segment: "foreground" })
    .output({ format: "image/png" });
  const result = output.response();
  if (!result.ok) throw new Error(say(`Background removal failed (${result.status})`, `Не удалось удалить фон (${result.status})`));
  const bytes = await result.arrayBuffer();
  if (bytes.byteLength < 1000) throw new Error(say("Background removal returned an empty image", "Удаление фона вернуло пустое изображение"));
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("document", new File([bytes], "ipx-lab-no-background.png", { type: "image/png" }));
  form.append("caption", say("✂️ Background removed\n\nTransparent PNG. You can keep editing this result.", "✂️ Фон удалён\n\nПрозрачный PNG. Можно продолжать редактировать этот результат."));
  form.append("reply_markup", JSON.stringify(mainMenuMarkup(ru,env,chatId)));
  form.append("disable_content_type_detection", "true");
  const sent = await fetch(telegramUrl(token, "sendDocument"), { method: "POST", body: form });
  const data = await sent.json();
  if (!data.ok) throw new Error(data.description || "Unable to send result");
  const newId = data.result?.document?.file_id;
  if (newId && env.DB) await env.DB.prepare("INSERT INTO source_images (telegram_id,file_id,updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(telegram_id) DO UPDATE SET file_id=excluded.file_id,updated_at=CURRENT_TIMESTAMP").bind(String(chatId), newId).run();
}
async function adminPanel(env, token, chatId) {
  if (!isAdmin(chatId, env)) return false;
  const stats = await getAdminStats(env);
  const lines = ["👑 IPX LAB ADMIN · Ultra ∞", "", `👥 Users: ${stats?.users ?? 0}`, `⭐ Plus: ${stats?.plus ?? 0}`, `💎 Ultra: ${stats?.ultra ?? 0}`, `📸 Photos today: ${stats?.todayPhotos ?? 0}`, `⚙️ Standard today: ${stats?.todayOperations ?? 0}`, `✨ AI today: ${stats?.todayAi ?? 0}`, "", "Recent users:"];
  for (const u of (stats?.recent || [])) { const plan=isAdmin(u.telegram_id,env)?"ultra":effectivePlan(u); lines.push(`• ${u.first_name || "No name"}${u.username ? ` @${u.username}` : ""} — ${PLANS[plan].name}${plan!=="free" ? (isAdmin(u.telegram_id,env)||!u.premium_until?" ∞":` until ${u.premium_until.slice(0,10)}`):""} — ID ${u.telegram_id}`); }
  await tg(token,"sendMessage",{chat_id:chatId,text:lines.join("\n"),reply_markup:{inline_keyboard:[[{text:"🎁 Grant / change plan",callback_data:"admin:grant"}],[{text:"↩️ Set Free",callback_data:"admin:revoke"}]]}});
  return true;
}
async function grantPrompt(env,token,chatId,revoke=false) {
  await setAdminTarget(env,chatId,revoke?"__revoke__":"__grant__");
  await tg(token,"sendMessage",{chat_id:chatId,text:revoke?"Send the user's Telegram ID or @username to set Free.":"Send any Telegram user ID, or the @username of a user already known to IPX LAB.",reply_markup:{force_reply:true,input_field_placeholder:"ID or @username"}});
}
async function tierMenu(token,chatId,id) {
  await tg(token,"sendMessage",{chat_id:chatId,text:`Choose a plan for ${id}:`,reply_markup:{inline_keyboard:[[{text:"Free",callback_data:`admin:plan:free:${id}`},{text:"⭐ Plus",callback_data:`admin:plan:plus:${id}`},{text:"💎 Ultra",callback_data:`admin:plan:ultra:${id}`}],[{text:"Cancel",callback_data:"admin:cancel"}]]}});
}
async function durationMenu(token,chatId,plan,id) {
  await tg(token,"sendMessage",{chat_id:chatId,text:`⏱ Choose ${PLANS[plan].name} duration (from today):`,reply_markup:{inline_keyboard:[[{text:"7 days",callback_data:`admin:days:7:${id}:${plan}`},{text:"30 days",callback_data:`admin:days:30:${id}:${plan}`}],[{text:"90 days",callback_data:`admin:days:90:${id}:${plan}`},{text:"365 days",callback_data:`admin:days:365:${id}:${plan}`}],[{text:"♾️ Never expires",callback_data:`admin:days:infinite:${id}:${plan}`}],[{text:"✏️ Custom days",callback_data:`admin:days:custom:${id}:${plan}`}],[{text:"Cancel",callback_data:"admin:cancel"}]]}});
}
async function customDaysPrompt(token,chatId) {
  await tg(token,"sendMessage",{chat_id:chatId,text:"✏️ Enter any duration in days (1–365000), or select Never expires.",reply_markup:{force_reply:true,input_field_placeholder:"Number of days"}});
}
function adminState(value) { const m=String(value||"").match(/^(pick|grant|custom):(free|plus|ultra)?:?(\d{1,16})$/); return m?{phase:m[1],plan:m[2]||null,id:m[3]}:null; }
async function finishGrant(env,token,admin,id,plan,days) {
  const result=await grantPlan(env,id,plan,days);
  await clearAdminTarget(env,admin);
  await tg(token,"sendMessage",{chat_id:admin,text:`✅ ${id}: ${PLANS[result.plan].name}${result.plan==="free"?"":result.until?` until ${result.until.slice(0,10)}`:" · forever"}${result.admin?" (administrator)":""}`});
}
function addPremiumAndFilters(markup, chatId, env) {
  if (!markup?.inline_keyboard) return markup;
  const rows = markup.inline_keyboard.map(r => [...r]);
  const hasFilters = rows.some(row => row.some(b => b.callback_data === "filters"));
  const hasPremium = rows.some(row => row.some(b => b.callback_data === "premium"));
  if (!hasFilters || !hasPremium) rows.push([{text:"🎬 Filters",callback_data:"filters"},{text:"⭐ Plans",callback_data:"premium"}]);
  if (!rows.some(row => row.some(b => b.callback_data === "ai:remove-bg"))) rows.push([{text:"✂️ Remove Background",callback_data:"ai:remove-bg"}]);
  if (isAdmin(chatId, env) && !rows.some(row => row.some(b => b.callback_data === "admin"))) rows.push([{text:"👑 Admin",callback_data:"admin"}]);
  return {inline_keyboard:rows};
}
async function interceptOutgoing(input, init, originalFetch, env) {
  const url = typeof input === "string" ? input : input?.url || "";
  if (!url.startsWith("https://api.telegram.org/bot") || !init?.body) return originalFetch(input, init);
  const method = url.split("/").pop();
  if (method !== "sendPhoto" && method !== "sendDocument" && method !== "sendMessage" && method !== "editMessageReplyMarkup") return originalFetch(input, init);
  try {
    if (init.body instanceof FormData) {
      const form = init.body;
      const markupText = form.get("reply_markup");
      if (typeof markupText === "string") {
        const markup = JSON.parse(markupText);
        const chatId = String(form.get("chat_id") || "");
        const isMain = markup?.inline_keyboard?.some(row => row.some(b => ["resize","exact-size","compress","convert","crop","safe-share","metadata","info"].includes(b.callback_data)));
        if (isMain) form.set("reply_markup", JSON.stringify(addPremiumAndFilters(markup, chatId, env)));
      }
      return originalFetch(input, init);
    }
    const body = JSON.parse(init.body);
    const markup = typeof body.reply_markup === "string" ? JSON.parse(body.reply_markup) : body.reply_markup;
    if (!markup?.inline_keyboard) return originalFetch(input, init);
    const isMain = markup.inline_keyboard.some(row => row.some(b => ["resize","exact-size","compress","convert","crop","safe-share","metadata","info"].includes(b.callback_data)));
    if (!isMain) return originalFetch(input, init);
    body.reply_markup = addPremiumAndFilters(markup, String(body.chat_id), env);
    return originalFetch(input,{...init,body:JSON.stringify(body)});
  } catch { return originalFetch(input, init); }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method !== "POST") return currentWorker.fetch(request, env, ctx);
    const cloned = request.clone();
    let update; try { update = await cloned.json(); } catch { return currentWorker.fetch(request, env, ctx); }
    const token = env.TELEGRAM_BOT_TOKEN;
    const chatId = update?.message?.chat?.id || update?.callback_query?.message?.chat?.id || update?.pre_checkout_query?.from?.id;
    const from = update?.message?.from || update?.callback_query?.from || update?.pre_checkout_query?.from || update?.message?.chat;
    if (chatId && env.DB && !update.pre_checkout_query && !update.message?.successful_payment) await registerUser(env, chatId, {username:from?.username, first_name:from?.first_name, language:from?.language_code});
    if (update?.pre_checkout_query && token) {
      const query=update.pre_checkout_query, plan=paymentPlan(query,query.from?.id);
      let ok=Boolean(env.TELEGRAM_WEBHOOK_SECRET && env.DB && plan), reason="Payment could not be verified. Please open a new invoice.";
      try { if(ok){ const access=await getEntitlement(env,query.from.id); if(access.admin||(access.plan==="ultra"&&plan==="plus")){ok=false;reason="Your current Ultra plan is already higher.";} } } catch { ok=false; }
      await tg(token,"answerPreCheckoutQuery",{pre_checkout_query_id:query.id,ok,...(!ok?{error_message:reason}:{})}); return new Response("OK");
    }
    const payment = update?.message?.successful_payment;
    if (payment && token) {
      const userId=update.message.from?.id, plan=paymentPlan(payment,userId);
      if (!env.TELEGRAM_WEBHOOK_SECRET || !env.DB) return new Response("Payments temporarily unavailable",{status:503});
      if (!plan || !payment.telegram_payment_charge_id || String(userId)!==String(chatId)) { console.error("IPX LAB invalid payment notification"); return new Response("OK"); }
      try {
        const result=await activatePayment(env,userId,plan,payment);
        if(!result.duplicate)await tg(token,"sendMessage",{chat_id:userId,text:isRussian(from?.language_code)?`✅ ${PLANS[result.plan].name} активирован! ${result.until?`До ${result.until.slice(0,10)}.`:"Бессрочно."}`:`✅ ${PLANS[result.plan].name} activated! ${result.until?`Until ${result.until.slice(0,10)}.`:"Forever."}`});
        return new Response("OK");
      } catch(error) { console.error("IPX LAB payment activation error",error?.name); return new Response("Payment activation pending",{status:503}); }
    }
    if (update?.message?.text) {
      const text = update.message.text.trim();
      if (["/premium","/plans","⭐ Premium","⭐ Buy Premium","⭐ Plans"].includes(text)) { if(token)await showPlans(env,token,chatId,from?.language_code); return new Response("OK"); }
      if (text === "/admin") { if(token&&await adminPanel(env,token,chatId))return new Response("OK"); }
      if (update.message.reply_to_message && isAdmin(chatId,env)) {
        const target=await getAdminTarget(env,chatId);
        if(target&& !env.TELEGRAM_WEBHOOK_SECRET){await securityNotice(token,chatId,from?.language_code);return new Response("OK");}
        if(target === "__grant__" || target === "__revoke__") {
          const user = /^\d{5,16}$/.test(text)?{telegram_id:text}:await findUserByIdentifier(env,text);
          if(!user){await tg(token,"sendMessage",{chat_id:chatId,text:"❌ Unknown username. Use the user's numeric Telegram ID."});return new Response("OK");}
          const id=String(user.telegram_id);
          if(target==="__revoke__"){await finishGrant(env,token,chatId,id,"free",null);return new Response("OK");}
          await setAdminTarget(env,chatId,`pick:${id}`);await tierMenu(token,chatId,id);return new Response("OK");
        }
        const state=adminState(target);
        if(state?.phase==="custom"){
          if(/^(cancel|отмена)$/i.test(text)){await clearAdminTarget(env,chatId);await tg(token,"sendMessage",{chat_id:chatId,text:"Cancelled."});return new Response("OK");}
          const days=Number(text);
          if(/^\d{1,6}$/.test(text)&&Number.isInteger(days)&&days>=1&&days<=365000){await finishGrant(env,token,chatId,state.id,state.plan,days);return new Response("OK");}
          await customDaysPrompt(token,chatId);return new Response("OK");
        }
      }
    }
    if (update?.callback_query) {
      const action = update.callback_query.data || "";
      if (action === "ai:upscale" || /^ai:upscale:(2|4)$/.test(action)) {
        const lang=from?.language_code;
        try { await tg(token,"answerCallbackQuery",{callback_query_id:update.callback_query.id}); } catch {}
        if(!await requireUltra(env,token,chatId,lang))return new Response("OK");
        if(action==="ai:upscale"){await upscaleMenu(token,chatId,lang);return new Response("OK");}
        const amount=Number(action.split(":").at(-1));
        ctx.waitUntil((async()=>{try{await upscalePhoto(env,token,chatId,amount,lang,ru=>mainMenuMarkup(ru,env,chatId));}catch(error){
          console.error("IPX LAB upscale error",error?.name);
          const diagnostic=["provider","provider-response","read-result","file-size","inspect-result","dimensions"].includes(error?.stage) ? "\nAI-"+error.stage.toUpperCase()+(Number.isInteger(error.providerCode)?"-"+error.providerCode:"") : "";
          try{await tg(token,"sendMessage",{chat_id:chatId,text:(isRussian(lang)?"❌ AI-апскейл не удался даже после повторной попытки. Исходное фото сохранено. Попробуйте меньший масштаб или отправьте фото как файл.":"❌ AI upscale failed. The original is unchanged. Try a smaller scale or send the photo as a file.")+diagnostic});}catch{}
        }})());
        return new Response("OK");
      }
      if (action === "ai:remove-watermark") {
        const cbId = update.callback_query.id;
        const lang = update.callback_query.from?.language_code;
        try { await tg(token, "answerCallbackQuery", { callback_query_id: cbId }); } catch {}
        if(!await requireUltra(env,token,chatId,lang))return new Response("OK");
        ctx.waitUntil((async () => {
          try { await removeWatermark(env, token, chatId, lang, ru=>mainMenuMarkup(ru,env,chatId)); }
          catch (error) {
            console.error("IPX LAB watermark error", error?.name, error?.message);
            const ru = /^(ru|uk|be)/i.test(String(lang || ""));
            try { await tg(token, "sendMessage", { chat_id: chatId, text: ru ? "❌ Не удалось обработать водяной знак. Исходное фото сохранено. Попробуйте ещё раз или отправьте фото как файл." : "❌ Watermark processing failed. The original is unchanged. Please try again or send the photo as a file." }); } catch {}
          }
        })());
        return new Response("OK");
      }
      if (action === "ai:remove-bg") {
        const cbId = update.callback_query.id; const lang = update.callback_query.from?.language_code;
        try { await tg(token,"answerCallbackQuery",{callback_query_id:cbId}); } catch {}
        ctx.waitUntil((async () => { try { await removeBackground(env,token,chatId,lang); } catch(e) { console.error("IPX LAB remove-bg error", e); try { await tg(token,"sendMessage",{chat_id:chatId,text:`❌ ${e.message}`}); } catch {} } })());
        return new Response("OK");
      }
      if (action === "filters") { await showFilters(token,chatId); return new Response("OK"); }
      if (FILTERS[action]) { try { await applyFilter(env,token,chatId,action,update.callback_query.from?.language_code); } catch(e) { await tg(token,"sendMessage",{chat_id:chatId,text:`❌ ${e.message}`}); } return new Response("OK"); }
      if (action === "premium" || /^plan:(plus|ultra)$/.test(action) || action.startsWith("admin")) { try { await tg(token,"answerCallbackQuery",{callback_query_id:update.callback_query.id}); } catch {} }
      if (action === "premium") { await showPlans(env,token,chatId,from?.language_code); return new Response("OK"); }
      if (/^plan:(plus|ultra)$/.test(action)) { await sendPlanInvoice(env,token,chatId,action.split(":")[1],from?.language_code); return new Response("OK"); }
      if (action === "admin") { await adminPanel(env,token,chatId);return new Response("OK"); }
      if (action.startsWith("admin:") && isAdmin(chatId,env)) {
        if(!env.TELEGRAM_WEBHOOK_SECRET){await securityNotice(token,chatId,from?.language_code);return new Response("OK");}
        if (action==="admin:grant"||action==="admin:revoke"){await clearAdminTarget(env,chatId);await grantPrompt(env,token,chatId,action==="admin:revoke");return new Response("OK");}
        if (action==="admin:cancel"){await clearAdminTarget(env,chatId);await tg(token,"sendMessage",{chat_id:chatId,text:"Cancelled."});return new Response("OK");}
        const state=adminState(await getAdminTarget(env,chatId));
        if(action.startsWith("admin:plan:")&&state?.phase==="pick"){
          const [, ,plan,targetId]=action.split(":");
          if(targetId!==state.id || !Object.hasOwn(PLANS,plan))return new Response("OK");
          if(plan==="free"){await finishGrant(env,token,chatId,state.id,plan,null);return new Response("OK");}
          await setAdminTarget(env,chatId,`grant:${plan}:${state.id}`);await durationMenu(token,chatId,plan,state.id);return new Response("OK");
        }
        if(action.startsWith("admin:days:")&&state?.phase==="grant"){
          const [, ,choice,targetId,targetPlan]=action.split(":");
          if(targetId!==state.id || targetPlan!==state.plan)return new Response("OK");
          if(choice==="custom"){await setAdminTarget(env,chatId,`custom:${state.plan}:${state.id}`);await customDaysPrompt(token,chatId);return new Response("OK");}
          if(choice==="infinite"||["7","30","90","365"].includes(choice)){await finishGrant(env,token,chatId,state.id,state.plan,choice==="infinite"?null:Number(choice));return new Response("OK");}
        }
        await tg(token,"sendMessage",{chat_id:chatId,text:"❌ This admin selection is no longer active. Start again with /admin."});return new Response("OK");
      }

    }
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => interceptOutgoing(input, init, originalFetch, env);
    try { return await currentWorker.fetch(new Request(request,{body:JSON.stringify(update)}),env,ctx); }
    finally { globalThis.fetch = originalFetch; }
  }
};