import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker, { Bridge } from '../src/worker.js';
import { D1 } from './helpers/d1.js';
import { Events, principal } from '../src/events.js';
import { ingest, applyControl, modeFor } from '../src/workflow.js';
import { runSchedules } from '../src/messaging.js';
import { CHUNK_BYTES, uploadRoute } from '../src/files.js';
const png=readFileSync(new URL('./fixtures/pixel.png',import.meta.url));
async function setup(){
 const env={BRIDGE_LANGUAGE:'ja',DB:new D1(),DISCORD_CHANNEL_MODE:'guild',DISCORD_GUILD_ID:'100',DISCORD_USER_ID:'10',DISCORD_USER_IDS:'11',DISCORD_APPLICATION_ID:'20',DISCORD_BOT_TOKEN:'test-bot',MCP_TOKEN:'test-mcp',OAUTH_ISSUER:'https://test.example',EVENTS_ENABLED:'true',EVENTS_ALLOWED_ORIGINS:'https://chatgpt.com'};
 const calls=[],writes=[],events=[];let counter=400;
 const bridge=new Bridge(env,async(url,options={})=>{
  const parsed=new URL(url),path=parsed.pathname.replace('/api/v10',''),method=options.method||'GET';calls.push({path,method,options});
  if(parsed.hostname==='chatgpt.com'){const data=JSON.parse(options.body);events.push(data);return data.type==='verification'?Response.json({challenge:data.challenge}):new Response(null,{status:204});}
  // Reactions have no body/message ID; keep them in calls, not the message-write fixture.
  if(method==='PUT'&&path.includes('/reactions/'))return new Response(null,{status:204});
  if(method==='GET'){
   if(/^\/channels\/\d+$/.test(path))return Response.json({id:path.split('/').at(-1),guild_id:path==='/channels/999'?'999':'100',type:0,parent_id:path==='/channels/201'?'200':undefined});
   if(path.startsWith('/webhooks/'))return Response.json({id:'499'});
   if(path.endsWith('/messages'))return Response.json([]);
   if(/\/messages\/\d+$/.test(path))return Response.json({id:path.split('/').at(-1),author:{id:'20'},attachments:[{id:'500',filename:'big.pdf',size:9*1024*1024,url:'https://cdn.discordapp.com/attachments/200/500/big.pdf'}]});
   throw new Error('Unexpected GET '+path);
  }
  let body=options.body;
  if(body instanceof ReadableStream){const form=await new Request(url,options).formData();body=form;}
  const id=String(++counter);writes.push({path,method,body,id});
  return Response.json({id});
 });
 const create=async(id='request-1',user='10',source='message')=>{
  await bridge.save(id,source,'200','300',user,{message:{id:'300',content:'Original',attachments:[]},...(source==='interaction'?{application_id:'20',interaction_token:'test-interaction-token'}:{})});
  const claim=await bridge.tool('claim_request',{id});return{id,claim_token:claim.claim_token};
 };
 const send=(extra={})=>bridge.tool('send_message',{destination:'channel',id:'',claim_token:'',channel_id:'200',reply_to:'',text:'hello',files:[],delivery_id:'delivery-001',...extra});
 return{env,bridge,calls,writes,events,create,send};
}
const post=(id,time,extra={})=>({id,channel_id:'200',author:{id:'10'},content:'依頼: Message '+id,attachments:[],timestamp:new Date(time).toISOString(),...extra});

