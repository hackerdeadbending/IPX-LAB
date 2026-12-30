import { consumeAiOperation, getEntitlement } from "./db.js";
import { limitNotice } from "./plans.js";
import { prepareImage } from "./orientation.js";

// Native Workers AI models: no new provider credentials or infrastructure.
const DETECTOR = "@cf/moondream/moondream3.1-9B-A2B";
const VISION = "@cf/google/gemma-4-26b-a4b-it";
const EDITOR = "@cf/black-forest-labs/flux-2-klein-9b";
const MAX_DOCUMENT_BYTES = 49 * 1024 * 1024;
const clamp = (n, low, high) => Math.min(high, Math.max(low, n));
const stream = bytes => new Response(bytes).body;

function base64(bytes) {
  let value = "";
  for (let i = 0; i < bytes.length; i += 0x8000) value += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(value);
}
function fromBase64(value) {
  if (typeof value !== "string") throw new Error("Missing image in AI response");
  const encoded = value.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "");
  return Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
}
function dimensions(info) {
  const width = Number(info?.width), height = Number(info?.height);
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) throw new Error("Invalid image dimensions");
  return { width, height };
}
async function outputBytes(chain, format, quality) {
  const output = await chain.output({ format, ...(quality ? { quality } : {}) });
  const response = output.response();
  if (!response.ok) throw new Error(`Image operation failed (${response.status})`);
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!bytes.length) throw new Error("Empty image");
  return bytes;
}
async function telegram(token, method, data) {
  const multipart = data instanceof FormData;
  const response = await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", ...(multipart ? { body: data } : { headers: { "content-type": "application/json" }, body: JSON.stringify(data) }) });
  const json = await response.json();
  if (!response.ok || !json.ok) throw new Error(`Telegram ${method} failed`);
  return json.result;
}

