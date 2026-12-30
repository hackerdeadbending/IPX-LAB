import { test } from 'node:test';
import assert from 'node:assert/strict';
import { inflateSync } from 'node:zlib';
import { normalizeBoxes, planRepair, makeAlphaMask, parseVision, mapTileBoxes, mergeBoxes, tileRegions } from '../src/watermark.js';
import worker from '../src/fixed-entry.js';

const mark = { x_min: .75, y_min: .8, x_max: .95, y_max: .92 };
const normalized = normalizeBoxes([mark]);

test('validates detector boxes and rejects unusable areas', () => {
  assert.deepEqual(normalized, [{ x1: .75, y1: .8, x2: .95, y2: .92 }]);
  assert.deepEqual(normalizeBoxes([{ x_min: 0, y_min: 0, x_max: 100, y_max: 100 }, { x_min: .7, y_min: .2, x_max: .1, y_max: .9 }, null]), []);
  assert.equal(planRepair([], 1200, 800), null);
  assert.equal(planRepair(normalizeBoxes([{ x_min: 0, y_min: 0, x_max: .9, y_max: .9 }]), 1200, 800), null);
  assert.ok(planRepair([...normalized, ...normalized], 1200, 800));
});

test('crop contains watermark, mask opaque at target and transparent outside', async () => {
  const plan = planRepair(normalized, 1200, 800);
  assert.ok(plan.x + plan.width <= 1200 && plan.y + plan.height <= 800);
  assert.ok(plan.x <= 900 && plan.x + plan.width >= 1140);
  const w = 256, h = 256;
  const bytes = Buffer.from(await makeAlphaMask(plan, w, h));
  assert.deepEqual([...bytes.subarray(0, 8)], [137,80,78,71,13,10,26,10]);
  assert.equal(bytes.readUInt32BE(16), w); assert.equal(bytes.readUInt32BE(20), h);
  assert.equal(bytes[25], 4); // PNG grayscale + alpha
  const chunks = [];
  for (let i = 8; i < bytes.length;) {
    const len = bytes.readUInt32BE(i), type = bytes.toString('ascii', i+4, i+8);
    if (type === 'IDAT') chunks.push(bytes.subarray(i+8, i+8+len));
    i += len + 12;
  }
  const rows = inflateSync(Buffer.concat(chunks));
  const alphaAt = (x, y) => rows[y*(1+w*2)+2+x*2];
  const tx = Math.floor((1020-plan.x)/plan.width*w), ty = Math.floor((688-plan.y)/plan.height*h);
  assert.equal(alphaAt(tx, ty), 255);
  assert.equal(alphaAt(0, 0), 0);
  assert.ok(rows.some((v, i) => i % (1+w*2) % 2 === 0 && v > 0 && v < 255));
});

