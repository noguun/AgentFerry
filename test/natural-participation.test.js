import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D1 } from './helpers/d1.js';
import { sharedFixture } from './helpers/shared-fixture.js';
import { setTopicLead } from '../src/social-routing.js';
import { reserveSpeech, releaseUnsentSpeech } from '../src/speech-budget.js';
import { CHAT_TURN_LIMIT } from '../src/conversation.js';

test('two bots can start speaking independently and retry their own deliveries', async () => {
  const f = await sharedFixture(new D1(), new D1());
  const speak = (bot, text, id) => bot.tool('collaborate', {
    action: 'talk', channel_id: '201', text, delivery_id: id
  });
  const start = () => Promise.all([
    speak(f.nova, '星を見に行こう', 'nova-stargazing'),
    speak(f.atlas, '新しい本を読んだよ', 'atlas-reading')
  ]);
  const results = await start();
  assert.ok(results.every(result => result.sent));
  assert.notEqual(results[0].message_id, results[1].message_id);
  await f.drain();
  const retried = await start();
  assert.deepEqual(retried.map(result => result.message_id), results.map(result => result.message_id));
  assert.equal(f.posts.length, 2);
});

test('three independent speakers see ambient humans and peer speech; direct address wins over a lead',async()=>{
  const f=await sharedFixture(new D1(),new D1(),{haru:new D1()});
  const bots=Object.values(f.agents), root=f.post('この本はどう？');
  for(const bot of bots)await bot.poll();
  const turns=await Promise.all(bots.map(bot=>f.claim(bot,'message:'+root.id)));
  await f.agents.haru.tool('complete_request',turns[2]);
  await setTopicLead(f.nova,'201',root.id,'haru');
  const first=await f.nova.tool('talk_to_peer',{...turns[0],delivery_id:'many-nova-answer',text:'会話がいいね'});
  await f.drain();
  const second=await f.atlas.tool('talk_to_peer',{...turns[1],delivery_id:'many-atlas-answer',text:'挿絵も好き'});
  await f.drain();
  assert.notEqual(first.message_id,second.message_id);
  for(const bot of [f.atlas,f.agents.haru]){
    assert.ok(await bot.sql('SELECT 1 FROM conversation_messages WHERE message_id=?',first.message_id).first());
  }
  const native=f.post('もう少し聞きたい',{id:'10'},{message_reference:{message_id:first.message_id,channel_id:'201'}});
  for(const bot of bots)await bot.poll();
  assert.equal((await f.claim(f.nova,'message:'+native.id)).read.conversation.route,'reply');
  for(const bot of [f.atlas,f.agents.haru])assert.equal(await bot.sql('SELECT 1 FROM requests WHERE message_id=?',native.id).first(),null);
});

test('a nearby topic is optional context and survives reclaim as a scoped reference',async()=>{
  const f=await sharedFixture(new D1(),new D1());
  const first=f.post('背景はこの図です');
  await f.nova.poll();
  const second=f.post('それを詳しく調べて');
  await f.nova.poll();
  const turn=await f.claim(f.nova,'message:'+second.id);
  assert.equal(turn.read.conversation.group_id,second.id);
  assert.equal((await f.nova.get('message:'+first.id)).cancelled_at,null);
  assert.deepEqual(turn.read.context.map(m=>[m.id,m.context_source]),[[first.id,'recent']]);
  await f.nova.sql('UPDATE requests SET lease_until=0 WHERE id=?',turn.id).run();
  const again=await f.claim(f.nova,turn.id);
  assert.equal(again.read.message.content,second.content);
  assert.ok(again.read.context.some(m=>m.id===first.id && m.context_source==='recent'));
});