// Reject missing, out-of-range and degenerate detector boxes instead of masking arbitrary pixels.
export function normalizeBoxes(raw) {
  if (!Array.isArray(raw)) return [];
  const boxes = [];
  for (const item of raw) {
    const b = item?.box || item?.bbox || item?.bounding_box || item;
    const v = Array.isArray(b) ? b.slice(0, 4) : [b?.x_min ?? b?.xmin, b?.y_min ?? b?.ymin, b?.x_max ?? b?.xmax, b?.y_max ?? b?.ymax];
    if (v.length !== 4 || v.some(n => typeof n !== "number" || !Number.isFinite(n))) continue;
    const [x1, y1, x2, y2] = v;
    if (x1 < 0 || y1 < 0 || x2 > 1 || y2 > 1 || x2 <= x1 || y2 <= y1) continue;
    boxes.push({ x1, y1, x2, y2 });
  }
  return boxes;
}
// Moondream returns normalized floats. Vision LLMs can use either normalized
// fractions or explicit 0–1000 image coordinates; never guess pixel coordinates.
export function parseVision(result) {
  let payload = result?.response ?? result?.answer ?? result?.choices?.[0]?.message?.content ?? result?.result?.response ?? result?.result?.answer ?? result;
  if (Array.isArray(payload) && payload.some(x => x?.type === "text")) payload = payload.filter(x => x?.type === "text").map(x => x.text).join("\n");
  if (typeof payload === "string") {
    const first = payload.indexOf("{"), last = payload.lastIndexOf("}");
    const startArray = payload.indexOf("[");
    if (startArray >= 0 && (first < 0 || startArray < first)) payload = JSON.parse(payload.slice(startArray, payload.lastIndexOf("]") + 1));
    else if (first >= 0 && last >= first) payload = JSON.parse(payload.slice(first, last + 1));
    else throw new Error("Missing vision JSON");
  }
  const raw = Array.isArray(payload) ? payload : payload?.objects ?? payload?.boxes ?? payload?.watermarks;
  if (!Array.isArray(raw)) throw new Error("Missing vision boxes");
  const sample = raw.flatMap(b => {
    const v=b?.box_2d ?? b?.box ?? b?.bbox ?? b;
    return Array.isArray(v) ? v : [v?.x_min ?? v?.xmin, v?.y_min ?? v?.ymin, v?.x_max ?? v?.xmax, v?.y_max ?? v?.ymax];
  }).filter(Number.isFinite);
  const scale = payload?.coordinate_scale === 1000 || payload?.coordinate_scale === "1000" ? 1000 :
    payload?.coordinate_scale === 1 || payload?.coordinate_scale === "1" ? 1 :
    sample.some(v => v > 1) && sample.every(v => v >= 0 && v <= 1000) ? 1000 : 1;
  const converted = raw.map(item => {
    const b = item?.box_2d ?? item?.box ?? item?.bbox ?? item;
    let v = Array.isArray(b) ? b.slice(0,4) : [b?.x_min ?? b?.xmin, b?.y_min ?? b?.ymin, b?.x_max ?? b?.xmax, b?.y_max ?? b?.ymax];
    if (item?.box_2d && v.length === 4) v = [v[1],v[0],v[3],v[2]]; // native yxyx
    return v.map(n => typeof n === "number" ? n / scale : NaN);
  });
  const boxes = normalizeBoxes(converted);
  return { boxes, present: boxes.length > 0 || payload?.present === true, repeated: boxes.length >= 3 || payload?.repeated === true };
}
const VISION_PROMPT = 'Inspect the image for digitally added watermark text, logos, signatures or stock-photo overlays, including faint, diagonal, repeated, and partially clipped words at every edge. Look at text above the pixels, not text physically present in the scene. The image may contain a repeating grid of identical lettering; count every visible instance, not only the first. Return JSON only: {"present":true,"repeated":true,"coordinate_scale":1000,"objects":[{"x_min":100,"y_min":200,"x_max":300,"y_max":260}]} where each number is an integer from 0 to 1000 measured separately from the top-left, and every object is a tight rectangle enclosing one visible mark. For no watermark set present:false, repeated:false, objects:[]. If visible but rectangles uncertain, set present:true and objects:[].';
const dataUrl = image => `data:image/jpeg;base64,${base64(image)}`;
const areaOf = b => (b.x2-b.x1)*(b.y2-b.y1);
export function mergeBoxes(boxes, max=48) {
  const result=[];
  // Larger boxes first: overlapping detections from multiple tiles are merged,
  // but disjoint instances of repetitive text are kept separate.
  for (const b of [...boxes].sort((a,b)=>areaOf(b)-areaOf(a))) {
    if (areaOf(b) > .35 || areaOf(b) < .000008) continue;
    const i=result.findIndex(r=>{
      const intersection=Math.max(0,Math.min(r.x2,b.x2)-Math.max(r.x1,b.x1))*Math.max(0,Math.min(r.y2,b.y2)-Math.max(r.y1,b.y1));
      return intersection / Math.min(areaOf(r),areaOf(b)) > .62 || intersection/(areaOf(r)+areaOf(b)-intersection)>.42;
    });
    if(i<0) result.push({...b});
    else {
      const r=result[i], union={x1:Math.min(r.x1,b.x1),y1:Math.min(r.y1,b.y1),x2:Math.max(r.x2,b.x2),y2:Math.max(r.y2,b.y2)};
      // Avoid chaining adjacent unrelated instances into an oversized patch.
      if (areaOf(union) <= Math.max(areaOf(r),areaOf(b))*1.65) result[i]=union;
    }
  }
  return result.slice(0,max);
}
async function nativeDetect(env,image,target="watermark") {
  const r=await env.AI.run(DETECTOR,{task:"detect",image:dataUrl(image),target,max_objects:48,temperature:0.1});
  const raw=r?.objects ?? r?.result?.objects;
  if(!Array.isArray(raw))throw new Error("Invalid native detection");
  const boxes=normalizeBoxes(raw);
  return {boxes,present:boxes.length>0,repeated:boxes.length>=3};
}
async function visionDetect(env,image, nativeQuery=false) {
  const url=dataUrl(image);
  const r=nativeQuery ? await env.AI.run(DETECTOR,{task:"query",image:url,question:VISION_PROMPT,reasoning:false,temperature:0.1,max_tokens:2400}) :
    await env.AI.run(VISION,{messages:[{role:"user",content:[{type:"image_url",image_url:{url}},{type:"text",text:VISION_PROMPT}]}],max_completion_tokens:2400,temperature:0,chat_template_kwargs:{enable_thinking:false}});
  return parseVision(r);
}
export function tileRegions(width,height) {
  const w=Math.min(width,Math.ceil(width*.68)),h=Math.min(height,Math.ceil(height*.68));
  return [...new Set([0,width-w])].flatMap(x=>[...new Set([0,height-h])].map(y=>({x,y,width:w,height:h})));
}
export function mapTileBoxes(boxes,tile,width,height) {
  return boxes.map(b=>({x1:(tile.x+b.x1*tile.width)/width,y1:(tile.y+b.y1*tile.height)/height,x2:(tile.x+b.x2*tile.width)/width,y2:(tile.y+b.y2*tile.height)/height}));
}
async function detect(env, image, original, width, height) {
  let successful=0, positiveScans=0, present=false, repeated=false, boxes=[];
  const accept=r=>{
    successful++; if(r.present)positiveScans++; present ||=r.present; repeated ||=r.repeated; boxes.push(...r.boxes);
  };
  const safe=async job=>{try { return await job(); } catch(error){console.warn("IPX LAB watermark scan unavailable", error?.name);return null;}};
  for(const r of await Promise.all([safe(()=>nativeDetect(env,image)),safe(()=>visionDetect(env,image))]))if(r)accept(r);
  boxes=mergeBoxes(boxes);
  // One extra visual/OCR-style interrogation when the first two disagree or
  // report a visible watermark without usable coordinates.
  if(!boxes.length) { const r=await safe(()=>visionDetect(env,image,true));if(r)accept(r); }
  boxes=mergeBoxes(boxes);
  if(!boxes.length || repeated || boxes.length>=3){
    // Work on overlapping, high-res crops of the correctly oriented original,
    // so small/faint words and clipped marks are visible at the edges.
    const tiles=await Promise.all(tileRegions(width,height).map(tile=>safe(async()=>{
        const crop=await outputBytes(env.IMAGES.input(stream(original)).transform({trim:{mode:"area",left:tile.x,top:tile.y,width:tile.width,height:tile.height},width:1024,height:1024,fit:"scale-down"}),"image/jpeg",96);
        let local=await safe(()=>nativeDetect(env,crop,"watermark text"));
        // Gemini/Gemma-style localization is a second chance for tiled marks.
        if(!local?.boxes.length){
          const q=await safe(()=>visionDetect(env,crop));
          if(q)local={boxes:q.boxes,present:!!(local?.present||q.present),repeated:!!(local?.repeated||q.repeated)};
        }
        if(!local)throw new Error("Tile detection unavailable");
        return {...local,boxes:mapTileBoxes(local.boxes,tile,width,height)};
      })));
    for(const r of tiles)if(r)accept(r);
    boxes=mergeBoxes(boxes);
  }
  if(!successful)throw new Error("Watermark detector unavailable");
  return {boxes,present:present||boxes.length>0,repeated:repeated||boxes.length>=3,positiveScans};
}

