import { readHandoffOrigin } from '../src/handoff-origin.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { Bridge, operationSchemas as toolDefinitions } from '../src/worker.js';
import { D1 } from './helpers/d1.js';
import { ingestPeer, flushPeerOutbox, runCollaboration } from '../src/collaboration.js';
import { updateCollaborationMonitor } from '../src/collaboration-monitor.js';
import { acceptsRoutedMessage } from '../src/routing.js';
import { principal } from '../src/events.js';

async function fixture(){
 const posts=[],calls=[],binary=new Map(),catalog=[{id:'200',name:'general',type:0,guild_id:'100'}];let next=1000;
 const make=self=>{
  const env={BRIDGE_LANGUAGE:'ja',DB:new D1(),DISCORD_CHANNEL_MODE:'guild',DISCORD_GUILD_ID:'100',DISCORD_USER_ID:'10',DISCORD_APPLICATION_ID:self==='nova'?'20':'30',COLLAB_PEER_APPLICATION_ID:self==='nova'?'30':'20',BRIDGE_AGENTS:{nova:'20',atlas:'30'},CHANNEL_SETUP_AGENT:'atlas',COLLAB_SELF:self,DISCORD_BOT_TOKEN:'test-bot',MCP_TOKEN:'test-'+self,PUBLIC_BASE_URL:'https://example.test',MCP_AUTH:'bearer'};
  const bridge=new Bridge(env,async(url,options={})=>{
   const u=new URL(url),path=u.pathname.replace('/api/v10',''),method=options.method||'GET';calls.push({self,path,method});
   if(u.hostname==='cdn.discordapp.com')return binary.has(url)?new Response(binary.get(url)):new Response(null,{status:404});
   if(method==='GET'){
    if(path==='/guilds/100/channels')return Response.json(catalog);
    if(path==='/guilds/100/threads/active')return Response.json({threads:[]});
    if(/^\/channels\/\d+$/.test(path))return Response.json(catalog.find(c=>c.id===path.split('/')[2])||{id:path.split('/')[2],type:0,guild_id:'100'});
    if(/\/messages\/\d+$/.test(path)){const post=posts.find(p=>p.id===path.split('/').at(-1)&&p.channel_id===path.split('/')[2]);return post?Response.json(post):new Response(null,{status:404});}
    if(path.endsWith('/messages'))return Response.json(posts.filter(p=>p.channel_id===path.split('/')[2]&&(!u.searchParams.has('after')||BigInt(p.id)>BigInt(u.searchParams.get('after')))&&(!u.searchParams.has('before')||BigInt(p.id)<BigInt(u.searchParams.get('before')))).slice(-100).reverse());
    throw new Error('Unexpected GET '+url);
   }
   if(method==='PUT')return new Response(null,{status:204});
   let body,files=[];
   if(typeof options.body==='string')body=JSON.parse(options.body);
   else{
    const form=options.body instanceof FormData?options.body:await new Response(options.body,{headers:options.headers}).formData();
    body=JSON.parse(form.get('payload_json'));
    for(const [key,value] of form.entries())if(key.startsWith('files['))files.push({name:value.name,type:value.type,bytes:new Uint8Array(await value.arrayBuffer())});
   }
   assert.equal(body._input_hash,undefined,'Private outbox fingerprint leaked into Discord payload');
   if(path.endsWith('/channels')){const c={...body,id:String(++next),guild_id:'100'};catalog.push(c);return Response.json(c);}
   if(method==='PATCH'){
    const post=posts.find(p=>p.id===path.split('/').at(-1));if(!post)return new Response(null,{status:404});Object.assign(post,body);return Response.json(post);
   }
   const channel=path.split('/')[2],id=String(++next);
   const attachments=files.map(file=>{const aid=String(++next),url=`https://cdn.discordapp.com/attachments/${channel}/${aid}/${file.name}`;binary.set(url,file.bytes);return{id:aid,filename:file.name,url,size:file.bytes.length,content_type:file.type};});
   const post={...body,id,channel_id:channel,attachments,author:{id:env.DISCORD_APPLICATION_ID,bot:true},timestamp:new Date().toISOString()};posts.push(post);return Response.json(post);
  });return bridge;
 };
 const nova=make('nova'),atlas=make('atlas');
 for(const [self,peer] of [[nova,atlas],[atlas,nova]]) self.ctx={waitUntil(){},readHandoffOrigin:(id,options)=>readHandoffOrigin(self,peer,id,options)};
 await atlas.tool('configure_collaboration',{enabled:true,create_channels:true});
 await nova.tool('configure_collaboration',{enabled:true,create_channels:true});
 const channel=catalog.find(c=>c.name==='bridge').id;
 const create=async(bridge=nova)=>{const id=String(++next),message={id,channel_id:'200',author:{id:'10'},content:'Review this',attachments:[],timestamp:new Date().toISOString()};posts.push(message);await bridge.save('message:'+id,'message','200',id,'10',{message,context:[]});const args={id:'message:'+id,...await bridge.tool('claim_request',{id:'message:'+id})};await bridge.tool('read_request',args);return args;};
 const transfer=async(sender,receiver,handed,kind='task')=>{
  await flushPeerOutbox(sender,handed.handoff_id);
  const post=posts.find(p=>p.embeds?.[0]?.fields&&JSON.parse(p.embeds[0].fields[0].value).id===handed.handoff_id&&JSON.parse(p.embeds[0].fields[0].value).kind===kind);
  assert.ok(post,'Expected transport envelope');assert.equal(post.channel_id,channel);
  await ingestPeer(receiver,channel,post);return post;
 };
 const claim=async(bridge,id)=>{const args={id,...await bridge.tool('claim_request',{id})};assert.equal(args.claimed,true);return{args,read:await bridge.tool('read_request',args)};};
 return{nova,atlas,posts,calls,binary,catalog,channel,create,transfer,claim};
}
const inline=(filename='review.txt',text='Actual file contents')=>({filename,data_base64:Buffer.from(text).toString('base64')});

