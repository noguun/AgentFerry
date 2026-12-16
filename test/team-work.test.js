import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D1 } from './helpers/d1.js';
import { sharedFixture } from './helpers/shared-fixture.js';
import { ingestConversation } from '../src/conversation.js';
import { flushPeerOutbox, runCollaboration } from '../src/collaboration.js';

for (const leadFinishesFirst of [true, false]) test('parallel team merges one result; lead finishes first=' + leadFinishesFirst, async () => {
  const f = await sharedFixture(new D1(), new D1());
  const origin = await f.create();
  const deadline = new Date(Date.now() + 4 * 3600000).toISOString();
  const args = {action:'team', id:origin.id, claim_token:origin.claim_token, task:'Evaluate the proposal', role:'reviewer', deadline_at:deadline};
  const h = await f.nova.tool('collaborate', args);
  assert.equal(h.stop_current_work, false);
  assert.equal(h.expires_at, Date.parse(deadline));
  assert.equal((await f.nova.tool('collaborate',args)).handoff_id, h.handoff_id);
  const final = {id:origin.id,claim_token:origin.claim_token,complete:true,delivery_id:'team-answer-id',text:'Joint answer'};
  await assert.rejects(f.nova.tool('send_message',final), /Peer is still working/);
  await assert.rejects(f.nova.tool('complete_request',origin), /unresolved|Peer is still working/);
  assert.equal(f.posts.some(p=>p.content===final.text),false);
  if (leadFinishesFirst) {
    const checkpoint = await f.nova.tool('progress',{action:'checkpoint', id:origin.id, claim_token:origin.claim_token, phase:'done',text:'Local findings'});
    assert.equal(checkpoint.waiting_peer,true);
  }
  await flushPeerOutbox(f.nova, h.handoff_id); await f.drain();
  const child = await f.atlas.sql('SELECT request_id FROM peer_jobs WHERE id=?',h.handoff_id).first();
  const {read, claim_token} = await f.claim(f.atlas,child.request_id);
  assert.equal(read.handoff.role,'reviewer');
  assert.equal(read.origin_request.message_id, origin.read.message.id);
  await f.atlas.tool('collaborate',{action:'return',id:child.request_id,claim_token,result:'Make one change',review:'changes_requested'});
  await flushPeerOutbox(f.atlas, h.handoff_id); await f.drain();
  const merged = await f.nova.tool('read_request',{id:origin.id,...(leadFinishesFirst ? {claim:true} : {claim_token:origin.claim_token})});
  assert.equal(merged.handoff.review,'changes_requested');
  assert.equal(merged.parallel_handoff_id,undefined);
  assert.equal(merged.messages.filter(m=>m._bridge_source==='handoff_result').length,1);
  if (leadFinishesFirst) assert.equal(merged.checkpoint.text, 'Local findings');
  final.claim_token = merged.claim_token || origin.claim_token;
  await f.nova.tool('send_message',final);
  const sent = f.posts.filter(p=>p.content===final.text);
  assert.equal(sent.length,1);
  assert.equal((await f.nova.tool('send_message',final)).already_sent,true);
  await assert.rejects(f.nova.tool('send_message',{...final,delivery_id:'different-final-id'}),/team task already finished/);
  await assert.rejects(f.nova.tool('send_message',{...final,delivery_id:'different-long-final-id',text:'A'.repeat(2300)}),/team task already finished/);
  assert.equal(f.posts.filter(p=>p.content===final.text).length,1);
});

test('same original has one lead for a sequential team and immutable input on retry', async () => {
  const f = await sharedFixture(new D1(), new D1());
  const origin = await f.create();
  const row = await f.nova.get(origin.id);
  await f.atlas.save(row.id, row.source,row.channel_id,row.message_id,row.user_id,JSON.parse(row.payload));
  const peer = await f.claim(f.atlas, row.id);
  const run = (bridge, task) => bridge.tool('collaborate',{action:'team', id:task.id, claim_token:task.claim_token, mode:'sequential',task:'Collect findings'});
  const primary = await run(f.nova,origin);
  assert.equal(primary.stop_current_work,true);
  assert.equal((await run(f.atlas,peer)).assigned_to,'nova');
  assert.equal((await f.atlas.sql('SELECT COUNT(*) AS n FROM handoffs').first()).n,0);
  await assert.rejects(f.nova.tool('collaborate',{action:'team',id:origin.id,claim_token:origin.claim_token,mode:'parallel',task:'Collect findings'}),/immutable/);
});

test('neither the grouped nor the direct promotion operation can turn chat into work', async () => {
  const f = await sharedFixture(new D1(), new D1());
  const original = f.post('<@20> <@30> compare the options', {id:'10'}, {mentions:[{id:'20'},{id:'30'}]});
  const token = new Map();
  for (const bot of [f.nova, f.atlas]) {
    assert.equal(await ingestConversation(bot,'201',original),true);
    const read = await f.claim(bot,'message:'+original.id);
    token.set(bot,read.claim_token);
  }
  const id = 'message:'+original.id;
  for (const bot of [f.atlas,f.nova]) {
    const args={id,claim_token:token.get(bot)};
    await assert.rejects(bot.tool('collaborate',{action:'promote',...args}),/Invalid collaborate action/);
    await assert.rejects(bot.tool('promote_task',args));
    await assert.rejects(bot.tool('collaborate',{action:'team',task:'make work',...args}));
    assert.equal((await bot.get(id)).source,'conversation');
  }

});

