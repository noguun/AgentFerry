import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Miniflare } from 'miniflare';

import { runtimeModules } from './runtime-modules.mjs';
const modules=runtimeModules();
modules['runtime.js'] = { type: 'esm', contents: String.raw`
import { Bridge } from './src/worker.js';
import { ingestConversation } from './src/conversation.js';
const check=(value,message)=>{if(!value)throw new Error(message);};
export default { async fetch(request,env) {
 const posts=[],channel={id:'201',guild_id:'100',type:0,name:'bridge'};let sequence=1000;
 const general={id:'200',guild_id:'100',type:0,name:'general'},social={'200':{guild_id:'100',primary:'nova'}};
 const post=(content,author,extra={})=>{const m={id:String(++sequence),channel_id:'201',content,author,timestamp:new Date().toISOString(),...extra};posts.push(m);return m;};
 const make=(self,db)=>new Bridge({DB:db,SOCIAL_CHANNELS:social,DISCORD_CHANNEL_MODE:'guild',DISCORD_GUILD_ID:'100',DISCORD_USER_ID:'10',DISCORD_APPLICATION_ID:self==='nova'?'20':'30',COLLAB_PEER_APPLICATION_ID:self==='nova'?'30':'20',BRIDGE_AGENTS:{nova:'20',atlas:'30'},CHANNEL_SETUP_AGENT:'atlas',COLLAB_SELF:self,DISCORD_BOT_TOKEN:'fixture',MCP_TOKEN:'fixture-'+self},async(url,opts={})=>{
  const u=new URL(url),path=u.pathname.replace('/api/v10','');
  if(!opts.method||opts.method==='GET'){
   if(path==='/guilds/100/channels')return Response.json([channel,general]);
   if(path==='/guilds/100/threads/active')return Response.json({threads:[]});
   if(path==='/channels/201')return Response.json(channel);
   if(path==='/channels/200')return Response.json(general);
   if(path.endsWith('/messages'))return Response.json(posts.filter(m=>m.channel_id===path.split('/')[2]&&(!u.searchParams.has('after')||BigInt(m.id)>BigInt(u.searchParams.get('after')))).slice(-100).reverse());
   const m=posts.find(p=>p.id===path.split('/').at(-1));return m?Response.json(m):new Response(null,{status:404});
  }
  check(path==='/channels/201/messages'&&opts.method==='POST','Unexpected speech destination');
  const body=JSON.parse(opts.body);check(!body.embeds,'Speech exposed protocol metadata');
  return Response.json(post(body.content,{id:self==='nova'?'20':'30',bot:true},body));
 });
 const nova=make('nova',env.NOVA_DB),atlas=make('atlas',env.ATLAS_DB);
 for(const b of [nova,atlas]){await b.sql("INSERT INTO agent_channels VALUES('bridge','ready','201')").run();await b.tool('configure_collaboration',{enabled:true,create_channels:false});}
 await nova.tool('collaborate',{action:'talk',text:'今日は何を話そうか',delivery_id:'runtime-start'});
 for(let i=0;i<6;i++){
  const receiver=i%2?nova:atlas;await receiver.poll();const rows=await receiver.tool('inbox');check(rows.length===1,'Expected exactly one conversational turn');
  const id=rows[0].id,read=await receiver.tool('read_request',{id,claim:true,detail:'compact'});check(read.claimed,'Claim failed');
  const claimed=read;check(read.source==='conversation','Not conversational');
  const args={id,claim_token:claimed.claim_token,text:'自然な意見交換 '+i,delivery_id:'runtime-turn-'+i};
  const first=await receiver.tool('collaborate',{action:'talk',...args}),again=await receiver.tool('collaborate',{action:'talk',...args});check(first.message_id===again.message_id&&again.already_sent,'Retry duplicated speech');
 }
 const human=post('<@20> 別の話題を話そう',{id:'10'},{mentions:[{id:'20'}]});
 // Real D1 transactions serialize competing intake attempts without cancelling the winner.
 await Promise.all([ingestConversation(nova,'201',human),ingestConversation(nova,'201',human)]);
 const requests=await nova.tool('inbox');check(requests.length===1&&requests[0].id==='message:'+human.id,'Concurrent intake lost or duplicated the active request');
 const id=requests[0].id,claim=await nova.tool('claim_request',{id});await nova.tool('read_request',{id,claim_token:claim.claim_token});
 post('止めて',{id:'10'});const count=posts.length;
 const stopped=await nova.tool('collaborate',{action:'talk',id,claim_token:claim.claim_token,text:'止められる発言',delivery_id:'runtime-stop'});
 check(stopped.paused&&posts.length===count,'Stop was ignored before sending');await atlas.poll();check((await atlas.tool('inbox')).length===0,'Stop did not reach peer');
 const root=post('A',{id:'10'},{channel_id:'200'}),other=post('B',{id:'10'},{channel_id:'200'});
 await Promise.all([ingestConversation(nova,'200',root),ingestConversation(nova,'200',other)]);
 const linked={channel_id:'200',message_reference:{message_id:root.id}},earlier=post('first change',{id:'10'},linked),latest=post('last change',{id:'10'},linked);
 await Promise.all([ingestConversation(nova,'200',latest),ingestConversation(nova,'200',earlier),ingestConversation(nova,'200',latest)]);
 const ready=await nova.tool('inbox',{ready_only:true});
 check(ready.length===2&&[other,latest].every(m=>ready.some(r=>r.id==='message:'+m.id)),'Concurrent unrelated or superseding turns collided');
 const view=await nova.tool('read_request',{id:'message:'+latest.id,claim:true});check(view.context.every(m=>m.id!==other.id),'Unrelated context leaked');
 await nova.tool('complete_request',{id:view.id,claim_token:view.claim_token,outcome:'defer'});
 await atlas.poll();const second=await atlas.tool('inbox',{ready_only:true});
 check(second.length===2&&[other,latest].every(m=>second.some(r=>r.id==='message:'+m.id)),'Ambient Bot did not receive independent choices');
 return Response.json({speech_turns:7,retries:true,concurrent_intake:true,social_groups:true,stop:true,discord_mocked:true});
}};` };
const mf = new Miniflare({ workers: [{ config: { name: 'conversation-runtime', compatibilityDate: '2026-11-01', manifest: { mainModule: 'runtime.js', modules }, env: { NOVA_DB: { type: 'd1', id: 'chat-nova' }, ATLAS_DB: { type: 'd1', id: 'chat-atlas' } } } }] });
try {
  const dir = new URL('../migrations/', import.meta.url);
  for (const binding of ['NOVA_DB', 'ATLAS_DB']) {
    const db = await mf.getD1Database(binding);
    for (const file of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) await db.exec(readFileSync(new URL(file, dir), 'utf8').replace(/^--.*$/gm, '').replace(/\n/g, ' '));
  }
  const response = await mf.dispatchFetch('https://runtime.example/');
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), { speech_turns: 7, retries: true, concurrent_intake: true, social_groups: true, stop: true, discord_mocked: true });
  console.log('workerd + two isolated D1 databases: natural peer conversation, exact retries, concurrent independent and superseding social turns, defer and human stop passed. Discord mocked; no live agents invoked.');
} finally { await mf.dispose(); }
