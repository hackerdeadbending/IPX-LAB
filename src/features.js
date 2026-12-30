import currentWorker from "./entry.js";
import { prepareImage } from "./orientation.js";
import { removeWatermark } from "./watermark.js";
import { consumePhoto, consumeAiOperation, registerUser, grantPremium, revokePremium, findUserByIdentifier, getAdminStats, getAdminTarget, setAdminTarget, clearAdminTarget, isAdmin } from "./db.js";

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
async function sendPremium(token, chatId, amount) {
  return tg(token, "sendInvoice", { chat_id: chatId, title: "IPX LAB Premium", description: "3000 image operations per day plus Premium features. 250 Stars / 30 days.", payload: `ipx-premium-30d-${chatId}-${Date.now()}`, currency: "XTR", prices: [{ label: "Premium — 250 Stars / 30 days", amount }], subscription_period: 2592000 });
}
async function showFilters(token, chatId) {
  await tg(token, "sendMessage", { chat_id: chatId, text: "🎬 Filters\n\nGive your photo a cinematic, film or professional look.", reply_markup: { inline_keyboard: [[{text:"🎬 Cinema",callback_data:"filter:cinema"},{text:"🌑 Dark Cinema",callback_data:"filter:dark-cinema"}],[{text:"🌅 Golden Hour",callback_data:"filter:golden"},{text:"🌃 Night Film",callback_data:"filter:night"}],[{text:"🟠 Warm Film",callback_data:"filter:warm"},{text:"🔵 Cold Film",callback_data:"filter:cold"}],[{text:"🎞 35mm",callback_data:"filter:35mm"},{text:"📽 Vintage Film",callback_data:"filter:vintage"}],[{text:"🖤 Noir",callback_data:"filter:noir"},{text:"🌫 Moody",callback_data:"filter:moody"}],[{text:"⚫ Black & White",callback_data:"filter:bw"},{text:"🎭 Dramatic B&W",callback_data:"filter:dramatic-bw"}],[{text:"↩️ Back",callback_data:"back"}]] } });
}
async function applyFilter(env, token, chatId, action, languageCode) {
  const preset = FILTERS[action];
  if (!preset) return false;
  const fileId = await source(env, chatId);
  if (!fileId) { await tg(token, "sendMessage", {chat_id: chatId, text: "📸 Send a photo first."}); return true; }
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
  form.append("reply_markup", JSON.stringify({inline_keyboard:[[ {text:"🎬 Filters",callback_data:"filters"},{text:"⭐ Buy Premium",callback_data:"premium"} ],[ {text:"✂️ Remove Background",callback_data:"ai:remove-bg"} ],[ {text:/^(ru|uk|be)/i.test(String(languageCode || "")) ? "🧹 Удалить водяной знак" : "🧹 Remove Watermark",callback_data:"ai:remove-watermark"} ]] }));
  form.append("disable_content_type_detection", "true");
  const sent = await fetch(telegramUrl(token,"sendDocument"), {method:"POST", body:form});
  const data = await sent.json();
  if (!data.ok) throw new Error(data.description || "Unable to send filtered image");
  const newId = data.result?.document?.file_id;
  if (newId && env.DB) await env.DB.prepare("INSERT INTO source_images (telegram_id,file_id,updated_at) VALUES (?, ?, CURRENT_TIMESTAMP) ON CONFLICT(telegram_id) DO UPDATE SET file_id=excluded.file_id,updated_at=CURRENT_TIMESTAMP").bind(String(chatId),newId).run();
  return true;
}
function mainMenuMarkup(ru) {
  const t = (en, ruText) => (ru ? ruText : en);
  return { inline_keyboard: [
    [{ text: t("📐 Megapixels", "📐 Изменить мегапиксели"), callback_data: "resize" }, { text: t("📏 Exact Size", "📏 Точный размер"), callback_data: "exact-size" }],
    [{ text: t("🗜️ Compress", "🗜️ Сжать"), callback_data: "compress" }, { text: t("🔄 Convert", "🔄 Конвертировать"), callback_data: "convert" }],
    [{ text: t("✂️ Crop", "✂️ Обрезать"), callback_data: "crop" }, { text: t("🛡️ Safe Share", "🛡️ Безопасный обмен"), callback_data: "safe-share" }],
    [{ text: t("🧹 Remove Metadata", "🧹 Удалить метаданные"), callback_data: "metadata" }],
    [{ text: t("ℹ️ Image Info", "ℹ️ Информация об изображении"), callback_data: "info" }],
    [{ text: "🎬 Filters", callback_data: "filters" }, { text: "⭐ Buy Premium", callback_data: "premium" }],
    [{ text: t("✂️ Remove Background", "✂️ Удалить фон"), callback_data: "ai:remove-bg" }],
    [{ text: t("🧹 Remove Watermark", "🧹 Удалить водяной знак"), callback_data: "ai:remove-watermark" }]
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
    await tg(token, "sendMessage", {
      chat_id: chatId,
      text: usage.premium
        ? say("🔒 You have reached the Premium AI limit of 3000 operations today.", "🔒 Вы достигли лимита Premium AI: 3000 операций сегодня.")
        : say("🔒 You have used your 5 free AI operations in the last 7 days. Premium gives up to 3000 AI operations per day.", "🔒 Вы использовали 5 бесплатных AI-операций за последние 7 дней. Premium — до 3000 AI-операций в день."),
      reply_markup: { inline_keyboard: [[{ text: "⭐ Buy Premium", callback_data: "premium" }]] }
    });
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
  form.append("reply_markup", JSON.stringify(mainMenuMarkup(ru)));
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
  const lines = [`👑 IPX LAB ADMIN`, ``, `👥 Users: ${stats?.users ?? 0}`, `⭐ Premium: ${stats?.premium ?? 0}`, `📸 Photos today: ${stats?.todayPhotos ?? 0}`, `⚙️ Operations today: ${stats?.todayOperations ?? 0}`, ``, `Recent users:`];
  for (const u of (stats?.recent || [])) lines.push(`• ${u.first_name || "No name"}${u.username ? ` @${u.username}` : ""} — ${u.plan}${u.premium_until ? ` until ${u.premium_until.slice(0,10)}` : ""} — ID ${u.telegram_id}`);
  await tg(token,"sendMessage",{chat_id:chatId,text:lines.join("\n"),reply_markup:{inline_keyboard:[[ {text:"⭐ Grant Premium",callback_data:"admin:grant"},{text:"❌ Revoke Premium",callback_data:"admin:revoke"} ]]}});
  return true;
}
async function grantPrompt(env, token, chatId, revoke = false) {
  await setAdminTarget(env, chatId, revoke ? "__revoke__" : "__grant__");
  await tg(token,"sendMessage",{chat_id:chatId,text:revoke ? "❌ Send the user's Telegram ID or @username to remove Premium." : "👑 Send the user's Telegram ID or @username.\n\nExample: 123456789 or @username",reply_markup:{force_reply:true,input_field_placeholder:"ID or @username"}});
}
async function durationMenu(token, chatId) {
  await tg(token,"sendMessage",{chat_id:chatId,text:"⏱ Choose Premium duration:",reply_markup:{inline_keyboard:[[ {text:"7 days",callback_data:"admin:days:7"},{text:"30 days",callback_data:"admin:days:30"} ],[ {text:"90 days",callback_data:"admin:days:90"},{text:"365 days",callback_data:"admin:days:365"} ],[ {text:"♾️ Never expires",callback_data:"admin:days:infinite"} ],[ {text:"✏️ Custom days",callback_data:"admin:days:custom"} ],[ {text:"↩️ Cancel",callback_data:"admin:cancel"} ]]}});
}
async function customDaysPrompt(token, chatId) {
  await tg(token,"sendMessage",{chat_id:chatId,text:"✏️ Enter the number of days (1–3650).",reply_markup:{force_reply:true,input_field_placeholder:"Number of days"}});
}
function addPremiumAndFilters(markup, chatId, env) {
  if (!markup?.inline_keyboard) return markup;
  const rows = markup.inline_keyboard.map(r => [...r]);
  const hasFilters = rows.some(row => row.some(b => b.callback_data === "filters"));
  const hasPremium = rows.some(row => row.some(b => b.callback_data === "premium"));
  if (!hasFilters || !hasPremium) rows.push([{text:"🎬 Filters",callback_data:"filters"},{text:"⭐ Buy Premium",callback_data:"premium"}]);
  if (!rows.some(row => row.some(b => b.callback_data === "ai:remove-bg"))) rows.push([{text:"✂️ Remove Background",callback_data:"ai:remove-bg"}]);
  if (isAdmin(chatId, env) && !rows.some(row => row.some(b => b.callback_data === "admin"))) rows.push([{text:"👑 Admin",callback_data:"admin"}]);
  return {inline_keyboard:rows};
}
async function interceptOutgoing(input, init, originalFetch, env) {
  const url = typeof input === "string" ? input : input?.url || "";
  if (!url.startsWith("https://api.telegram.org/bot") || !init?.body) return originalFetch(input, init);
  const method = url.split("/").pop();
  if (method !== "sendPhoto" && method !== "sendDocument" && method !== "sendMessage") return originalFetch(input, init);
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
    if (chatId && env.DB) await registerUser(env, chatId, {username:from?.username, first_name:from?.first_name, language:from?.language_code});
    if (update?.pre_checkout_query && token) { await tg(token,"answerPreCheckoutQuery",{pre_checkout_query_id:update.pre_checkout_query.id,ok:true}); return new Response("OK"); }
    const payment = update?.message?.successful_payment;
    if (payment && token) {
      const userId = update.message.from?.id || update.message.chat?.id;
      const until = await grantPremium(env,userId,30,payment.total_amount,payment.telegram_payment_charge_id);
      await tg(token,"sendMessage",{chat_id:userId,text:`👑 Premium activated!\n\nYou now have up to 3000 image operations per day.\nPremium is active until ${until ? until.slice(0,10) : "no expiration"}.`});
      return new Response("OK");
    }
    if (update?.message?.text) {
      const text = update.message.text.trim();
      if (text === "/premium" || text === "⭐ Premium" || text === "⭐ Buy Premium") { if (token) await sendPremium(token, chatId, 250); return new Response("OK"); }
      if (text === "/admin") { if (token && await adminPanel(env,token,chatId)) return new Response("OK"); }
      if (update.message.reply_to_message && isAdmin(chatId,env)) {
        const target = await getAdminTarget(env, chatId);
        if (target === "__grant__" || target === "__revoke__") {
          const user = await findUserByIdentifier(env, text);
          if (!user) { await tg(token,"sendMessage",{chat_id:chatId,text:"❌ User not found in IPX LAB. The user must have started the bot first."}); return new Response("OK"); }
          if (target === "__revoke__") {
            const revoked = await revokePremium(env, user.telegram_id);
            await clearAdminTarget(env,chatId);
            await tg(token,"sendMessage",{chat_id:chatId,text:revoked ? `❌ Premium removed from ${user.telegram_id}.` : `ℹ️ ${user.telegram_id} does not have active Premium.`});
            return new Response("OK");
          }
          await setAdminTarget(env, chatId, user.telegram_id);
          await durationMenu(token, chatId);
          return new Response("OK");
        }
        if (target) {
          if (/^\d{1,4}$/.test(text)) {
            const days = Number(text);
            if (days >= 1 && days <= 3650) {
              const until = await grantPremium(env,target,days,0,"admin-grant");
              await clearAdminTarget(env,chatId);
              await tg(token,"sendMessage",{chat_id:chatId,text:`✅ Premium granted to ${target} for ${days} days.\nExpires: ${until.slice(0,10)}`});
              return new Response("OK");
            }
          }
          if (/^(?:cancel|отмена)$/i.test(text)) { await clearAdminTarget(env,chatId); await tg(token,"sendMessage",{chat_id:chatId,text:"↩️ Cancelled."}); return new Response("OK"); }
        }
      }
    }
    if (update?.callback_query) {
      const action = update.callback_query.data || "";
      if (action === "ai:remove-watermark") {
        const cbId = update.callback_query.id;
        const lang = update.callback_query.from?.language_code;
        try { await tg(token, "answerCallbackQuery", { callback_query_id: cbId }); } catch {}
        ctx.waitUntil((async () => {
          try { await removeWatermark(env, token, chatId, lang, mainMenuMarkup); }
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
      if (action === "premium") { await sendPremium(token,chatId,250); return new Response("OK"); }
      if (action === "admin") { await adminPanel(env,token,chatId); return new Response("OK"); }
      if (action === "admin:grant" && isAdmin(chatId,env)) { await clearAdminTarget(env,chatId); await grantPrompt(env,token,chatId,false); return new Response("OK"); }
      if (action === "admin:revoke" && isAdmin(chatId,env)) { await clearAdminTarget(env,chatId); await grantPrompt(env,token,chatId,true); return new Response("OK"); }
      if (action === "admin:cancel" && isAdmin(chatId,env)) { await clearAdminTarget(env,chatId); await tg(token,"sendMessage",{chat_id:chatId,text:"↩️ Cancelled."}); return new Response("OK"); }
      if (action.startsWith("admin:days:") && isAdmin(chatId,env)) {
        const target = await getAdminTarget(env,chatId);
        if (!target || target === "__grant__" || target === "__revoke__") { await tg(token,"sendMessage",{chat_id:chatId,text:"❌ No target selected."}); return new Response("OK"); }
        const choice = action.split(":").pop();
        if (choice === "custom") { await customDaysPrompt(token,chatId); return new Response("OK"); }
        const until = choice === "infinite" ? await grantPremium(env,target,null,0,"admin-grant") : await grantPremium(env,target,Number(choice),0,"admin-grant");
        await clearAdminTarget(env,chatId);
        await tg(token,"sendMessage",{chat_id:chatId,text:choice === "infinite" ? `♾️ Premium granted to ${target} permanently.` : `✅ Premium granted to ${target} for ${choice} days.\nExpires: ${until.slice(0,10)}`});
        return new Response("OK");
      }
    }
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input, init) => interceptOutgoing(input, init, originalFetch, env);
    try { return await currentWorker.fetch(new Request(request,{body:JSON.stringify(update)}),env,ctx); }
    finally { globalThis.fetch = originalFetch; }
  }
};