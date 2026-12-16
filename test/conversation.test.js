import { test } from 'node:test';
import assert from 'node:assert/strict';
import { operationSchemas as toolDefinitions } from '../src/worker.js';
import { fixture } from './helpers/social.js';
import { ingestConversation, expireConversations } from '../src/conversation.js';
import { updateCollaborationMonitor } from '../src/collaboration-monitor.js';
import { principal } from '../src/events.js';

test('plain, reply and legacy talk keep the claimed request and send exactly once', async () => {
  for (const style of ['plain','reply',undefined]) {
    const f = await fixture(), source = f.post('週末はどうする？');
    await f.nova.poll();
    const {id,claim_token} = await f.take(f.nova);
    const args = {action:'talk',id,claim_token,text:'散歩するよ',delivery_id:'weekend-talk',
      ...(style ? {reply_style:style} : {})};
    const send = extra => f.nova.tool('collaborate',{...args,...extra});
    const result = await send();
    assert.ok(result.completed);
    const post = f.posts.at(-1);
    if (style === 'plain') assert.equal(Object.hasOwn(post,'message_reference'),false);
    else assert.deepEqual(post.message_reference,{message_id:source.id,fail_if_not_exists:true});
    const row = await f.nova.get(id);
    assert.equal(row.status,'done');
    assert.equal(row.message_id,source.id);
    assert.equal(row.reply_id,result.message_id);
    assert.equal(JSON.parse(row.payload).conversation.group_id,source.id);
    const receipt = await f.nova.sql('SELECT scope_key, message_id FROM conversation_sends WHERE request_id=?',id).first();
    assert.equal(receipt.scope_key,JSON.parse(row.payload).conversation.scope_key);
    assert.equal(receipt.message_id,post.id);
    assert.equal((await send()).already_sent,true);
    if (style === undefined) assert.equal((await send({reply_style:'reply'})).already_sent,true);
    await assert.rejects(send({reply_style:style==='plain' ? 'reply' : 'plain'}),/different/);
    await assert.rejects(send({delivery_id:'another-delivery'}),/claim|changed|delivery/i);
    assert.equal(f.posts.length,2);
  }
});

test('two posting styles racing on one conversation claim cannot publish twice', async () => {
  const f = await fixture();
  f.post('どちらにしよう？');
  await f.nova.poll();
  const {id,claim_token} = await f.take(f.nova);
  const send = style => f.nova.tool('collaborate',{action:'talk',id,claim_token,
    text:'こっちにしよう',reply_style:style,delivery_id:'race-style-'+style});
  await assert.rejects(send('unknown'),/reply_style/);
  const results = await Promise.allSettled([send('plain'),send('reply')]);
  assert.equal(results.filter(r=>r.status==='fulfilled' && r.value.sent).length,1);
  assert.equal(f.posts.filter(m=>m.author.bot).length,1);
  assert.equal((await f.nova.sql('SELECT COUNT(*) AS n FROM conversation_sends WHERE request_id=?',id).first()).n,1);
});

test('either agent can initiate natural speech and alternate beyond three reviews using the same inbox, then end silently',async()=>{
  const f=await fixture();
  const opening=await f.atlas.tool('talk_to_peer',{text:'今日、面白いことあった？',delivery_id:'chat-opening'});
  assert.equal(opening.channel_id,'201');assert.equal(f.posts[0].content,'今日、面白いことあった？');assert.equal(f.posts[0].embeds,undefined);
  assert.deepEqual(f.posts[0].allowed_mentions,{parse:[],replied_user:false});
  for(let i=0;i<8;i++) {
    const receiver=i%2?f.atlas:f.nova; await receiver.poll();const turn=await f.take(receiver);
    assert.equal(turn.read.source,'conversation');assert.equal(turn.read.handoff,null);assert.ok(turn.read.conversation);
    if(i) assert.ok(turn.read.context.length>=1);
    const out=await receiver.tool('talk_to_peer',{id:turn.id,claim_token:turn.claim_token,text:`自由な話題の発言 ${i}`,delivery_id:'chat-turn-'+i});
    assert.equal(out.completed,true);assert.equal((await receiver.get(turn.id)).status,'done');
    assert.equal(f.posts.at(-1).message_reference.message_id,turn.id.split(':')[1]);
  }
  await f.nova.poll();const last=await f.take(f.nova),count=f.posts.length;
  await f.nova.tool('complete_request',last);await f.atlas.poll();
  assert.equal(f.posts.length,count);assert.equal((await f.atlas.tool('inbox')).length,0);
  assert.equal((await f.nova.sql('SELECT COUNT(*) AS n FROM handoffs').first()).n,0);
});