test('v2 attachment roundtrip uses only #bridge, preserves provenance and exposes files to the original parent',async()=>{
 const f=await fixture(),args=await f.create();
 const handed=await f.nova.tool('handoff_request',{...args,task:'Review attachment',files:[inline()]});
 const post=await f.transfer(f.nova,f.atlas,handed),meta=JSON.parse(post.embeds[0].fields[0].value);
 assert.equal(meta.v,2);assert.equal(meta.origin_channel,'200');assert.equal(meta.parent,args.id);
 assert.equal(await ingestPeer(f.atlas,'200',post),false,'Cross-channel envelope accepted');
 const {args:child,read}=await f.claim(f.atlas,'message:'+post.id);
 assert.equal(read.context.length,0);assert.equal(read.message.attachments.length,1);
 const attachment=await f.atlas.tool('read_attachment',{mode:'link',id:child.id,attachment_id:read.message.attachments[0].id});
 assert.equal(attachment.filename,'review.txt');assert.equal(new TextDecoder().decode(f.binary.get(attachment.url)),'Actual file contents');
 await assert.rejects(new Bridge(f.atlas.env,f.atlas.fetch).tool('send_message',{...child,text:'Unverified direct post',delivery_id:`handoff:${handed.handoff_id}:test`}),/verified owner handoff/);
 await f.atlas.tool('finish_handoff',{...child,result:'Looks good',attachment_ids:[read.message.attachments[0].id],files:[inline('result.txt','Reviewed')]});
 await f.transfer(f.atlas,f.nova,handed,'result');
 const resumed=await f.claim(f.nova,args.id);assert.equal(resumed.read.handoff.state,'returned');assert.equal(resumed.read.message.attachments.length,2);
 const returned=await f.nova.tool('read_attachment',{mode:'link',id:args.id,attachment_id:resumed.read.message.attachments.find(a=>a.filename==='result.txt').id});assert.equal(new TextDecoder().decode(f.binary.get(returned.url)),'Reviewed');
 assert.equal((await f.atlas.get(child.id)).status,'done');
 assert.equal((await f.nova.sql("SELECT COUNT(*) AS n FROM file_uploads WHERE token_hash='internal-peer'").first()).n,0);
 assert.ok(!f.calls.some(c=>c.self==='atlas'&&c.path.includes('/messages?before=')));
});

