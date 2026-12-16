import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Bridge} from '../src/worker.js';
import {D1} from './helpers/d1.js';
import {guildCommands, ensureBridgeCommand, registrationHealth} from '../src/commands.js';
import {principal} from '../src/events.js';
import {readyRequests} from '../src/inbox.js';
import {pauseIntake,resumeIntake,intakePaused} from '../src/bridge-controls.js';
import {fixture as socialFixture} from './helpers/social.js';
import {ingestConversation} from '../src/conversation.js';
import {pollReception,modeFor} from '../src/workflow.js';

async function fixture() {
  const pair = await crypto.subtle.generateKey('Ed25519',true,['sign','verify']);
  const bytes = new TextEncoder(), key=Buffer.from(await crypto.subtle.exportKey('raw',pair.publicKey)).toString('hex');
  const calls=[], make=(agent,app)=>new Bridge({
    DB:new D1(),DISCORD_CHANNEL_MODE:'guild',DISCORD_GUILD_ID:'100',DISCORD_USER_ID:'10',DISCORD_USER_IDS:'11',BRIDGE_AGENT:agent,BRIDGE_COMMAND_OWNER:agent==='nova',
    DISCORD_APPLICATION_ID:app,DISCORD_PUBLIC_KEY:key,DISCORD_BOT_TOKEN:'test',MCP_TOKEN:agent+'-test'
  },async (url,options={})=>{
    const p=new URL(url).pathname.replace('/api/v10',''),method=options.method||'GET';
    calls.push({agent,p,method,body:options.body && JSON.parse(options.body)});
    if (method!=='GET') return Response.json({id:'450'});
    if (p==='/channels/200') return Response.json({id:'200',guild_id:'100',type:0});
    if (p==='/channels/200/messages') return Response.json([]);
    throw new Error('Unexpected test path '+p);
  });
  const nova=make('nova','20'),atlas=make('atlas','30');
  const ctx={controlBridges(target){return [nova,atlas].filter(b=>!target || b.env.BRIDGE_AGENT===target);},waitUntil(){}};
  nova.ctx=atlas.ctx=ctx;
  async function signed(data,b=nova,user='10'){
    const whole={locale:'ja',id:'500',application_id:b.env.DISCORD_APPLICATION_ID,guild_id:'100',channel_id:'200',member:{user:{id:user}},...data};
    const body=JSON.stringify(whole), timestamp=String(Math.floor(Date.now()/1000));
    const signature=Buffer.from(await crypto.subtle.sign('Ed25519',pair.privateKey,bytes.encode(timestamp+body))).toString('hex');
    return (await b.interaction(new Request('https://example.test/interactions',{method:'POST',
      headers:{'x-signature-ed25519':signature,'x-signature-timestamp':timestamp},body}))).json();
  }
  const cmd=(name,options={},id='500',b=nova,user='10')=>signed({id,type:2,
    data:{name:'bridge',options:[{name,options:Object.entries(options).map(([name,value])=>({name,value}))}]}},b,user);
  const click=(decision,approval,user='10',channel_id='200')=>signed({type:3,channel_id,
    data:{custom_id:'bridge:'+decision+':'+approval},message:{author:{id:'20'}}},nova,user);
  return {nova,atlas,calls,cmd,click,signed};
}
test('signed pause and resume select both or one bot and exclude messages received during a paused interval',async()=>{
  const {cmd,signed,nova,atlas}=await fixture();
  const task={type:2,data:{name:'task',options:[{name:'text',value:'work'}]}};
  assert.match((await cmd('pause')).data.content,/nova[\s\S]*atlas/);
  assert.match((await signed({...task,id:'510'})).data.content,/一時停止/);
  for(const locale of ['en-US','de',undefined]) {
    const reply=await signed({...task,id:'511',locale,guild_locale:'en-GB'});
    assert.match(reply.data.content,/paused/);
    assert.equal(reply.data.flags,64);
  }
  assert.match((await cmd('resume',{target:'nova'},'520')).data.content,/再開/);
  assert.equal(await modeFor(nova,'200'),'explicit');
  assert.equal(await modeFor(atlas,'200'),'off');
  assert.equal(await intakePaused(nova,'200','510'),true);
  assert.equal((await pollReception(nova,'200',null,[{id:'510'},{id:'525'}])).pauses.length,1);
  assert.equal((await signed({...task,id:'530'})).type,5);
  await cmd('pause',{},'500');  // signed replay after resume
  assert.equal(await modeFor(nova,'200'),'explicit');
  assert.match((await cmd('resume',{},'540',nova,'11')).data.content,/所有者/);
  assert.equal(await modeFor(atlas,'200'),'off');
});
test('stop requires explicit disambiguation and replays cannot affect newer tasks',async()=>{
  const {nova,cmd}=await fixture();
  for (const n of ['400','405']) await nova.save('message:'+n,'message','200',n,'10',{message:{}});
  assert.match((await cmd('stop',{target:'nova'})).data.content,/指定/);
  assert.match((await cmd('stop',{id:'400'},'501')).data.content,/停止しました/);
  assert.ok((await nova.get('message:400')).cancelled_at);
  assert.equal((await nova.get('message:405')).cancelled_at,null);
  await cmd('stop',{target:'nova'},'502');
  await nova.save('message:550','message','200','550','10',{message:{}});
  await cmd('stop',{target:'nova'},'502');
  assert.equal((await nova.get('message:550')).cancelled_at,null);
});
test('only the owner in the original channel can approve exactly once; cancellation and stale revision invalidate cards',async()=>{
  const {nova,click,calls}=await fixture();
  async function propose(n){
    const id='message:'+n;
    await nova.save(id,'message','200',n,'10',{message:{},context_cached:1});
    const {claim_token}=await nova.tool('claim_request',{id});
    const args={id,claim_token,channel_id:'200',message_id:'402',reason:'requested'};
    const one=await nova.tool('delete_message',args),two=await nova.tool('delete_message',args);
    assert.equal(two.approval_id,one.approval_id);
    assert.ok(!(await nova.sql('SELECT args FROM operation_approvals WHERE id=?',one.approval_id).first()).args.includes(claim_token));
    return {id,a:one.approval_id};
  }
  await nova.sql(`INSERT INTO subscriptions(id,principal_id,name,channel_id,user_id,url,secret,expires_at,verified_until)
    VALUES('s',?,'discord.request.created','guild:100','10','https://example.test/events','fixture',?,?)`,
    await principal(nova.env),Date.now()+3600000,Date.now()+3600000).run();
  const first=await propose('310');
  assert.match((await click('approve',first.a,'11')).data.content,/権限/);
  assert.match((await click('approve',first.a,'10','201')).data.content,/失効/);
  await nova.sql('UPDATE requests SET lease_until=0 WHERE id=?',first.id).run();
  assert.deepEqual(await readyRequests(nova),[]);
  assert.equal((await nova.tool('claim_request',{id:first.id})).claimed,false);
  assert.equal((await nova.tool('read_request',{id:first.id,detail:'compact'})).last_approval.decision,'pending');
  const scheduled=await nova.sql("SELECT next_at,generation FROM outbox WHERE id=? AND subscription_id='s'",first.id).first();
  assert.equal(scheduled.next_at,(await nova.sql('SELECT expires_at FROM operation_approvals WHERE id=?',first.a).first()).expires_at);
  assert.match((await click('approve',first.a)).data.content,/実行しました/);
  assert.match((await click('approve',first.a)).data.content,/既に/);
  assert.equal((await nova.sql("SELECT generation FROM outbox WHERE id=? AND subscription_id='s'",first.id).first()).generation,scheduled.generation+1);
  const after=await nova.tool('read_request',{id:first.id,claim:true});
  assert.equal(after.claimed,true);
  assert.equal(after.last_approval.decision,'approved');
  const second=await propose('311');
  assert.match((await click('deny',second.a)).data.content,/拒否/);
  await click('approve',second.a);
  const third=await propose('312');
  await nova.sql('UPDATE requests SET revision=revision+1 WHERE id=?',third.id).run();
  assert.match((await click('approve',third.a)).data.content,/変更/);
  await nova.sql('UPDATE requests SET lease_until=0 WHERE id=?',third.id).run();
  assert.ok((await readyRequests(nova)).some(r=>r.id===third.id));
  assert.equal((await nova.tool('read_request',{id:third.id,detail:'compact'})).last_approval.decision,'superseded');
  const last=await propose('313');
  await nova.sql('UPDATE requests SET cancelled_at=1 WHERE id=?',last.id).run();
  await click('approve',last.a);
  assert.equal(calls.filter(c=>c.method==='DELETE').length,1);
  assert.equal(calls.filter(c=>c.body?.components).length,4);
});
test('only Nova registers /bridge and repeated registration checks avoid HTTP traffic',async()=>{
  const {nova,atlas,calls}=await fixture();
  for (const bot of [nova,atlas]) bot.env.BRIDGE_COMMAND_REVISION='1';
  assert.deepEqual(guildCommands('atlas').map(c=>c.name),['task']);
  assert.deepEqual(guildCommands('nova',true).map(c=>c.name),['task','bridge']);
  assert.equal((await registrationHealth(nova)).state,'pending');
  await Promise.all([ensureBridgeCommand(nova),ensureBridgeCommand(nova),ensureBridgeCommand(atlas)]);
  await ensureBridgeCommand(nova);
  assert.equal((await registrationHealth(nova)).state,'registered');
  assert.equal(calls.filter(c=>c.p.endsWith('/commands')).length,1);
});

