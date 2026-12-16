import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D1 } from './helpers/d1.js';
import { sharedFixture } from './helpers/shared-fixture.js';
import { enforceToolPolicy } from '../src/tool-policy.js';

async function fixture(extraDatabases = {}) {
  const f = await sharedFixture(new D1(),new D1(),extraDatabases);
  const request = await f.create(f.nova);
  const args = {id:request.id,claim_token:request.claim_token};
  const policy = (value, extra={}) => f.nova.tool('administer',{action:'policy',...args,policy:value,...extra});
  const history = (extra={}) => f.nova.tool('inspect_bridge',{action:'policy',id:args.id,...extra});
  const restore = (version,extra={}) => f.nova.tool('administer',{action:'restore_policy',...args,version,...extra});
  const inspect = (bridge=f.nova) => bridge.tool('inspect_bridge',{action:'sends'});
  return {...f, args, policy, history, restore, inspect};
}

test('optional policies have no writes or Discord calls until configured and remain isolated by agent',async()=>{
  const f=await fixture(), count=()=>f.nova.db.db.prepare('SELECT total_changes() AS n').get().n;
  const before=count(), calls=f.calls.length;
  await f.inspect();
  assert.equal(f.calls.length,calls);
  assert.equal(count(),before);
  await f.policy({denied_tools:['inspect_bridge.sends']});
  await assert.rejects(f.inspect(), e=>e.status===403);
  assert.deepEqual(await f.inspect(f.atlas),[]);
  let settings=await f.history();
  assert.equal(settings.audit[0].decision,'denied');
  await f.restore(0);
  assert.deepEqual(await f.inspect(),[]);
  settings=await f.history();
  assert.equal(settings.version,2);
  assert.deepEqual(settings.value,{});
  await assert.rejects(f.policy({denied_tools:['made_up_tool']}),/Unknown/);
  await assert.rejects(f.policy({bot_hourly:2},{expected_version:1}),/changed/);
});