test('unified send accepts text, images, PDFs and multiple sends without a pending request',async()=>{
 const {send,writes}=await setup();
 await send();await send({delivery_id:'delivery-002',text:'image',files:[{filename:'image.png',data_base64:png.toString('base64'),upload_id:''}]});
 await send({delivery_id:'delivery-003',text:'',reply_to:'350',files:[{filename:'paper.pdf',data_base64:Buffer.from('%PDF-test').toString('base64'),upload_id:''}]});
 assert.equal(writes.length,3);assert.equal(writes[0].path,'/channels/200/messages');
 assert.equal(JSON.parse(writes[0].body).message_reference,undefined);
 assert.equal(JSON.parse(writes[2].body.get('payload_json')).message_reference.message_id,'350');
 assert.deepEqual(Buffer.from(await writes[1].body.get('files[0]').arrayBuffer()),png);
});
test('unified request sends do not complete; completion and later image follow-up are independent',async()=>{
 const {bridge,create,send,writes}=await setup(),args=await create();
 const destination={...args,destination:'request',channel_id:''};
 await send(destination);assert.equal((await bridge.get(args.id)).status,'claimed');
 await send({...destination,delivery_id:'delivery-002',text:'more'});
 await bridge.tool('complete_request',args);assert.equal((await bridge.get(args.id)).status,'done');
 await send({...destination,claim_token:'',delivery_id:'delivery-003',text:'',files:[{filename:'image.png',data_base64:png.toString('base64'),upload_id:''}]});
 assert.equal(writes.length,3);assert.equal((await bridge.get(args.id)).status,'done');
 assert.equal((await bridge.tool('complete_request',args)).already_completed,true);
});
test('first interaction send edits deferred original; subsequent sends post to channel',async()=>{
 const {create,send,writes}=await setup(),args=await create('slash','10','interaction');
 await send({...args,destination:'request',channel_id:''});
 await send({...args,destination:'request',channel_id:'',delivery_id:'delivery-002'});
 assert.equal(writes[0].method,'PATCH');assert.ok(writes[0].path.endsWith('/messages/@original'));assert.equal(writes[1].method,'POST');
});
test('stable delivery IDs deduplicate and cannot be reused with different content',async()=>{
 const {send,writes}=await setup();await send();assert.equal((await send()).already_sent,true);
 await assert.rejects(send({text:'different'}),/different content/);assert.equal(writes.length,1);
 const results=await Promise.allSettled([send({delivery_id:'delivery-002'}),send({delivery_id:'delivery-002'})]);
 assert.ok(results.some(r=>r.status==='fulfilled'));assert.equal(writes.length,2);
});
test('new sends reject cross-server targets, revoked requests and invalid content before writes',async()=>{
 const {send,writes,bridge,env,create}=await setup(),args=await create('friend','11');
 await assert.rejects(send({channel_id:'999'}),/outside configured server/);
 await assert.rejects(send({text:'',files:[]}),/Text or files/);
 await assert.rejects(send({reply_to:'../bad'}),/Invalid reply/);
 env.DISCORD_USER_IDS='';await assert.rejects(send({...args,destination:'request',channel_id:''}),/not found/);
 assert.equal(writes.length,0);
});
test('uncertain unified send blocks completion and other writes, recovery is explicit and does not send',async()=>{
 const {send,bridge,create,writes}=await setup(),args=await create();const original=bridge.fetch;
 bridge.fetch=async(url,options)=>{if(options.method==='POST')throw new Error('timeout');return original(url,options);};
 const input={...args,destination:'request',channel_id:''};await assert.rejects(send(input),/timeout/);
 await assert.rejects(bridge.tool('complete_request',args),/unresolved/);
 await assert.rejects(bridge.tool('send_message',{delivery_id:'test-final-send',complete:true,...args,text:'again'}),/in progress/);
 const [record]=await bridge.tool('list_sends');
 await assert.rejects(bridge.tool('recover_send',{delivery_id:record.delivery_id,resolution:'retry',message_id:'',confirmed_not_sent:true}),/in flight/);
 await bridge.sql('UPDATE message_sends SET created_at=0').run();
 await assert.rejects(bridge.tool('recover_send',{delivery_id:record.delivery_id,resolution:'retry',message_id:'',confirmed_not_sent:false}),/Explicit/);
 await bridge.tool('recover_send',{delivery_id:record.delivery_id,resolution:'retry',message_id:'',confirmed_not_sent:true});assert.equal(writes.length,0);
 bridge.fetch=original;await send(input);assert.equal(writes.length,1);
});
test('send recovery verifies message ownership and matching nonce before marking sent',async()=>{
 const {send,bridge}=await setup(),original=bridge.fetch;
 bridge.fetch=async(url,options)=>{if(options.method==='POST')throw new Error('timeout');return original(url,options);};await assert.rejects(send());
 const [record]=await bridge.tool('list_sends');await bridge.sql('UPDATE message_sends SET created_at=0').run();bridge.fetch=original;
 await assert.rejects(bridge.tool('recover_send',{delivery_id:record.delivery_id,resolution:'sent',message_id:'401',confirmed_not_sent:false}),/Cannot verify/);
 bridge.fetch=async(url,options)=>String(url).endsWith('/messages/401')?Response.json({id:'401',author:{id:'20'},nonce:record.delivery_id.slice(0,24)}):original(url,options);
 await bridge.tool('recover_send',{delivery_id:record.delivery_id,resolution:'sent',message_id:'401',confirmed_not_sent:false});assert.equal((await send()).already_sent,true);
});
test('request completion refuses an active send and cancellation racing with preflight prevents sending',async()=>{
 const {bridge,create,send,writes}=await setup(),args=await create(),original=bridge.fetch;
 bridge.fetch=async(url,options)=>{if(!options.method)await bridge.sql('UPDATE requests SET cancelled_at=1 WHERE id=?',args.id).run();return original(url,options);};
 await assert.rejects(send({...args,destination:'request',channel_id:''}),/changed|cancel/);assert.equal(writes.length,0);
 await assert.rejects(bridge.tool('complete_request',args),/cancelled/);
});