test('reverse pause/resume delivery, interrupted multi-agent work and additional users preserve scope',async()=>{
  const {cmd,nova,atlas}=await fixture();
  await cmd('resume',{},'800');
  const original=atlas.db.batch.bind(atlas.db);
  atlas.db.batch=async()=>{throw new Error('temporary');};
  await cmd('pause',{},'700');
  assert.equal((await nova.sql("SELECT result FROM bridge_command_runs WHERE interaction_id='700'").first()).result,null);
  atlas.db.batch=original;
  assert.match((await cmd('pause',{},'700')).data.content,/atlas/);
  for (const b of [nova,atlas]) {
    assert.equal(await intakePaused(b,'200','750'),true);
    assert.equal(await intakePaused(b,'200','850'),false);
  }
  for (const [n,user] of [['600','10'],['601','11'],['602','11']]) await nova.save('message:'+n,'message','200',n,user,{message:{}});
  assert.match((await cmd('stop',{id:'600'},'810',nova,'11')).data.content,/ありません/);
  assert.match((await cmd('stop',{id:'601'},'811',nova,'11')).data.content,/停止しました/);
  assert.match((await cmd('stop',{id:'602'},'812')).data.content,/停止しました/);
  assert.equal((await nova.get('message:600')).cancelled_at,null);
  for (const n of ['601','602']) assert.ok((await nova.get('message:'+n)).cancelled_at);
});