test('three parent-led rounds have stable idempotency keys, a fixed deadline and no nested reviews',async()=>{
 const f=await fixture();let args=await f.create(),deadline;
 for(let round=1;round<=3;round++){
  const input={...args,task:'Review '+round,round_key:'round-'+round,max_rounds:3};
  const h=await f.nova.tool('handoff_request',input);deadline??=h.expires_at;assert.equal(h.round,round);assert.equal(h.expires_at,deadline);
  assert.equal((await f.nova.tool('handoff_request',input)).handoff_id,h.handoff_id);
  await assert.rejects(f.nova.tool('handoff_request',{...input,round_key:'premature'}),/preceding round|limit/);
  const post=await f.transfer(f.nova,f.atlas,h),child=await f.claim(f.atlas,'message:'+post.id);
  await assert.rejects(f.atlas.tool('handoff_request',{...child.args,task:'Nested'}),/nested handoffs/);
  await f.atlas.tool('finish_handoff',{...child.args,result:'Result '+round});
  const result=await f.transfer(f.atlas,f.nova,h,'result');
  const revision=(await f.nova.get(args.id)).revision;await ingestPeer(f.nova,f.channel,result);assert.equal((await f.nova.get(args.id)).revision,revision);
  args=(await f.claim(f.nova,args.id)).args;
 }
 await assert.rejects(f.nova.tool('handoff_request',{...args,task:'Fourth',round_key:'round-4'}),/limit reached/);
 await assert.rejects(f.nova.tool('handoff_request',{...args,task:'Increase',round_key:'round-4',max_rounds:4}),/budget/);
 assert.equal((await f.nova.sql('SELECT COUNT(*) AS n FROM handoffs').first()).n,3);
});

test('review budget defaults to one; changed retry content, unread additions and elapsed total deadlines cannot create a new round',async()=>{
 const f=await fixture(),args=await f.create();const input={...args,task:'Review',files:[inline()],max_rounds:2};
 const h=await f.nova.tool('handoff_request',input);
 await assert.rejects(f.nova.tool('handoff_request',{...input,files:[inline('review.txt','Changed')]}),/immutable/);
 const post=await f.transfer(f.nova,f.atlas,h),child=await f.claim(f.atlas,'message:'+post.id);
 const result={...child.args,result:'OK',files:[inline()]};await f.atlas.tool('finish_handoff',result);
 assert.equal((await f.atlas.tool('finish_handoff',result)).already_queued,true);
 await assert.rejects(f.atlas.tool('finish_handoff',{...result,files:[]}),/immutable/);
 await f.transfer(f.atlas,f.nova,h,'result');const resumed=(await f.claim(f.nova,args.id)).args;
 await f.nova.sql('UPDATE requests SET revision=revision+1 WHERE id=?',args.id).run();
 await assert.rejects(f.nova.tool('handoff_request',{...resumed,task:'Again',round_key:'second'}),/read additions/);
 await f.nova.tool('read_request',resumed);await f.nova.sql('UPDATE handoffs SET expires_at=1').run();
 await assert.rejects(f.nova.tool('handoff_request',{...resumed,task:'Again',round_key:'second'}),/deadline/);
});

test('attachments reject foreign IDs and excessive totals before queueing; expired source uploads do not corrupt the outbox',async()=>{
 const f=await fixture(),args=await f.create();
 await assert.rejects(f.nova.tool('handoff_request',{...args,task:'x',attachment_ids:['999']}),/belong/);
 await assert.rejects(f.nova.tool('handoff_request',{...args,task:'x',files:Array.from({length:11},(_,i)=>inline('f'+i+'.txt'))}),/at most 10/);
 await assert.rejects(f.nova.tool('handoff_request',{...args,task:'x',files:[{filename:'x.txt',upload_id:'missing'}]}),/unavailable/);
 assert.equal((await f.nova.sql('SELECT COUNT(*) AS n FROM handoffs').first()).n,0);assert.equal((await f.nova.get(args.id)).status,'claimed');
});

test('large generated upload is staged durably and sent as streaming multipart without sharing the upload token',async()=>{
 const f=await fixture(),args=await f.create(),size=9*1024*1024,up=await f.atlas.tool('create_upload',{filename:'large.txt',size});
 const owner=await principal(f.nova.env),id='fixture-upload',bytes=new Uint8Array(256*1024).fill(65);
 await f.nova.sql("INSERT INTO file_uploads VALUES(?,?,?,?,?,?,'ready',?)",id,owner,'test-only','large.txt',size,Date.now()+3600000,'fixture-content-hash').run();
 for(let i=0;i<36;i++)await f.nova.sql('INSERT INTO file_chunks VALUES(?,?,?,?)',id,i,'fixture-digest',bytes.buffer).run();
 const h=await f.nova.tool('handoff_request',{...args,task:'Review file',files:[{filename:'large.txt',upload_id:id}]});
 await f.nova.sql('DELETE FROM file_uploads WHERE id=?',id).run();
 const post=await f.transfer(f.nova,f.atlas,h);assert.equal(post.attachments[0].size,size);assert.ok(!JSON.stringify(post).includes(up.upload_token));
});

