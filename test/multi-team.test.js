import {test} from 'node:test';
import assert from 'node:assert/strict';
import {D1} from './helpers/d1.js';
import {sharedFixture} from './helpers/shared-fixture.js';
import {flushPeerOutbox, ingestPeer, runCollaboration} from '../src/collaboration.js';

const fixture = () => sharedFixture(new D1(),new D1(),{haru:new D1(),aki:new D1()});
const states = async (bridge,id) => (await bridge.sql('SELECT recipient,state FROM handoffs WHERE parent_id=? ORDER BY position',id).all()).results.map(r=>[r.recipient,r.state]);

async function child(f,group,agent) {
  const {handoff_id} = group.handoffs.find(h=>h.agent===agent);
  const bridge=f.agents[agent];
  const job=await bridge.sql('SELECT request_id FROM peer_jobs WHERE id=?',handoff_id).first();
  assert.ok(job,agent+' should receive the assignment');
  return {handoff_id,bridge,...await f.claim(bridge,job.request_id)};
}
async function finish(f,task,result,review) {
  await task.bridge.tool('collaborate',{action:'return',id:task.id,claim_token:task.claim_token,result,review});
  await flushPeerOutbox(task.bridge,task.handoff_id);
  await f.drain();
}

test('parallel branches share one immutable dispatch, can return concurrently, and wake once after all settle', async()=>{
  const f=await fixture(), original=await f.create();
  const unassigned=await f.create(f.agents.haru);
  await assert.rejects(f.agents.haru.tool('collaborate',{...unassigned,action:'delegate',task:'Review'}),/Choose a configured recipient/);
  const args={...original,action:'team',max_rounds:6,members:[
    {agent:'aki',task:'Verify counts',role:'reviewer'},{agent:'haru',task:'Check structure'},{agent:'atlas',task:'Check context'}
  ]};
  const [group,replay] = await Promise.all([f.nova.tool('collaborate',args),f.nova.tool('collaborate',{...args,members:[...args.members].reverse()})]);
  assert.deepEqual(group.handoffs.map(h=>h.handoff_id),replay.handoffs.map(h=>h.handoff_id));
  assert.equal(group.max_rounds,6);
  await assert.rejects(f.nova.tool('collaborate',{...args,members:[{agent:'haru',task:'Edited task'}]}),/immutable/);
  await f.nova.tool('progress',{...original,action:'checkpoint',phase:'done',text:'Lead result'});
  await flushPeerOutbox(f.nova,group.handoffs.map(h=>h.handoff_id)); await f.drain();
  const [aki,haru,atlas]=await Promise.all(['aki','haru','atlas'].map(key=>child(f,group,key)));
  assert.equal(haru.read.message.content,'Check structure');
  assert.equal(atlas.read.message.content,'Check context');
  assert.equal(aki.read.handoff.role,'reviewer');
  assert.equal(aki.read.message.content,'Verify counts');
  await finish(f,aki,'Counts checked','approve');
  assert.equal((await f.nova.get(original.id)).status,'waiting_peer');
  assert.equal((await haru.bridge.ctx.readHandoffOrigin(haru.id,{stateOnly:true})).revision,haru.read.origin_request.revision);
  await Promise.all([finish(f,haru,'Structure OK','approve'),finish(f,atlas,'More context needed','changes_requested')]);
  const merged=await f.claim(f.nova,original.id);
  assert.equal(merged.read.revision,1);
  assert.deepEqual(merged.read.handoffs.map(h=>[h.agent,h.result]),[['aki','Counts checked'],['atlas','More context needed'],['haru','Structure OK']]);
  const results=f.posts.filter(p=>p.embeds?.[0]?.footer?.text && JSON.parse(p.embeds[0].fields[0].value).kind==='result');
  let duplicateWakes=0;
  for (const post of results) await ingestPeer(f.nova,'201',post,()=>{duplicateWakes++;});
  assert.equal(duplicateWakes,0);
  assert.equal((await f.nova.get(original.id)).revision,1);
  const output={...merged,complete:true,delivery_id:'one-team-final',text:'Joint review'};
  const send=()=>f.nova.tool('send_message',output);
  const attempts=await Promise.allSettled([send(),send()]);
  assert.ok(attempts.some(attempt=>attempt.status==='fulfilled'));
  const receipt=await send();
  assert.equal(receipt.already_sent,true);
  for (const attempt of attempts) {
    if (attempt.status==='rejected') assert.equal(attempt.reason.status,409);
    else assert.equal(attempt.value.message_id,receipt.message_id);
  }
  assert.deepEqual(f.posts.filter(p=>p.content==='Joint review').map(p=>p.id),[receipt.message_id]);
});

test('sequential branches pass prior results in order, skip blocked dependencies, and retain finished work',async()=>{
  const f=await fixture(), original=await f.create();
  const args={...original,action:'team',mode:'sequential',task:'Review',members:['haru','aki','atlas'].map(agent=>({agent}))};
  const group=await f.nova.tool('collaborate',args);
  await flushPeerOutbox(f.nova,group.handoffs.map(h=>h.handoff_id)); await f.drain();
  assert.deepEqual(await states(f.nova,original.id),[['haru','waiting'],['aki','scheduled'],['atlas','scheduled']]);
  assert.equal((await f.agents.aki.sql('SELECT COUNT(*) AS n FROM peer_jobs').first()).n,0);
  const first=await child(f,group,'haru');
  await finish(f,first,'Initial structure','approve');
  assert.equal((await f.nova.get(original.id)).status,'waiting_peer');
  const second=await child(f,group,'aki');
  assert.deepEqual(second.read.origin_request.previous_results.map(r=>({...r})),[{agent:'haru',result:'Initial structure',review:'approve'}]);
  await finish(f,second,'Missing data','blocked');
  assert.deepEqual(await states(f.nova,original.id),[['haru','returned'],['aki','returned'],['atlas','skipped']]);
  assert.equal((await f.claim(f.nova,original.id)).read.handoffs.length,3);
  assert.equal((await f.atlas.sql('SELECT COUNT(*) AS n FROM peer_jobs').first()).n,0);
});