// Make a contextual crop that encloses all target regions, with generous surrounding texture.
// A tight repair region plus a soft alpha edge protects everything outside the watermark.
export function planRepair(boxes, width, height) {
  if (!boxes.length || boxes.length > 48) return null;
  const regions = boxes.map(b => {
    const x1 = Math.floor(b.x1 * width), y1 = Math.floor(b.y1 * height), x2 = Math.ceil(b.x2 * width), y2 = Math.ceil(b.y2 * height);
    const p = Math.max(2, Math.round(Math.min(width, height) * 0.003), Math.round(Math.min(x2 - x1, y2 - y1) * 0.10));
    return { x1: clamp(x1 - p, 0, width - 1), y1: clamp(y1 - p, 0, height - 1), x2: clamp(x2 + p, 1, width), y2: clamp(y2 + p, 1, height), feather: Math.max(2, Math.round(p * 0.7)) };
  });
  // Exact union area (via x strips) avoids double-counting overlapping detector boxes.
  const edges = [...new Set(regions.flatMap(r => [r.x1, r.x2]))].sort((a, b) => a - b);
  let area = 0;
  for (let i = 1; i < edges.length; i++) {
    const l = edges[i - 1], r = edges[i];
    const ys = regions.filter(b => b.x1 < r && b.x2 > l).map(b => [b.y1, b.y2]).sort((a, b) => a[0] - b[0]);
    let covered = 0, end = 0;
    for (const [top, bottom] of ys) { covered += Math.max(0, bottom - Math.max(end, top)); end = Math.max(end, bottom); }
    area += (r - l) * covered;
  }
  if (area > width * height * 0.48) return null;
  const left = Math.min(...regions.map(r => r.x1)), top = Math.min(...regions.map(r => r.y1));
  const right = Math.max(...regions.map(r => r.x2)), bottom = Math.max(...regions.map(r => r.y2));
  const context = Math.ceil(Math.max(right - left, bottom - top) * 0.55);
  let cropW = Math.min(width, Math.max(64, right - left + context * 2));
  let cropH = Math.min(height, Math.max(64, bottom - top + context * 2));
  // Avoid very narrow model inputs where possible.
  cropW = Math.min(width, Math.max(cropW, Math.ceil(cropH / 2)));
  cropH = Math.min(height, Math.max(cropH, Math.ceil(cropW / 2)));
  const x = clamp(Math.floor((left + right - cropW) / 2), 0, width - cropW);
  const y = clamp(Math.floor((top + bottom - cropH) / 2), 0, height - cropH);
  return { x, y, width: cropW, height: cropH, regions };
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, value) => {
  let crc = value; for (let i = 0; i < 8; i++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1)); return crc >>> 0;
});
function pngChunk(type, data) {
  const out = new Uint8Array(data.length + 12), view = new DataView(out.buffer);
  view.setUint32(0, data.length); out.set(new TextEncoder().encode(type), 4); out.set(data, 8);
  let crc = 0xffffffff;
  for (let i = 4; i < 8 + data.length; i++) crc = (crc >>> 8) ^ CRC_TABLE[(crc ^ out[i]) & 255];
  view.setUint32(out.length - 4, (crc ^ 0xffffffff) >>> 0);
  return out;
}
// PNG grayscale + alpha; only alpha controls the repair. Fully opaque inside the target,
// fading outside the padded bounds. Overlapping boxes use max alpha, never a repeated blend.
export async function makeAlphaMask(plan, width, height) {
  const stride = 1 + width * 2, rows = new Uint8Array(stride * height);
  for (const r of plan.regions) {
    const left = clamp(Math.floor((r.x1 - r.feather - plan.x) / plan.width * width), 0, width);
    const right = clamp(Math.ceil((r.x2 + r.feather - plan.x) / plan.width * width), 0, width);
    const top = clamp(Math.floor((r.y1 - r.feather - plan.y) / plan.height * height), 0, height);
    const bottom = clamp(Math.ceil((r.y2 + r.feather - plan.y) / plan.height * height), 0, height);
    for (let y = top; y < bottom; y++) for (let x = left; x < right; x++) {
      const px = plan.x + (x + .5) / width * plan.width, py = plan.y + (y + .5) / height * plan.height;
      const dx = Math.max(0, r.x1 - px, px - r.x2), dy = Math.max(0, r.y1 - py, py - r.y2);
      const t = clamp(1 - Math.hypot(dx, dy) / r.feather, 0, 1);
      const alpha = Math.round(255 * t * t * (3 - 2 * t));
      const index = y * stride + 1 + x * 2;
      rows[index] = 255; rows[index + 1] = Math.max(rows[index + 1], alpha);
    }
  }
  const header = new Uint8Array(13), view = new DataView(header.buffer);
  view.setUint32(0, width); view.setUint32(4, height); header[8] = 8; header[9] = 4;
  const compressed = new Uint8Array(await new Response(stream(rows).pipeThrough(new CompressionStream("deflate"))).arrayBuffer());
  const chunks = [Uint8Array.of(137,80,78,71,13,10,26,10), pngChunk("IHDR", header), pngChunk("IDAT", compressed), pngChunk("IEND", new Uint8Array())];
  return new Uint8Array(await new Blob(chunks).arrayBuffer());
}

