import assert from 'node:assert/strict';
import test from 'node:test';
import { sharedFixture } from './helpers/shared-fixture.js';
import { D1 } from './helpers/d1.js';
import { ingestConversation } from '../src/conversation.js';

const talk = (bot,turn,text,delivery_id) => bot.tool('collaborate',{
  action:'talk',id:turn.id,claim_token:turn.claim_token,reply_style:'plain',text,delivery_id
});

test('confirmed plain replies keep their topic and Bot addressee through forwarding and polling',async()=>{
  const f=await sharedFixture(new D1(),new D1(),{sora:new D1()});
  f.bindings.SOCIAL_PUBLIC_GUILD_ID='100';
  const nova=f.make('nova'),atlas=f.make('atlas'),sora=f.make('sora');
  const root=f.post('<@20> 桜は？',{id:'10'},{channel_id:'200',mentions:[{id:'20'}]});
  await Promise.all([nova.poll(),atlas.poll(),sora.poll()]);
  const ask=await f.claim(nova,'message:'+root.id);
  const first=await talk(nova,ask,'一本だけ咲いたよ','forward-plain');
  await f.drain();
  assert.equal(f.posts.find(post=>post.id===first.message_id).message_reference,undefined);
  const follow=await f.claim(atlas,'message:'+first.message_id);
  assert.equal(follow.read.conversation.group_id,root.id);
  assert.equal(follow.read.message.message_reference,undefined);

  atlas.forwardPeer=()=>{};
  const second=await talk(atlas,follow,'見てみたい','polled-plain');
  // A peer that first received the direct Bot reply can lack the human root
  // in its history. The other receivers had already observed that root.
  await atlas.sql('DELETE FROM conversation_messages WHERE message_id=?',root.id).run();
  await Promise.all([nova.poll(),sora.poll()]);
  assert.equal(f.posts.find(post=>post.id===second.message_id).message_reference,undefined);
  const answer=await f.claim(nova,'message:'+second.message_id);
  assert.equal(answer.read.conversation.route,'reply');
  assert.equal(answer.read.conversation.group_id,root.id);
  assert.equal(answer.read.message.message_reference,undefined);
  assert.equal(await sora.sql('SELECT id FROM requests WHERE id=?','message:'+second.message_id).first(),null);
  const observation=await sora.sql('SELECT s.group_id,m.reply_to FROM conversation_messages m JOIN conversation_state s ON s.scope_key=m.scope_key WHERE m.message_id=?',second.message_id).first();
  assert.equal(observation.group_id,root.id);
  assert.equal(observation.reply_to,null);
});

test('a native reply to a confirmed plain post recovers its topic when the receiver has not seen the parent',async()=>{
  const f=await sharedFixture(new D1(),new D1(),{sora:new D1()});
  const nova=f.make('nova'),sora=f.make('sora');
  const root=f.post('<@20> 相談です',{id:'10'},{mentions:[{id:'20'}]});
  await nova.poll();
  nova.forwardPeer=()=>{};
  const sent=await talk(nova,await f.claim(nova,'message:'+root.id),'どうしたの？','plain-before-peer');
  assert.equal(await sora.sql('SELECT message_id FROM conversation_messages WHERE message_id=?',sent.message_id).first(),null);
  const next=f.post('<@40> そちらは？',{id:'10'},{mentions:[{id:'40'}],message_reference:{channel_id:'201',message_id:sent.message_id}});
  assert.equal(await ingestConversation(sora,'201',next),true);
  const {read}=await f.claim(sora,'message:'+next.id);
  assert.equal(read.conversation.group_id,root.id);
  assert.equal(read.message.message_reference.message_id,sent.message_id);
});

test('peers with different allowed users keep an inaccessible parent and topic out of their routing state',async()=>{
  const f=await sharedFixture(new D1(),new D1(),{sora:new D1()});
  f.bindings.SOCIAL_PUBLIC_GUILD_ID='100';
  for (const name of ['nova','atlas']) f.bindings.AGENTS[name].DISCORD_USER_IDS='11';
  const nova=f.make('nova'),atlas=f.make('atlas'),sora=f.make('sora');
  const root=f.post('<@20> 別の質問です',{id:'11'},{channel_id:'200',mentions:[{id:'20'}]});
  await Promise.all([nova.poll(),atlas.poll(),sora.poll()]);
  const first=await talk(nova,await f.claim(nova,'message:'+root.id),'一つあります','different-users-1');
  await f.drain();
  const accepted=await f.claim(atlas,'message:'+first.message_id);
  assert.equal(accepted.read.conversation.group_id,root.id);
  assert.equal((await f.claim(sora,'message:'+first.message_id)).read.conversation.group_id,first.message_id);
  const second=await talk(atlas,accepted,'教えてください','different-users-2');
  await f.drain();
  const observed=await sora.sql('SELECT s.group_id FROM conversation_messages m JOIN conversation_state s ON s.scope_key=m.scope_key WHERE m.message_id=?',second.message_id).first();
  assert.equal(observed.group_id,first.message_id);
});

