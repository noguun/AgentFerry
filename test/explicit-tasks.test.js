import test from 'node:test';
import assert from 'node:assert/strict';
import { D1 } from './helpers/d1.js';
import { sharedFixture } from './helpers/shared-fixture.js';
import { ingestConversation } from '../src/conversation.js';
import { toolDefinitions } from '../src/worker.js';

const tasks = async bot => (await bot.sql("SELECT * FROM requests WHERE source='message' ORDER BY message_id").all()).results;
for(const lang of ['en','ja']) for (const kind of ['ordinary','chat','public','thread']) test(lang+' explicit intake and retries in '+kind,async()=>{
  const en=lang==='en';
  const f=await sharedFixture(new D1(),new D1());
  if (en) delete f.bindings.BRIDGE_LANGUAGE;
  const channel_id=kind==='thread'?'208':'200';
  if(kind==='thread') f.channels.push({id:channel_id,guild_id:'100',type:11,name:'thread',parent_id:'200'});
  if(kind==='chat') f.bindings.SOCIAL_CHANNELS={'200':{guild_id:'100',primary:'nova'}};
  if(kind==='public') f.bindings.SOCIAL_PUBLIC_GUILD_ID='100';
  const post=(text,extra={})=>f.post(text,{id:'10'},{channel_id,...extra});
  const poll=async()=>{for(const id of ['nova','atlas'])await f.make(id).poll();};
  const plain=post('just chatting');
  for(const text of ['> task: no','`task: no`','```\nTASK: no\n```','a task: no','taskforce: no','> 依頼: no','some text 依頼：no','`依頼: no`','```\n依頼: no\n```','<@20> 依頼: fake','<@&20> 依頼: role']) post(text);
  post('<@20> work?',{mentions:[{id:'20'}]});
  post('',{message_snapshots:[{message:{content:'依頼: no'}}],message_reference:{type:1}});
  post('task: copied',{message_snapshots:[{message:{content:'task: copied'}}],message_reference:{type:1}});
  post('TASK: no',{author:{id:'97'}});
  post('依頼: no',{author:{id:'97'}});
  post('依頼: no',{webhook_id:'100'});
  post('依頼: no',{author:{id:'10',bot:true}});
  post('依頼: ');
  const first=post(en?' tAsK:first':' 依頼：first'),second=post(en?'TASK: first':'依頼: first');
  const targeted=post(en?'<@!30> Task: second':'<@!30> 依頼: second',{mentions:[{id:'30'}]});
  if(kind==='chat') assert.equal(await ingestConversation(f.nova,channel_id,first),false);
  await poll();
  plain.content='依頼: edited';
  first.content='依頼: changed later';
  await poll();
  const one=await tasks(f.nova),two=await tasks(f.atlas);
  assert.deepEqual(one.map(row=>row.message_id),[first.id,second.id]);
  assert.deepEqual(one.map(row=>JSON.parse(row.payload).message.content),['first','first']);
  assert.deepEqual(two.map(row=>row.message_id),[targeted.id]);
  assert.ok(f.posts.some(m=>m.author.bot && m.content.includes(en?'task:':'依頼:')));
  await f.nova.tool('administer',{action:'channel_mode',channel_id:'200',mode:'off'});
  post('依頼: disabled');
  post(en?'AdD: precise':'追加: precise',{message_reference:{message_id:first.id}});
  post(en?'CANcel':'キャンセル',{message_reference:{message_id:second.id}});
  await poll();
  const remaining=await tasks(f.nova);
  assert.equal(remaining.length,2);
  assert.equal(remaining[0].revision,1);
  assert.ok(remaining[1].cancelled_at);
});

test('an MCP client cannot promote chat to a task',()=>{
  const actions=toolDefinitions.find(t=>t.name==='collaborate').inputSchema.properties.action.enum;
  assert.ok(!actions.includes('promote'));
});

test('an unaddressed control in a shared channel cannot change one open task per bot',async()=>{
  const f=await sharedFixture(new D1(),new D1());
  const post=(content,extra={})=>f.post(content,{id:'10'},{channel_id:'200',...extra});
  const poll=async()=>{for(const id of ['nova','atlas']) await f.make(id).poll();};
  const a=post('<@20> 依頼: A',{mentions:[{id:'20'}]});
  const b=post('<@30> 依頼: B',{mentions:[{id:'30'}]});
  await poll();
  post('追加: unspecified');
  post('キャンセル');
  post('キャンセル',{message_reference:{message_id:b.id,channel_id:'999'}});
  await poll();
  for(const bot of [f.nova,f.atlas]) {
    const [row]=await tasks(bot);
    assert.equal(row.revision,0);
    assert.equal(row.cancelled_at,null);
  }
  post('追加: A only',{message_reference:{message_id:a.id}});
  post('キャンセル',{message_reference:{message_id:b.id}});
  await poll();
  const [first]=await tasks(f.nova),[second]=await tasks(f.atlas);
  assert.equal(first.revision,1);
  assert.equal(first.cancelled_at,null);
  assert.equal(second.revision,0);
  assert.ok(second.cancelled_at);
  assert.equal(f.posts.filter(message=>message.author.bot).length,2);
});
