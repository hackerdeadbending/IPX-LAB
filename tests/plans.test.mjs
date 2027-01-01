import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { PLANS, effectivePlan, paymentPlan } from '../src/plans.js';
import { registerUser, getEntitlement, consumeOperation, consumeAiOperation, grantPlan, activatePayment } from '../src/db.js';
import { upscaleTarget, retryTarget, outputEncoding, usesHybrid, aiWorkingSize } from '../src/upscale.js';
import worker from '../src/fixed-entry.js';

// Real SQLite queries, with a thin D1 adapter that commits batches atomically.
function database() {
  const sql = new DatabaseSync(':memory:');
  const adapter = {prepare(query){let params=[];return {bind(...args){params=args;return this;},async first(){return sql.prepare(query).get(...params)??null;},async all(){return {results:sql.prepare(query).all(...params)};},execute(){const result=sql.prepare(query).run(...params);return {meta:{changes:Number(result.changes)}};},async run(){return this.execute();}};},async batch(statements){sql.exec('BEGIN');try{const result=statements.map(x=>x.execute());sql.exec('COMMIT');return result;}catch(e){sql.exec('ROLLBACK');throw e;}}};
  return {sql,adapter};
}
const payment=(plan,id,charge='charge-1')=>({currency:'XTR',total_amount:PLANS[plan].stars,invoice_payload:`ipx-${plan}-30d-${id}-1798617600000-abcd1234`,telegram_payment_charge_id:charge});

test('free quotas, daily reset, legacy premium as Plus, Ultra quota and permanent admin',async()=>{
  const {sql,adapter}=database(); const env={DB:adapter,ADMIN_TELEGRAM_ID:'99999'};
  await registerUser(env,10101);
  assert.equal((await getEntitlement(env,10101)).plan,'free');
  const results=await Promise.all(Array.from({length:9},()=>consumeOperation(env,10101,'metadata')));
  assert.equal(results.filter(x=>x.allowed).length,5);
  assert.equal((await consumeAiOperation(env,10101,'remove-bg')).allowed,true);
  assert.equal((await consumeAiOperation(env,10101,'remove-bg')).allowed,false);
  assert.equal((await consumeAiOperation(env,10101,'remove-watermark')).reason,'tier');
  assert.equal((await consumeAiOperation(env,10101,'upscale:2')).reason,'tier');
  sql.exec("UPDATE usage SET created_at='2001-01-01 00:00:00'; UPDATE ai_usage SET created_at='2001-01-01 00:00:00';");
  assert.equal((await consumeOperation(env,10101,'metadata')).allowed,true);
  assert.equal((await consumeAiOperation(env,10101,'remove-bg')).allowed,true);
  sql.prepare("UPDATE users SET plan='premium', premium_until=NULL WHERE telegram_id=?").run('10101');
  assert.equal((await getEntitlement(env,10101)).plan,'plus');
  assert.equal((await consumeAiOperation(env,10101,'upscale:4')).reason,'tier');
  assert.equal((await consumeAiOperation(env,10101,'remove-watermark')).reason,'tier');
  await grantPlan(env,10101,'ultra',30);
  assert.equal((await getEntitlement(env,10101)).plan,'ultra');
  const ultra=await Promise.all(Array.from({length:14},(_,i)=>consumeAiOperation(env,10101,i%2?'upscale:4':'remove-watermark')));
  assert.equal(ultra.filter(x=>x.allowed).length,10);
  assert.equal((await consumeAiOperation(env,10101,'remove-bg')).allowed,true);
  sql.prepare("UPDATE users SET premium_until='2001-01-01T00:00:00.000Z' WHERE telegram_id=?").run('10101');
  assert.equal((await getEntitlement(env,10101)).plan,'free');
  assert.equal((await grantPlan(env,99999,'free',null)).plan,'ultra');
  assert.equal((await getEntitlement(env,99999)).admin,true);
  assert.equal((await consumeAiOperation(env,99999,'upscale:4')).limit,Infinity);
  assert.equal((await grantPlan(env,20202,'plus',null)).until,null);
  assert.equal((await getEntitlement(env,20202)).plan,'plus');
  assert.equal((await grantPlan(env,20202,'free',null)).plan,'free');
  assert.equal((await getEntitlement(env,20202)).plan,'free');
});

