import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { runtimeModules } from './runtime-modules.mjs';
const modules=runtimeModules();
modules['runtime.js']={type:'esm',contents:String.raw`
import { Bridge } from './src/worker.js';
import { readHandoffOrigin } from './src/handoff-origin.js';
import { flushPeerOutbox, ingestPeer, runCollaboration } from './src/collaboration.js';
import { CHUNK_BYTES, sha } from './src/files.js';
import { principal } from './src/events.js';
import { updateCollaborationMonitor } from './src/collaboration-monitor.js';
const check=(v,m)=>{if(!v)throw new Error(m);};
export default{async fetch(request,bindings){
 const posts=[],catalog=[{id:'200',type:0,name:'general',guild_id:'100'},{id:'201',type:0,name:'bridge',guild_id:'100'}];let next=1000;
 const make=(self,db)=>new Bridge({DB:db,BRIDGE_AGENTS:{nova:'20',atlas:'30'},CHANNEL_SETUP_AGENT:'atlas',COLLAB_SELF:self,COLLAB_PEER_APPLICATION_ID:self==='nova'?'30':'20',DISCORD_APPLICATION_ID:self==='nova'?'20':'30',DISCORD_GUILD_ID:'100',DISCORD_CHANNEL_MODE:'guild',DISCORD_USER_ID:'10',MCP_TOKEN:'fixture-'+self,DISCORD_BOT_TOKEN:'fixture',PUBLIC_BASE_URL:'https://example.test'},async(url,options={})=>{
  const u=new URL(url),path=u.pathname.replace('/api/v10',''),method=options.method||'GET';
  if(method==='GET'){
   if(path==='/guilds/100/channels')return Response.json(catalog);
   if(path==='/guilds/100/threads/active')return Response.json({threads:[]});
   if(path==='/channels/200'||path==='/channels/201')return Response.json(catalog.find(c=>c.id===path.split('/')[2]));
   if(path.endsWith('/messages'))return Response.json(posts.filter(p=>p.channel_id===path.split('/')[2]&&(!u.searchParams.has('before')||BigInt(p.id)<BigInt(u.searchParams.get('before')))));
   throw new Error('Unexpected GET '+path);
  }
  let body,attachments=[];
  if(typeof options.body==='string')body=JSON.parse(options.body);
  else{
   const form=options.body instanceof FormData?options.body:await new Request(url,options).formData();body=JSON.parse(form.get('payload_json'));
   for(const [key,file] of form.entries())if(key.startsWith('files['))attachments.push({id:String(++next),filename:file.name,size:file.size,url:'https://cdn.discordapp.com/attachments/201/'+next+'/'+file.name});
  }
  if(method==='PATCH'){const p=posts.find(p=>p.id===path.split('/').at(-1));Object.assign(p,body);return Response.json(p);}
  const post={...body,id:String(++next),channel_id:path.split('/')[2],author:{id:self==='nova'?'20':'30',bot:true},attachments};posts.push(post);return Response.json(post);
 });
 const nova=make('nova',bindings.NOVA_DB),atlas=make('atlas',bindings.ATLAS_DB);
 for(const [self,peer] of [[nova,atlas],[atlas,nova]]) self.ctx={waitUntil(){},readHandoffOrigin:(id,options)=>readHandoffOrigin(self,peer,id,options)};
 for(const b of [nova,atlas]){await b.sql("INSERT INTO agent_channels VALUES('bridge','ready','201')").run();await b.tool('configure_collaboration',{enabled:true,create_channels:false});}
 const id='message:300';await nova.save(id,'message','200','300','10',{message:{id:'300',content:'Review files',attachments:[]},context:[]});
 let claim=await nova.tool('claim_request',{id});await nova.tool('read_request',{id,claim_token:claim.claim_token});
 // Exercise a large durable copy and workerd streaming multipart through real D1 chunks.
 const size=9*1024*1024,upload='runtime-upload',owner=await principal(nova.env),chunk=new Uint8Array(CHUNK_BYTES).fill(65),digest=await sha(chunk);
 await nova.sql("INSERT INTO file_uploads VALUES(?,?,?,?,?,?,'ready',?)",upload,owner,'internal-test','large.txt',size,Date.now()+3600000,'runtime-hash').run();
 for(let i=0;i<size/CHUNK_BYTES;i++)await nova.sql('INSERT INTO file_chunks VALUES(?,?,?,?)',upload,i,digest,chunk.buffer).run();
 let deadline;
 for(let round=1;round<=3;round++){
  const h=await nova.tool('handoff_request',{id,claim_token:claim.claim_token,task:'Review '+round,round_key:'round-'+round,max_rounds:3,files:round===1?[{filename:'large.txt',upload_id:upload}]:[]});deadline??=h.expires_at;check(h.expires_at===deadline,'Deadline was extended');
  await flushPeerOutbox(nova,h.handoff_id);
  const post=posts.find(p=>p.embeds?.[0]?.fields&&JSON.parse(p.embeds[0].fields[0].value).id===h.handoff_id&&JSON.parse(p.embeds[0].fields[0].value).kind==='task');
  check(post.channel_id==='201','Transport escaped #bridge');if(round===1)check(post.attachments[0].size===size,'Large file bytes lost');
  await ingestPeer(atlas,'201',post);const child='message:'+post.id,cc=await atlas.tool('claim_request',{id:child});await atlas.tool('read_request',{id:child,claim_token:cc.claim_token});
  await atlas.tool('finish_handoff',{id:child,claim_token:cc.claim_token,result:'Reviewed '+round,files:[{filename:'result.txt',data_base64:btoa('actual result')}]});await flushPeerOutbox(atlas,h.handoff_id);
  const result=posts.find(p=>p.embeds?.[0]?.fields&&JSON.parse(p.embeds[0].fields[0].value).id===h.handoff_id&&JSON.parse(p.embeds[0].fields[0].value).kind==='result');await ingestPeer(nova,'201',result);
  claim=await nova.tool('claim_request',{id});const read=await nova.tool('read_request',{id,claim_token:claim.claim_token});check(read.message.attachments.length===round,'Result attachment provenance lost');
 }
 let blocked=false;try{await nova.tool('handoff_request',{id,claim_token:claim.claim_token,task:'Fourth',round_key:'round-4'});}catch{blocked=true;}check(blocked,'Fourth review accepted');
 await updateCollaborationMonitor(nova);const before=posts.length;await updateCollaborationMonitor(nova);check(posts.length===before,'Unchanged panel reposted');
 await atlas.sql("UPDATE requests SET status='pending',created_at=? WHERE source='handoff'",Date.now()-240000).run();await runCollaboration(atlas);const alerts=posts.filter(p=>p.embeds?.[0]?.footer?.text.startsWith('alert:'));check(alerts.length>0,'No abnormal-work alert');
 return Response.json({large_file_bytes:size,review_rounds:3,control_channel:true,panels:true,alerts:true,discord_mocked:true});
}};`};
const mf=new Miniflare({workers:[{config:{name:'collaboration-v2-runtime',compatibilityDate:'2026-11-01',manifest:{mainModule:'runtime.js',modules},env:{NOVA_DB:{type:'d1',id:'v2-nova'},ATLAS_DB:{type:'d1',id:'v2-atlas'}}}}]});
try{
 const dir=new URL('../migrations/',import.meta.url);
 for(const binding of ['NOVA_DB','ATLAS_DB']){const db=await mf.getD1Database(binding);for(const f of readdirSync(dir).filter(f=>f.endsWith('.sql')).sort())await db.exec(readFileSync(new URL(f,dir),'utf8').replace(/^--.*$/gm,'').replace(/\n/g,' '));}
 const response=await mf.dispatchFetch('https://runtime.example/');assert.equal(response.status,200,await response.clone().text());
 assert.deepEqual(await response.json(),{large_file_bytes:9*1024*1024,review_rounds:3,control_channel:true,panels:true,alerts:true,discord_mocked:true});
 console.log('workerd + two isolated D1 databases: 9 MiB delegated upload, returned files, three bounded review rounds, #bridge-only transport, panels and alerts passed. Discord mocked; no live agents invoked.');
}finally{await mf.dispose();}