test('only genuine participant speech in #bridge wakes chat; normal user reception elsewhere is unchanged',async()=>{
  const f=await fixture();
  for(const extra of [{author:{id:'999',bot:true}},{author:{id:'30',bot:false}},{author:{id:'30',bot:true},webhook_id:'666'},{author:{id:'30',bot:true},type:6},{author:{id:'30',bot:true},embeds:[{footer:{text:'agentferry-status/v1:atlas'}}]},{author:{id:'30',bot:true},embeds:[{footer:{text:'alert:example'}}]}]) f.post('ignore',extra.author,extra);
  f.post('依頼: 一般のユーザー依頼',{id:'10'},{channel_id:'200'});
  f.post('他の場所のBot発言',{id:'30',bot:true},{channel_id:'200'});
  await f.nova.poll();const inbox=await f.nova.tool('inbox');assert.equal(inbox.length,1);assert.equal(inbox[0].source,'message');
  f.post('<@20> この話、どう思う？',{id:'10'},{mentions:[{id:'20'}]});await f.nova.poll();await f.atlas.poll();
  assert.equal((await f.nova.tool('inbox')).filter(r=>r.source==='conversation').length,1);
  assert.equal((await f.atlas.tool('inbox')).filter(r=>r.source==='conversation').length,0);
});

test('new utterances supersede stale claims; duplicates and out-of-order ingestion never cancel the latest turn',async()=>{
  const f=await fixture(),first=f.post('最初の話');await f.nova.poll();const old=await f.take(f.nova);
  const reply={message_reference:{message_id:first.id}};
  const second=f.post('追加の話',undefined,reply),third=f.post('今聞きたいのはこちら',undefined,reply);await f.nova.poll();const current=await f.take(f.nova);
  assert.equal(current.id,'message:'+third.id);assert.equal(current.read.context.length,2);
  assert.equal((await f.nova.get(old.id)).cancelled_at!==null,true);
  await ingestConversation(f.nova,'201',first);await ingestConversation(f.nova,'201',second);await ingestConversation(f.nova,'201',third);
  assert.equal((await f.nova.get(current.id)).cancelled_at,null);
  await assert.rejects(f.nova.tool('talk_to_peer',{...old,text:'古い返答',delivery_id:'stale-reply'}),/changed|expired/);
  assert.equal(f.posts.length,3);
});

test('a stop posted after claim is checked before speech, and a fresh human utterance resumes without mode switching',async()=>{
  const f=await fixture();f.post('二人で話して');await f.nova.poll();const turn=await f.take(f.nova);
  f.post('二人とも止めて');
  const result=await f.nova.tool('talk_to_peer',{...turn,text:'送信させない',delivery_id:'stopped-reply'});
  assert.equal(result.sent,false);assert.equal(result.reason,'user_stopped');assert.equal(f.posts.length,2);
  await f.atlas.poll();assert.equal((await f.atlas.tool('inbox')).length,0);
  f.post('ところで、おすすめの映画は？');await f.nova.poll();const fresh=await f.take(f.nova);
  assert.equal(fresh.read.conversation.paused_reason,null);assert.equal((await f.nova.tool('collaboration_status')).enabled,true);
  assert.equal((await f.nova.tool('talk_to_peer',{...fresh,text:'SF映画が気になるな。',delivery_id:'fresh-reply'})).sent,true);
});

