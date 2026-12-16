import { test } from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import worker, { Bridge } from '../src/worker.js';
import { interactionLimit, rememberOriginals } from '../src/interactions.js';
import { D1 } from './helpers/d1.js';
import { sharedFixture } from './helpers/shared-fixture.js';

const pair = generateKeyPairSync('ed25519');
const key = Buffer.from(pair.publicKey.export({format:'jwk'}).x,'base64url').toString('hex');
const url = 'https://bridge.example/interactions';
function signed(body) {
  const stamp = String(Math.floor(Date.now()/1000));
  const signature = sign(null,Buffer.concat([Buffer.from(stamp),Buffer.from(body)]),pair.privateKey);
  return {'x-signature-ed25519':signature.toString('hex'),'x-signature-timestamp':stamp};
}
const dispatch = (body,headers) => worker.fetch(new Request(url,{method:'POST',body,headers,duplex:'half'}),
  {DISCORD_PUBLIC_KEY:key},{});

test('missing, malformed and stale signature headers fail before the first body read',async()=>{
  const headers = signed('x');
  for (const invalid of [{}, {...headers,'x-signature-ed25519':'bad'},
    {...headers,'x-signature-timestamp':'bad'}, {...headers,'x-signature-timestamp':'1'}]) {
    let reads = 0;
    const body = new ReadableStream({pull(controller){reads++;controller.close();}},{highWaterMark:0});
    assert.equal((await dispatch(body,invalid)).status,401);
    assert.equal(reads,0);
  }
});

test('oversized interactions reject early or cancel at the first excess byte regardless of declared size',async()=>{
  for (const length of [null,1,interactionLimit+1]) {
    let reads = 0, cancelled = false;
    const headers = signed('x');
    if (length) headers['content-length']=String(length);
    const body = new ReadableStream({
      pull(controller){controller.enqueue(new Uint8Array(++reads===1 ? interactionLimit : 1));},
      cancel(){cancelled=true;}
    },{highWaterMark:0});
    assert.equal((await dispatch(body,headers)).status,413);
    assert.equal(reads,length>interactionLimit ? 0 : 2);
    assert.equal(cancelled,length<=interactionLimit);
  }
});

test('verify exact bytes at the size boundary, including split UTF-8, before parsing JSON',async()=>{
  const json = Buffer.from(JSON.stringify({type:1,text:'日本語'}));
  const bytes = Buffer.concat([json,Buffer.alloc(interactionLimit-json.length,32)]);
  const split = bytes.indexOf('日')+1;
  const stream = new ReadableStream({start(c){c.enqueue(bytes.subarray(0,split));c.enqueue(bytes.subarray(split));c.close();}});
  assert.deepEqual(await (await dispatch(stream,signed(bytes))).json(),{type:1});
  assert.equal((await dispatch(json,signed(bytes))).status,401);
  assert.equal((await dispatch('{',signed('{'))).status,400);
});

test('deferred slash task captures the original before claim and patches it after 16 minutes exactly once',async()=>{
  const f=await sharedFixture(new D1(),new D1()), bot=f.atlas, id='interaction:808';
  const original=f.post('',{id:'30',bot:true},{channel_id:'200'});
  const http=bot.fetch, background=[];
  bot.ctx={waitUntil(p){background.push(p);}};
  bot.env.DISCORD_PUBLIC_KEY=key;
  let lookups=0;
  bot.fetch=async (url,opts)=>{
    if (url.endsWith('/messages/@original')) { lookups++; return Response.json(original); }
    return http(url,opts);
  };
  const body=JSON.stringify({id:'808',type:2,application_id:'30',guild_id:'100',channel_id:'200',token:'fixture',
    member:{user:{id:'10'}},data:{name:'task',options:[{name:'text',value:'hello'}]}});
  for (let i=0;i<2;i++) {
    const response=await bot.interaction(new Request(url,{method:'POST',headers:signed(body),body}));
    assert.deepEqual(await response.json(),{type:5});
  }
  assert.equal(lookups,0);
  await Promise.all(background);
  const row=await bot.get(id);
  assert.equal(row.status,'pending');
  assert.equal(row.first_claimed_at,null);
  assert.equal(row.progress_due_at,null);
  assert.equal(JSON.parse(row.payload).interaction_response_id,original.id);
  await bot.sql('UPDATE requests SET created_at=? WHERE id=?',Date.now()-16*60000,id).run();
  const restarted=new Bridge(bot.env,bot.fetch);
  const claim=await restarted.tool('read_request',{id,claim:true});
  const args={id,claim_token:claim.claim_token,text:'answer',delivery_id:'delayed-test',complete:true};
  assert.equal((await restarted.tool('send_message',args)).message_id,original.id);
  assert.ok((await restarted.tool('send_message',args)).already_sent);
  assert.equal(lookups,1);
  assert.equal(original.content,'answer');
  assert.deepEqual(f.calls.filter(c=>c.method!=='GET').map(c=>c.method),['PATCH']);
});