test('a failed parallel delivery leaves unrelated work running; the parent sees the uncertainty',async()=>{
  const f=await fixture(), original=await f.create();
  const group=await f.nova.tool('collaborate',{...original,action:'team',task:'Verify',members:[{agent:'haru'},{agent:'aki'}]});
  await f.nova.tool('progress',{...original,action:'checkpoint',phase:'done',text:'Ready'});
  const aki=group.handoffs.find(h=>h.agent==='aki');
  await f.nova.sql("UPDATE peer_outbox SET state='failed',last_error='network_error' WHERE id=?",aki.handoff_id+':task').run();
  await runCollaboration(f.nova); await f.drain();
  assert.equal((await f.nova.get(original.id)).status,'waiting_peer');
  const haru=await child(f,group,'haru');
  await finish(f,haru,'Checked','approve');
  assert.deepEqual(await states(f.nova,original.id),[['aki','unknown'],['haru','returned']]);
  assert.equal((await f.claim(f.nova,original.id)).read.revision,1);
});

test('owner slash dispatch uses verified command text, explicit recipient and sender-specific cancellation',async()=>{
  const f=await fixture(), id='interaction:9911';
  const payload={message:{content:'Source from /task',attachments:[]},context:[],context_cached:1,application_id:'20',interaction_token:'fixture-secret'};
  await f.nova.save(id,'interaction','200',null,'10',payload);
  const parent=await f.claim(f.nova,id);
  const group=await f.nova.tool('collaborate',{...parent,action:'delegate',task:'Check original',recipient:'aki'});
  await flushPeerOutbox(f.nova,group.handoff_id); await f.drain();
  const task=await child(f,group,'aki');
  assert.equal(task.read.origin_request.source,'interaction');
  assert.deepEqual(task.read.origin_request.messages.map(m=>m.content),['Source from /task']);
  assert.ok(!JSON.stringify(task.read).includes('fixture-secret'));
  const post=structuredClone(f.posts.find(p=>p.embeds?.[0]?.footer?.text));
  const m=JSON.parse(post.embeds[0].fields[0].value);
  post.author={id:'40',bot:true};
  post.embeds[0].fields[0].value=JSON.stringify({...m,from:'haru',kind:'cancel'});
  await ingestPeer(task.bridge,'201',post);
  assert.equal((await task.bridge.get(task.id)).cancelled_at,null);
  await finish(f,task,'Verified','approve');
  assert.equal((await f.claim(f.nova,id)).read.handoff.result,'Verified');
  const other='interaction:9912';
  await f.nova.save(other,'interaction','200',null,'10',{...payload,application_id:'40'});
  const wrong=await f.claim(f.nova,other);
  await assert.rejects(f.nova.tool('collaborate',{...wrong,action:'delegate',recipient:'aki',task:'Read'}),/signed \/task/);
});

test('a cancelled origin suppresses the child wake at intake and qualified tombstones allow other senders',async()=>{
  const f=await fixture(), original=await f.create();
  const group=await f.nova.tool('collaborate',{...original,action:'delegate',recipient:'haru',task:'Verify'});
  const queued=await f.nova.sql('SELECT payload FROM peer_outbox WHERE id=?',group.handoff_id+':task').first();
  const task={...JSON.parse(queued.payload),id:'9912',channel_id:'201',author:{id:'20',bot:true},attachments:[]};
  const unrelated=structuredClone(task), meta=JSON.parse(task.embeds[0].fields[0].value);
  unrelated.author.id='50'; unrelated.id='9911';
  unrelated.embeds[0].fields[0].value=JSON.stringify({...meta,from:'aki',kind:'cancel'});
  await ingestPeer(f.agents.haru,'201',unrelated);
  await f.nova.sql('UPDATE requests SET cancelled_at=? WHERE id=?',Date.now(),original.id).run();
  assert.equal(await ingestPeer(f.agents.haru,'201',task),false);
  const row=await f.agents.haru.get('message:'+task.id);
  assert.ok(row.cancelled_at,'the unrelated tombstone did not swallow the task; the original stopped it');
  assert.equal((await f.agents.haru.tool('inbox',{ready_only:true})).length,0);
});

test('three simultaneous ordinary claims elect one final author before posting',async()=>{
  const f=await fixture(), nova=await f.create();
  const original=f.posts.find(p=>p.id===nova.read.message.id);
  const agents=[f.nova,f.agents.haru,f.agents.aki];
  const claims=[nova];
  for (const peer of agents.slice(1)) {
    await peer.save(nova.id,'message','200',original.id,'10',{message:original,context:[]});
    claims.push(await f.claim(peer,nova.id));
  }
  const sent=await Promise.allSettled(agents.map((agent,i)=>agent.tool('send_message',{...claims[i],text:'Shared final',delivery_id:'one-final-for-origin',complete:true})));
  assert.equal(sent.filter(r=>r.status==='fulfilled').length,1);
  assert.equal(f.posts.filter(p=>p.content==='Shared final').length,1);
  assert.equal((await f.nova.sql('SELECT COUNT(*) AS n FROM team_origins').first()).n,1);
});