test('identical retries post once; reuse with changed content or a new ID cannot duplicate a completed turn',async()=>{
  const f=await fixture();f.post('こんにちは');await f.nova.poll();const turn=await f.take(f.nova);
  const input={...turn,text:'Atlas、こんにちは！',delivery_id:'stable-chat-reply'};
  const first=await f.nova.tool('talk_to_peer',input),second=await f.nova.tool('talk_to_peer',input);
  assert.equal(second.already_sent,true);assert.equal(second.message_id,first.message_id);assert.equal(f.posts.length,2);
  await assert.rejects(f.nova.tool('talk_to_peer',{...input,text:'違う内容'}),/different content/);
  await assert.rejects(f.nova.tool('talk_to_peer',{...input,delivery_id:'changed-delivery'}),/changed|expired/);
  const followUp = await f.nova.tool('collaborate',{action:'talk',text:'桜の写真も見つけたよ',delivery_id:'fresh-follow-up'});
  assert.ok(followUp.sent); assert.equal(f.posts.length,3); assert.equal(f.posts.at(-1).message_reference,undefined);
  await f.nova.poll(); assert.deepEqual(await f.nova.tool('inbox'),[]);
});

test('lost Discord response blocks automatic resend and can reconcile through the existing delivery ledger',async()=>{
  const f=await fixture();f.post('何を話そうか');await f.nova.poll();const turn=await f.take(f.nova);
  const input={...turn,text:'好きな季節の話はどう？',delivery_id:'lost-response'};
  const fetch=f.nova.fetch;let lost=false;
  f.nova.fetch=async(url,options={})=>{const response=await fetch(url,options);if(options.method==='POST'&&!lost){lost=true;throw new Error('lost response');}return response;};
  await assert.rejects(f.nova.tool('talk_to_peer',input),/lost response/);
  await assert.rejects(f.nova.tool('talk_to_peer',input),/unresolved/);
  await assert.rejects(f.nova.tool('talk_to_peer',{...input,delivery_id:'try-new-key'}),/reconciliation|already has/);
  assert.equal(f.posts.length,2);
  const delivery=(await f.nova.tool('list_sends'))[0];
  await f.nova.sql('UPDATE message_sends SET created_at=0').run();
  await f.nova.tool('recover_send',{delivery_id:delivery.delivery_id,resolution:'sent',message_id:f.posts.at(-1).id,confirmed_not_sent:false});
  assert.equal((await f.nova.tool('talk_to_peer',input)).already_sent,true);assert.equal((await f.nova.get(turn.id)).status,'done');assert.equal(f.posts.length,2);
});

test('two Bots can post 100 times, cannot post a 101st time and resume on a human turn',async()=>{
  const limit=100;
  const f=await fixture();await f.nova.tool('talk_to_peer',{text:'一緒に話そう',delivery_id:'autonomous-start'});
  for(let i=1;i<limit;i++) {
    const receiver=i%2?f.atlas:f.nova;await receiver.poll();const turn=await f.take(receiver);
    assert.equal((await receiver.tool('talk_to_peer',{...turn,text:'独自の内容 '+i,delivery_id:'budget-turn-'+i})).sent,true);
  }
  for(const bridge of [f.nova,f.atlas]) {
    await bridge.poll();assert.equal((await bridge.tool('inbox')).length,0);
    const status = (await bridge.tool('collaboration_status')).conversation;
    assert.equal(status.paused_reason,'turn_limit'); assert.equal(status.turn_limit,limit); assert.equal(status.automatic_posts,limit);
    const blocked=await bridge.tool('talk_to_peer',{text:'勝手に再開しない',delivery_id:'bypass-new-topic'});
    assert.equal(blocked.sent,false); assert.equal(blocked.paused,true); assert.equal(blocked.reason,'turn_limit');
  }
  assert.equal(f.posts.length,limit);
  f.post('<@20> もう少し聞きたい',{id:'10'},{mentions:[{id:'20'}]});await f.nova.poll();const human=await f.take(f.nova);assert.equal(human.read.conversation.automatic_posts,0);
});