test('two adjacent tasks are immediately available and have separate events',async()=>{
 const {bridge,env,events}=await setup();const manager=new Events(env,bridge.fetch);
 await manager.handle('events/subscribe',{name:'discord.request.created',arguments:{guild_id:'100',user_id:'10'},delivery:{mode:'webhook',url:'https://chatgpt.com/test-callback',secret:'whsec_'+Buffer.alloc(32,1).toString('base64')}});
 const time=Date.now();await ingest(bridge,'200',post('301',time),[]);await ingest(bridge,'200',post('302',time+1000,{attachments:[{id:'500',filename:'big.pdf',size:9*1024*1024}]}),[]);
 assert.equal((await bridge.tool('inbox')).length,2);
 assert.equal((await bridge.events()).delivered,2);assert.equal(events.filter(e=>e.eventId).length,2);
 const row=await bridge.tool('read_request',{id:'message:301'});
 assert.equal(row.messages.length,1);assert.equal(row.message.content,'Message 301');
 assert.equal((await bridge.tool('read_request',{id:'message:302'})).message.attachments[0].source_message_id,'302');
});
test('independent posts survive retries across channels and users',async()=>{
 const {bridge}=await setup(),time=Date.now()-30000;
 await ingest(bridge,'200',post('301',time),[]);await ingest(bridge,'200',post('302',time+1000),[]);await ingest(bridge,'200',post('302',time+1000),[]);
 await ingest(bridge,'200',post('303',time+15000),[]);await ingest(bridge,'201',post('304',time+1000,{channel_id:'201'}),[]);await ingest(bridge,'200',post('305',time+1000,{author:{id:'11'}}),[]);
 assert.equal((await bridge.sql('SELECT COUNT(*) AS n FROM requests').first()).n,5);assert.equal((await bridge.sql('SELECT COUNT(*) AS n FROM request_messages').first()).n,0);
});
test('claimed and already-notified requests cannot absorb ordinary bursts',async()=>{
 const {bridge}=await setup(),time=Date.now()-20000;
 await ingest(bridge,'200',post('301',time),[]);await bridge.tool('claim_request',{id:'message:301'});
 await ingest(bridge,'200',post('302',time+1000),[]);assert.equal((await bridge.sql('SELECT COUNT(*) AS n FROM requests').first()).n,2);
});
test('explicit additions update the original request and force reading before further writes',async()=>{
 const {bridge,create,send}=await setup(),args=await create();
 const update=post('310',Date.now(),{content:'追加: 図も見て',attachments:[{id:'500',size:9*1024*1024}],message_reference:{message_id:'300'}});
 assert.equal((await applyControl(bridge,'200',update)).applied,true);await applyControl(bridge,'200',update);
 assert.equal((await bridge.get(args.id)).revision,1);
 await assert.rejects(send({...args,destination:'request',channel_id:''}),/additions/);
 await assert.rejects(bridge.tool('send_message',{delivery_id:'test-final-send',complete:true,...args,text:'stale answer'}),/additions/);
 const read=await bridge.tool('read_request',args);assert.ok(read.message.content.includes('図も見て'));assert.equal(read.message.attachments.length,1);
 await send({...args,destination:'request',channel_id:''});
});
test('cancellation is scoped to the requester, hides inbox and blocks all request writes',async()=>{
 const {bridge,create,send}=await setup(),args=await create();
 const foreign=post('310',Date.now(),{content:'キャンセル',author:{id:'11'},message_reference:{message_id:'300'}});assert.equal((await applyControl(bridge,'200',foreign)).applied,false);
 assert.equal((await applyControl(bridge,'200',post('311',Date.now(),{content:'やっぱり止めて'}))).applied,true);
 assert.equal((await bridge.tool('inbox')).length,0);assert.equal((await bridge.tool('read_request',{id:args.id})).cancelled,true);
 for(const tool of ['reply','update_progress','start_thread'])await assert.rejects(bridge.tool(tool,{...args,text:'stop',name:'no'}),/cancelled/);
 await assert.rejects(send({...args,destination:'request',channel_id:''}),/cancelled/);
});
test('ambiguous cancel requires a reply; quoted stop text does not cancel',async()=>{
 const {bridge,create}=await setup();await create('one');await create('two');
 assert.equal((await applyControl(bridge,'200',post('310',Date.now(),{content:'キャンセル'}))).reason,'ambiguous_reply_required');
 assert.equal(await applyControl(bridge,'200',post('311',Date.now(),{content:'「キャンセル」と書いてある'})),null);
 assert.equal((await bridge.get('one')).cancelled_at,null);
});
test('task mode defaults to explicit, rejects automatic modes and inherits into threads',async()=>{
 const {bridge}=await setup();
 for(const mode of ['mentions','all']) await assert.rejects(bridge.tool('set_channel_mode',{channel_id:'200',mode}),/Invalid/);
 assert.equal(await modeFor(bridge,'201','200'),'explicit');
 await bridge.tool('set_channel_mode',{channel_id:'200',mode:'off'});
 assert.equal(await modeFor(bridge,'201','200'),'off');
 await bridge.tool('set_channel_mode',{channel_id:'201',mode:'explicit'});
 assert.equal(await modeFor(bridge,'201','200'),'explicit');
 await assert.rejects(bridge.tool('set_channel_mode',{channel_id:'999',mode:'explicit'}),/outside configured server/);
});
test('attachment link refreshes the member message URL for a file above 8 MiB',async()=>{
 const {bridge,calls}=await setup();await ingest(bridge,'200',post('301',Date.now()-20000),[]);await ingest(bridge,'200',post('302',Date.now()-19000,{attachments:[{id:'500',size:9*1024*1024}]}),[]);
 const result=await bridge.tool('read_attachment',{mode:'link',id:'message:302',attachment_id:'500'});assert.equal(result.size,9*1024*1024);assert.ok(result.url.startsWith('https://cdn.discordapp.com/attachments/'));assert.ok(calls.some(c=>c.path==='/channels/200/messages/302'));
 await assert.rejects(bridge.tool('read_attachment',{id:'message:302',attachment_id:'500'}),/8 MiB/);
});

