import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sharedFixture } from './helpers/shared-fixture.js';
import { D1 } from './helpers/d1.js';
import { deliverConfirmedSpeech } from '../src/speech-delivery.js';
import { recordedSpeech } from '../src/social-routing.js';

test('an exact retry restores local intake after the finishing transaction committed',async()=>{
  const f=await sharedFixture(new D1(),new D1()), sender=f.make('nova');
  const human=f.post('<@20> 続きは？',{id:'10'},{mentions:[{id:'20'}]});
  await sender.poll();
  const turn=await f.claim(sender,'message:'+human.id);
  const args={action:'talk',id:turn.id,claim_token:turn.claim_token,reply_style:'plain',text:'ここから話そう',delivery_id:'retry-after-finish'};
  const batch=sender.db.batch.bind(sender.db);
  const receipt=sender.db.db.prepare('SELECT message_id FROM conversation_sends WHERE request_id=?');
  sender.db.batch=async statements=>{
    const result=await batch(statements);
    if (receipt.get(turn.id)?.message_id) throw Error('Interrupted after commit');
    return result;
  };
  await assert.rejects(sender.tool('collaborate',args),/Interrupted after commit/);
  sender.db.batch=batch;
  const {message_id}=receipt.get(turn.id);
  const local=()=>sender.sql('SELECT processed FROM conversation_messages WHERE message_id=?',message_id).first();
  assert.equal(await local(),null);
  const retry=await sender.tool('collaborate',args);
  assert.ok(retry.already_sent);
  assert.equal(retry.message_id,message_id);
  assert.equal((await local()).processed,1);

  let batches=0;
  sender.db.batch=statements=>{batches++;return batch(statements);};
  assert.equal((await sender.tool('collaborate',args)).message_id,message_id);
  assert.equal(batches,0);
  assert.equal(f.posts.filter(p=>p.author.bot).length,1);
  assert.equal((await sender.sql('SELECT COUNT(*) AS n FROM speech_deliveries WHERE message_id=?',message_id).first()).n,1);
});

test('a receiver that polled before sender confirmation recovers the skipped reply after a prolonged outage',async t=>{
  const f=await sharedFixture(new D1(),new D1());
  f.bindings.SOCIAL_PUBLIC_GUILD_ID='100';
  const sender=f.make('nova'), receiver=f.make('atlas');
  const human=f.post('<@20> 春の花は？',{id:'10'},{channel_id:'200',mentions:[{id:'20'}]});
  await Promise.all([sender.poll(),receiver.poll()]);
  const ask=await f.claim(sender,'message:'+human.id),send=sender.fetch;
  sender.fetch=async(url,options)=>{
    const response=await send(url,options);
    if(options?.method==='POST' && new URL(url).pathname.endsWith('/channels/200/messages')) {
      // Discord already exposes the post but its message ID is not in the sender ledger yet.
      await receiver.poll();
    }
    return response;
  };
  sender.ctx={...sender.ctx,async forwardPeer(){throw Error('receiver temporarily unavailable');}};
  const reply=await sender.tool('collaborate',{action:'talk',id:ask.id,claim_token:ask.claim_token,text:'桜が咲きました',delivery_id:'recover-race'});
  await f.drain();
  const id=reply.message_id;
  assert.equal((await receiver.sql("SELECT message_id FROM cursors WHERE channel_id='200'").first()).message_id,id);
  assert.equal(await receiver.sql('SELECT id FROM requests WHERE id=?','message:'+id).first(),null);
  const pending=await sender.sql('SELECT recipient,attempts FROM speech_deliveries WHERE message_id=?',id).first();
  assert.equal(pending.recipient,'atlas');assert.equal(pending.attempts,1);
  const recoveryAt=Date.now()+40*60000;
  t.mock.method(Date,'now',()=>recoveryAt);
  assert.ok((await sender.sql('SELECT expires_at FROM speech_deliveries WHERE message_id=?',id).first()).expires_at<recoveryAt);
  await f.make('nova').poll();await f.drain();
  await f.make('nova').poll();await f.drain();
  assert.equal((await receiver.sql('SELECT COUNT(*) AS n FROM requests WHERE id=?','message:'+id).first()).n,1);
  assert.equal((await sender.sql('SELECT COUNT(*) AS n FROM speech_deliveries').first()).n,0);
  assert.equal(f.posts.filter(msg=>msg.author.bot).length,1);
});

test('only failed recipients are retried, only confirmed speech forwards, and delivery never reposts Discord messages',async()=>{
  const f=await sharedFixture(new D1(),new D1(),{sora:new D1()});
  const sender=f.make('nova'),calls=[];
  sender.ctx={...sender.ctx,async forwardPeer(ch,msg,speech,recipient){
    calls.push(recipient);if(recipient==='sora')throw Error('temporarily unavailable');
  }};
  const sent=await sender.tool('collaborate',{action:'talk',text:'こんにちは',delivery_id:'recipient-retry'});
  await f.drain();assert.deepEqual(calls.sort(),['atlas','sora']);
  const remaining=await sender.sql('SELECT recipient FROM speech_deliveries').all();
  assert.deepEqual(remaining.results.map(r=>r.recipient),['sora']);
  const next=f.make('nova');
  next.ctx={...next.ctx,async forwardPeer(ch,msg,speech,recipient){calls.push(recipient);}};
  await next.sql('UPDATE speech_deliveries SET next_at=0').run();
  await Promise.all([deliverConfirmedSpeech(next),deliverConfirmedSpeech(next)]);
  assert.deepEqual(calls,['atlas','sora','sora']);
  await next.sql("INSERT INTO speech_deliveries VALUES('123','sora','201','20','100','10',?,0,0)",Date.now()+60000).run();
  await next.sql("UPDATE conversation_sends SET text='' WHERE message_id=?",sent.message_id).run();
  await next.sql("INSERT INTO speech_deliveries VALUES(?,'sora','201','20','100','10',?,0,0)",sent.message_id,Date.now()+30*60000).run();
  const before=f.calls.length;
  await deliverConfirmedSpeech(next);
  assert.equal((await next.sql('SELECT COUNT(*) AS n FROM speech_deliveries').first()).n,0);
  assert.equal(f.calls.length,before);
  assert.equal(calls.length,3);assert.equal(f.posts.length,1);assert.equal(f.posts[0].id,sent.message_id);
});

test('a delayed confirmation cannot reintroduce a logical post beyond the sender’s retention',async()=>{
  const f=await sharedFixture(new D1(),new D1()), sender=f.nova;
  sender.env.SOCIAL_RETENTION_HOURS='1';
  sender.forwardPeer=()=>{};
  const sent=await sender.tool('collaborate',{action:'talk',text:'この発言は保存期間内だけ使う',delivery_id:'late-confirmation'});
  assert.ok(await recordedSpeech(sender,'201',sent.message_id));
  await sender.sql('UPDATE conversation_sends SET created_at=? WHERE message_id=?',Date.now()-3600001,sent.message_id).run();
  const before=f.calls.length;
  assert.equal(await recordedSpeech(sender,'201',sent.message_id),null);
  await deliverConfirmedSpeech(sender);
  assert.equal(f.calls.length,before);
  assert.equal((await sender.sql('SELECT COUNT(*) AS n FROM speech_deliveries').first()).n,0);
});