test('repeating normalized speech stops the loop and administrative tools cannot use conversational claims',async()=>{
  const f=await fixture();await f.nova.tool('talk_to_peer',{text:'いいね！',delivery_id:'repeat-first'});await f.atlas.poll();const atlas=await f.take(f.atlas);
  await f.atlas.tool('talk_to_peer',{...atlas,text:'続けてみよう',delivery_id:'repeat-peer'});await f.nova.poll();const nova=await f.take(f.nova);
  for(const name of ['send_message','handoff_request','finish_handoff','set_member_role','create_channel','schedule_message']) await assert.rejects(f.nova.tool(name,nova),{status:409});
  const repeat=await f.nova.tool('talk_to_peer',{...nova,text:'いいね。',delivery_id:'repeat-again'});assert.equal(repeat.reason,'repeated_text');assert.equal(f.posts.length,2);
});

test('disabled, expired and pre-rollout chat does not wake an agent or produce task-progress alerts',async()=>{
  const f=await fixture();const old=f.post('昔の発言',{id:'30',bot:true});
  f.nova.env.SOCIAL_RETENTION_HOURS='1';
  await f.nova.sql('INSERT INTO cursors VALUES(?,?)','201',old.id).run();
  assert.equal(await ingestConversation(f.nova,'201',old),false);
  f.post('保持期間を過ぎた発言',{id:'30',bot:true},{timestamp:new Date(Date.now()-3600000).toISOString()});await f.nova.poll();assert.equal((await f.nova.tool('inbox')).length,0);
  await f.nova.tool('configure_collaboration',{enabled:false,create_channels:false});f.post('停止中の雑談',{id:'30',bot:true});await f.nova.poll();
  await f.nova.tool('configure_collaboration',{enabled:true,create_channels:false});await f.nova.poll();assert.equal((await f.nova.tool('inbox')).length,0);
  f.post('<@20> 新しい会話',{id:'10'},{mentions:[{id:'20'}]});await f.nova.poll();const turn=await f.take(f.nova);
  await f.nova.sql('UPDATE requests SET created_at=? WHERE id=?',Date.now()-3600000,turn.id).run();
  await updateCollaborationMonitor(f.nova);assert.equal((await f.nova.tool('collaboration_status')).alerts.length,0);
  await expireConversations(f.nova);assert.equal((await f.nova.tool('inbox')).length,0);
});

test('chat notifies the existing owner subscription without creating a new subscription',async()=>{
  const f=await fixture(),owner=await principal(f.nova.env);
  const columns=(await f.nova.sql('PRAGMA table_info(subscriptions)').all()).results.map(c=>c.name);
  assert.ok(columns.includes('principal_id'));
  await f.nova.sql('INSERT INTO subscriptions(id,principal_id,name,channel_id,user_id,url,secret,expires_at,verified_until) VALUES(?,?,?,?,?,?,?,?,?)','existing',owner,'discord.request.created','guild:100','10','https://chatgpt.com/mock','test-only',Date.now()+86400000,Date.now()+86400000).run();
  const m=f.post('会話の着信',{id:'30',bot:true});await f.nova.poll();
  assert.equal((await f.nova.sql('SELECT subscription_id FROM outbox WHERE id=?','message:'+m.id).first()).subscription_id,'existing');
  assert.equal((await f.nova.sql('SELECT COUNT(*) AS n FROM subscriptions').first()).n,1);
  const tool=toolDefinitions.find(t=>t.name==='talk_to_peer');assert.deepEqual(tool.inputSchema.required,['text','delivery_id']);
});

test('a failed inbox transaction is replayable without consuming the utterance or advancing its poll cursor',async()=>{
  const f=await fixture(),message=f.post('取りこぼさないで');
  const batch=f.nova.db.batch.bind(f.nova.db);let fail=true;
  f.nova.db.batch=async statements=>{if(fail){fail=false;throw new Error('D1 write failed');}return batch(statements);};
  await assert.rejects(f.nova.poll(),/D1 write failed/);
  assert.equal(await f.nova.sql('SELECT message_id FROM cursors WHERE channel_id=?','201').first(),null);
  await f.nova.poll();assert.equal((await f.take(f.nova)).id,'message:'+message.id);
});