test('raw uploads require scoped tokens, exact chunks and completion; duplicate chunk writes are safe',async()=>{
 const {bridge}=await setup();const data=Buffer.alloc(CHUNK_BYTES+17,7),upload=await bridge.tool('create_upload',{filename:'large.pdf',size:data.length});
 const request=(path,method,body,token=upload.upload_token)=>new Request(upload.upload_url+'/'+path,{method,headers:{authorization:'Bearer '+token},...(body?{body}: {})});
 await assert.rejects(uploadRoute(bridge,request('0','PUT',data.subarray(0,CHUNK_BYTES),'wrong')),/Unauthorized/);
 await assert.rejects(uploadRoute(bridge,request('complete','POST')),/incomplete/);
 await assert.rejects(uploadRoute(bridge,request('0','PUT',Buffer.alloc(2))),/length/);
 await uploadRoute(bridge,request('0','PUT',data.subarray(0,CHUNK_BYTES)));await uploadRoute(bridge,request('0','PUT',data.subarray(0,CHUNK_BYTES)));
 await assert.rejects(uploadRoute(bridge,request('0','PUT',Buffer.alloc(CHUNK_BYTES,8))),/differs/);
 await uploadRoute(bridge,request('1','PUT',data.subarray(CHUNK_BYTES)));assert.equal((await(await uploadRoute(bridge,request('complete','POST'))).json()).ready,true);
 assert.equal((await bridge.sql('SELECT COUNT(*) AS n FROM file_chunks').first()).n,2);
});
test('large file upload streams exact bytes to Discord without putting base64 in the send tool',async()=>{
 const {bridge,send,writes}=await setup();const data=Buffer.alloc(9*1024*1024,31),upload=await bridge.tool('create_upload',{filename:'big.pdf',size:data.length});
 for(let i=0;i<Math.ceil(data.length/CHUNK_BYTES);i++)await uploadRoute(bridge,new Request(upload.upload_url+'/'+i,{method:'PUT',headers:{authorization:'Bearer '+upload.upload_token},body:data.subarray(i*CHUNK_BYTES,(i+1)*CHUNK_BYTES)}));
 await uploadRoute(bridge,new Request(upload.upload_url+'/complete',{method:'POST',headers:{authorization:'Bearer '+upload.upload_token}}));
 await send({text:'large',files:[{filename:'big.pdf',upload_id:upload.upload_id,data_base64:''}]});
 assert.deepEqual(Buffer.from(await writes[0].body.get('files[0]').arrayBuffer()),data);assert.equal(writes[0].body.get('files[0]').type,'application/pdf');
 const sends=await bridge.tool('list_sends');assert.ok(!JSON.stringify(sends).includes(upload.upload_token));
});
test('unfinished, expired and foreign-owner uploads cannot be sent; quota and size limits apply',async()=>{
 const {bridge,send,env}=await setup();const upload=await bridge.tool('create_upload',{filename:'big.pdf',size:1});
 const files=[{filename:'big.pdf',upload_id:upload.upload_id,data_base64:''}];await assert.rejects(send({files}),/Upload unavailable/);
 await assert.rejects(bridge.tool('create_upload',{filename:'huge.pdf',size:25*1024*1024+1}),/25 MiB/);
 await bridge.sql("UPDATE file_uploads SET state='ready',expires_at=0").run();await assert.rejects(send({files}),/Upload unavailable/);
 await bridge.sql("UPDATE file_uploads SET expires_at=?",Date.now()+3600000).run();env.MCP_TOKEN='rotated';await assert.rejects(send({files}),/Upload unavailable/);
});

