import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { authenticateWebhook, deriveWebhookSecret } from '../src/webhook-auth.js';

const origin='https://test.workers.dev';
const request=(header, url=origin)=>new Request(url,{method:'POST',headers:header?{'X-Telegram-Bot-Api-Secret-Token':header}:{},body:'{}'});
function database() {
  const sql = new DatabaseSync(':memory:');
  return {sql, DB:{prepare(query){let params=[];return {bind(...args){params=args;return this;},async first(){return sql.prepare(query).get(...params)??null;},async run(){return {meta:{changes:Number(sql.prepare(query).run(...params).changes)}};}};}}};
}

test('bootstrap binds only original webhook, authenticates updates, and never repeats registration',async()=>{
  const {sql, DB}=database(),calls=[];
  const env={TELEGRAM_BOT_TOKEN:'test-token',TELEGRAM_WEBHOOK_AUTO_ORIGIN:origin,DB};
  const old=globalThis.fetch;
  globalThis.fetch=async (url, init)=>{
    const method=url.split('/').at(-1); calls.push({method,body:JSON.parse(init.body)});
    return Response.json({ok:true,result:method==='getWebhookInfo'?{url:origin+'/hook',allowed_updates:['message','callback_query'],max_connections:20,has_custom_certificate:false}:true});
  };
  try {
    const secret=await deriveWebhookSecret(env.TELEGRAM_BOT_TOKEN,origin);
    assert.match(secret,/^[a-f0-9]{64}$/);
    assert.notEqual(secret,await deriveWebhookSecret(env.TELEGRAM_BOT_TOKEN,'https://different.test'));
    assert.equal((await authenticateWebhook(request('wrong','https://different.test'),env)).response.status,401);
    assert.equal((await authenticateWebhook(request('wrong'),env)).response.status,503);
    assert.deepEqual(calls.map(x=>x.method),['getWebhookInfo','setWebhook']);
    assert.deepEqual(calls[1].body,{url:origin+'/hook',secret_token:secret,drop_pending_updates:false,max_connections:20,allowed_updates:['message','callback_query','pre_checkout_query']});
    const row=sql.prepare('SELECT * FROM webhook_auth_state').get();assert.equal(row.status,'ready');assert.notEqual(row.fingerprint,secret);
    assert.equal((await authenticateWebhook(request(),env)).response.status,401);
    assert.equal((await authenticateWebhook(request(secret),env)).env.TELEGRAM_WEBHOOK_SECRET,secret);
    assert.equal(calls.length,2);
    assert.equal((await authenticateWebhook(request('manual'),{...env,TELEGRAM_WEBHOOK_SECRET:'manual'})).env.TELEGRAM_WEBHOOK_SECRET,'manual');
  } finally {globalThis.fetch=old;}
});

test('wrong webhook origin or custom certificate is never overwritten; retry is rate-limited',async()=>{
  for(const info of [{url:'https://other.test/hook'},{url:origin,has_custom_certificate:true}]){
    const {sql,DB}=database(),calls=[];
    const env={TELEGRAM_BOT_TOKEN:'test-token',TELEGRAM_WEBHOOK_AUTO_ORIGIN:origin,DB};
    const old=globalThis.fetch;
    globalThis.fetch=async url=>{calls.push(url.split('/').at(-1));return Response.json({ok:true,result:info});};
    try {
      assert.equal((await authenticateWebhook(request(),env)).response.status,503);
      assert.equal((await authenticateWebhook(request(),env)).response.status,503);
      assert.deepEqual(calls,['getWebhookInfo']);
      assert.equal(sql.prepare('SELECT status FROM webhook_auth_state').get().status,'retry');
    } finally {globalThis.fetch=old;}
  }
});