test('a finished first turn remains a stop handle for later turns in the same topic',async()=>{
  const {cmd,nova}=await fixture(), owner=await principal(nova.env);
  const payload={message:{},conversation:{group_id:'301',scope_key:'topic'}};
  await nova.sql("INSERT INTO conversation_state(scope_key,channel_id,principal_id,cursor_id,baseline_order,group_id) VALUES('topic','200',?,'0','0','301')",owner).run();
  await nova.save('message:301','conversation','200','301','10',payload);
  await nova.sql("UPDATE requests SET status='done' WHERE id='message:301'").run();
  await nova.save('message:302','conversation','200','302','10',payload);
  assert.match((await cmd('stop',{id:'message:301'},'750')).data.content,/停止しました/);
  assert.ok((await nova.get('message:302')).cancelled_at);
});

test('the configured third agent registers /bridge and custom agent names appear on /task',async()=>{
  const {nova,calls}=await fixture();
  nova.env.BRIDGE_AGENT='haru'; nova.env.BRIDGE_COMMAND_OWNER=true; nova.env.BRIDGE_COMMAND_REVISION='third';
  assert.deepEqual(guildCommands('nova',false).map(c=>c.name),['task']);
  const [task,control]=guildCommands('haru',true,'ハル');
  assert.match(task.description,/ハル/);
  function localized(command) {
    assert.ok(command.description.length<=100);
    assert.match(command.description,/[A-Za-z]/);
    assert.match(command.description_localizations.ja,/[ぁ-んァ-ン一-龯]/);
    command.options?.forEach(localized);
  }
  localized(task);
  localized(control);
  assert.ok(control.options.flatMap(s=>s.options).every(o=>!o.choices));
  await ensureBridgeCommand(nova);
  assert.equal((await registrationHealth(nova)).state,'registered');
  assert.equal(calls.filter(c=>c.p.endsWith('/commands')).length,1);
});

test('approval expiry wakes the request and an interrupted approved click safely resumes its action',async()=>{
  const {nova,click,calls}=await fixture();
  async function propose(n) {
    const id='message:'+n;
    await nova.save(id,'message','200',n,'10',{message:{},context_cached:1});
    const {claim_token}=await nova.tool('claim_request',{id});
    const card=await nova.tool('delete_message',{id,claim_token,channel_id:'200',message_id:'410',reason:'requested'});
    return {id,card:card.approval_id};
  }
  const first=await propose('320');
  await nova.sql('UPDATE requests SET lease_until=0 WHERE id=?',first.id).run();
  await nova.sql('UPDATE operation_approvals SET expires_at=? WHERE id=?',Date.now()-1,first.card).run();
  assert.ok((await readyRequests(nova)).some(r=>r.id===first.id));
  assert.equal((await nova.tool('read_request',{id:first.id,claim:true,detail:'compact'})).last_approval.decision,'expired');
  assert.match((await click('approve',first.card)).data.content,/失効/);
  const second=await propose('321'), original=nova.tool.bind(nova);
  nova.tool=async(name,args)=>{if (name==='delete_message') throw Error('interrupted before operation');return original(name,args);};
  await click('approve',second.card);
  assert.equal((await nova.sql('SELECT state FROM operation_approvals WHERE id=?',second.card).first()).state,'approved');
  nova.tool=original;
  assert.match((await click('approve',second.card)).data.content,/実行しました/);
  assert.match((await click('approve',second.card)).data.content,/既に/);
  assert.equal(calls.filter(c=>c.method==='DELETE').length,1);
});