test('reminders honor timezone, deduplicate and send exactly once through the common sender',async()=>{
 const {bridge,writes}=await setup();const at=new Date(Date.now()+60000).toISOString();
 const args={schedule_id:'remind-1',channel_id:'200',text:'Remember',at};const saved=await bridge.tool('schedule_message',args);assert.equal((await bridge.tool('schedule_message',args)).already_exists,true);
 await assert.rejects(bridge.tool('schedule_message',{...args,text:'Different'}),/different reminder/);
 await assert.rejects(bridge.tool('schedule_message',{...args,at:'2026-11-28T09:00:00'}),/timezone/);
 await bridge.sql('UPDATE scheduled_messages SET due_at=0').run();await Promise.all([runSchedules(bridge),runSchedules(bridge)]);assert.equal(writes.length,1);
 assert.equal((await bridge.tool('list_schedules'))[0].state,'sent');assert.ok(saved.schedule_id);
});
test('idle reminder ticks use one read and a cleanup marker preserves the ten oldest due reminders',async t=>{
 const {bridge,writes}=await setup(),owner=await principal(bridge.env);
 await bridge.tool('schedule_message',{schedule_id:'future',channel_id:'200',text:'later',at:new Date(Date.now()+3600000).toISOString()});
 const sql=t.mock.method(bridge,'sql');
 assert.deepEqual(await runSchedules(bridge),{sent:0});
 assert.equal(sql.mock.callCount(),1);
 assert.doesNotMatch(sql.mock.calls[0].arguments[0],/\bDELETE\b/i);
 sql.mock.restore();
 const upload=await bridge.tool('create_upload',{filename:'pending.pdf',size:1});
 for(let i=10;i>=0;i--) {
  await bridge.sql("INSERT INTO scheduled_messages(id,principal_id,channel_id,text,due_at,created_at) VALUES(?,?,'200',?,?,0)",
   'due-'+i,owner,'reminder '+i,i).run();
 }
 assert.deepEqual(await runSchedules(bridge),{sent:10});
 assert.deepEqual(writes.map(w=>JSON.parse(w.body).content),Array.from({length:10},(_,i)=>'reminder '+i));
 assert.deepEqual(await runSchedules(bridge),{sent:1});
 assert.equal(JSON.parse(writes.at(-1).body).content,'reminder 10');
 assert.ok(await bridge.sql('SELECT 1 FROM file_uploads WHERE id=?',upload.upload_id).first());
});
test('cancelling reminders prevents delivery and uncertain scheduled sends require review',async()=>{
 const {bridge,writes}=await setup(),args={schedule_id:'remind-1',channel_id:'200',text:'Remember',at:new Date(Date.now()+60000).toISOString()};
 const first=await bridge.tool('schedule_message',args);await bridge.tool('cancel_schedule',{schedule_id:first.schedule_id});await bridge.sql('UPDATE scheduled_messages SET due_at=0').run();await runSchedules(bridge);assert.equal(writes.length,0);
 await bridge.tool('schedule_message',{...args,schedule_id:'remind-2'});await bridge.sql('UPDATE scheduled_messages SET due_at=0').run();const original=bridge.fetch;
 bridge.fetch=async(url,options)=>{if(options.method==='POST')throw new Error('timeout');return original(url,options);};await runSchedules(bridge);await runSchedules(bridge);
 assert.equal((await bridge.tool('list_schedules')).find(r=>r.state!=='cancelled').state,'needs_review');assert.equal((await bridge.tool('list_sends')).length,1);
 const [record]=await bridge.tool('list_sends');await bridge.sql('UPDATE message_sends SET created_at=0').run();bridge.fetch=original;
 await bridge.tool('recover_send',{delivery_id:record.delivery_id,resolution:'retry',message_id:'',confirmed_not_sent:true});
 await bridge.tool('send_message',{destination:'channel',id:'',claim_token:'',channel_id:'200',reply_to:'',text:'Remember',files:[],delivery_id:record.original_delivery_id});
 assert.equal((await bridge.tool('list_schedules')).find(r=>r.state!=='cancelled').state,'sent');
});
test('request recovery needs explicit no-effect confirmation, clears only failed locks and never sends',async()=>{
 const {bridge,create,writes}=await setup(),args=await create();await bridge.sql("UPDATE requests SET status='sending',lease_until=0 WHERE id=?",args.id).run();
 assert.equal((await bridge.tool('list_failed_requests')).length,1);
 await assert.rejects(bridge.tool('recover_request',{id:args.id,resolution:'retry',confirmed_not_sent:false,reason:'Checked'}),/Explicitly/);
 await bridge.tool('recover_request',{id:args.id,resolution:'retry',confirmed_not_sent:true,reason:'Checked Discord: no send'});
 assert.equal((await bridge.get(args.id)).status,'pending');assert.equal(writes.length,0);assert.equal((await bridge.sql('SELECT COUNT(*) AS n FROM recovery_log').first()).n,1);
});