async function reconstruct(env, original, plan, wholeFrame=false) {
  // Crop at original resolution before reducing the AI reference, so a small mark gets a full
  // high-resolution repair rather than being lost when the whole photo is downsampled.
  // Rectangle trim preserves exactly the contextual patch; the final canvas is not cropped.
  const crop = await outputBytes(env.IMAGES.input(stream(original)).transform({ trim: { mode: "area", left: plan.x, top: plan.y, width: plan.width, height: plan.height }, width: 512, height: 512, fit: "scale-down" }), "image/jpeg", 96);
  const reference = dimensions(await env.IMAGES.info(stream(crop)));
  // FLUX supports multipart input references up to 512px; output dimensions are multiples of 32.
  const ratio = reference.width / reference.height;
  const width = clamp(Math.round((ratio >= 1 ? 1024 : 1024 * ratio) / 32) * 32, 256, 1024);
  const height = clamp(Math.round((ratio >= 1 ? 1024 / ratio : 1024) / 32) * 32, 256, 1024);
  const rects = plan.regions.map(r => [r.x1 - plan.x, r.y1 - plan.y, r.x2 - plan.x, r.y2 - plan.y].map((n, i) => Math.round(n / (i % 2 ? plan.height : plan.width) * 100)));
  const form = new FormData();
  form.append("input_image_0", new Blob([crop], { type: "image/jpeg" }), "reference.jpg");
  form.append("prompt", wholeFrame ? "Remove all digitally superimposed watermarks, every repeated faint diagonal word, logo and clipped watermark even at the edges of the photograph. Preserve exactly the original composition, geometry, objects, faces, colors, lighting and details. Do not crop, zoom, add new elements, change style or remove text that is physically part of the scene. Only retouch the overlay." : `Precisely retouch the supplied photograph. Remove ONLY the superimposed watermark overlay in these bounding rectangles, expressed as left, top, right, bottom percentages of this image: ${JSON.stringify(rects)}. Fill the missing details with the adjacent original texture, structure, lighting and colors. Preserve framing, geometry, people, faces, hair, clothing and every other object. Do not add text, alter the composition, zoom or restyle. Produce the same photograph without the overlay.`);
  form.append("width", String(width)); form.append("height", String(height));
  const multipart = new Response(form);
  const result = await env.AI.run(EDITOR, { multipart: { body: multipart.body, contentType: multipart.headers.get("content-type") } });
  const generated = fromBase64(result?.image ?? result?.result?.image);
  const d = dimensions(await env.IMAGES.info(stream(generated)));
  if (Math.abs(d.width / d.height - ratio) / ratio > 0.15) throw new Error("AI returned an incompatible aspect ratio");
  // Use only pixels inside feathered target regions. Cloudflare's 'in' composite clips
  // the generated image to the alpha of the mask; the original is then the base canvas.
  if(wholeFrame) return outputBytes(env.IMAGES.input(stream(generated)).transform({width:plan.width,height:plan.height,fit:"squeeze"}),"image/png");
  const mask = await makeAlphaMask(plan, d.width, d.height);
  const patch = await outputBytes(env.IMAGES.input(stream(mask)).draw(env.IMAGES.input(stream(generated)), { top: 0, left: 0, composite: "in" }), "image/png");
  return outputBytes(env.IMAGES.input(stream(original)).draw(env.IMAGES.input(stream(patch)).transform({ width: plan.width, height: plan.height, fit: "squeeze" }), { top: plan.y, left: plan.x, composite: "over" }), "image/png");
}

