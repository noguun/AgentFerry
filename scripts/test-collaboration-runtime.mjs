import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Miniflare } from 'miniflare';

import { runtimeModules } from './runtime-modules.mjs';
const modules=runtimeModules();
modules['runtime.js'] = { type: 'esm', contents: `
import { Bridge } from './src/worker.js';
import { readHandoffOrigin } from './src/handoff-origin.js';
import { runCollaboration } from './src/collaboration.js';
import { acceptsRoutedMessage } from './src/routing.js';
import { ingest, applyControl } from './src/workflow.js';
const check=(ok,message)=>{if(!ok)throw new Error(message);};
export default {async fetch(_request, bindings){
 const posts=[],writes=[];let next=1000;
 const make=(name,bot,peer,db)=>new Bridge({DB:db,BRIDGE_AGENTS:{nova:'20',atlas:'30'},CHANNEL_SETUP_AGENT:'atlas',COLLAB_SELF:name,COLLAB_PEER_APPLICATION_ID:peer,
  DISCORD_APPLICATION_ID:bot,DISCORD_GUILD_ID:'100',DISCORD_CHANNEL_MODE:'guild',DISCORD_USER_ID:'10',
  DISCORD_BOT_TOKEN:'runtime-test-only',MCP_TOKEN:'runtime-test-'+name},async(url,options={})=>{
  const parsed=new URL(url),path=parsed.pathname.replace('/api/v10',''),method=options.method||'GET';
  if(method==='GET'){
   if(path==='/guilds/100/channels')return Response.json([{id:'200',name:'一般',type:0,guild_id:'100'},{id:'201',name:'bridge',type:0,guild_id:'100'}]);
   if(path==='/guilds/100/threads/active')return Response.json({threads:[]});
   if(path==='/channels/200'||path==='/channels/201')return Response.json({id:path.split('/')[2],name:path.endsWith('201')?'bridge':'一般',type:0,guild_id:'100'});
   if(path.endsWith('/messages'))return Response.json(posts.filter(p=>p.channel_id===path.split('/')[2]&&(!parsed.searchParams.has('after')||BigInt(p.id)>BigInt(parsed.searchParams.get('after')))&&(!parsed.searchParams.has('before')||BigInt(p.id)<BigInt(parsed.searchParams.get('before')))));
   throw new Error('Unexpected GET '+path);
  }
  writes.push({method,path});if(method==='PUT')return new Response(null,{status:204});
  if(method==='PATCH') {const post=posts.find(p=>p.id===path.split('/').at(-1));Object.assign(post,JSON.parse(options.body));return Response.json(post);}
  const post={...JSON.parse(options.body),id:String(++next),channel_id:path.split('/')[2],author:{id:bot,bot:true},timestamp:new Date().toISOString()};posts.push(post);return Response.json(post);
 });
 const nova=make('nova','20','30',bindings.NOVA_DB),atlas=make('atlas','30','20',bindings.ATLAS_DB);
 for(const [self,peer] of [[nova,atlas],[atlas,nova]]) self.ctx={waitUntil(){},readHandoffOrigin:(id,options)=>readHandoffOrigin(self,peer,id,options)};
 for(const bridge of [nova,atlas]) {await bridge.sql("INSERT INTO agent_channels VALUES('bridge','ready','201')").run();await bridge.tool('configure_collaboration',{enabled:true,create_channels:false});}
 let count=0;
 for(const [sender,receiver,id] of [[nova,atlas,'message:300'],[atlas,nova,'message:301']]){
  await sender.save(id,'message','200',id.split(':')[1],'10',{message:{content:'Original'},context:[]});
  const claim=await sender.tool('claim_request',{id});await sender.tool('read_request',{id,claim_token:claim.claim_token});
  await sender.tool('handoff_request',{id,claim_token:claim.claim_token,task:'Review the plan'});
  check((await sender.tool('inbox')).length===0,'Waiting parent unexpectedly runnable');
  if(count===0)await receiver.tool('configure_collaboration',{enabled:false,create_channels:false});
  await runCollaboration(sender);await receiver.poll();
  if(count===0){
   check((await receiver.tool('inbox')).length===0,'Disabled peer job became runnable');
   check((await receiver.sql('SELECT COUNT(*) AS n FROM deferred_peer_tasks').first()).n===1,'Peer task was not durably held');
   check(await receiver.sql('SELECT message_id FROM cursors WHERE channel_id=?','201').first(),'Disabled task blocked the poll cursor');
   await receiver.tool('configure_collaboration',{enabled:true,create_channels:false});
   await runCollaboration(receiver);await runCollaboration(receiver);
   check((await receiver.sql('SELECT COUNT(*) AS n FROM deferred_peer_tasks').first()).n===0,'Held task not drained');
  }
  const jobs=(await receiver.tool('inbox')).filter(r=>r.source==='handoff');check(jobs.length===1,'Expected exactly one peer job');
  const child=jobs[0].id,childClaim=await receiver.tool('claim_request',{id:child});check(childClaim.claimed,'Child claim failed');
  const read=await receiver.tool('read_request',{id:child,claim_token:childClaim.claim_token});check(read.source==='handoff','Delegation provenance missing');
  await receiver.tool('finish_handoff',{id:child,claim_token:childClaim.claim_token,result:'The plan is sound'});
  await runCollaboration(receiver);await sender.poll();
  check((await sender.get(id)).status==='pending','Parent did not resume');
  const nextClaim=await sender.tool('claim_request',{id});check(nextClaim.claimed,'Resumed claim failed');
  const combined=await sender.tool('read_request',{id,claim_token:nextClaim.claim_token});check(combined.message.content.includes('The plan is sound'),'Result lost');
  await sender.tool('send_message',{destination:'request',id,claim_token:nextClaim.claim_token,channel_id:'',reply_to:'',text:'Reviewed successfully',files:[],delivery_id:'runtime-result-'+count});
  await sender.tool('complete_request',{id,claim_token:nextClaim.claim_token});
  await receiver.poll();check((await receiver.tool('inbox')).length===0,'Ordinary reply started a Bot loop');count++;
 }
 await nova.save('message:302','message','200','302','10',{message:{content:'Thanks'},context:[]});
 const ackClaim=await nova.tool('claim_request',{id:'message:302'}),before=posts.length;
 await nova.tool('read_request',{id:'message:302'});
 const ack=await nova.tool('acknowledge_request',{id:'message:302',claim_token:ackClaim.claim_token,emoji:'👍'});
 check(posts.length===before&&ack.completed,'Reaction acknowledgement posted text or failed');
 const channel={id:'200',name:'nova',type:0};
 const original={id:'8001',author:{id:'10'},content:'<@30> 依頼: review',mentions:[{id:'30'}]};
 const continuation={id:'8002',author:{id:'10'},content:'<@30> 依頼: Continue',mentions:[{id:'30'}],message_reference:{message_id:'8001'},referenced_message:original};
 for(const bridge of [nova,atlas])for(const message of [original,continuation])await ingest(bridge,'200',message,[],'explicit',channel);
 const stop={id:'8003',author:{id:'10'},content:'キャンセル',mentions:[],message_reference:{message_id:'8002'}};
 check(!await acceptsRoutedMessage(new Bridge(nova.env,nova.fetch),stop,channel),'Reply chain switched to Nova');
 const restarted=new Bridge(atlas.env,atlas.fetch);
 check(await acceptsRoutedMessage(restarted,stop,channel),'Reply chain lost Atlas');
 check((await applyControl(restarted,'200',stop)).applied,'Cancellation did not reach Atlas');
 return Response.json({directions:count,reaction_only:true,deferred_replay:true,reply_chain:true,discord_mocked:true});
}};
` };
const mf = new Miniflare({ workers: [{ config: {
  name: 'collaboration-runtime', compatibilityDate: '2026-11-01', manifest: { mainModule: 'runtime.js', modules },
  env: { NOVA_DB: { type: 'd1', id: 'isolated-nova' }, ATLAS_DB: { type: 'd1', id: 'isolated-atlas' } }
} }] });
try {
  const directory = new URL('../migrations/', import.meta.url);
  for (const binding of ['NOVA_DB', 'ATLAS_DB']) {
    const db = await mf.getD1Database(binding);
    for (const file of readdirSync(directory).filter(f => f.endsWith('.sql')).sort()) {
      await db.exec(readFileSync(new URL(file, directory), 'utf8').replace(/^--.*$/gm, '').replace(/\n/g, ' '));
    }
  }
  const response = await mf.dispatchFetch('https://runtime.example/collaboration');
  assert.equal(response.status, 200, await response.clone().text());
  assert.deepEqual(await response.json(), { directions: 2, reaction_only: true, deferred_replay: true, reply_chain: true, discord_mocked: true });
  console.log('workerd + two isolated D1 databases: mutual handoffs, deferred replay, reply-chain cancellation, waiting/resume, polling, loop exclusion and reaction-only completion passed. Discord mocked; no live agents invoked.');
} finally { await mf.dispose(); }