test('chat turns with attachments fetch content on demand within current visibility; edits invalidate the previous read',async()=>{
  const f=await sharedFixture(new D1(),new D1());
  f.bindings.SOCIAL_PUBLIC_GUILD_ID='100';
  const bot=f.make('nova');
  const url='https://cdn.discordapp.com/attachments/200/302/image.png';
  const attachment={id:'302',filename:'image.png',size:2,content_type:'image/png',url};
  const m=f.post('地図です',{id:'10'},{channel_id:'200',attachments:[attachment]});f.binary.set(url,new Uint8Array([1,2]));
  await bot.poll();
  const turn=await f.claim(bot,'message:'+m.id);
  assert.equal(turn.read.message.attachments[0].id,'302');
  assert.ok(!JSON.stringify(turn.read).includes('cdn.discordapp.com'));
  assert.equal(f.calls.filter(c=>c.host==='cdn.discordapp.com').length,0);
  const asset=await bot.tool('read_attachment',{id:turn.id,attachment_id:'302'});
  assert.equal(asset.content[0].resource.blob,'AQI=');
  m.content='質問が変わりました';m.attachments=[];m.edited_timestamp=new Date().toISOString();
  await assert.rejects(bot.tool('talk_to_peer',{id:turn.id,claim_token:turn.claim_token,delivery_id:'edited-original',text:'古い回答'}),/edited/);
  const fresh=await bot.tool('read_request',{id:turn.id,claim_token:turn.claim_token});
  assert.equal(fresh.message.content,m.content);assert.equal(fresh.revision,1);
  await assert.rejects(bot.tool('read_attachment',{id:turn.id,attachment_id:'302'}),/not found/);
  m.attachments=[attachment];f.channels[0].permission_overwrites=[{id:'100',type:0,allow:'0',deny:'1024'}];
  await assert.rejects(bot.tool('read_attachment',{id:turn.id,attachment_id:'302'}),/access disabled/i);
  assert.equal(f.calls.filter(c=>c.host==='cdn.discordapp.com').length,1);
});

test('concurrent speakers share the 100th slot across retries and retire old budget metadata on demand',async()=>{
  const db=new D1();
  await db.prepare('INSERT INTO speech_budget(guild_id,channel_id,topic,human_order,delivery_key,reserved_at,baseline) VALUES(?,?,?,?,?,?,?)').bind('old','201','200','0','old',0,0).run();
  const bridges=[new D1(),new D1()].map(local=>({ctx:{coordinationDb:db},env:{DISCORD_GUILD_ID:'100'},
    sql:(q,...a)=>local.prepare(q).bind(...a)}));
  const topic={channel_id:'201',group_id:'2001',human_order:'1000'};
  const reserve=i=>reserveSpeech(bridges[i],topic,'delivery'+i,99,CHAT_TURN_LIMIT);
  const slots=await Promise.all([reserve(0),reserve(1)]);
  assert.equal(slots.filter(Boolean).length,1);
  const i=slots.indexOf(true);
  assert.equal(await reserve(i),true);
  assert.equal(await reserve(1-i),false);
  assert.equal(await db.prepare("SELECT 1 FROM speech_budget WHERE guild_id='old'").bind().first(),null);
  await releaseUnsentSpeech(bridges[i],'delivery'+i);
  assert.equal(await reserve(1-i),true);
});

test('a completely idle topic admits 100 new reservations, including concurrent starts and exact retries',async()=>{
  const db=new D1(), bridge={ctx:{coordinationDb:db},env:{DISCORD_GUILD_ID:'100',SOCIAL_RETENTION_HOURS:1}};
  const topic={channel_id:'201',group_id:'2001',human_order:'1000'};
  const old=Date.now()-2*3600000, seed=db.db.prepare(`INSERT INTO speech_budget
    (guild_id,channel_id,topic,human_order,delivery_key,reserved_at,baseline) VALUES('100','201','2001','1000',?,?,0)`);
  for(let i=0;i<90;i++)seed.run('old'+i,old);
  const reserve=id=>reserveSpeech(bridge,topic,id,0,100);
  const keys=['old0','other-bot-start',...Array.from({length:98},(_,i)=>'new'+i)];
  assert.ok(await reserve(keys[0]));
  assert.deepEqual(await Promise.all(keys.slice(1,3).map(reserve)),[true,true]);
  for(const key of keys.slice(3))assert.ok(await reserve(key));
  assert.equal(await reserve('one-too-many'),false);
  assert.equal(await reserve('old0'),true);
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM speech_budget').get().n,100);
});

