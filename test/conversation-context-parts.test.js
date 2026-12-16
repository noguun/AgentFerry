import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture } from './helpers/social.js';
import { splitDiscordText } from '../src/message-parts.js';
import { recordedSpeech, setTopicLead, writeTopicLead } from '../src/social-routing.js';

test('long Markdown keeps code fences, surrogate pairs and Discord bounds', () => {
  const fence = String.fromCharCode(96).repeat(3);
  const code = fence+'js\n' + '🐕'.repeat(2300) + '\n' + fence;
  const parts = splitDiscordText(code);
  assert.equal(parts.length,3);
  for (const part of parts) {
    assert.ok(part.length <= 2000);
    assert.ok(part.startsWith(fence+'js\n'));
    assert.ok(part.endsWith(fence));
    assert.ok(part.isWellFormed());
  }
  assert.equal(parts.join('').match(/🐕/gu).length,2300);
  assert.deepEqual(splitDiscordText('a'.repeat(2000)),['a'.repeat(2000)]);
  for (const literal of ['\\'+fence, fence+'inline'+fence]) {
    const plain=literal+'\n'+'😀'.repeat(2200);
    assert.equal(splitDiscordText(plain).join(''),plain);
  }
});

test('conversation reactions use the existing intake, and a lead can be set and released', async () => {
  const f = await fixture();
  const reaction = count => [{emoji:{name:'👏'},count}];
  const root = f.post('<@20> 最初',{id:'10'},{mentions:[{id:'20'}],reactions:reaction(2)});
  await f.nova.poll();
  const turn = await f.take(f.nova);
  assert.deepEqual(turn.read.message.reactions,[{emoji:'👏',count:2}]);
  assert.equal(typeof turn.read.message.elapsed_seconds,'number');
  root.reactions= reaction(5);
  const refreshed=await f.nova.tool('read_request',{id:turn.id,refresh_context:true});
  assert.equal(refreshed.message.reactions[0].count,5);
  f.nova.ctx={setPeerTopicLead:(...args)=>writeTopicLead(f.atlas,...args)};
  await setTopicLead(f.nova,'201',root.id,'atlas');
  f.post('続きは？',{id:'10'},{message_reference:{message_id:root.id,channel_id:'201'}});
  await f.atlas.poll();
  const next=await f.take(f.atlas);
  assert.equal(next.read.conversation.route,'ambient');
  assert.equal(next.read.conversation.lead_bot_id,'30');
  assert.equal(next.read.context[0].reactions[0].count,5);
  await setTopicLead(f.nova,'201',root.id,'auto');
  assert.equal((await f.atlas.sql('SELECT COUNT(*) n FROM conversation_state WHERE primary_override IS NOT NULL').first()).n,0);
});

test('a long social post becomes one full peer turn and retries do not resend', async () => {
  const f=await fixture(), text='作業の続き。'.repeat(1000);
  f.atlas.ctx={readPeerSpeechText:(channel,id)=>recordedSpeech(f.nova,channel,id)};
  const args={text,delivery_id:'long-social-test'};
  const result=await f.nova.tool('talk_to_peer',args);
  assert.equal(result.sent,true);
  const size=f.posts.length;
  assert.ok(size>1);
  assert.equal((await f.nova.tool('talk_to_peer',args)).already_sent,true);
  assert.equal(f.posts.length,size);
  await f.atlas.poll();
  const turn=await f.take(f.atlas);
  assert.equal(turn.read.message.content,text);
  assert.equal(turn.id,'message:'+result.message_id);
});

test('a lost response midway through plain talk resumes its original parts without Discord replies', async () => {
  const f = await fixture();
  f.post('長い話を聞かせて');
  await f.nova.poll();
  const {id,claim_token} = await f.take(f.nova);
  const args = {action:'talk',id,claim_token,delivery_id:'long-plain-talk',
    text:'あ'.repeat(4100),reply_style:'plain'};
  const fetch = f.nova.fetch;
  let posts = 0;
  f.nova.fetch = async (url,options={}) => {
    const response = await fetch(url,options);
    if (options.method==='POST' && new URL(url).pathname.endsWith('/messages') && ++posts===2) throw Error('lost response');
    return response;
  };
  const talk = extra => f.nova.tool('collaborate',{...args,...extra});
  await assert.rejects(talk(),/lost response/);
  await assert.rejects(talk({reply_style:'reply'}),/different/);
  await assert.rejects(talk({delivery_id:'replacement-plain-talk'}),/delivery|claim/i);
  assert.equal(posts,2);
  await f.nova.sql("UPDATE message_sends SET created_at=created_at-200000 WHERE state='sending'").run();
  const result = await talk();
  assert.equal(result.completed,true);
  assert.equal((await talk()).already_sent,true);
  const parts = f.posts.filter(m=>m.author.bot);
  assert.equal(parts.length,3);
  assert.equal(posts,3);
  assert.ok(parts.every(m=>!Object.hasOwn(m,'message_reference')));
  assert.equal(new Set(parts.map(m=>m.nonce)).size,3);
  assert.equal((await f.nova.get(id)).reply_id,parts.at(-1).id);
});