test('a standalone deadline bounds claims, stops work and alerts once during ordinary maintenance', async () => {
  const f = await sharedFixture(new D1(), new D1());
  const {id,claim_token} = await f.create();
  const expires = Date.now()+60000, deadline_at = new Date(expires).toISOString();
  await f.nova.tool('progress',{action:'checkpoint',id,claim_token,phase:'plan',text:'Read the design',deadline_at});
  await f.nova.tool('renew_claim',{id,claim_token});
  assert.equal((await f.nova.get(id)).lease_until,expires);
  await f.nova.sql('UPDATE requests SET deadline_at=? WHERE id=?',Date.now()-1,id).run();
  assert.equal((await f.nova.tool('read_request',{id})).cancelled,true);
  await assert.rejects(f.nova.tool('renew_claim',{id,claim_token}), /deadline expired/);
  await runCollaboration(f.nova);
  await runCollaboration(f.nova);
  assert.ok((await f.nova.get(id)).cancelled_at);
  assert.equal((await f.nova.sql("SELECT COUNT(*) n FROM collaboration_alerts WHERE request_id=? AND reason='タスクの期限切れ'",id).first()).n,1);
  assert.equal(f.posts.filter(p=>p.embeds?.[0]?.title==='タスクの期限切れ').length,1);
});

async function explicitPublicTask() {
  const f = await sharedFixture(new D1(), new D1());
  const config = {'200':{guild_id:'100',primary:'nova'}};
  f.bindings.SOCIAL_CHANNELS = config;
  for (const bridge of [f.nova,f.atlas]) bridge.env.SOCIAL_CHANNELS = config;
  const original = f.post('<@20> 依頼: Please compare the two options.',{id:'10'}, {channel_id:'200',mentions:[{id:'20'}]});
  await f.nova.poll();
  const {id,claim_token} = await f.claim(f.nova,'message:'+original.id);
  const reply = (content, ref=original.id, author={id:'10'}) =>
    f.post(content,author,{channel_id:'200',message_reference:{type:0,channel_id:'200',message_id:ref}});
  return {...f,id,claim_token,original,reply};
}

for(const en of [false,true]) test((en?'en':'ja')+' public task checks a late explicit owner reply and stop before posting, even before Cron', async () => {
  const f = await explicitPublicTask();
  f.reply('Other person',f.original.id,{id:'11'});
  const addition = f.reply(en?'ADD: Include cost as well.':'追加: Include cost as well.');
  const args = {id:f.id,claim_token:f.claim_token,delivery_id:'explicit-final',text:'Stale result',complete:true};
  await assert.rejects(f.nova.tool('send_message',args),/cancelled or updated/);
  const read = await f.nova.tool('read_request',{id:f.id,claim_token:f.claim_token});
  assert.equal(read.messages.at(-1).content,addition.content);
  assert.equal(read.revision,1);
  f.reply(en?'Cancel':'キャンセル',addition.id);
  await assert.rejects(f.nova.tool('send_message',{...args,text:'Updated result'}),/cancelled or updated/);
  assert.ok((await f.nova.get(f.id)).cancelled_at);
  assert.equal(f.posts.filter(p=>p.author.bot && p.channel_id==='200').length,0);
  assert.equal((await f.nova.sql('SELECT COUNT(*) n FROM message_sends WHERE request_id=?',f.id).first()).n,0);
});

test('normal polling takes a explicit owner reply once and does not create a second task on the lead', async () => {
  const f = await explicitPublicTask();
  const extra = f.reply('追加：Compare maintenance as well');
  await f.nova.poll();
  const read = await f.nova.tool('read_request',{id:f.id,claim_token:f.claim_token});
  assert.equal(read.messages.filter(m=>m.id===extra.id).length,1);
  assert.equal(await f.nova.sql('SELECT id FROM requests WHERE message_id=?',extra.id).first(),null);
  await f.nova.tool('send_message',{id:f.id,claim_token:f.claim_token,delivery_id:'updated-explicit',text:'Updated cost and maintenance.',complete:true});
  assert.equal(f.posts.filter(p=>p.content==='Updated cost and maintenance.').length,1);
});

test('a explicit owner stop also prevents a delegated publication before the next poll', async () => {
  const f = await explicitPublicTask();
  const assignment = await f.nova.tool('collaborate',{action:'team',id:f.id,claim_token:f.claim_token,task:'Prepare the cost table'});
  await flushPeerOutbox(f.nova,assignment.handoff_id); await f.drain();
  const child = await f.atlas.sql('SELECT request_id FROM peer_jobs WHERE id=?',assignment.handoff_id).first();
  const read = await f.claim(f.atlas,child.request_id);
  f.reply('中止');
  const delivery = read.read.origin_request.delivery;
  await assert.rejects(f.atlas.tool('send_message',{id:child.request_id,claim_token:read.claim_token,
    channel_id:'200',text:'Outdated table',delivery_id:delivery.delivery_id}),/stopped/);
  assert.ok((await f.nova.get(f.id)).cancelled_at);
  assert.equal(f.posts.filter(p=>p.content==='Outdated table').length,0);
});

test('competing multipart team finals reserve one logical delivery before either first chunk', async () => {
  const f = await sharedFixture(new D1(),new D1());
  const {id,claim_token} = await f.create();
  await f.nova.sql("UPDATE requests SET payload=json_set(payload,'$.team_task',1) WHERE id=?",id).run();
  const final = (letter) => f.nova.tool('send_message',{id,claim_token,delivery_id:'team-final-'+letter,text:letter.repeat(2500),complete:true});
  const results = await Promise.allSettled([final('A'),final('B')]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);
  const chunks = f.posts.filter(p=>p.channel_id==='200'&&p.author.bot);
  assert.equal(chunks.length,2);
  assert.equal(new Set(chunks.map(p=>p.content[0])).size,1);
});
