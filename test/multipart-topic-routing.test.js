import assert from 'node:assert/strict';
import test from 'node:test';
import { ingestConversation } from '../src/conversation.js';
import { D1 } from './helpers/d1.js';
import { sharedFixture } from './helpers/shared-fixture.js';

const longText='一つの長い発言です。'.repeat(510);
async function quotedTopic(f,bot,channel,parent) {
  const next=f.post('<@30> <@40> 続きを教えて',{id:'10'},{
    channel_id:channel,mentions:[{id:'30'},{id:'40'}],message_reference:{channel_id:channel,message_id:parent}
  });
  await ingestConversation(bot,channel,next);
  const {read}=await f.claim(bot,'message:'+next.id);
  assert.equal(read.message.message_reference.message_id,parent);
  return read.conversation.group_id;
}

function observeFinalReceipt(sender,check) {
  const batch=sender.db.batch.bind(sender.db);
  let checked=false;
  sender.db.batch=async statements=>{
    const result=await batch(statements);
    if (!checked) {
      const physical=await sender.sql(`SELECT d.message_id FROM message_sends d JOIN conversation_sends c ON c.last_delivery_key=d.id
        WHERE d.state='sent' AND c.message_id IS NULL`).first();
      if (physical) {
        checked=true;
        await check(physical.message_id);
      }
    }
    return result;
  };
  return ()=>checked;
}

test('a claimed multipart plain reply retains its topic on the first, middle and final Discord posts',async()=>{
  const f=await sharedFixture(new D1(),new D1(),{sora:new D1()});
  f.bindings.SOCIAL_PUBLIC_GUILD_ID='100';
  const sender=f.make('nova'),late=f.make('sora');
  const root=f.post('<@20> 長く説明して',{id:'10'},{channel_id:'200',mentions:[{id:'20'}]});
  await Promise.all([sender.poll(),late.poll()]);
  const turn=await f.claim(sender,'message:'+root.id);
  sender.forwardPeer=()=>{};
  const send=sender.fetch;
  let checkedBeforeFinal=false, insidePost=0;
  const checkedFinalReceipt=observeFinalReceipt(sender,async id=>{
    assert.equal(await quotedTopic(f,late,'200',id),root.id);
  });
  sender.fetch=async(url,options)=>{
    const footer=options?.method==='POST' && typeof options.body==='string' && JSON.parse(options.body).embeds?.[0]?.footer?.text;
    if(footer==='長文 3/3') {
      const parts=f.posts.filter(p=>p.author.bot);
      assert.equal(parts.length,2);
      assert.equal((await sender.sql('SELECT message_id FROM conversation_sends WHERE request_id=?',turn.id).first()).message_id,null);
      for(const part of parts) assert.equal(await quotedTopic(f,late,'200',part.id),root.id);
      checkedBeforeFinal=true;
    }
    if (['長文 1/3','長文 2/3','長文 3/3'].includes(footer)) {
      const response=await send(url,options), parent=await response.clone().json();
      const reply={id:String(90000+insidePost),channel_id:'200',author:{id:'10'},content:'<@40> ここは？',
        timestamp:new Date().toISOString(),mentions:[{id:'40'}],message_reference:{message_id:parent.id,channel_id:'200'},referenced_message:parent};
      // The peer sees the native reply while the sender is still awaiting Discord's response.
      await assert.rejects(ingestConversation(late,'200',reply),error=>error.pendingSpeechReceipt && error.groupId===root.id);
      insidePost++;
      return response;
    }
    return send(url,options);
  };
  const sent=await sender.tool('collaborate',{action:'talk',id:turn.id,claim_token:turn.claim_token,
    text:longText,reply_style:'plain',delivery_id:'three-part-parent'});
  assert.ok(checkedBeforeFinal);
  assert.equal(insidePost,3);
  assert.ok(checkedFinalReceipt());
  assert.equal(await quotedTopic(f,late,'200',sent.message_id),root.id);
  const mimic=f.post('別件',{id:'20',bot:true},{channel_id:'200',embeds:[{footer:{text:'長文 2/3'}}]});
  assert.equal(await quotedTopic(f,late,'200',mimic.id),mimic.id);
});

test('standalone topic agrees for regular and late observers in #bridge and public channels',async()=>{
  for(const [channel,text] of [['201','話を始めよう'],['201',longText],['200',longText]]) {
    const f=await sharedFixture(new D1(),new D1(),{sora:new D1()});
    f.bindings.SOCIAL_PUBLIC_GUILD_ID='100';
    const sender=f.make('nova'),early=f.make('atlas'),late=f.make('sora');
    await Promise.all([sender.poll(),early.poll(),late.poll()]);
    sender.forwardPeer=()=>{};
    const send=sender.fetch;
    let waitedForPublicRoot=false;
    const checkedFinalReceipt=channel==='200' && observeFinalReceipt(sender,async id=>{
      assert.equal(await quotedTopic(f,late,channel,id),id);
    });
    sender.fetch=async(url,options)=>{
      if(channel==='200' && options?.method==='POST' && typeof options.body==='string' && JSON.parse(options.body).embeds?.[0]?.footer?.text==='長文 3/3') {
        const first=f.posts.find(p=>p.author.bot);
        const next={id:'90100',author:{id:'10'},channel_id:channel,content:'<@40> 最初の話は？',timestamp:new Date().toISOString(),
          mentions:[{id:'40'}],message_reference:{message_id:first.id,channel_id:channel},referenced_message:first};
        await assert.rejects(ingestConversation(late,channel,next),error=>error.pendingSpeechReceipt===true);
        const response=await send(url,options), last=await response.clone().json();
        const finalReply={...next,id:'90101',message_reference:{message_id:last.id,channel_id:channel},referenced_message:last};
        await assert.rejects(ingestConversation(late,channel,finalReply),error=>error.pendingSpeechReceipt===true);
        waitedForPublicRoot=true;
        return response;
      }
      return send(url,options);
    };
    const sent=await sender.tool('collaborate',{action:'talk',channel_id:channel,text,delivery_id:'standalone-split-topic'});
    assert.equal(waitedForPublicRoot,channel==='200');
    if (checkedFinalReceipt) assert.ok(checkedFinalReceipt());
    await early.poll();
    const expected=channel==='201' ? channel : sent.message_id;
    const parts=f.posts.filter(p=>p.author.bot);
    assert.equal(parts.length,text===longText?3:1);
    assert.equal(await late.sql('SELECT 1 FROM conversation_messages WHERE message_id=?',sent.message_id).first(),null);
    for(const part of parts) {
      assert.equal(await quotedTopic(f,early,channel,part.id),expected);
      assert.equal(await quotedTopic(f,late,channel,part.id),expected);
    }
  }
});