test('a temporary intake pause admits no new speech but claimed replies can finish',async()=>{
  const f=await socialFixture();
  f.post('first question'); await f.nova.poll();
  const turn=await f.take(f.nova);
  await pauseIntake(f.nova,'201','1002');
  const later=f.post('later during pause');
  await assert.rejects(f.nova.tool('talk_to_peer',{text:'unprompted',delivery_id:'pause-spontaneous'}),/disabled/);
  assert.ok((await f.nova.tool('talk_to_peer',{...turn,text:'answer to first question',delivery_id:'pause-existing'})).sent);
  await resumeIntake(f.nova,'201','1010');
  assert.equal(await ingestConversation(f.nova,'201',later),false);
});

test('explicit setup removes only the former registrar’s Bridge command',async()=>{
  const {atlas}=await fixture(), changes=[];
  const prior=guildCommands('nova',true).find(c=>c.name==='bridge');
  atlas.discord=async(path,options={})=>{
    if (path==='/users/@me') return {id:'30',bot:true};
    if (path==='/guilds/100') return {id:'100'};
    changes.push([options.method || 'GET',path]);
    if (options.method==='POST') return {id:'90'};
    if (options.method==='DELETE') return null;
    return [{id:'91',type:1,name:'other'},{...prior,id:'93',type:2},{...prior,id:'94',description:'Other application command'}, {...prior,id:'92'}];
  };
  assert.equal((await atlas.setupDiscord()).task_registered,false);
  assert.deepEqual(changes,[]);
  assert.equal((await atlas.setupDiscord({register_task:true})).bridge_removed,true);
  assert.deepEqual(changes.map(([method,path])=>[method,path.split('/').at(-1)]),[['POST','commands'],['GET','commands'],['DELETE','92']]);
});

test('a registered but unavailable bot remains visible and a signed pause finishes after repair',async()=>{
  const {nova,atlas,cmd}=await fixture();
  const agents=[nova,atlas];
  nova.ctx.controlAgentIds=()=>['nova','atlas','haru'];
  nova.ctx.controlBridges=target=>agents.filter(b=>!target || b.env.BRIDGE_AGENT===target);
  assert.match((await cmd('pause',{},'840')).data.content,/haru/);
  assert.ok(await intakePaused(atlas,'200','845'));
  assert.equal((await nova.sql("SELECT result FROM bridge_command_runs WHERE interaction_id='840'").first()).result,null);
  assert.match((await cmd('status',{},'850')).data.content,/haru/);
  await nova.save('message:820','message','200','820','10',{message:{}});
  assert.match((await cmd('stop',{id:'820'},'855')).data.content,/停止しました[\s\S]*haru/);
  assert.ok((await nova.get('message:820')).cancelled_at);
  const haru=new Bridge({...atlas.env,BRIDGE_AGENT:'haru',DB:new D1()});
  agents.push(haru);
  await haru.save('message:820','message','200','820','10',{message:{}});
  assert.match((await cmd('stop',{id:'820'},'855')).data.content,/停止しました/);
  assert.ok((await haru.get('message:820')).cancelled_at);
  assert.match((await cmd('pause',{},'840')).data.content,/haru：新規受付を一時停止/);
  assert.ok(await intakePaused(haru,'200','845'));
  nova.ctx.controlAgentIds=()=>['nova','atlas'];
  assert.match((await cmd('resume',{target:'haru'},'860')).data.content,/このチャンネル/);
  assert.ok(await intakePaused(haru,'200','870'));
});