test('payment amount, payer, plan validation, legacy invoices and atomic idempotent renewals',async()=>{
  const {sql,adapter}=database(); const env={DB:adapter,ADMIN_TELEGRAM_ID:'99999'};
  const first=payment('plus',30303);
  assert.equal(paymentPlan(first,30303),'plus');
  assert.equal(paymentPlan({...first,total_amount:500},30303),null);
  assert.equal(paymentPlan(first,30304),null);
  assert.equal(paymentPlan({...first,currency:'EUR'},30303),null);
  assert.equal(paymentPlan({...first,invoice_payload:'ipx-premium-30d-30303-1798617600000'},30303),'plus');
  assert.equal(effectivePlan({plan:'premium',premium_until:'2001-01-01T00:00:00Z'}),'free');
  const initial=await activatePayment(env,30303,'plus',first);
  assert.equal(initial.plan,'plus'); assert.equal(initial.duplicate,false);
  const repeat=await activatePayment(env,30303,'plus',first);
  assert.equal(repeat.duplicate,true); assert.equal(repeat.until,initial.until);
  const upgrade=await activatePayment(env,30303,'ultra',payment('ultra',30303,'charge-upgrade'));
  assert.equal(upgrade.plan,'ultra'); assert.ok(Date.parse(upgrade.until)-Date.parse(initial.until)>29*86400e3);
  assert.equal(sql.prepare('SELECT COUNT(*) AS count FROM plan_payments').get().count,2);
  await grantPlan(env,40404,'ultra',null);
  const eternal=await activatePayment(env,40404,'ultra',payment('ultra',40404,'charge-eternal'));
  assert.equal(eternal.until,null);
});

test('ESRGAN target calculations preserve aspect and cap large images',()=>{
  assert.deepEqual(upscaleTarget(800,600,4),{width:3200,height:2400,scale:4});
  assert.deepEqual(upscaleTarget(800,600,2),{width:1600,height:1200,scale:2});
  const cap=upscaleTarget(3000,2000,4);assert.ok(cap.width*cap.height<=24e6);assert.ok(cap.scale<4);
  assert.equal(upscaleTarget(7000,5000,2),null);assert.equal(upscaleTarget(800,600,3),null);
  const large=upscaleTarget(2800,1750,4);
  assert.ok(Math.abs(large.scale-2.21)<.01);
  const retry=retryTarget(2800,1750,large);
  assert.ok(retry.scale<large.scale && retry.width*retry.height<=12e6);
  assert.equal(outputEncoding('image/jpeg',large).format,'image/jpeg');
  assert.equal(outputEncoding('image/png',large).format,'image/webp');
  assert.equal(outputEncoding('image/png',upscaleTarget(800,600,2)).format,'image/png');
  assert.equal(outputEncoding('image/png',upscaleTarget(800,600,2),true).format,'image/webp');
  assert.equal(usesHybrid({width:2800,height:1750},large),true);
  assert.equal(usesHybrid({width:800,height:600},upscaleTarget(800,600,2)),false);
  assert.deepEqual(aiWorkingSize(2800,1750),{width:1000,height:625});
  assert.deepEqual(aiWorkingSize(1750,2800,768),{width:480,height:768});
});