test('a definite pre-send channel failure releases only its unused speech reservation',async()=>{
  const f=await fixture(),fetch=f.nova.fetch;let fail=true;
  f.nova.fetch=async(url,options={})=>{if(fail&&new URL(url).pathname==='/api/v10/channels/201'){fail=false;return new Response(null,{status:403});}return fetch(url,options);};
  const args={text:'送れるときに一度だけ',delivery_id:'preflight-failure'};
  await assert.rejects(f.nova.tool('talk_to_peer',args),/403/);
  assert.equal((await f.nova.sql('SELECT COUNT(*) AS n FROM conversation_sends').first()).n,0);
  assert.equal((await f.nova.tool('talk_to_peer',args)).sent,true);assert.equal(f.posts.length,1);
});

test('addressing only the peer in the same group withdraws its previous dual-addressed claim',async()=>{
  const f=await fixture(),first=f.post('<@20> <@30> 二人に聞きたい',{id:'10'},{mentions:[{id:'20'},{id:'30'}]});await f.atlas.poll();const old=await f.take(f.atlas);
  f.post('<@20> やっぱりNovaに聞きたい',{id:'10'},{mentions:[{id:'20'}],message_reference:{message_id:first.id}});await f.atlas.poll();
  assert.ok((await f.atlas.get(old.id)).cancelled_at);assert.equal((await f.atlas.tool('inbox')).length,0);
});

test('a stop during standalone send preflight fences the POST without blocking later human-led chat',async()=>{
  const f=await fixture(),fetch=f.nova.fetch;let stop=true;
  f.nova.fetch=async(url,options={})=>{
    if(stop&&new URL(url).pathname==='/api/v10/channels/201') { stop=false;await ingestConversation(f.nova,'201',f.post('止めて')); }
    return fetch(url,options);
  };
  await assert.rejects(f.nova.tool('talk_to_peer',{text:'今は話さない',delivery_id:'preflight-stop'}),/changed before sending/);
  assert.equal(f.posts.length,1);assert.equal((await f.nova.tool('list_sends'))[0].state,'cancelled');
  f.post('今なら話せるよ');await f.nova.poll();const turn=await f.take(f.nova);
  assert.equal((await f.nova.tool('talk_to_peer',{...turn,text:'それじゃ、話そう',delivery_id:'after-stop-human'})).sent,true);
});


test('chat send skips durably ingested history and duplicate receipts cause no writes',async()=>{
  const f=await fixture(),human=f.post('続きの話をしよう');
  await f.nova.poll(); const turn=await f.take(f.nova);
  const cursor=(await f.nova.sql('SELECT message_id FROM cursors WHERE channel_id=?','201').first()).message_id;
  assert.equal(cursor,human.id);
  let inserts=0;const sql=f.nova.sql.bind(f.nova);
  f.nova.sql=(query,...args)=>{if(query.startsWith('INSERT OR IGNORE INTO conversation_messages'))inserts++;return sql(query,...args);};
  assert.equal(await ingestConversation(f.nova,'201',human),false);assert.equal(inserts,0);
  const fetched=[],original=f.nova.fetch;
  f.nova.fetch=(url,opts)=>{fetched.push(new URL(url));return original(url,opts);};
  await f.nova.tool('collaborate',{action:'talk',id:turn.id,claim_token:turn.claim_token,text:'続けて話すね',delivery_id:'cursor-efficient'});
  const scans=fetched.filter(u=>u.searchParams.get('limit')==='100');
  assert.deepEqual(scans.map(u=>u.searchParams.get('after')), [String(BigInt(cursor)-1n)]);
  assert.equal(fetched.filter(u=>u.pathname.endsWith('/messages/'+human.id)).length,0);
  assert.equal(inserts,1); // Only the confirmed outgoing reply was ingested.
});
