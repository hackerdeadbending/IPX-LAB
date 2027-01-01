import { consumeAiOperation, getEntitlement } from "./db.js";
import { isRussian, limitNotice } from "./plans.js";
import { prepareImage } from "./orientation.js";

// Native Cloudflare Images ESRGAN. Keep the final document below the 20 MB
// Images binding / Telegram getFile limits so that it remains editable.
const MAX_EDGE = 8192;
const MAX_PIXELS = 24_000_000;
const MAX_BYTES = 19_000_000;
const PNG_PIXELS = 3_000_000;
const SHARP_ORIGINAL = {mode:"gaussian",amount:.8,sigma:.7,threshold:2};
const SHARP_AI = {mode:"gaussian",amount:.5,sigma:.75,threshold:2};

function sizeAt(width,height,scale) {
  return {width:Math.floor(width*scale),height:Math.floor(height*scale),scale};
}
export function upscaleTarget(width, height, requested) {
  if (![2,4].includes(requested) || !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) return null;
  const scale = Math.min(requested, MAX_EDGE / Math.max(width,height), Math.sqrt(MAX_PIXELS / (width*height)));
  return scale < 1.15 ? null : sizeAt(width,height,scale);
}
// A conservative second attempt still uses ESRGAN, never an interpolation-only
// substitute. On smaller images retry the requested dimensions without blending;
// big images retry a lower real scale / megapixel budget.
export function retryTarget(width,height,initial) {
  const scale=Math.min(initial.scale,2,Math.sqrt(12_000_000/(width*height)),6144/Math.max(width,height));
  return scale>=1.15 ? sizeAt(width,height,scale) : initial;
}
export function outputEncoding(format,target,forceCompact=false) {
  if(!forceCompact && target.width*target.height<=PNG_PIXELS) return {format:"image/png",extension:"png",label:"PNG"};
  // Only formats known to be opaque can safely be converted to JPEG.
  if(/^(?:image\/)?(?:jpe?g|pjpeg)$/i.test(String(format??""))) return {format:"image/jpeg",quality:forceCompact?93:97,extension:"jpg",label:"JPEG"};
  return {format:"image/webp",quality:forceCompact?93:97,extension:"webp",label:"WebP"};
}
function infoSize(info) {
  const width = Number(info?.width), height = Number(info?.height);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw new Error("Invalid image dimensions");
  return { width, height };
}
function oriented(env,prepared) {
  const handle=env.IMAGES.input(new Response(prepared.bytes).body);
  return prepared.rotation?handle.transform(prepared.rotation):handle;
}
function transform(env,prepared,target,blend) {
  const ai=oriented(env,prepared)
    .transform({width:target.width,height:target.height,fit:{mode:"contain",upscale:"generate"}})
    .transform({sharpen:SHARP_AI});
  if(!blend) return ai;
  // Original texture layer: retain edges and small-scale contrast that ESRGAN
  // can smooth out. "atop" retains the alpha channel of the original base.
  const source=oriented(env,prepared)
    .transform({width:target.width,height:target.height,fit:"contain"})
    .transform({sharpen:SHARP_ORIGINAL});
  return source.draw(ai,{left:0,top:0,opacity:.62,composite:"atop"});
}