test('upload quota is bounded and expiry cleanup removes stored chunks',async()=>{
 const {bridge}=await setup();
 const uploaded=[];for(let i=0;i<5;i++)uploaded.push(await bridge.tool('create_upload',{filename:`file${i}.pdf`,size:25*1024*1024}));
 await assert.rejects(bridge.tool('create_upload',{filename:'overflow.pdf',size:25*1024*1024}),/quota/);
 await uploadRoute(bridge,new Request(uploaded[0].upload_url+'/0',{method:'PUT',headers:{authorization:'Bearer '+uploaded[0].upload_token},body:Buffer.alloc(CHUNK_BYTES)}));
 await bridge.sql('UPDATE file_uploads SET expires_at=0').run();await runSchedules(bridge);
 assert.equal((await bridge.sql('SELECT COUNT(*) AS n FROM file_chunks').first()).n,0);
 assert.equal((await bridge.sql('SELECT COUNT(*) AS n FROM file_uploads').first()).n,0);
});
test('re-uploaded identical file can retry the same delivery after explicit recovery',async()=>{
 const {bridge,send,writes}=await setup();
 async function upload(){const u=await bridge.tool('create_upload',{filename:'same.txt',size:3});await uploadRoute(bridge,new Request(u.upload_url+'/0',{method:'PUT',headers:{authorization:'Bearer '+u.upload_token},body:Buffer.from('abc')}));await uploadRoute(bridge,new Request(u.upload_url+'/complete',{method:'POST',headers:{authorization:'Bearer '+u.upload_token}}));return u.upload_id;}
 const first=await upload(),original=bridge.fetch;bridge.fetch=async(url,options)=>{if(options.method==='POST')throw new Error('timeout');return original(url,options);};
 await assert.rejects(send({files:[{filename:'same.txt',upload_id:first,data_base64:''}]}));
 const [record]=await bridge.tool('list_sends');await bridge.sql('UPDATE message_sends SET created_at=0').run();bridge.fetch=original;
 await bridge.tool('recover_send',{delivery_id:record.delivery_id,resolution:'retry',message_id:'',confirmed_not_sent:true});
 const second=await upload();assert.notEqual(first,second);await send({files:[{filename:'same.txt',upload_id:second,data_base64:''}]});assert.equal(writes.length,1);
});
test('different reply targets do not accidentally form one burst',async()=>{
 const {bridge}=await setup(),time=Date.now()-20000;
 await ingest(bridge,'200',post('301',time,{message_reference:{message_id:'290'}}),[]);
 await ingest(bridge,'200',post('302',time+1000,{message_reference:{message_id:'291'}}),[]);
 assert.equal((await bridge.sql('SELECT COUNT(*) AS n FROM requests').first()).n,2);
});
test('cancel during a send records actual delivery but cannot be marked completed',async()=>{
 const {bridge,send,create,writes}=await setup(),args=await create(),original=bridge.fetch;
 bridge.fetch=async(url,options)=>{if(options.method==='POST')await applyControl(bridge,'200',post('310',Date.now(),{content:'キャンセル'}));return original(url,options);};
 await send({...args,destination:'request',channel_id:''});assert.equal(writes.length,1);
 assert.ok((await bridge.get(args.id)).cancelled_at);assert.equal((await bridge.tool('list_sends'))[0].state,'sent');
 await assert.rejects(bridge.tool('complete_request',args),/cancelled/);
});
test('uncertain progress edit can be recovered only when the known message content matches',async()=>{
 const {bridge,send,create}=await setup(),args=await create();await bridge.sql("UPDATE requests SET progress_id='399' WHERE id=?",args.id).run();
 const original=bridge.fetch;bridge.fetch=async(url,options)=>{if(options.method==='PATCH')throw new Error('timeout');return original(url,options);};
 await assert.rejects(send({...args,destination:'request',channel_id:''}));const [record]=await bridge.tool('list_sends');await bridge.sql('UPDATE message_sends SET created_at=0').run();
 bridge.fetch=async(url,options)=>String(url).endsWith('/messages/399')?Response.json({id:'399',author:{id:'20'},content:'wrong',attachments:[]}):original(url,options);
 const recover={delivery_id:record.delivery_id,resolution:'sent',message_id:'399',confirmed_not_sent:false};await assert.rejects(bridge.tool('recover_send',recover),/Cannot verify/);
 bridge.fetch=async(url,options)=>String(url).endsWith('/messages/399')?Response.json({id:'399',author:{id:'20'},content:'hello',attachments:[]}):original(url,options);
 await bridge.tool('recover_send',recover);assert.equal((await bridge.get(args.id)).reply_id,'399');
});

test('addition limit is durably rejected and polling advances to later messages and channels',async()=>{
 const {bridge,create,writes}=await setup(),args=await create(),original=bridge.fetch;
 for(let i=0;i<100;i++)await bridge.sql('INSERT INTO request_messages VALUES(?,?,?,?,?)',String(5000+i),args.id,'200','{}',Date.now()).run();
 bridge.fetch=async(url,options={})=>{
  const path=new URL(url).pathname.replace('/api/v10','');
  if(path==='/guilds/100/channels')return Response.json([{id:'200',type:0},{id:'201',type:0}]);
  if(path==='/guilds/100/threads/active')return Response.json({threads:[]});
  if(!options.method&&path==='/channels/200/messages')return Response.json([post('1000',Date.now(),{content:'追加: more'}),post('1001',Date.now())]);
  if(!options.method&&path==='/channels/201/messages')return Response.json([post('1002',Date.now(),{channel_id:'201'})]);
  return original(url,options);
 };
 await bridge.poll();await bridge.poll();
 const receipt=JSON.parse((await bridge.sql("SELECT result FROM ingest_receipts WHERE message_id='1000'").first()).result);
 assert.equal(receipt.reason,'addition_limit');assert.equal(receipt.applied,false);
 assert.equal((await bridge.sql("SELECT message_id FROM cursors WHERE channel_id='200'").first()).message_id,'1001');
 assert.ok(await bridge.get('message:1002'));assert.equal(writes.length,1);
 assert.match(JSON.parse(writes[0].body).content,/新しい依頼/);
 assert.equal((await bridge.get(args.id)).revision,0);
});

