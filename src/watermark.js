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
function parseVision(result) {
  const text = result?.response ?? result?.choices?.[0]?.message?.content ?? result?.result?.response;
  if (typeof text !== "string") throw new Error("Invalid vision response");
  const first = text.indexOf("{"), last = text.lastIndexOf("}");
  if (first < 0 || last < first) throw new Error("Missing vision JSON");
  const parsed = JSON.parse(text.slice(first, last + 1));
  if (!Array.isArray(parsed.objects)) throw new Error("Missing vision boxes");
  return normalizeBoxes(parsed.objects);
}
async function detect(env, image) {
  const dataUrl = `data:image/jpeg;base64,${base64(image)}`;
  let detectedSuccessfully = false;
  try {
    const result = await env.AI.run(DETECTOR, { task: "detect", image: dataUrl, target: "digitally overlaid watermark (including faint semi-transparent logo or signature), not real objects or signs in the photographed scene", max_objects: 24, temperature: 0.1 });
    const raw = result?.objects ?? result?.result?.objects;
    if (Array.isArray(raw)) {
      detectedSuccessfully = true;
      const boxes = normalizeBoxes(raw);
      if (boxes.length) return boxes;
    }
  } catch (error) { console.warn("IPX LAB watermark detection failed", error?.name); }
  // A second vision model can recover small or faint marks missed by object detection.
  try {
    const result = await env.AI.run(VISION, { messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: dataUrl } }, { type: "text", text: 'Locate only digitally superimposed watermarks, semi-transparent stock-photo markings or overlays. Do not select real printed text, clothing, signs or objects from the scene. Return pure JSON {"objects":[{"x_min":0.0,"y_min":0.0,"x_max":0.0,"y_max":0.0}]} with precise tight bounding boxes normalized to fractions from 0 to 1; objects is [] if none are visible.' }] }], max_tokens: 1200, temperature: 0, chat_template_kwargs: { enable_thinking: false } });
    return parseVision(result);
  } catch (error) {
    console.warn("IPX LAB watermark fallback detection failed", error?.name);
    if (!detectedSuccessfully) throw new Error("Watermark detector unavailable");
    return [];
  }
}

// Make a contextual crop that encloses all target regions, with generous surrounding texture.
// A tight repair region plus a soft alpha edge protects everything outside the watermark.
export function planRepair(boxes, width, height) {
  if (!boxes.length || boxes.length > 24) return null;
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

async function reconstruct(env, original, plan) {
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
  form.append("prompt", `Precisely retouch the supplied photograph. Remove ONLY the superimposed watermark overlay in these bounding rectangles, expressed as left, top, right, bottom percentages of this image: ${JSON.stringify(rects)}. Fill the missing details with the adjacent original texture, structure, lighting and colors. Preserve framing, geometry, people, faces, hair, clothing and every other object. Do not add text, alter the composition, zoom or restyle. Produce the same photograph without the overlay.`);
  form.append("width", String(width)); form.append("height", String(height));
  const multipart = new Response(form);
  const result = await env.AI.run(EDITOR, { multipart: { body: multipart.body, contentType: multipart.headers.get("content-type") } });
  const generated = fromBase64(result?.image ?? result?.result?.image);
  const d = dimensions(await env.IMAGES.info(stream(generated)));
  if (Math.abs(d.width / d.height - ratio) / ratio > 0.15) throw new Error("AI returned an incompatible aspect ratio");
  // Use only pixels inside feathered target regions. Cloudflare's 'in' composite clips
  // the generated image to the alpha of the mask; the original is then the base canvas.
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
  const boxes = await detect(env, preview);
  if (!boxes.length) { await send(t("🔎 No clear watermark detected. The original was not changed. Try a clearer image sent as a file.", "🔎 Не удалось уверенно найти водяной знак. Оригинал не изменён. Попробуйте отправить более чёткое изображение как файл.")); return; }
  const plan = planRepair(boxes, width, height);
  if (!plan) { await send(t("⚠️ The detected region is too large to restore reliably. The original was not changed.", "⚠️ Область водяного знака слишком большая для надёжного восстановления. Оригинал не изменён.")); return; }
  const output = await reconstruct(env, original, plan);
  const finalSize = dimensions(await env.IMAGES.info(stream(output)));
  if (finalSize.width !== width || finalSize.height !== height || output.length >= MAX_DOCUMENT_BYTES) throw new Error("Unexpected result dimensions or file size");
  const form = new FormData();
  form.append("chat_id", id);
  form.append("document", new Blob([output], { type: "image/png" }), "ipx-lab-watermark-removed.png");
  form.append("caption", t("🧹 Watermark removal complete\n\nPNG · original resolution. You can continue editing the result. Use only on images you own or may edit.", "🧹 Удаление водяного знака завершено\n\nPNG · исходное разрешение. Можно продолжать редактирование. Используйте только на своих или разрешённых к редактированию изображениях."));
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