class UpscaleFailure extends Error {
  constructor(stage){super(stage);this.name="UpscaleFailure";this.stage=stage;}
}
async function render(env,prepared,sourceInfo,sourceSize,target,{blend=true,compact=false}={}) {
  const encoding=outputEncoding(sourceInfo.format,target,compact);
  let result;
  try {
    result=await transform(env,prepared,target,blend).output({format:encoding.format,...(encoding.quality?{quality:encoding.quality}:{}),anim:false});
  } catch { throw new UpscaleFailure("provider"); }
  let bytes;
  try {
    const image=result.response();
    if(!image.ok)throw new UpscaleFailure("provider-response");
    const length=Number(image.headers.get("content-length"));
    if(length>MAX_BYTES)throw new UpscaleFailure("file-size");
    bytes=await image.arrayBuffer();
  } catch(e) {throw e instanceof UpscaleFailure?e:new UpscaleFailure("read-result");}
  if(!bytes.byteLength||bytes.byteLength>MAX_BYTES)throw new UpscaleFailure("file-size");
  let actual;
  try{actual=infoSize(await env.IMAGES.info(new Response(bytes).body));}catch{throw new UpscaleFailure("inspect-result");}
  if(Math.abs(actual.width-target.width)>Math.max(2,target.width*.02)||Math.abs(actual.height-target.height)>Math.max(2,target.height*.02)
    ||actual.width*actual.height>MAX_PIXELS||Math.max(actual.width,actual.height)>MAX_EDGE
    ||Math.min(actual.width/sourceSize.width,actual.height/sourceSize.height)<1.15) throw new UpscaleFailure("dimensions");
  return {bytes,actual,encoding,blend};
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
  if(Number(file.file_size)>20_000_000){await send(t("⚠️ This source exceeds 20 MB. Send a smaller file.","⚠️ Исходный файл больше 20 МБ. Отправьте файл меньшего размера."));return;}
  const response = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`);
  if (!response.ok || !response.body) throw new Error("Could not download photo");
  const prepared = await prepareImage(response);
  if(prepared.bytes.byteLength>20_000_000){await send(t("⚠️ This source exceeds 20 MB. Send a smaller file.","⚠️ Исходный файл больше 20 МБ. Отправьте файл меньшего размера."));return;}
  const info = await env.IMAGES.info(new Response(prepared.bytes).body);
  const raw = infoSize(info);
  const swap = prepared.rotation?.rotate === 90 || prepared.rotation?.rotate === 270;
  const width = swap ? raw.height : raw.width, height = swap ? raw.width : raw.height;
  const target = upscaleTarget(width,height,amount);
  if (!target) { await send(t("⚠️ This photo is already too large for safe AI enlargement. Try a smaller original.","⚠️ Фото уже слишком большое для безопасного AI-увеличения. Попробуйте меньший оригинал.")); return; }
  const quota = await consumeAiOperation(env,chatId,`upscale:${amount}`);
  if (!quota.allowed) { const notice = limitNotice(quota,ru); await send(notice.text,notice.reply_markup); return; }
  await send(t(`✨ Enhancing with AI · natural detail (${target.scale.toFixed(2)}×)…`,`✨ Улучшаю фотографию с помощью AI · естественная детализация (${target.scale.toFixed(2)}×)…`));
  let rendered;
  try {
    rendered=await render(env,prepared,info,{width,height},target);
  } catch(error) {
    // Don't log provider bodies, source photos, chat identifiers, or tokens.
    console.warn("IPX LAB upscale primary attempt failed", error?.stage||"unknown");
    const retry=retryTarget(width,height,target);
    // Keep the gentle fusion if the problem is merely the output file size;
    // bypass the additional composite when the provider rejected the pipeline.
    const blend=error?.stage==="file-size" || error?.stage==="inspect-result";
    await send(t(`↻ Retrying AI enhancement at ${retry.scale.toFixed(2)}× in an optimized format…`,`↻ Повторяю AI-увеличение в оптимизированном формате (${retry.scale.toFixed(2)}×)…`));
    try{rendered=await render(env,prepared,info,{width,height},retry,{blend,compact:true});}
    catch(retryError){console.warn("IPX LAB upscale retry failed",retryError?.stage||"unknown");throw retryError;}
  }
  const {bytes,actual,encoding,blend}=rendered;
  const scale = Math.min(actual.width/width,actual.height/height), mp = (actual.width*actual.height/1e6).toFixed(2);
  const form = new FormData();
  form.append("chat_id",id);
  form.append("document", new Blob([bytes],{type:encoding.format}),`ipx-lab-ai-upscale-${actual.width}x${actual.height}.${encoding.extension}`);
  const detail=blend?t("Natural texture fusion · moderate sharpness","Сохранение исходной текстуры · мягкая резкость"):t("AI detail enhancement · moderate sharpness","AI-восстановление деталей · мягкая резкость");
  const reduced=scale<target.scale*.98?t("\nScale adjusted automatically for reliable processing.","\nМасштаб автоматически уменьшен для стабильной обработки."):"";
  form.append("caption",t(`✨ AI Upscale · ${scale.toFixed(2)}×\n${width} × ${height} → ${actual.width} × ${actual.height} (${mp} MP)\n${encoding.label} · proportions preserved`,`✨ AI-апскейл · ${scale.toFixed(2)}×\n${width} × ${height} → ${actual.width} × ${actual.height} (${mp} МП)\n${encoding.label} · пропорции сохранены`)+`\n${detail}${reduced}`);
  form.append("reply_markup",JSON.stringify(menu(ru)));
  form.append("disable_content_type_detection","true");
  const sent = await telegram(token,"sendDocument",form);
  if (sent?.document?.file_id) {
    const updated = await env.DB.prepare("UPDATE source_images SET file_id=?,updated_at=CURRENT_TIMESTAMP WHERE telegram_id=? AND file_id=?").bind(sent.document.file_id,id,fileId).run();
    if (updated?.meta?.changes) await env.DB.prepare("DELETE FROM source_images WHERE telegram_id=?").bind(`${id}:filter-base`).run();
  }
}
