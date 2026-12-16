import assert from 'node:assert/strict';
import test from 'node:test';
import { sharedFixture } from './helpers/shared-fixture.js';
import { D1 } from './helpers/d1.js';
import { retryPendingSpeech } from '../src/conversation.js';
import { principal } from '../src/events.js';

const talk=(bot,turn,text,delivery_id,reply_style)=>bot.tool('talk_to_peer',{
  id:turn.id,claim_token:turn.claim_token,text,delivery_id,reply_style
});
const reply=(post)=>({channel_id:post.channel_id,message_reference:{message_id:post.id,channel_id:post.channel_id}});
async function pendingIds(bot) {
  return (await bot.sql('SELECT message_id FROM pending_conversation_receipts ORDER BY message_id').all()).results.map(row=>row.message_id);
}

test('a Discord-rejected send cannot hold an unrelated plain utterance with identical text',async()=>{
  const f=await sharedFixture(new D1(),new D1()),{nova,atlas}=f.agents;
  const root=f.post('<@20> 確認して',{id:'10'},{mentions:[{id:'20'}]});
  await Promise.all([nova.poll(),atlas.poll()]);
  const turn=await f.claim(nova,'message:'+root.id);
  const send=nova.fetch;
  nova.fetch=(url,options={})=>options.method==='POST' && new URL(url).pathname.endsWith('/channels/201/messages')
    ? new Response('unknown reply',{status:400}) : send(url,options);
  await assert.rejects(talk(nova,turn,'了解','reject-this-native','reply'),/400/);
  const other=f.post('了解',{id:'20',bot:true});
  await atlas.poll();
  const accepted=await f.claim(atlas,'message:'+other.id);
  assert.equal(accepted.read.conversation.route,'peer');
  assert.deepEqual(await pendingIds(atlas),[]);
});

test('public native replies through an unconfirmed plain parent are replayed in the original topic, including a human stop',async()=>{
  const f=await sharedFixture(new D1(),new D1());
  f.bindings.SOCIAL_PUBLIC_GUILD_ID='100';
  const nova=f.make('nova'),atlas=f.make('atlas'), owner={id:'10'};
  const root=f.post('<@20> 初めの話題',owner,{channel_id:'200',mentions:[{id:'20'}]});
  await Promise.all([nova.poll(),atlas.poll()]);
  const turn=await f.claim(nova,'message:'+root.id),send=nova.fetch;
  nova.forwardPeer=()=>{};
  let physical,first,stop;
  nova.fetch=async(url,options={})=>{
    const response=await send(url,options);
    if(options.method==='POST' && new URL(url).pathname.endsWith('/channels/200/messages')) {
      physical=await response.clone().json();
      first=f.post('もう少し詳しく',owner,reply(physical));
      stop=f.post('止めて',owner,reply(first));
      await atlas.poll();
      assert.deepEqual(await pendingIds(atlas),[physical.id,first.id,stop.id]);
      for(const m of [physical,first,stop])assert.equal(await atlas.sql('SELECT 1 FROM conversation_messages WHERE message_id=?',m.id).first(),null);
    }
    return response;
  };
  await talk(nova,turn,'前の続きです','public-parent-race','plain');
  await atlas.poll();
  assert.deepEqual(await pendingIds(atlas),[]);
  for(const m of [physical,first,stop]){
    const topic=await atlas.sql('SELECT s.group_id,s.paused_reason FROM conversation_messages m JOIN conversation_state s USING(scope_key) WHERE m.message_id=?',m.id).first();
    assert.equal(topic.group_id,root.id);
    assert.equal(topic.paused_reason,'user_stopped');
  }
});

