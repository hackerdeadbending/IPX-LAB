import { consumeAiOperation, getEntitlement } from "./db.js";
import { isRussian, limitNotice } from "./plans.js";
import { prepareImage } from "./orientation.js";

// Native Cloudflare Images ESRGAN, not bicubic resizing. The cap keeps Telegram uploads
// within realistic size/memory limits. No silent interpolation fallback is permitted.
const MAX_EDGE = 8192;
const MAX_PIXELS = 24_000_000;
const MAX_BYTES = 49 * 1024 * 1024;
export function upscaleTarget(width, height, requested) {
  if (![2,4].includes(requested) || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) return null;
  const scale = Math.min(requested, MAX_EDGE / Math.max(width,height), Math.sqrt(MAX_PIXELS / (width*height)));
  if (scale < 1.15) return null;
  return { width: Math.floor(width*scale), height: Math.floor(height*scale), scale };
}
function infoSize(info) {
  const width = Number(info?.width), height = Number(info?.height);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw new Error("Invalid image dimensions");
  return { width, height };
}
async function telegram(token, method, data) {
  const form = data instanceof FormData;
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method:"POST", ...(form?{body:data}:{headers:{"content-type":"application/json"},body:JSON.stringify(data)}) });
  const result = await response.json();
  if (!response.ok || !result.ok) throw new Error(`Telegram ${method} failed`);
  return result.result;
}
export async function upscalePhoto(env, token, chatId, amount, language, menu) {
  const ru = isRussian(language), t = (en, rus) => ru ? rus : en;
  const send = (text, reply_markup) => telegram(token,"sendMessage",{chat_id:chatId,text,...(reply_markup?{reply_markup}:{})});
  const access = await getEntitlement(env,chatId);
  if (access.plan !== "ultra") { const notice = limitNotice({reason:"tier",plan:access.plan},ru); await send(notice.text,notice.reply_markup); return; }
  if (!env.IMAGES || !env.DB) throw new Error("Image processing unavailable");
  const id = String(chatId);
  const row = await env.DB.prepare("SELECT file_id FROM source_images WHERE telegram_id=?").bind(id).first();
  const fileId = row?.file_id;
  if (!fileId) { await send(t("📸 Send a photo first.","📸 Сначала отправьте фото.")); return; }
  const file = await telegram(token,"getFile",{file_id:fileId});
  if (!file?.file_path) throw new Error("Source file unavailable");
  const response = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`);
  if (!response.ok || !response.body) throw new Error("Could not download photo");
  const prepared = await prepareImage(response);
  const info = await env.IMAGES.info(new Response(prepared.bytes).body);
  const raw = infoSize(info);
  const swap = prepared.rotation?.rotate === 90 || prepared.rotation?.rotate === 270;
  const width = swap ? raw.height : raw.width, height = swap ? raw.width : raw.height;
  const target = upscaleTarget(width,height,amount);
  if (!target) { await send(t("⚠️ This photo is already too large for safe AI enlargement. Try a smaller original.","⚠️ Фото уже слишком большое для безопасного AI-увеличения. Попробуйте меньший оригинал.")); return; }
  const quota = await consumeAiOperation(env,chatId,`upscale:${amount}`);
  if (!quota.allowed) { const notice = limitNotice(quota,ru); await send(notice.text,notice.reply_markup); return; }
  await send(t(`✨ Enhancing with AI (${target.scale.toFixed(2)}×)…`,`✨ Улучшаю фотографию с помощью AI (${target.scale.toFixed(2)}×)…`));
  let handle = env.IMAGES.input(new Response(prepared.bytes).body);
  if (prepared.rotation) handle = handle.transform(prepared.rotation);
  // PNG output protects fine details and preserves transparency where present.
  const output = await handle.transform({width:target.width,height:target.height,fit:{mode:"contain",upscale:"generate"}}).output({format:"image/png"});
  const image = output.response();
  if (!image.ok) throw new Error(`AI upscale failed (${image.status})`);
  const bytes = await image.arrayBuffer();
  if (!bytes.byteLength || bytes.byteLength >= MAX_BYTES) throw new Error("AI result exceeds Telegram file size limit");
  const actual = infoSize(await env.IMAGES.info(new Response(bytes).body));
  if (actual.width < target.width*0.98 || actual.height < target.height*0.98) throw new Error("AI did not reach requested size");
  const scale = Math.min(actual.width/width,actual.height/height), mp = (actual.width*actual.height/1e6).toFixed(2);
  const form = new FormData();
  form.append("chat_id",id);
  form.append("document", new Blob([bytes],{type:"image/png"}),`ipx-lab-ai-upscale-${actual.width}x${actual.height}.png`);
  form.append("caption",t(`✨ AI Upscale · ${scale.toFixed(2)}×\n${width} × ${height} → ${actual.width} × ${actual.height} (${mp} MP)\nPNG · proportions preserved`,`✨ AI-апскейл · ${scale.toFixed(2)}×\n${width} × ${height} → ${actual.width} × ${actual.height} (${mp} МП)\nPNG · пропорции сохранены`));
  form.append("reply_markup",JSON.stringify(menu(ru)));
  form.append("disable_content_type_detection","true");
  const sent = await telegram(token,"sendDocument",form);
  if (sent?.document?.file_id) {
    const updated = await env.DB.prepare("UPDATE source_images SET file_id=?,updated_at=CURRENT_TIMESTAMP WHERE telegram_id=? AND file_id=?").bind(sent.document.file_id,id,fileId).run();
    if (updated?.meta?.changes) await env.DB.prepare("DELETE FROM source_images WHERE telegram_id=?").bind(`${id}:filter-base`).run();
  }
}