test('poll recovers a missed lookup and never records a wrong channel, late cancellation or expired target',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=await sharedFixture(new D1(),new D1()), bot=f.nova, http=bot.fetch;
  const cache=async id=>JSON.parse((await bot.get('interaction:'+id)).payload).interaction_response_id;
  for (const id of ['801','802','803','804']) {
    await bot.save('interaction:'+id,'interaction','200',null,'10',{message:{content:'question'},application_id:'20',interaction_token:id});
  }
  await bot.sql("UPDATE requests SET created_at=?-CASE WHEN id='interaction:804' THEN 960000 ELSE 60000 END",Date.now()).run();
  let expired=0, unavailable=true;
  bot.fetch=async(url,options)=>{
    if (!url.endsWith('/messages/@original')) return http(url,options);
    const token=url.split('/').at(-3);
    if (token==='804') expired++;
    if (token==='803') await bot.sql("UPDATE requests SET cancelled_at=1 WHERE id='interaction:803'").run();
    if (unavailable) return new Response(null,{status:404});
    return Response.json({id:'987',channel_id:token==='802'?'299':'200'});
  };
  await rememberOriginals(bot);
  assert.equal(await cache('801'),undefined);
  unavailable=false;
  t.mock.timers.tick(60000);
  await bot.poll(); await f.drain();
  assert.equal(await cache('801'),'987');
  for (const id of ['802','803','804']) assert.equal(await cache(id),undefined);
  assert.equal(expired,0);
});

test('eight persistent 404s cannot starve a ninth deferred reply after restart', async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=await sharedFixture(new D1(),new D1()), bot=f.nova, seen=[];
  for (let n=1;n<=9;n++) {
    await bot.save('interaction:'+n,'interaction','200',null,'10',
      {message:{content:'question'},application_id:'20',interaction_token:String(n)});
  }
  const lookup=async url=>{
    const token=url.split('/').at(-3);
    seen.push(token);
    return token==='9' ? Response.json({id:'555',channel_id:'200'}) : new Response(null,{status:404});
  };
  t.mock.timers.tick(60000);
  await rememberOriginals(new Bridge(bot.env,lookup));
  assert.deepEqual(seen,['1','2','3','4','5','6','7','8']);
  t.mock.timers.tick(60000);
  await rememberOriginals(new Bridge(bot.env,lookup));
  assert.equal(seen[8],'9');
  assert.equal(JSON.parse((await bot.get('interaction:9')).payload).interaction_response_id,'555');
  assert.equal(seen.length,16);
});

test('a 429 pauses the whole original lookup queue across restarts until retry-after',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.now()});
  const f=await sharedFixture(new D1(),new D1()), bot=f.nova, seen=[];
  for (const token of ['1','2']) await bot.save('interaction:'+token,'interaction','200',null,'10',
    {message:{content:'question'},application_id:'20',interaction_token:token});
  const lookup=async url=>{
    const token=url.split('/').at(-3);
    seen.push(token);
    return seen.length===1 ? new Response(null,{status:429,headers:{'retry-after':'90'}}) :
      Response.json({id:'99'+token,channel_id:'200'});
  };
  t.mock.timers.tick(60000);
  await rememberOriginals(new Bridge(bot.env,lookup));
  t.mock.timers.tick(89999);
  await rememberOriginals(new Bridge(bot.env,lookup));
  assert.deepEqual(seen,['1']);
  t.mock.timers.tick(1);
  await rememberOriginals(new Bridge(bot.env,lookup));
  assert.deepEqual(seen,['1','2','1']);
});