test('signed slash additions retain attachment URLs without treating interaction IDs as message IDs',async()=>{
 const {bridge,env,create,calls}=await setup(),args=await create(),original=bridge.fetch;
 const pair=await crypto.subtle.generateKey('Ed25519',true,['sign','verify']);
 env.DISCORD_PUBLIC_KEY=Buffer.from(await crypto.subtle.exportKey('raw',pair.publicKey)).toString('hex');
 const data={id:'900',type:2,application_id:'20',guild_id:'100',channel_id:'200',token:'never-persist-this',member:{user:{id:'10'}},data:{name:'task',options:[{name:'text',value:'追加: PDF'},{name:'file',value:'500'}],resolved:{attachments:{'500':{id:'500',filename:'paper.pdf',size:9,url:'https://cdn.discordapp.com/attachments/200/500/paper.pdf'}}}}};
 const body=JSON.stringify(data),timestamp=String(Math.floor(Date.now()/1000));
 const signature=Buffer.from(await crypto.subtle.sign('Ed25519',pair.privateKey,new TextEncoder().encode(timestamp+body))).toString('hex');
 const response=await bridge.interaction(new Request('https://test.example/interactions',{method:'POST',headers:{'x-signature-ed25519':signature,'x-signature-timestamp':timestamp},body}));
 assert.match((await response.json()).data.content,/追加しました/);
 bridge.fetch=async(url,options)=>String(url).startsWith('https://cdn.discordapp.com/')?new Response('%PDF-test'):original(url,options);
 const link=await bridge.tool('read_attachment',{mode:'link',id:args.id,attachment_id:'500'});
 assert.equal(link.filename,'paper.pdf');
 const attachment=await bridge.tool('read_attachment',{id:args.id,attachment_id:'500'});
 assert.equal(Buffer.from(attachment.content[0].resource.blob,'base64').toString(),'%PDF-test');
 assert.ok(!calls.some(c=>c.path.includes('/messages/900')));
 assert.ok(!(await bridge.sql("SELECT payload FROM request_messages WHERE message_id='900'").first()).payload.includes(data.token));
});

test('completed unanswered slash request follows up via Bot channel without an interaction token or reference',async()=>{
 const {bridge,create,send,calls,writes}=await setup(),args=await create('slash','10','interaction');
 await bridge.sql('UPDATE requests SET message_id=NULL WHERE id=?',args.id).run();
 await bridge.tool('complete_request',args);
 await send({...args,claim_token:'',destination:'request',channel_id:''});
 assert.equal(writes.length,1);assert.equal(writes[0].method,'POST');assert.equal(writes[0].path,'/channels/200/messages');
 assert.equal(JSON.parse(writes[0].body).message_reference,undefined);
 assert.ok(!calls.some(c=>c.path.startsWith('/webhooks/')));
});

test('successful upload send remains idempotent after all temporary upload bytes are deleted',async()=>{
 const {bridge,send,writes}=await setup(),u=await bridge.tool('create_upload',{filename:'file.txt',size:1});
 await uploadRoute(bridge,new Request(u.upload_url+'/0',{method:'PUT',headers:{authorization:'Bearer '+u.upload_token},body:Buffer.from('x')}));
 await uploadRoute(bridge,new Request(u.upload_url+'/complete',{method:'POST',headers:{authorization:'Bearer '+u.upload_token}}));
 const input={files:[{filename:'file.txt',upload_id:u.upload_id,data_base64:''}]};const first=await send(input);
 await bridge.sql('DELETE FROM file_uploads').run();
 assert.equal((await send(input)).message_id,first.message_id);assert.equal((await send(input)).already_sent,true);
 for(const changed of [{text:'changed'},{channel_id:'201'},{reply_to:'350'},{files:[{...input.files[0],filename:'other.txt'}]},{files:[{filename:'file.txt',upload_id:'',data_base64:Buffer.from('y').toString('base64')}]}])await assert.rejects(send({...input,...changed}));
 assert.equal(writes.length,1);
});