test('a completed forget cutoff starts fresh while a future cutoff cannot repeatedly mint new slots', async()=>{
  for(const kind of ['configured','stored','future']){
    const db=new D1(), now=Date.now();
    const bridge={ctx:{coordinationDb:db},env:{DISCORD_GUILD_ID:'100'}};
    const topic={channel_id:'201',group_id:'2001',human_order:'1000'};
    const forget=kind==='future' ? now+3600000 : now-60000;
    if(kind==='stored') topic.forgotten_before=forget;
    else bridge.env.SOCIAL_CHANNELS={'201':{guild_id:'100',forget_before:new Date(forget).toISOString()}};
    db.db.prepare("INSERT INTO speech_budget VALUES('100','201','2001','1000','old',?,99)").run(now-300000);
    assert.equal(await reserveSpeech(bridge,topic,'new',0,100),kind!=='future');
    assert.equal(db.db.prepare('SELECT COUNT(*) n FROM speech_budget').get().n,1);
  }
});

test('seven-day cleanup preserves the entire budget of a continuing topic after partial history expiry',async()=>{
  const db=new D1(), bridge={ctx:{coordinationDb:db},env:{DISCORD_GUILD_ID:'100'}};
  const topic={channel_id:'201',group_id:'2001',human_order:'1000'}, now=Date.now(), day=86400000;
  const seed=db.db.prepare(`INSERT INTO speech_budget
    (guild_id,channel_id,topic,human_order,delivery_key,reserved_at,baseline) VALUES('100','201','2001','1000',?,?,0)`);
  for(let i=0;i<90;i++)seed.run('start'+i,now-8*day);
  for(let i=1;i<=9;i++)seed.run('continued'+i,now-8*day+i*0.85*day);
  await reserveSpeech(bridge,{...topic,group_id:'other'},'unrelated',0,100);
  const reserve=id=>reserveSpeech(bridge,topic,id,1,100);
  const last=await Promise.all([reserve('a'),reserve('b')]);
  assert.equal(last.filter(Boolean).length,1);
  assert.equal(await reserve(last[0]?'a':'b'),true);
  assert.equal(await reserve('one-too-many'),false);
});

test('a standalone bot utterance invites every other bot, and emoji-only replies keep their identity',async()=>{
  const f=await sharedFixture(new D1(),new D1(),{haru:new D1()});
  const {nova,atlas,haru}=f.agents;
  const first=await nova.tool('talk_to_peer',{channel_id:'201',text:'一緒にお祝いしよう',delivery_id:'standalone-fanout'});
  await f.drain();
  for(const bot of [nova,atlas,haru])await bot.poll();
  assert.equal(await nova.sql('SELECT 1 FROM requests WHERE message_id=?',first.message_id).first(),null);
  const [m,h]=await Promise.all([atlas,haru].map(bot=>f.claim(bot,'message:'+first.message_id)));
  assert.equal(m.read.conversation.route,'peer');
  assert.equal(h.read.conversation.route,'peer');
  await haru.tool('complete_request',h);
  const smile=await atlas.tool('talk_to_peer',{...m,text:'🎉',delivery_id:'first-emoji'});
  await f.drain();
  const y=await f.claim(nova,'message:'+smile.message_id);
  const q=await nova.tool('talk_to_peer',{...y,text:'もう一つは？',delivery_id:'next-emoji'});
  await f.drain();
  const follow=await f.claim(atlas,'message:'+q.message_id);
  const heart=await atlas.tool('talk_to_peer',{...follow,text:'❤️',delivery_id:'second-emoji'});
  assert.ok(heart.sent);
});