test('cancellation of a later review stays in #bridge and rejects late results',async()=>{
 const f=await fixture(),args=await f.create(),h=await f.nova.tool('handoff_request',{...args,task:'Review',max_rounds:2});
 const post=await f.transfer(f.nova,f.atlas,h),child=await f.claim(f.atlas,'message:'+post.id);
 await f.nova.sql('UPDATE requests SET cancelled_at=? WHERE id=?',Date.now(),args.id).run();
 await runCollaboration(f.nova);const cancel=f.posts.find(p=>p.embeds?.[0]?.fields&&JSON.parse(p.embeds[0].fields[0].value).kind==='cancel');
 assert.equal(cancel.channel_id,f.channel);await ingestPeer(f.atlas,f.channel,cancel);
 await assert.rejects(f.atlas.tool('finish_handoff',{...child.args,result:'Too late'}),/cancelled/);
});

test('progress panels update on state changes only; abnormal work alerts once without agent wakeups',async()=>{
 const f=await fixture();await updateCollaborationMonitor(f.nova);const initial=f.posts.length;
 await updateCollaborationMonitor(f.nova);assert.equal(f.posts.length,initial);
 const args=await f.create();await f.nova.sql("UPDATE requests SET status='pending',created_at=? WHERE id=?",Date.now()-240000,args.id).run();
 await runCollaboration(f.nova);await runCollaboration(f.nova);
 const alerts=f.posts.filter(p=>p.embeds?.[0]?.footer?.text.startsWith('alert:'));assert.equal(alerts.length,1);assert.equal(alerts[0].channel_id,f.channel);
 assert.ok((await f.nova.tool('collaboration_status')).work.find(r=>r.id===args.id));
 f.posts.splice(f.posts.findIndex(p=>p.id===args.id.split(':')[1]),1);await f.atlas.poll();assert.equal((await f.atlas.tool('inbox')).length,0,'Dashboard/alert woke the peer agent');
 const post={id:'9999',author:{id:'10'},content:'not a task',mentions:[]};assert.equal(await acceptsRoutedMessage(f.nova,post,{id:f.channel,name:'bridge'}),false);
});

test('uncertain panel creation reconciles the existing message instead of duplicating it',async()=>{
 const f=await fixture(),fetch=f.nova.fetch;let lose=true;
 f.nova.fetch=async(url,opts)=>{const result=await fetch(url,opts);if(lose&&opts?.method==='POST'){lose=false;throw new Error('lost response');}return result;};
 await updateCollaborationMonitor(f.nova);assert.equal((await f.nova.tool('collaboration_status')).panel.state,'unknown');
 await updateCollaborationMonitor(f.nova);assert.equal((await f.nova.tool('collaboration_status')).panel.state,'ready');
 assert.equal(f.posts.filter(p=>p.embeds?.[0]?.footer?.text==='agentferry-status/v1:nova').length,1);
});

test('poll prioritizes #bridge and persists one cursor per channel; unchanged catalog cursors skip message downloads',async()=>{
 const f=await fixture();for(let i=300;i<330;i++)f.catalog.push({id:String(i),type:0,name:'idle',guild_id:'100'});
 for(let i=0;i<50;i++)f.posts.push({id:String(2000+i),channel_id:f.channel,author:{id:'999',bot:true},content:'ignore'});
 let cursorWrites=0, cursorReads=0;
 const sql=f.nova.sql.bind(f.nova);
 f.nova.sql=(q,...args)=>{
   if(q.startsWith('INSERT INTO cursors'))cursorWrites++;
   if(/\b(?:FROM|JOIN)\s+cursors\b/i.test(q))cursorReads++;
   return sql(q,...args);
 };
 f.calls.length=0;await f.nova.poll();assert.equal(f.calls.find(c=>c.path.endsWith('/messages')).path,`/channels/${f.channel}/messages`);assert.equal(cursorWrites,1);
 f.catalog.find(c=>c.id===f.channel).last_message_id='2049';f.calls.length=0;cursorReads=0;
 await f.nova.poll();
 assert.ok(!f.calls.some(c=>c.path===`/channels/${f.channel}/messages`));
 assert.equal(cursorReads,1);
});