test('replay observes current public visibility before fetching the queued message',async()=>{
  const f=await sharedFixture(new D1(),new D1());
  f.bindings.SOCIAL_PUBLIC_GUILD_ID='100';
  const nova=f.make('nova'),atlas=f.make('atlas');
  const root=f.post('<@20> 公開の話',{id:'10'},{channel_id:'200',mentions:[{id:'20'}]});
  await Promise.all([nova.poll(),atlas.poll()]);
  const turn=await f.claim(nova,'message:'+root.id),send=nova.fetch;
  nova.forwardPeer=()=>{};
  let physical;
  nova.fetch=async(url,options={})=>{
    const response=await send(url,options);
    if(options.method==='POST' && new URL(url).pathname.endsWith('/channels/200/messages')) {
      physical=await response.clone().json();
      await atlas.poll();
      assert.deepEqual(await pendingIds(atlas),[physical.id]);
    }
    return response;
  };
  await talk(nova,turn,'公開されている間の返答','public-role-lost','plain');
  f.channels.find(c=>c.id==='200').permission_overwrites=[{id:'100',type:0,allow:'0',deny:'1024'}];
  const from=f.calls.length;
  await atlas.poll();
  assert.deepEqual(await pendingIds(atlas),[]);
  assert.ok(!f.calls.slice(from).some(c=>c.agent==='atlas' && c.path==='/channels/200/messages/'+physical.id));
  assert.equal(await atlas.sql('SELECT 1 FROM conversation_messages WHERE message_id=?',physical.id).first(),null);
});

test('a temporary active-thread catalog failure preserves an older queued receipt until visibility is confirmed',async t=>{
  const f=await sharedFixture(new D1(),new D1());
  f.bindings.SOCIAL_PUBLIC_GUILD_ID='100';
  f.channels.push({id:'750',guild_id:'100',parent_id:'200',name:'topic',type:11,thread_metadata:{archived:false,locked:false}});
  const bot=f.make('atlas'), previous=f.post('初めの話題',{id:'10'},{channel_id:'750'});
  await bot.poll();
  const first=await bot.get('message:'+previous.id);
  const queued=f.post('続きの会話',{id:'10'},{channel_id:'750'});
  await bot.sql('INSERT INTO pending_conversation_receipts(principal_id,channel_id,message_id,expires_at) VALUES(?,?,?,?)',
    first.principal_id,queued.channel_id,queued.id,Date.parse(queued.timestamp)+30*60000).run();
  await bot.sql('UPDATE cursors SET message_id=? WHERE channel_id=?',queued.id,queued.channel_id).run();

  const fetcher=bot.fetch, callsBefore=f.calls.length;
  let now=Date.now()+40*60000;
  t.mock.method(Date,'now',()=>now);
  bot.fetch=(url,options)=>new URL(url).pathname.endsWith('/threads/active') ? new Response(null,{status:503}) : fetcher(url,options);
  assert.ok((await bot.poll()).errors.some(e=>e.channel_id==='active_threads' && e.status===503));
  assert.deepEqual(await pendingIds(bot),[queued.id]);
  assert.ok(!f.calls.slice(callsBefore).some(c=>c.path==='/channels/750/messages/'+queued.id));
  bot.fetch=fetcher;
  const retryAt=(await bot.sql('SELECT next_at FROM pending_conversation_receipts WHERE message_id=?',queued.id).first()).next_at;
  assert.ok(retryAt>now);
  now=retryAt;
  await bot.poll();
  assert.deepEqual(await pendingIds(bot),[]);
  assert.equal((await bot.get('message:'+queued.id)).source,'conversation');
});