export async function removeWatermark(env, token, chatId, language, menu) {
  const ru = /^(ru|uk|be)/i.test(String(language || ""));
  const t = (en, russian) => ru ? russian : en;
  const send = (text, reply_markup) => telegram(token, "sendMessage", { chat_id: chatId, text, ...(reply_markup ? { reply_markup } : {}) });
  const entitlement = await getEntitlement(env, chatId);
  if (entitlement.plan !== "ultra") { const notice = limitNotice({ reason: "tier", plan: entitlement.plan }, ru); await send(notice.text, notice.reply_markup); return; }
  if (!env.DB || !env.AI || !env.IMAGES) throw new Error("Watermark AI bindings unavailable");
  const id = String(chatId);
  const source = await env.DB.prepare("SELECT file_id FROM source_images WHERE telegram_id=?").bind(id).first();
  const fileId = source?.file_id;
  if (!fileId) { await send(t("📸 Send a photo first.", "📸 Сначала отправьте фото.")); return; }
  const usage = await consumeAiOperation(env, chatId, "remove-watermark");
  if (!usage.allowed) {
    const notice = limitNotice(usage, ru);
    await send(notice.text, notice.reply_markup);
    return;
  }
  await send(t("🔎 Finding and removing the watermark…", "🔎 Ищу и удаляю водяной знак…"));
  const file = await telegram(token, "getFile", { file_id: fileId });
  if (!file?.file_path) throw new Error("Source file unavailable");
  const sourceResponse = await fetch(`https://api.telegram.org/file/bot${token}/${file.file_path}`);
  if (!sourceResponse.ok || !sourceResponse.body) throw new Error("Could not download photo");
  const input = await prepareImage(sourceResponse);
  let chain = env.IMAGES.input(input.stream);
  if (input.rotation) chain = chain.transform(input.rotation);
  // Lossless working canvas at original, correctly oriented dimensions.
  const original = await outputBytes(chain, "image/png");
  if (original.length >= MAX_DOCUMENT_BYTES) throw new Error("Source image exceeds the processing size limit");
  const { width, height } = dimensions(await env.IMAGES.info(stream(original)));
  const preview = await outputBytes(env.IMAGES.input(stream(original)).transform({ width: 1600, height: 1600, fit: "scale-down" }), "image/jpeg", 95);
  const detection = await detect(env, preview, original, width, height);
  const boxes = detection.boxes;
  if (!boxes.length && !detection.present) { await send(t("🔎 No clear watermark detected. The original was not changed. Try a clearer image sent as a file.", "🔎 Не удалось уверенно найти водяной знак. Оригинал не изменён. Попробуйте отправить более чёткое изображение как файл.")); return; }
  let plan = planRepair(boxes, width, height);
  // Visible repeated text can cover too much of the frame for conservative
  // localized masking. Offer the AI restoration only when vision confirms a mark.
  const wholeFrame = !plan;
  if(wholeFrame && (!detection.repeated || (detection.positiveScans<2 && boxes.length<3) || Math.max(width,height)>1600)) {
    await send(t("⚠️ A watermark is visible, but a safe repair region could not be located. The original was not changed.", "⚠️ Водяной знак найден, но не удалось определить безопасную область восстановления. Оригинал не изменён.")); return;
  }
  if (wholeFrame) plan={x:0,y:0,width,height,regions:[]};
  let output = await reconstruct(env, original, plan, wholeFrame);
  let residual = false, verified = false;
  if (detection.repeated || wholeFrame) {
    // One bounded verification and optional localized touch-up of remaining marks.
    // Never claim perfect removal from an unverified generation.
    try {
      const after = await outputBytes(env.IMAGES.input(stream(output)).transform({width:1600,height:1600,fit:"scale-down"}),"image/jpeg",95);
      let check=await visionDetect(env,after);
      if(check.present && check.boxes.length && !wholeFrame){
        const touchup=planRepair(mergeBoxes(check.boxes),width,height);
        if(touchup){
          output=await reconstruct(env,output,touchup);
          const again=await outputBytes(env.IMAGES.input(stream(output)).transform({width:1600,height:1600,fit:"scale-down"}),"image/jpeg",95);
          check=await visionDetect(env,again);
        }
      }
      residual=check.present;verified=true;
    } catch { console.warn("IPX LAB watermark verification unavailable"); }
  }
  const finalSize = dimensions(await env.IMAGES.info(stream(output)));
  if (finalSize.width !== width || finalSize.height !== height || output.length >= MAX_DOCUMENT_BYTES) throw new Error("Unexpected result dimensions or file size");
  const form = new FormData();
  form.append("chat_id", id);
  form.append("document", new Blob([output], { type: "image/png" }), "ipx-lab-watermark-removed.png");
  const resultText = residual ? t("⚠️ AI retouched the image, but some watermark traces may remain.", "⚠️ ИИ обработал фото, но некоторые следы водяного знака могут остаться.") :
    t("🧹 Watermark removal complete", "🧹 Удаление водяного знака завершено");
  const qualityNote=wholeFrame ? t("\nAI restored the full frame; fine details may differ.", "\nИИ восстановил весь кадр: мелкие детали могут отличаться.") : "";
  const verificationNote=(detection.repeated||wholeFrame)&&!verified ? t("\nAutomatic result verification unavailable.", "\nАвтоматическая проверка результата недоступна.") : "";
  form.append("caption", resultText+qualityNote+verificationNote+t("\n\nPNG · original resolution. Use only on images you own or may edit.", "\n\nPNG · исходное разрешение. Используйте только на своих или разрешённых к редактированию изображениях."));
  form.append("reply_markup", JSON.stringify(menu(ru)));
  form.append("disable_content_type_detection", "true");
  const sent = await telegram(token, "sendDocument", form);
  const newId = sent?.document?.file_id;
  if (newId) {
    // Do not replace a more recent photo uploaded while this operation was in flight.
    const updated = await env.DB.prepare("UPDATE source_images SET file_id=?,updated_at=CURRENT_TIMESTAMP WHERE telegram_id=? AND file_id=?").bind(newId, id, fileId).run();
    if (updated?.meta?.changes) await env.DB.prepare("DELETE FROM source_images WHERE telegram_id=?").bind(`${id}:filter-base`).run();
  }
}