test('overlapping hourly limits admit only the available concurrent calls and can recover mid-hour',async()=>{
  const f=await fixture();
  f.nova.env.DISCORD_USER_IDS='11';
  await f.policy({bot_hourly:2,user_hourly:{10:1}});
  const raced=await Promise.allSettled([f.inspect(),f.inspect()]);
  assert.equal(raced.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(raced.find(r=>r.status==='rejected').reason.status,429);
  const msg=f.post('work',{id:'11'},{channel_id:'200'});
  await f.nova.save('message:'+msg.id,'message','200',msg.id,'11',{message:msg});
  const row=await f.nova.get('message:'+msg.id);
  await enforceToolPolicy(f.nova,'update_progress',{},row);
  await assert.rejects(enforceToolPolicy(f.nova,'update_progress',{},row),e=>e.status===429);
  await f.policy({bot_hourly:4});
  await f.inspect();
  assert.equal((await f.history()).audit.filter(e=>e.decision==='allowed').length,3);
});

test('policies cover target channels, thread parents and approved-action rechecks',async()=>{
  const f=await fixture();
  f.channels.push({id:'222',guild_id:'100',type:11,parent_id:'200',name:'thread'});
  await f.policy({denied_tools:['administer.pin']},{channel_id:'200'});
  await assert.rejects(enforceToolPolicy(f.nova,'set_pin',{channel_id:'222'}),e=>e.status===403);
  await enforceToolPolicy(f.nova,'set_pin',{channel_id:'202'});
  await f.policy({bot_hourly:1});
  const row=await f.nova.get(f.args.id);
  await enforceToolPolicy(f.nova,'delete_message',{channel_id:'200'},row);
  f.nova.executingApproval={name:'delete_message',requestId:row.id,revision:row.revision};
  await enforceToolPolicy(f.nova,'delete_message',{channel_id:'200'},row);
  await f.policy({bot_hourly:1,denied_tools:['administer.delete']});
  await assert.rejects(enforceToolPolicy(f.nova,'delete_message',{channel_id:'200'},row),e=>e.status===403);
});

test('owner claim, revision, atomic version and channel reception history are preserved',async()=>{
  const f=await fixture();
  const set=mode=>f.nova.tool('administer',{action:'channel_mode',channel_id:'200',mode});
  await set('explicit'); await set('off'); await set('off');
  const scope={kind:'mode',channel_id:'200'};
  const hist=await f.history(scope);
  assert.deepEqual(hist.history.map(v=>v.value),['off','explicit']);
  const restored=await f.restore(1,scope);
  assert.deepEqual([restored.version,restored.value],[3,'explicit']);
  await f.restore(0,scope);
  assert.equal((await f.nova.tool('inspect_bridge',{action:'channels'})).length,0);
  assert.equal((await f.history(scope)).version,4);
  const concurrent=await Promise.allSettled([f.policy({bot_hourly:3},{expected_version:0}),f.policy({bot_hourly:4},{expected_version:0})]);
  assert.equal(concurrent.filter(r=>r.status==='fulfilled').length,1);
  await assert.rejects(f.nova.tool('administer',{action:'policy',...f.args,claim_token:'wrong',policy:{}}),e=>e.status===409);
  await f.nova.sql('UPDATE requests SET revision=revision+1 WHERE id=?',f.args.id).run();
  await assert.rejects(f.policy({}),e=>e.status===409);
});

test('collaboration and mirrored topic overrides restore their prior effective values',async()=>{
  const f=await fixture();
  const switches={kind:'collaboration'};
  const first=await f.history(switches);
  assert.equal(first.value,true);
  await f.nova.tool('administer',{action:'collaboration',enabled:false,create_channels:false});
  assert.equal((await f.history(switches)).value,false);
  await f.restore(first.version,switches);
  assert.equal((await f.history(switches)).value,true);
  const topic=f.post('設計の相談');
  const { setTopicLead }=await import('../src/social-routing.js');
  const scope={kind:'topic',channel_id:'201',topic:topic.id};
  await setTopicLead(f.nova,'201',topic.id,'atlas');
  assert.equal((await f.history(scope)).value,'atlas');
  await new Promise(resolve=>setTimeout(resolve,3));
  await setTopicLead(f.nova,'201',topic.id,'nova');
  await new Promise(resolve=>setTimeout(resolve,3));
  assert.equal((await f.restore(1,scope)).value,'atlas');
  for (const bridge of [f.nova,f.atlas]) {
    assert.equal((await bridge.sql('SELECT primary_override FROM conversation_state WHERE channel_id=? AND group_id=?','201',topic.id).first()).primary_override,'30');
  }
  assert.deepEqual((await f.history(scope)).history.map(e=>e.value),['atlas','nova','atlas']);
});

test('an omitted spontaneous target still uses its configured bridge-channel policy',async()=>{
  const f=await fixture();
  await f.policy({denied_tools:['collaborate.talk']},{channel_id:'201'});
  await assert.rejects(enforceToolPolicy(f.nova,'talk_to_peer',{}),e=>e.status===403);
});

test('guild search applies per-hit and inherited tool denies with the same policy as explicit channel searches', async () => {
  const f=await fixture(), open='200', blocked='202', blockedParent='203', child='210';
  f.channels.push({id:child,type:11,guild_id:'100',parent_id:blockedParent});
  await f.policy({denied_tools:['inspect_bridge.search']},{channel_id:blocked});
  await f.policy({denied_tools:['inspect_bridge']},{channel_id:blockedParent});
  const candidateIds=[open,blocked,child];
  const discord=f.nova.discord.bind(f.nova);
  let limited;
  f.nova.discord=async(path,options)=>{
    if (path===limited) throw Object.assign(Error('Discord 429'),{discordStatus:429,retryAfterMs:1250});
    if(path.includes('/permissions/')) return {permissions:'66560'};
    if(path.includes('/messages/search?')) return {messages:candidateIds.map((channel_id,i)=>[{channel_id,id:String(i+400)}])};
    return discord(path,options);
  };
  const args={action:'search',...f.args,query:'sample'};
  const search = extra => f.nova.tool('inspect_bridge',{...args,...extra});
  assert.deepEqual((await search()).messages.map(hit=>hit.channel_id),[open]);
  await assert.rejects(search({channel_id:blocked}),e=>e.status===403);
  await assert.rejects(search({channel_id:child}),e=>e.status===403);
  limited='/channels/'+open; // Parent policy inspection itself is rate-limited.
  assert.deepEqual(await search(),{status:'rate_limited',retry_after:2});
  limited=null;
  await f.policy({bot_hourly:1});
  await search();
  await assert.rejects(search(),e=>e.status===429 && !e.discordStatus);
});

test('topic history and restore resolve a registered third Bot’s ID to its configured name', async () => {
  const f=await fixture({reviewer:new D1()});
  const topic=f.post('Design review');
  const scope={kind:'topic',channel_id:'201',topic:topic.id};
  const {writeTopicLead}=await import('../src/social-routing.js');
  await writeTopicLead(f.nova,'201',topic.id,'reviewer','01');
  await writeTopicLead(f.nova,'201',topic.id,'nova','02');
  assert.deepEqual((await f.history(scope)).history.map(v=>v.value),['nova','reviewer']);
  assert.equal((await f.restore(1,scope)).value,'reviewer');
  const mirror=await f.agents.reviewer.sql('SELECT primary_override FROM conversation_state WHERE channel_id=? AND group_id=?','201',topic.id).first();
  assert.equal(mirror.primary_override,'40');
});