test('partial long task replies stop on unknown outcomes, reconcile and complete once', async () => {
  const f=await fixture(), message=f.post('長文を投稿');
  await f.nova.save('message:'+message.id,'message',message.channel_id,message.id,'10',{message,context:[]});
  const id='message:'+message.id, claim=await f.nova.tool('claim_request',{id});
  const args={id,claim_token:claim.claim_token,delivery_id:'long-task-test',text:'a'.repeat(4100),complete:true,
    files:[{filename:'data.txt', data_base64:btoa('hello')}]};
  let posts=0, uploads=0;
  const fetch=f.nova.fetch;
  f.nova.fetch=async(url,opt={})=>{
    if(opt.body instanceof FormData) {
      uploads++;
      assert.equal(await opt.body.get('files[0]').text(),'hello');
      opt={...opt,body:opt.body.get('payload_json')};
    }
    const reply=await fetch(url,opt);
    if(opt.method==='POST' && new URL(url).pathname.endsWith('/messages') && ++posts===2)throw Error('lost response');
    return reply;
  };
  await assert.rejects(f.nova.tool('send_message',args),/lost response/);
  await assert.rejects(f.nova.tool('send_message',args),/unresolved/);
  await assert.rejects(f.nova.tool('send_message',{...args,text:'a'.repeat(4101)}),/different/);
  assert.equal(posts,2);
  await f.nova.sql("UPDATE message_sends SET created_at=created_at-200000 WHERE state='sending'").run();
  const result=await f.nova.tool('send_message',args);
  assert.equal(result.request_completed,true);
  assert.equal(result.message_ids.length,3);
  await f.nova.tool('send_message',args);
  assert.equal(posts,3);
  assert.equal(uploads,1);
});

test('a human can interrupt an in-flight split reply and receive a fresh reply', async () => {
  const f=await fixture();
  const root = f.post('<@20> 長文で',{id:'10'},{mentions:[{id:'20'}]});
  await f.nova.poll();
  const turn=await f.take(f.nova), fetch=f.nova.fetch;
  let botPosts=0;
  f.nova.fetch=async(url,opt={})=>{
    const result=await fetch(url,opt);
    if (opt.method==='POST' && new URL(url).pathname.endsWith('/messages') && ++botPosts===1) {
      f.post('<@20> 新しい質問',{id:'10'},{mentions:[{id:'20'}],message_reference:{message_id:root.id,channel_id:'201'}});
    }
    return result;
  };
  await assert.rejects(f.nova.tool('talk_to_peer',{id:turn.id,claim_token:turn.claim_token,text:'a'.repeat(5000),delivery_id:'split-interrupt'}),/changed|cancelled/);
  const next=await f.take(f.nova);
  assert.equal((await f.nova.tool('talk_to_peer',{id:next.id,claim_token:next.claim_token,text:'新しい返答',delivery_id:'split-next-turn'})).sent,true);
  assert.equal(botPosts,2);
});

test('a lost speech receipt on any physical part resumes with one copy of each post', async () => {
  for (const lost of [1,2,3]) {
    const f=await fixture(), send=f.nova.fetch;
    let posts=0;
    f.nova.fetch=async(url,opt={})=>{
      const response=await send(url,opt);
      if(opt.method==='POST' && new URL(url).pathname.endsWith('/messages') && ++posts===lost) throw Error('receipt lost');
      return response;
    };
    const args={text:'最初。'+'🐈'.repeat(2000)+'最後。',delivery_id:'split-lost-'+lost};
    await assert.rejects(f.nova.tool('talk_to_peer',args),/receipt lost/);
    await assert.rejects(f.nova.tool('talk_to_peer',args),/unresolved/);
    assert.equal(posts,lost);
    await f.nova.sql("UPDATE message_sends SET created_at=created_at-200000 WHERE state='sending'").run();
    assert.equal((await f.nova.tool('talk_to_peer',args)).sent,true);
    assert.equal((await f.nova.tool('talk_to_peer',args)).already_sent,true);
    assert.equal(posts,3);
    assert.equal(new Set(f.posts.map(m=>m.nonce)).size,3);
  }
});

test('the conversation window truncates long logical speech on a whole Unicode character', async () => {
  const f=await fixture();
  f.atlas.ctx={readPeerSpeechText:(channel,id)=>recordedSpeech(f.nova,channel,id)};
  const text='a'.repeat(7999)+'🐈 finish';
  await f.nova.tool('talk_to_peer',{text,delivery_id:'split-window-cut'});
  await f.atlas.poll();
  const turn=await f.take(f.atlas);
  assert.equal(turn.read.message.content,'a'.repeat(7999));
  assert.ok(turn.read.message.content.isWellFormed());
  await f.atlas.tool('talk_to_peer',{id:turn.id,claim_token:turn.claim_token,text:'続きです',delivery_id:'split-window-peer'});
  await f.nova.poll();
  const again=await f.take(f.nova);
  const result=await f.nova.tool('talk_to_peer',{id:again.id,claim_token:again.claim_token,text,delivery_id:'split-window-repeat'});
  assert.equal(result.reason,'repeated_text');
});