// Integration mock: verify native binding call shapes, Telegram routing, the existing menu,
// source update, no-detection behavior and errors without touching the live bot or billing AI.
test('worker menus and watermark callback integration', async () => {
  const calls = [], ai = [], transforms = [], draws = [], pending = [];
  let current = null, mode = 'success', imageNo = 0;
  const sizes = new Map();
  const mockBytes = (w, h) => {const bytes = Buffer.from(`image:${++imageNo}`); sizes.set(bytes.toString(), {width:w, height:h}); return bytes;};
  const fetchBefore = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (String(url).includes('/file/bot')) return new Response(mockBytes(1200, 800));
    const method = String(url).split('/').at(-1);
    const body = init.body instanceof FormData ? init.body : JSON.parse(init.body);
    calls.push({method,body});
    const result = method === 'getFile' ? {file_path:'photo/test.jpg'} : method === 'sendDocument' ? {document:{file_id:'edited'}} : {};
    return Response.json({ok:true,result});
  };
  const db = {prepare(sql) {let args=[]; return {bind(...values){args=values;return this;}, async first(){if(sql.includes('source_images'))return current ? {file_id:current} : null;if(sql.includes('FROM ai_usage'))return {count:5};return null;}, async run(){if(sql.includes('INSERT INTO source_images') && !String(args[0]).endsWith(':filter-base')) current=args[1];if(sql.startsWith('UPDATE source_images') && args[2]===current){current=args[0];return {meta:{changes:1}};}return {meta:{changes:0}};}};}};
  const readSize = async (body) => {const b=Buffer.from(await new Response(body).arrayBuffer());if(b[0]===137)return {width:b.readUInt32BE(16),height:b.readUInt32BE(20)};const info=sizes.get(b.toString());assert.ok(info,`Unrecognized mock image ${b}`);return info;};
  const images = {info:readSize,input(body){const ops=[];const d=readSize(body);return {transform(o){transforms.push(o);ops.push(o);return this;},draw(overlay,o){draws.push(o);assert.ok(overlay);return this;},async output({format}){let {width,height}=await d; for(const o of ops){if(o.trim){assert.equal(o.trim.mode,'area');width=o.trim.width;height=o.trim.height;}if(o.width&&o.height){if(o.fit==='squeeze'){width=o.width;height=o.height;}else{const scale=Math.min(1,o.width/width,o.height/height);width=Math.round(width*scale);height=Math.round(height*scale);}}}const bytes=mockBytes(width,height);return {response:()=>new Response(bytes,{headers:{'content-type':format}})};}};}};
  const env = { DB:db, TELEGRAM_BOT_TOKEN:'test-token', ADMIN_TELEGRAM_ID:'42', TELEGRAM_WEBHOOK_SECRET:'test-secret', IMAGES:images, AI:{async run(model,input){ai.push(model);if(mode==='error')throw new Error('test AI unavailable');if(model.includes('moondream')){
      if(input.task==='query')return {answer:mode==='global'?'{"present":true,"repeated":true,"objects":[]}':'{"present":false,"objects":[]}'};
      if(mode==='repeated' && input.target==='watermark text') return {objects:[{x_min:.04,y_min:.05,x_max:.21,y_max:.15},{x_min:.5,y_min:.55,x_max:.72,y_max:.67}]};
      return {objects:mode==='success'?[mark]:[]};
    }
    if(model.includes('gemma')){
      if((mode==='repeated'||mode==='global') && !ai.some(x=>x.includes('flux-2-klein-9b'))) return {choices:[{message:{content:'{"present":true,"repeated":true,"coordinate_scale":1000,"objects":[]}'}}]};
      return {response:'{"objects":[]}'};
    }assert.ok(model.includes('flux-2-klein-9b'));assert.ok(input.multipart.contentType.startsWith('multipart/form-data; boundary='));const parts=await new Response(input.multipart.body,{headers:{'content-type':input.multipart.contentType}}).formData();assert.ok(parts.get('input_image_0') instanceof Blob);assert.match(parts.get('prompt'),/only/i);return {image:mockBytes(Number(parts.get('width')),Number(parts.get('height'))).toString('base64')};}}};
  const ctx = {waitUntil(p){pending.push(p);}};
  const run = async update => { const response=await worker.fetch(new Request('https://worker.test',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':'test-secret'},body:JSON.stringify(update)}),env,ctx);assert.equal(response.status,200);await Promise.all(pending.splice(0));};
  const chat={id:42}, from={id:42,language_code:'ru'};
  const click = data => ({callback_query:{id:'query',data,from,message:{message_id:7,chat}}});
  try {
    await run({message:{chat,from,photo:[{file_id:'original'}]}});
    const menu=calls.find(c=>c.method==='sendPhoto').body.reply_markup.inline_keyboard.flat();
    assert.equal(menu.filter(b=>b.callback_data==='ai:remove-watermark').length,1);
    assert.equal(menu.find(b=>b.callback_data==='ai:remove-watermark').text,'🧹 Удалить водяной знак · Ultra');
    assert.ok(menu.some(b=>b.callback_data==='ai:remove-bg'));
    await run(click('resize'));
    assert.ok(!calls.findLast(c=>c.method==='editMessageReplyMarkup').body.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='ai:remove-watermark'));
    await run(click('back'));
    assert.ok(calls.findLast(c=>c.method==='editMessageReplyMarkup').body.reply_markup.inline_keyboard.flat().some(b=>b.callback_data==='ai:remove-watermark'));
    await run(click('ai:remove-watermark'));
    assert.deepEqual(ai.map(x=>x.split('/').at(-1)),['moondream3.1-9B-A2B','gemma-4-26b-a4b-it','flux-2-klein-9b']);
    assert.deepEqual(draws.map(x=>x.composite),['in','over']);
    assert.ok(transforms.some(x=>x.trim));
    const output=calls.findLast(c=>c.method==='sendDocument').body;
    assert.equal(output.get('document').name,'ipx-lab-watermark-removed.png');
    assert.ok(JSON.parse(output.get('reply_markup')).inline_keyboard.flat().some(x=>x.callback_data==='ai:remove-watermark'));
    assert.equal(current,'edited');
    mode='repeated'; ai.length=0; transforms.length=0;
    await run(click('ai:remove-watermark'));
    assert.ok(ai.filter(x=>x.includes('moondream')).length>=5);
    assert.ok(transforms.filter(x=>x.trim).length>=5);
    assert.equal(calls.findLast(c=>c.method==='sendDocument').body.get('document').name,'ipx-lab-watermark-removed.png');
    assert.equal(current,'edited');
    mode='global'; ai.length=0; draws.length=0;
    await run(click('ai:remove-watermark'));
    const fallback=calls.findLast(c=>c.method==='sendDocument').body;
    assert.match(fallback.get('caption'),/мелкие детали могут отличаться/);
    assert.equal(draws.length,0);
    mode='none'; const previouslySent=calls.filter(c=>c.method==='sendDocument').length;
    await run(click('ai:remove-watermark'));
    assert.equal(calls.filter(c=>c.method==='sendDocument').length,previouslySent);
    assert.match(calls.findLast(c=>c.method==='sendMessage').body.text,/Не удалось уверенно найти/);
    assert.equal(current,'edited');
    mode='error';
    await run(click('ai:remove-watermark'));
    assert.match(calls.findLast(c=>c.method==='sendMessage').body.text,/Не удалось обработать/);
    assert.equal(current,'edited');
    assert.equal(calls.filter(c=>c.method==='sendDocument').length,previouslySent);
    const aiCount=ai.length;
    await run({callback_query:{id:'free',data:'ai:remove-watermark',from:{id:43,language_code:'en'},message:{message_id:8,chat:{id:43}}}});
    assert.match(calls.findLast(c=>c.method==='sendMessage').body.text,/Ultra only/);
    assert.equal(ai.length,aiCount);
    current=null;
    await run(click('ai:remove-watermark'));
    assert.match(calls.findLast(c=>c.method==='sendMessage').body.text,/Сначала отправьте фото/);
  } finally {globalThis.fetch=fetchBefore;}
});

test('vision parser accepts explicit thousandths, native yxyx and Moondream answer',()=>{
  let r=parseVision({choices:[{message:{content:'```json\n{"present":true,"repeated":true,"coordinate_scale":1000,"objects":[{"x_min":0,"y_min":100,"x_max":200,"y_max":260}]}\n```'}}]});
  assert.equal(r.present,true);assert.equal(r.repeated,true);
  assert.deepEqual(r.boxes,[{x1:0,y1:.1,x2:.2,y2:.26}]);
  r=parseVision({answer:'{"coordinate_scale":1000,"objects":[{"box_2d":[100,40,300,220]}]}'});
  assert.deepEqual(r.boxes,[{x1:.04,y1:.1,x2:.22,y2:.3}]);
  r=parseVision({response:{present:true,repeated:true,objects:[]}});
  assert.equal(r.present,true);assert.equal(r.boxes.length,0);
  assert.equal(parseVision({response:'{"objects":[{"x_min":0,"y_min":0,"x_max":5000,"y_max":1}]}'}).boxes.length,0);
});
test('overlapping tiles recover a distributed grid without multiplying duplicate regions',()=>{
  const width=800,height=533,tiles=tileRegions(width,height);
  assert.equal(tiles.length,4);
  const grid=[];
  for(let y=0;y<4;y++)for(let x=0;x<5;x++){
    const x1=x*.2,y1=y*.25;grid.push({x1,y1,x2:x1+.15,y2:y1+.10});
  }
  const recovered=tiles.flatMap(tile=>{
    const left=tile.x/width,top=tile.y/height,right=(tile.x+tile.width)/width,bottom=(tile.y+tile.height)/height;
    // Simulate each overlapping crop reporting the marks it contains.
    const local=grid.filter(b=>b.x1>=left&&b.x2<=right&&b.y1>=top&&b.y2<=bottom).map(b=>({x1:(b.x1*width-tile.x)/tile.width,y1:(b.y1*height-tile.y)/tile.height,x2:(b.x2*width-tile.x)/tile.width,y2:(b.y2*height-tile.y)/tile.height}));
    return mapTileBoxes(local,tile,width,height);
  });
  const result=mergeBoxes(recovered);
  assert.equal(result.length,20);
  assert.ok(result.some(b=>b.x1===0&&b.y1===0));
  assert.ok(planRepair(result,width,height));
});