test('a completed conversation shows permitted live edits without changing its stored revision or history',async()=>{
  const f=await sharedFixture(new D1(),new D1());
  const bot=f.nova, msg=f.post('最初の内容');
  await bot.poll();
  const turn=await f.claim(bot,'message:'+msg.id);
  await bot.tool('complete_request',{id:turn.id,claim_token:turn.claim_token,outcome:'silent'});
  await f.drain();
  const saved=await bot.get(turn.id);
  assert.equal(saved.status,'done');
  const db=bot.env.DB.db;
  const before=db.prepare('SELECT total_changes() AS n').get().n;
  msg.content='編集済み'; msg.edited_timestamp=new Date().toISOString();
  msg.attachments=[{id:'301',filename:'追加.txt',size:9,content_type:'text/plain',url:'https://example.invalid/private'}];
  const read=()=>bot.tool('read_request',{id:turn.id,claim:false,refresh_context:false});
  const view=await read();
  assert.equal(view.message.content,msg.content);
  assert.equal(view.message.attachments[0].id,'301');
  assert.ok(!JSON.stringify(view).includes('example.invalid'));
  assert.equal(view.revision,saved.revision);
  assert.equal(view.revision_acknowledged,false);
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n,before);
  msg.content='止めて';
  await assert.rejects(read(),/stopped/);
  f.posts.splice(f.posts.indexOf(msg),1);
  await assert.rejects(read(),/deleted/);
  assert.deepEqual(await bot.get(turn.id),saved);
});

test('completion during a Discord lookup cannot persist a later edit over the completed revision',async()=>{
  const f=await sharedFixture(new D1(),new D1());
  const bot=f.nova, msg=f.post('元の質問');
  await bot.poll();
  const turn=await f.claim(bot,'message:'+msg.id);
  const revision=turn.read.revision, originalFetch=bot.fetch;
  msg.content='あとで編集した質問';
  let completed=false;
  bot.fetch=async(url,opts)=>{
    if (!completed && new URL(url).pathname.endsWith('/messages/'+msg.id)) {
      completed=true;
      await bot.tool('complete_request',{id:turn.id,claim_token:turn.claim_token,outcome:'silent'});
    }
    return originalFetch(url,opts);
  };
  await assert.rejects(bot.tool('read_request',{id:turn.id}),/changed concurrently/);
  const saved=await bot.get(turn.id);
  assert.equal(saved.status,'done');
  assert.equal(saved.revision,revision);
  assert.equal(JSON.parse(saved.payload).message.content,'元の質問');
  assert.equal((await bot.tool('read_request',{id:turn.id})).message.content,msg.content);
});

test('owner edits before read require the current source and store only attachment metadata',async()=>{
  const f=await sharedFixture(new D1(),new D1());
  const m=f.post('調べて');
  await f.nova.poll();
  m.content='地図を調べて';m.edited_timestamp=new Date().toISOString();
  const t=await f.claim(f.nova,'message:'+m.id);
  assert.equal(t.read.message.content,m.content);
  assert.equal(t.read.revision,1);
  m.attachments=[{id:'501',filename:'map.png',size:1,content_type:'image/png',url:'https://cdn.discordapp.com/attachments/201/501/map.png'}];
  m.edited_timestamp=new Date().toISOString();
  const read=await f.nova.tool('read_request',{id:t.id,claim_token:t.claim_token});
  assert.equal(read.revision,2);assert.equal(read.message.attachments[0].id,'501');
  assert.ok(!(await f.nova.get(t.id)).payload.includes('cdn.discordapp.com'));
});

test('a third task channel and its threads stay outside the automatic public conversation catalog',async()=>{
  const f=await sharedFixture(new D1(),new D1(),{haru:new D1()});
  f.bindings.SOCIAL_PUBLIC_GUILD_ID='100';
  const third=f.channels.find(c=>c.name==='haru');
  f.channels.push({id:'601',guild_id:'100',parent_id:third.id,type:11,name:'作業',thread_metadata:{}});
  const b=f.make('nova');
  await b.poll();
  const publicIds=(await b.sql('SELECT channel_id FROM public_conversation_channels').all()).results.map(r=>r.channel_id);
  assert.ok(publicIds.includes('200'));
  assert.ok(!publicIds.includes(third.id));
  assert.ok(!publicIds.includes('601'));
});

test('a deleted original cancels a claimed reply even when the overlapping history is empty',async()=>{
  const f=await sharedFixture(new D1(),new D1());
  const m=f.post('まだ見える？');
  await f.nova.poll();
  const t=await f.claim(f.nova,'message:'+m.id);
  f.posts.splice(f.posts.indexOf(m),1);
  await assert.rejects(f.nova.tool('talk_to_peer',{...t,delivery_id:'deleted-original',text:'前の回答'}),/deleted/);
  assert.ok((await f.nova.get(t.id)).cancelled_at);
  assert.equal(f.posts.length,0);
});