async function dueReminder(bridge,id='review-reminder'){
 const saved=await bridge.tool('schedule_message',{schedule_id:id,channel_id:'200',text:'Remember',at:new Date(Date.now()+60000).toISOString()});
 await bridge.sql('UPDATE scheduled_messages SET due_at=0 WHERE id=?',saved.schedule_id).run();return saved.schedule_id;
}
test('reminders failing before ledger creation can be explicitly requeued or cancelled',async()=>{
 const {bridge,writes}=await setup(),original=bridge.fetch,id=await dueReminder(bridge);
 bridge.fetch=async()=>new Response(null,{status:403});await runSchedules(bridge);bridge.fetch=original;
 assert.equal((await bridge.tool('list_sends')).length,0);assert.equal((await bridge.tool('list_schedules'))[0].state,'needs_review');
 await assert.rejects(bridge.tool('recover_schedule',{schedule_id:id,resolution:'retry',confirmed_not_sent:true}),/in flight/);
 await bridge.sql('UPDATE scheduled_messages SET started_at=0').run();
 await assert.rejects(bridge.tool('recover_schedule',{schedule_id:id,resolution:'retry',confirmed_not_sent:false}),/confirmation/);
 await bridge.tool('recover_schedule',{schedule_id:id,resolution:'retry',confirmed_not_sent:true});await runSchedules(bridge);
 assert.equal(writes.length,1);assert.equal((await bridge.tool('list_schedules'))[0].state,'sent');
 const other=await dueReminder(bridge,'cancel-failed');bridge.fetch=async()=>new Response(null,{status:403});await runSchedules(bridge);
 await bridge.sql('UPDATE scheduled_messages SET started_at=0').run();
 await bridge.tool('cancel_schedule',{schedule_id:other});bridge.fetch=original;await runSchedules(bridge);assert.equal(writes.length,1);
});

test('recovery fences a stalled reminder preflight before a replacement attempt sends',async()=>{
 const {bridge,writes}=await setup(),id=await dueReminder(bridge),original=bridge.fetch;
 let release,entered;const reached=new Promise(resolve=>entered=resolve),blocked=new Promise(resolve=>release=resolve);
 bridge.fetch=async(url,options)=>{if(String(url).endsWith('/channels/200')){entered();await blocked;}return original(url,options);};
 const oldRun=runSchedules(bridge);await reached;
 await assert.rejects(bridge.tool('cancel_schedule',{schedule_id:id}),/in flight/);
 await bridge.sql('UPDATE scheduled_messages SET started_at=0').run();
 await bridge.tool('recover_schedule',{schedule_id:id,resolution:'retry',confirmed_not_sent:true});
 bridge.fetch=original;await runSchedules(bridge);release();await oldRun;
 assert.equal(writes.length,1);assert.equal((await bridge.tool('list_schedules'))[0].state,'sent');
});

test('a reminder with an uncertain delivery cannot be requeued or cancelled before send recovery',async()=>{
 const {bridge,writes}=await setup(),id=await dueReminder(bridge),original=bridge.fetch;
 bridge.fetch=async(url,options)=>{if(options.method==='POST')throw new Error('timeout');return original(url,options);};await runSchedules(bridge);
 await bridge.sql('UPDATE scheduled_messages SET started_at=0').run();await bridge.sql('UPDATE message_sends SET created_at=0').run();bridge.fetch=original;
 await assert.rejects(bridge.tool('recover_schedule',{schedule_id:id,resolution:'retry',confirmed_not_sent:true}),/recover_send/);
 await assert.rejects(bridge.tool('cancel_schedule',{schedule_id:id}),/recover_send/);
 const [record]=await bridge.tool('list_sends');await bridge.tool('recover_send',{delivery_id:record.delivery_id,resolution:'retry',message_id:'',confirmed_not_sent:true});
 await bridge.tool('recover_schedule',{schedule_id:id,resolution:'retry',confirmed_not_sent:true});await runSchedules(bridge);await runSchedules(bridge);
 assert.equal(writes.length,1);assert.equal((await bridge.tool('list_sends')).length,1);
 assert.equal((await bridge.tool('list_sends'))[0].original_delivery_id,record.original_delivery_id);
});


test('Cron still processes due reminders when intake or event delivery throws',async()=>{
 const {bridge,env,writes}=await setup();await dueReminder(bridge);
 const originalPoll=Bridge.prototype.poll,originalEvents=Bridge.prototype.events,originalFetch=globalThis.fetch;
 let pending;
 try{
  Bridge.prototype.poll=async()=>{throw new Error('intake unavailable');};
  Bridge.prototype.events=async()=>{throw new Error('event service unavailable');};
  globalThis.fetch=bridge.fetch;env.OAUTH_ISSUER='';
  await worker.scheduled({},env,{waitUntil(promise){pending=promise;}});
  await assert.rejects(pending,/event service unavailable/);
  assert.equal(writes.length,1);assert.equal((await bridge.tool('list_schedules'))[0].state,'sent');
 }finally{Bridge.prototype.poll=originalPoll;Bridge.prototype.events=originalEvents;globalThis.fetch=originalFetch;}
});