test('only the pending plain fingerprint among three identical in-flight replies can defer a post',async()=>{
  const f=await sharedFixture(new D1(),new D1()),{nova,atlas}=f.agents;
  const roots=Array.from({length:3},(_,i)=>f.post('<@20> 話題'+i,{id:'10'},{mentions:[{id:'20'}]}));
  await Promise.all([nova.poll(),atlas.poll()]);
  const claims=[];
  for (const root of roots) claims.push(await f.claim(nova,'message:'+root.id));
  const send=nova.fetch,text='賛成';let attempt=0,plain;
  nova.forwardPeer=()=>{};
  nova.fetch=async(url,options={})=>{
    const response=await send(url,options);
    if(options.method==='POST' && new URL(url).pathname.endsWith('/channels/201/messages')){
      if(++attempt<=2){
        if(attempt===1){
          const other=f.post(text,{id:'20',bot:true});
          await atlas.poll();
          assert.deepEqual(await pendingIds(atlas),[]);
          assert.ok(await atlas.sql('SELECT 1 FROM conversation_messages WHERE message_id=?',other.id).first());
        }
        throw Error('Native POST response lost');
      }
      plain=await response.clone().json();
      await atlas.poll();
      assert.deepEqual(await pendingIds(atlas),[plain.id]);
      assert.equal((await atlas.sql('SELECT group_id FROM pending_conversation_receipts WHERE message_id=?',plain.id).first()).group_id,roots[2].id);
    }
    return response;
  };
  for(let i=0;i<2;i++)await assert.rejects(talk(nova,claims[i],text,'pending-native-'+i,'reply'),/response lost/);
  await talk(nova,claims[2],text,'pending-plain-third','plain');
  await atlas.poll();
  assert.deepEqual(await pendingIds(atlas),[]);
  assert.equal((await f.claim(atlas,'message:'+plain.id)).read.conversation.group_id,roots[2].id);
});

test('receipts past the current retention or channel forget cutoff are removed without a Discord read',async()=>{
  const f=await sharedFixture(new D1(),new D1()), bot=f.atlas, now=Date.now();
  bot.env.SOCIAL_RETENTION_HOURS='1';
  bot.env.SOCIAL_CHANNELS={'200':{guild_id:'100',forget_before:new Date(now-60000).toISOString()}};
  const owner=await principal(bot.env);
  for (const [channel,id,minutesOld] of [['201','801',61],['200','802',2]]) {
    // A persisted legacy row records a timestamp 30 minutes after the Discord post.
    await bot.sql('INSERT INTO pending_conversation_receipts(principal_id,channel_id,message_id,expires_at) VALUES(?,?,?,?)',
      owner,channel,id,now-minutesOld*60000+30*60000).run();
  }
  const before=f.calls.length;
  assert.deepEqual(await retryPendingSpeech(bot),{inserted:0,waiting:false});
  assert.deepEqual(await pendingIds(bot),[]);
  assert.equal(f.calls.length,before);
});

test('a same-topic claim observes a parked receipt even when the receiver first sees the send after 30 minutes',async t=>{
  const f=await sharedFixture(new D1(),new D1()),{nova,atlas}=f.agents;
  const root=f.post('<@20> <@30> どちらがいい？',{id:'10'},{mentions:[{id:'20'},{id:'30'}]});
  await Promise.all([nova.poll(),atlas.poll()]);
  const a=await f.claim(nova,'message:'+root.id);
  const send=nova.fetch;let posted;
  nova.fetch=async(url,options={})=>{
    const response=await send(url,options);
    if(options.method==='POST' && new URL(url).pathname.endsWith('/channels/201/messages')) {
      posted=await response.json();
      throw Error('Lost plain response');
    }
    return response;
  };
  await assert.rejects(talk(nova,a,'青','uncertain-topic-answer','plain'),/Lost plain/);
  const resumedAt=Date.now()+40*60000;
  t.mock.method(Date,'now',()=>resumedAt);
  await atlas.poll();
  assert.equal((await atlas.sql("SELECT message_id FROM cursors WHERE channel_id='201'").first()).message_id,posted.id);
  const b=await f.claim(atlas,'message:'+root.id);
  await assert.rejects(talk(atlas,b,'私は赤','second-topic-answer','reply'),/Waiting for the Discord speech receipt/);
  assert.ok(!f.posts.some(m=>m.content==='私は赤'));
  const [ledger]=await nova.tool('list_sends');
  await nova.tool('recover_send',{delivery_id:ledger.delivery_id,resolution:'sent',message_id:posted.id});
  assert.ok((await talk(atlas,b,'私は赤','second-topic-answer','reply')).sent);
  assert.deepEqual(await pendingIds(atlas),[]);
});