test('queue shows oldest open tasks privately, scoped by channel, allowed user, agent and principal',async()=>{
  const {nova,cmd,calls}=await fixture();
  const queue=guildCommands('nova',true).find(c=>c.name==='bridge').options.find(s=>s.name==='queue');
  assert.equal(queue.options.find(o=>o.name==='page').min_value,1);
  for (let i=1;i<=13;i++) {
    await nova.save('message:'+i,'message',i===7?'201':'200',String(i),i===8?'77':'10',{message:{content:'private body'}});
    await nova.sql("UPDATE requests SET created_at=? WHERE id=?",i*1000,'message:'+i).run();
  }
  await nova.sql("UPDATE requests SET cancelled_at=1 WHERE id='message:9'").run();
  await nova.sql("UPDATE requests SET deadline_at=1 WHERE id='message:10'").run();
  await nova.sql("UPDATE requests SET status='done' WHERE id='message:11'").run();
  await nova.sql("UPDATE requests SET principal_id='other' WHERE id='message:12'").run();
  await nova.sql("UPDATE requests SET scope_channel_id='other' WHERE id='message:13'").run();
  await nova.sql("UPDATE requests SET status='claimed',lease_until=?,claim_token='private claim' WHERE id='message:1'",Date.now()+60000).run();
  await nova.sql("UPDATE requests SET status='waiting_peer' WHERE id='message:2'").run();
  await nova.sql("UPDATE requests SET status='sending' WHERE id='message:3'").run();
  const one=(await cmd('queue',{target:'nova'})).data;
  assert.equal(one.flags,64);
  assert.match(one.content,/作業中.*message:1.*<t:1:R>\n他のBot.*message:2/);
  assert.match(one.content,/要確認.*message:3/);
  assert.match(one.content,/page:2/);
  assert.doesNotMatch(one.content,/private|atlas|message:6/);
  const two=(await cmd('queue',{page:2})).data.content;
  assert.deepEqual(two.match(/message:\d+/g),['message:6']);
  assert.match(two,/atlas.*\nこのページ/);
  assert.match((await cmd('queue',{target:'atlas'})).data.content,/未完了の依頼はありません/);
  assert.match((await cmd('queue',{page:0})).data.content,/ページ番号/);
  assert.match((await cmd('queue',{},'508',nova,'11')).data.content,/所有者/);
  assert.equal((await nova.get('message:1')).claim_token,'private claim');
  assert.equal(calls.length,0);
});

test('queue gives a target hint without truncating a task ID in large bot lists',async()=>{
  const {nova,cmd}=await fixture();
  nova.ctx.controlBridges=()=>Array(12).fill(nova);
  for (let i=1;i<=5;i++) {
    const n='12345678901234567'+i;
    await nova.save('message:'+n,'message','200',n,'10',{message:{}});
  }
  const {content}=(await cmd('queue')).data;
  assert.ok(content.length<=1990);
  assert.match(content,/target/);
  assert.match(content,/message:/);
  assert.doesNotMatch(content,/message:(?![0-9]{18}`)/);
});

test('signed /task and parent mode obey off independently of chat',async()=>{
  const {nova,signed}=await fixture();
  const task={id:'600',type:2,data:{name:'task',options:[{name:'text',value:'review'}]}};
  const set=mode=>nova.tool('administer',{action:'channel_mode',channel_id:'200',mode});
  await set('off');
  assert.match((await signed(task)).data.content,/停止/);
  assert.match((await signed({...task,channel_id:'201',channel:{parent_id:'200'}})).data.content,/停止/);
  assert.equal((await nova.tool('inbox')).length,0);
  await set('explicit');
  assert.equal((await signed({...task,id:'601'})).type,5);
  await signed({...task,id:'601'});
  assert.equal((await nova.tool('inbox')).length,1);
});

test('localized approvals follow request locale and button clicks follow the interacting user',async()=>{
  const {nova,signed,calls}=await fixture();
  for(const [locale,n,title,notice] of [['en-US','611',/Approve action/,/owner/],['ja','612',/承認/,/所有者/]]) {
    const id='message:'+n;
    nova.env.BRIDGE_LANGUAGE=locale==='ja'?'en':'ja';
    await nova.save(id,'message','200',n,'10',{message:{},context_cached:1,locale});
    const {claim_token}=await nova.tool('claim_request',{id});
    const proposal=await nova.tool('delete_message',{id,claim_token,channel_id:'200',message_id:'402',reason:'example'});
    assert.match(proposal.instructions,notice);
    assert.match(calls.findLast(c=>c.body?.components)?.body.embeds[0].title,title);
    const decision=await signed({type:3,id:n,locale:'en-US',data:{custom_id:'bridge:deny:'+proposal.approval_id},message:{author:{id:'20'}}});
    assert.match(decision.data.content,/Denied/);
    assert.equal(calls.filter(c=>c.method==='DELETE').length,0);
  }
});