test('#bridge advances past a pending plain post and resolves the confirmed ID before finishSpeech',async()=>{
  const f=await sharedFixture(new D1(),new D1());
  const nova=f.make('nova'),atlas=f.make('atlas');
  const root=f.post('<@20> 話そう',{id:'10'},{mentions:[{id:'20'}]});
  await Promise.all([nova.poll(),atlas.poll()]);
  const turn=await f.claim(nova,'message:'+root.id);
  nova.forwardPeer=()=>{};
  const send=nova.fetch, batch=nova.db.batch.bind(nova.db);
  const text='これは同じ本文です';
  let unrelated, physical, confirmedEarly=false;
  nova.fetch=async(url,options)=>{
    if(options?.method!=='POST' || !new URL(url).pathname.endsWith('/channels/201/messages')) return send(url,options);
    unrelated=f.post(text,{id:'20',bot:true});
    const response=await send(url,options);
    physical=await response.clone().json();
    await atlas.poll();
    assert.equal((await atlas.sql("SELECT message_id FROM cursors WHERE channel_id='201'").first()).message_id,physical.id);
    assert.ok(await atlas.sql('SELECT 1 FROM pending_conversation_receipts WHERE message_id=?',physical.id).first());
    assert.equal(await atlas.sql('SELECT id FROM requests WHERE id=?','message:'+physical.id).first(),null);
    return response;
  };
  nova.db.batch=async statements=>{
    const result=await batch(statements);
    if (physical && !confirmedEarly && await nova.sql(`SELECT 1 FROM message_sends d JOIN conversation_sends c ON c.delivery_key=d.id
      WHERE d.state='sent' AND d.message_id=? AND c.message_id IS NULL`,physical.id).first()) {
      confirmedEarly=true;
      await atlas.poll();
      const stored=await atlas.sql('SELECT s.group_id FROM conversation_messages m JOIN conversation_state s ON s.scope_key=m.scope_key WHERE m.message_id=?',physical.id).first();
      assert.equal(stored.group_id,root.id);
    }
    return result;
  };
  await talk(nova,turn,text,'cursor-confirm');
  assert.ok(confirmedEarly);
  const raw=await atlas.sql('SELECT reply_to FROM conversation_messages WHERE message_id=?',unrelated.id).first();
  assert.equal(raw.reply_to,null);
  assert.equal((await f.claim(atlas,'message:'+physical.id)).read.conversation.group_id,root.id);
});

test('a lost plain reply without a peer-visible nonce waits for its receipt while another topic proceeds',async()=>{
  const f=await sharedFixture(new D1(),new D1());
  const nova=f.make('nova'),atlas=f.make('atlas');
  const root=f.post('<@30> 何色？',{id:'10'},{mentions:[{id:'30'}]});
  await Promise.all([nova.poll(),atlas.poll()]);
  const start=await talk(atlas,await f.claim(atlas,'message:'+root.id),'桜色だよ','lost-peer-start');
  await f.drain();
  const question=await f.claim(nova,'message:'+start.message_id);
  const text='こちらも同じ色です', send=nova.fetch;
  let earlier, published;
  nova.fetch=async(url,options)=>{
    if(options?.method==='POST' && new URL(url).pathname.endsWith('/channels/201/messages')) {
      earlier=f.post(text,{id:'20',bot:true},{timestamp:new Date(Date.now()-60000).toISOString()});
      const response=await send(url,options);
      published=await response.json();
      throw Error('Lost speech POST response');
    }
    return send(url,options);
  };
  await assert.rejects(talk(nova,question,text,'lost-plain-answer'),/Lost speech POST response/);
  nova.fetch=send;
  const rows=await nova.tool('list_sends'), ledger=rows.find(row=>row.original_delivery_id==='lost-plain-answer');
  assert.equal(ledger.state,'sending');
  assert.equal((await nova.sql('SELECT count(*) AS n FROM conversation_state WHERE send_owner IS NOT NULL').first()).n,0);
  const read=atlas.fetch;
  atlas.fetch=async(url,options)=>{
    const response=await read(url,options);
    if ((!options?.method || options.method==='GET') && new URL(url).pathname.endsWith('/channels/201/messages')) {
      const messages=await response.json();
      for (const message of messages) delete message.nonce;
      return Response.json(messages);
    }
    return response;
  };
  const next=f.post('<@30> 別件の話です',{id:'10'},{mentions:[{id:'30'}]});
  await atlas.poll();
  assert.equal((await atlas.sql("SELECT message_id FROM cursors WHERE channel_id='201'").first()).message_id,next.id);
  assert.deepEqual((await atlas.sql('SELECT message_id FROM pending_conversation_receipts').all()).results.map(r=>r.message_id),[published.id]);
  assert.equal(await atlas.sql('SELECT id FROM requests WHERE id=?','message:'+published.id).first(),null);
  const fresh=await f.claim(atlas,'message:'+next.id);
  assert.equal((await talk(atlas,fresh,'聞いているよ','other-topic-answer')).sent,true);
  await f.drain();

  // The sender can verify its own nonce during recovery even when the peer's poll omitted it.
  await nova.sql('UPDATE message_sends SET created_at=? WHERE id=?',Date.now()-181000,ledger.delivery_id).run();
  await nova.tool('recover_send',{delivery_id:ledger.delivery_id,resolution:'sent',message_id:published.id});
  await atlas.poll();
  const recovered=await f.claim(atlas,'message:'+published.id);
  assert.equal(recovered.read.conversation.route,'reply');
  assert.equal(recovered.read.conversation.group_id,root.id);
  assert.equal(recovered.read.message.message_reference,undefined);
  assert.equal(f.posts.filter(post=>post.id===published.id).length,1);
});