test('file/review fields are optional so text-only tasks need no attachments',()=>{

 for(const name of ['handoff_request','finish_handoff']){const d=toolDefinitions.find(t=>t.name===name);assert.ok(!d.inputSchema.required.includes('files'));assert.ok(d.inputSchema.properties.files);}
});

test('production MCP handoff queues immediate background transport instead of waiting for Cron',async()=>{
 const f=await fixture(),args=await f.create(),original=globalThis.fetch,pending=[];
 try{
  globalThis.fetch=f.nova.fetch;
  const response=await worker.fetch(new Request('https://example.test/mcp',{method:'POST',headers:{Authorization:'Bearer '+f.nova.env.MCP_TOKEN,'Content-Type':'application/json'},body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name:'collaborate',arguments:{action:'delegate',id:args.id,claim_token:args.claim_token,task:'Immediate'}}})}),f.nova.env,{waitUntil(p){pending.push(p);}});
  const rpc=await response.json();assert.equal(rpc.result.isError,undefined);await Promise.all(pending);
  const id=JSON.parse(rpc.result.content[0].text).handoff_id;
  assert.equal((await f.nova.sql('SELECT state FROM peer_outbox WHERE id=?',id+':task').first()).state,'sent');
  assert.ok(f.posts.some(p=>p.embeds?.[0]?.fields&&JSON.parse(p.embeds[0].fields[0].value).id===id));
 }finally{globalThis.fetch=original;}
});

test('only durable prefix advances on partial ingestion failure with batched cursors',async()=>{
 const f=await fixture();for(let i=0;i<3;i++)f.posts.push({id:String(9000+i),channel_id:'200',author:{id:'10'},content:'依頼: task',timestamp:new Date().toISOString()});
 const save=f.nova.save.bind(f.nova);f.nova.save=async(...args)=>{if(args[0]==='message:9001')throw new Error('D1 unavailable');return save(...args);};
 await assert.rejects(f.nova.poll(),/D1 unavailable/);assert.equal((await f.nova.sql('SELECT message_id FROM cursors WHERE channel_id=?','200').first()).message_id,'9000');
 f.nova.save=save;await f.nova.poll();assert.equal((await f.nova.sql('SELECT COUNT(*) AS n FROM requests').first()).n,3);
});

test('a truncated original attachment cleans partial storage and leaves the original claim intact',async()=>{
 const f=await fixture(),args=await f.create(),post=f.posts.find(p=>p.id===args.id.split(':')[1]),url='https://cdn.discordapp.com/attachments/200/9000/file.txt';
 post.attachments=[{id:'9000',filename:'file.txt',size:100,url}];f.binary.set(url,new Uint8Array(10));
 await f.nova.sql('UPDATE requests SET payload=? WHERE id=?',JSON.stringify({message:post,context:[]}),args.id).run();
 await assert.rejects(f.nova.tool('handoff_request',{...args,task:'Review',attachment_ids:['9000']}),/truncated/);
 assert.equal((await f.nova.get(args.id)).status,'claimed');assert.equal((await f.nova.sql('SELECT COUNT(*) AS n FROM file_uploads').first()).n,0);assert.equal((await f.nova.sql('SELECT COUNT(*) AS n FROM handoffs').first()).n,0);
});

test('an alert whose response was lost is reconciled rather than posted twice',async()=>{
 const f=await fixture(),args=await f.create();await f.nova.sql("UPDATE requests SET status='pending',created_at=? WHERE id=?",Date.now()-240000,args.id).run();
 await updateCollaborationMonitor(f.nova);
 const original=f.nova.fetch;let lost=false;
 f.nova.fetch=async(url,opts={})=>{const response=await original(url,opts);if(opts.method==='POST'&&!lost){lost=true;throw new Error('lost alert response');}return response;};
 await flushPeerOutbox(f.nova);await f.nova.sql("UPDATE peer_outbox SET lease_until=0 WHERE kind='alert'").run();await flushPeerOutbox(f.nova);
 assert.equal(f.posts.filter(p=>p.embeds?.[0]?.footer?.text.startsWith('alert:')).length,1);
 assert.equal((await f.nova.sql("SELECT state FROM peer_outbox WHERE kind='alert'").first()).state,'sent');
});