test('worker protects Ultra and admin callbacks, issues correct invoices, activates plans, runs ESRGAN',async()=>{
  const {sql,adapter}=database(),calls=[],pending=[],transforms=[],draws=[],outputs=[],sizes=new Map();let seq=0,source={width:800,height:600,format:'image/png'},failNext=null;
  const bytes=(w,h,format='image/png')=>{const b=Buffer.from(`mock-${++seq}`);sizes.set(b.toString(),{width:w,height:h,format});return b;};
  const oldFetch=globalThis.fetch;
  globalThis.fetch=async (url,init)=>{
    if(String(url).includes('/file/bot'))return new Response(bytes(source.width,source.height,source.format));
    const method=String(url).split('/').at(-1),body=init.body instanceof FormData?init.body:JSON.parse(init.body);calls.push({method,body});
    return Response.json({ok:true,result:method==='getFile'?{file_path:'photo/test.png'}:method==='sendDocument'?{document:{file_id:'upscaled'}}:{}});
  };
  const read=async s=>{const data=sizes.get(Buffer.from(await new Response(s).arrayBuffer()).toString());assert.ok(data);return data;};
  const images={info:read,input(body){const original=read(body),ops=[];return {
    transform(op){transforms.push(op);ops.push(op);return this;},
    draw(overlay,op){assert.ok(overlay);draws.push(op);return this;},
    async output(opts){
      outputs.push(opts);const base=await original,resize=ops.findLast(x=>x.width&&x.height)||{};
      const isAI=ops.some(x=>x.fit?.upscale==='generate');
      if(isAI && Math.max(base.width,base.height)>2000)throw Object.assign(new Error('IMAGES_TRANSFORM_ERROR 9401'),{code:9401});
      if(failNext==='always')throw Object.assign(new Error('test persistent provider failure'),{code:9529});
      if(failNext==='provider'&&isAI){failNext=null;throw Object.assign(new Error('test provider busy'),{code:9529});}
      if(failNext==='size'&&resize.width*resize.height>8e6){failNext=null;return {response:()=>new Response('oversized',{headers:{'content-length':'21000000'}})};}
      return {response:()=>new Response(bytes(resize.width||base.width,resize.height||base.height,opts.format),{headers:{'content-type':opts.format}})};
    }
  };}};
  const env={DB:adapter,TELEGRAM_BOT_TOKEN:'test-token',ADMIN_TELEGRAM_ID:'99999',TELEGRAM_WEBHOOK_SECRET:'secret-test',IMAGES:images};
  const ctx={waitUntil(p){pending.push(p);}};
  const run=async(update,secret='secret-test',expected=200)=>{const response=await worker.fetch(new Request('https://worker.test',{method:'POST',headers:{'X-Telegram-Bot-Api-Secret-Token':secret},body:JSON.stringify(update)}),env,ctx);assert.equal(response.status,expected);await Promise.all(pending.splice(0));};
  const cb=(id,data)=>({callback_query:{id:'query-'+data,data,from:{id,language_code:'en'},message:{message_id:7,chat:{id,type:'private'}}}});
  const msg=(id,text,reply=false)=>({message:{chat:{id,type:'private'},from:{id,language_code:'en'},text,...(reply?{reply_to_message:{message_id:1,text:'reply'}}:{})}});
  const last=method=>calls.findLast(x=>x.method===method)?.body;
  try {
    await run(cb(99999,'admin:grant'),'wrong',401); assert.equal(calls.length,0);
    await run(cb(10101,'ai:upscale:4')); assert.match(last('sendMessage').text,/Ultra only/); assert.equal(transforms.length,0);
    await run(cb(10101,'ai:remove-watermark'));assert.match(last('sendMessage').text,/Ultra only/);
    delete env.TELEGRAM_WEBHOOK_SECRET;
    await run(cb(99999,'ai:upscale'));assert.match(last('sendMessage').text,/webhook/);
    const invoicesBefore=calls.filter(x=>x.method==='sendInvoice').length;
    await run(cb(10101,'plan:ultra'));assert.equal(calls.filter(x=>x.method==='sendInvoice').length,invoicesBefore);
    env.TELEGRAM_WEBHOOK_SECRET='secret-test';
    await run({message:{chat:{id:10101},from:{id:10101,language_code:'en'},photo:[{file_id:'free-original'}]}});
    for(let i=0;i<5;i++)assert.equal((await consumeOperation(env,10101,'metadata')).allowed,true);
    await run(cb(10101,'filter:cinema'));assert.match(last('sendMessage').text,/daily limit/);assert.equal(transforms.length,0);
    await run(msg(10101,'mpcustom:10'));assert.match(last('sendMessage').text,/daily limit/);assert.equal(transforms.length,0);
    await run(cb(10101,'premium')); assert.match(last('sendMessage').text,/Free — 0/);assert.match(last('sendMessage').text,/Ultra — 500/);
    await run(cb(10101,'plan:plus'));const invoice=last('sendInvoice');assert.equal(invoice.prices[0].amount,250);assert.equal(invoice.currency,'XTR');assert.equal(paymentPlan({currency:invoice.currency,total_amount:250,invoice_payload:invoice.payload},10101),'plus');
    await run({pre_checkout_query:{id:'p1',from:{id:10101},currency:'XTR',total_amount:500,invoice_payload:invoice.payload}});assert.equal(last('answerPreCheckoutQuery').ok,false);
    await run({pre_checkout_query:{id:'p2',from:{id:10101},currency:'XTR',total_amount:250,invoice_payload:invoice.payload}});assert.equal(last('answerPreCheckoutQuery').ok,true);
    await run({message:{chat:{id:10101},from:{id:10101},successful_payment:{currency:'XTR',total_amount:250,invoice_payload:invoice.payload,telegram_payment_charge_id:'real-charge'}}});assert.equal((await getEntitlement(env,10101)).plan,'plus');
    await run(cb(10101,'ai:upscale:2'));assert.match(last('sendMessage').text,/Ultra only/);
    await run(cb(10101,'plan:ultra'));assert.equal(last('sendInvoice').prices[0].amount,500);
    await run(cb(99999,'admin:grant'));await run(msg(99999,'20202',true));await run(cb(99999,'admin:plan:ultra:20202'));await run(cb(99999,'admin:days:custom:20202:ultra'));await run(msg(99999,'42',true));
    const granted=await getEntitlement(env,20202);assert.equal(granted.plan,'ultra');assert.ok(Date.parse(granted.until)>Date.now()+41*86400e3);
    await run(cb(99999,'admin:grant'));await run(msg(99999,'30303',true));await run(cb(99999,'admin:plan:plus:30303'));await run(cb(99999,'admin:days:infinite:30303:plus'));assert.equal((await getEntitlement(env,30303)).until,null);
    await run(cb(99999,'admin:revoke'));await run(msg(99999,'30303',true));assert.equal((await getEntitlement(env,30303)).plan,'free');
    await run({message:{chat:{id:20202},from:{id:20202,language_code:'en'},photo:[{file_id:'original'}]}});
    const menu=last('sendPhoto').reply_markup.inline_keyboard.flat();assert.ok(menu.some(x=>x.callback_data==='ai:upscale'));assert.ok(menu.some(x=>x.callback_data==='ai:remove-watermark'));
    await run(cb(20202,'ai:upscale'));assert.ok(last('sendMessage').reply_markup.inline_keyboard.flat().some(x=>x.callback_data==='ai:upscale:4'));
    await run(cb(20202,'ai:upscale:2'));assert.ok(transforms.some(x=>x.fit?.upscale==='generate'));assert.match(last('sendDocument').get('document').name,/1600x1200/);
    assert.equal(sql.prepare('SELECT file_id FROM source_images WHERE telegram_id=?').get('20202').file_id,'upscaled');
    assert.ok(draws.some(x=>x.composite==='atop'&&x.opacity===.45));
    assert.ok(transforms.some(x=>x.sharpen?.mode==='gaussian'&&x.sharpen.amount<1));
    assert.equal(last('sendDocument').get('document').type,'image/png');
    // Simulate the reported 2.21x large-photo request: provider rejects first
    // attempt; a real AI retry returns a smaller, compact result.
    source={width:2800,height:1750,format:'image/jpeg'};
    await run({message:{chat:{id:20202},from:{id:20202,language_code:'en'},photo:[{file_id:'large-original'}]}});
    let prior=transforms.filter(x=>x.fit?.upscale==='generate').length;
    await run(cb(20202,'ai:upscale:4'));
    assert.equal(transforms.filter(x=>x.fit?.upscale==='generate').length-prior,1);
    assert.ok(transforms.some(x=>x.width===2000&&x.height===1250&&x.fit?.upscale==='generate'));
    assert.ok(draws.some(x=>x.composite==='atop'&&x.opacity===.30));
    assert.match(last('sendDocument').get('caption'),/AI-assisted enhancement/);
    assert.match(last('sendDocument').get('caption'),/2.21×/);
    await run({message:{chat:{id:20202},from:{id:20202,language_code:'en'},photo:[{file_id:'large-retry'}]}});
    prior=transforms.filter(x=>x.fit?.upscale==='generate').length;
    failNext='provider'; await run(cb(20202,'ai:upscale:4'));
    assert.equal(transforms.filter(x=>x.fit?.upscale==='generate').length-prior,2);
    assert.equal(last('sendDocument').get('document').type,'image/jpeg');
    assert.match(last('sendDocument').get('caption'),/Scale adjusted/);
    const fileName=last('sendDocument').get('document').name;
    assert.ok(fileName.endsWith('.jpg'));
    assert.equal(outputs.at(-1).quality,93);
    // Oversized PNG/output is also recovered without an additional quota draw;
    // the original source is only replaced after successful delivery.
    await run({message:{chat:{id:20202},from:{id:20202,language_code:'en'},photo:[{file_id:'large-second'}]}});
    prior=draws.length;const aiBefore=transforms.filter(x=>x.fit?.upscale==='generate').length;
    failNext='size';await run(cb(20202,'ai:upscale:4'));
    assert.equal(draws.length-prior,2);
    assert.equal(transforms.filter(x=>x.fit?.upscale==='generate').length-aiBefore,1);
    assert.equal(last('sendDocument').get('document').type,'image/jpeg');
    assert.equal(sql.prepare('SELECT file_id FROM source_images WHERE telegram_id=?').get('20202').file_id,'upscaled');
    assert.equal((await getEntitlement(env,20202)).plan,'ultra');
    await run({message:{chat:{id:20202},from:{id:20202,language_code:'en'},photo:[{file_id:'retain-original'}]}});
    const documentsBefore=calls.filter(x=>x.method==='sendDocument').length;
    failNext='always';await run(cb(20202,'ai:upscale:4'));failNext=null;
    assert.equal(calls.filter(x=>x.method==='sendDocument').length,documentsBefore);
    assert.equal(sql.prepare('SELECT file_id FROM source_images WHERE telegram_id=?').get('20202').file_id,'retain-original');
    assert.match(last('sendMessage').text,/AI-PROVIDER-9529/);
  } finally {globalThis.fetch=oldFetch;}
});
