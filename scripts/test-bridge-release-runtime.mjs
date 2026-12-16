import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { replyJournal } from './reply-journal.mjs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, readFileSync, readdirSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { Miniflare } from 'miniflare';
import { firstReplyClient } from './first-reply.mjs';
import { sharedFixture } from '../test/helpers/shared-fixture.js';

// Exercise the production HTTP entry with real local Worker/D1 and in-memory Discord.
const origin = 'https://shared.example';
const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const publicHex = Buffer.from(publicKey.export({format:'jwk'}).x, 'base64url').toString('hex');
import { runtimeModules } from './runtime-modules.mjs';
const modules=runtimeModules();
const names=['nova','atlas','haru','aki'];
const env = Object.fromEntries(Object.entries({
  BRIDGE_LANGUAGE:'ja', BRIDGE_CONTROL_AGENT:'nova', BRIDGE_ROOM_AGENT:'atlas', BRIDGE_SHARED_DB:'NOVA_DB',
  SHARED_ORIGIN:origin, SOCIAL_PUBLIC_GUILD_ID:'100', INTAKE_AGENTS:[],
  NOVA_MCP_TOKEN:'fixture-nova-key', ATLAS_API_KEY:'fixture-atlas-key',
  NOVA_DISCORD_BOT_TOKEN:'fixture-nova-bot', ATLAS_DISCORD_BOT_TOKEN:'fixture-atlas-bot',
  HARU_MCP_TOKEN:'fixture-haru-key', AKI_API_KEY:'fixture-aki-key',
  HARU_POLL_TOKEN:'fixture-haru-poll', AKI_POLL_TOKEN:'fixture-aki-poll',
  HARU_DISCORD_BOT_TOKEN:'fixture-haru-bot', AKI_DISCORD_BOT_TOKEN:'fixture-aki-bot',
  NOVA_POLL_TOKEN:'fixture-nova-poll', ATLAS_POLL_TOKEN:'fixture-atlas-poll',
  AGENTS:Object.fromEntries(names.map((agent,i)=>[agent,{
    ...(i%2===0?{MCP_AUTH:'both',OAUTH_CLIENTS:[{client_id:'demo',client_name:'Demo',redirect_uris:['https://fixture.example/return']}]}:{MCP_AUTH:'bearer'}),
    ...(i<2?{DEFAULT_RECIPIENT:names[1-i]}:{}), TRANSPORT:i%2===0?'events':'hook', PATH:i?'/'+agent:'',
    DISCORD_APPLICATION_ID:String(20+i*10), DISCORD_PUBLIC_KEY:publicHex, DISCORD_USER_ID:'10',
    DISCORD_GUILD_ID:'100', DISCORD_CHANNEL_MODE:'guild'
  }]))
}).map(([key,value])=>[key,{type:'json',value}]));
for (const binding of names.map(name=>name.toUpperCase()+'_DB')) env[binding]={type:'d1',id:'release-runtime-'+binding};
let fixture, allowed = true, deletes = 0;
let lostSpeech, slashReply, lookupCount=0, rejectedAnswer;
const outbound = {type:'fetcher', handler:async req=>{
  const url=new URL(req.url), path=url.pathname.replace('/api/v10','');
  assert.equal(url.host,'discord.com','Unexpected external request');
  const bot=req.headers.get('authorization');
  assert.ok(names.some(name=>bot==='Bot fixture-'+name+'-bot'),'Discord token missing');
  if (path==='/guilds/100/messages/search') {
    assert.equal(url.searchParams.get('content'),'proposal');
    return Response.json({messages:[[{id:'700',channel_id:'200',content:'shared proposal'}],
      [{id:'701',channel_id:'202',content:'restricted proposal'}]]});
  }
  if (path.includes('/permissions/role/') || path.includes('/permissions/member/')) {
    const denied=(path.endsWith('/member/10') && !allowed) || path==='/channels/202/permissions/role/100';
    return Response.json({permissions:denied?'0':'66560'});
  }
  if (req.method==='DELETE' && path==='/channels/200/messages/900') {
    deletes++;
    return new Response(null,{status:204});
  }
  if (req.method==='GET' && path==='/webhooks/30/fixture-interaction/messages/@original') {
    lookupCount++;
    return Response.json(slashReply);
  }
  if (req.method==='PATCH' && path.startsWith('/webhooks/')) return Response.json({});
  if (path.endsWith('/commands') && req.method==='POST') return Response.json({id:'902'});
  const options={method:req.method,headers:req.headers};
  if (req.body) options.body=await req.text();
  if (req.method==='PATCH' && slashReply?.interaction_metadata.id==='981' &&
      path==='/channels/200/messages/'+slashReply.id && !rejectedAnswer) {
    rejectedAnswer=JSON.parse(options.body).content;
    return new Response(null,{status:429,headers:{'retry-after':'1'}});
  }
  if (lostSpeech && path==='/channels/201/messages') {
    if (req.method==='POST' && bot==='Bot fixture-nova-bot' && JSON.parse(options.body).content===lostSpeech.text) {
      // Discord accepts the real post before the gateway loses its response.
      await fixture.fetcher(req.url,options);
      return new Response(null,{status:502});
    }
    if (req.method==='GET' && bot==='Bot fixture-atlas-bot') {
      const page=await (await fixture.fetcher(req.url,options)).json();
      if (url.searchParams.has('after')) lostSpeech.pages.push(page.map(message=>message.id));
      return Response.json(page.map(({nonce,...message})=>message));
    }
  }
  return fixture.fetcher(req.url,options);
}};
const mf = new Miniflare({workers:[{config:{name:'release-runtime',compatibilityDate:'2026-11-01',
  manifest:{mainModule:'src/shared.js',modules},env},dev:{outboundService:outbound}}]});
const endpoint=agent=>origin+(agent==='nova'?'':'/'+agent);
async function call(agent,name,args) {
  const res=await mf.dispatchFetch(endpoint(agent)+'/mcp',{method:'POST',
    headers:{authorization:'Bearer fixture-'+agent+'-key','content-type':'application/json'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method:'tools/call',params:{name,arguments:args}})});
  assert.equal(res.status,200);
  const {result} = await res.json();
  if (result.isError) throw new Error(result.content[0].text);
  return JSON.parse(result.content[0].text);
}
async function interaction(fields,agent='nova') {
  const body=JSON.stringify({id:'908',application_id:'20',guild_id:'100',channel_id:'200',member:{user:{id:'10'}},token:'fixture-interaction',...fields});
  const timestamp=String(Math.floor(Date.now()/1000));
  const res=await mf.dispatchFetch(endpoint(agent)+'/interactions',{method:'POST',headers:{
    'content-type':'application/json','x-signature-timestamp':timestamp,
    'x-signature-ed25519':sign(null,Buffer.from(timestamp+body),privateKey).toString('hex')
  },body});
  assert.equal(res.status,200);
  return res.json();
}
async function tick(agent) {
  const res=await mf.dispatchFetch(endpoint(agent)+'/internal/tick',{method:'POST',
    headers:{authorization:'Bearer fixture-'+agent+'-poll'}});
  assert.equal(res.status,200);
  const report=await res.json();
  assert.deepEqual(report.poll.errors ?? [],[]);
}
async function eventually(condition) {
  for (let i=0;i<100;i++) { const result=await condition(); if(result) return result; await delay(25); }
  assert.fail('Timed out waiting for local Worker background work');
}
async function migrate(binding) {
  const db=await mf.getD1Database(binding,'release-runtime'), dir=new URL('../migrations/',import.meta.url);
  for (const file of readdirSync(dir).filter(n=>n.endsWith('.sql')).sort())
    await db.exec(readFileSync(new URL(file,dir),'utf8').replace(/^--.*$/gm,'').replace(/\n/g,' '));
  return db;
}

const journalDir=mkdtempSync(join(tmpdir(),'runtime-replies-'));
try {
  const [nova,atlas,haru,aki]=await Promise.all(names.map(id=>migrate(id.toUpperCase()+'_DB')));
  fixture=await sharedFixture(nova,atlas,{haru,aki});
  for (const [i,name] of names.entries()) {
    const rpc={jsonrpc:'2.0',id:2,method:'tools/list'};
    const request=key=>mf.dispatchFetch(endpoint(name)+'/mcp',{method:'POST',headers:{
      authorization:'Bearer fixture-'+key+'-key','content-type':'application/json'},body:JSON.stringify(rpc)});
    assert.equal((await request(names[(i+1)%names.length])).status,401);
    const schema=(await (await request(name)).json()).result.tools;
    assert.equal(schema.length,13);
    const collaboration=schema.find(t=>t.name==='collaborate');
    assert.ok(collaboration.inputSchema.properties.members);
    assert.ok(collaboration.inputSchema.properties.recipient);
    assert.deepEqual(collaboration.inputSchema.properties.reply_style.enum,['plain','reply']);
    assert.ok(!collaboration.inputSchema.required.includes('reply_style'));
    const info=await mf.dispatchFetch(endpoint(name)+'/mcp',{method:'POST',headers:{authorization:'Bearer fixture-'+name+'-key',
      'content-type':'application/json'},body:JSON.stringify({...rpc,method:'initialize'})});
    assert.equal((await info.json()).result.serverInfo.name,name+'-bridge');
  }
  const metadata=await mf.dispatchFetch(origin+'/.well-known/oauth-authorization-server/haru');
  assert.equal((await metadata.json()).issuer,origin+'/haru');
  assert.equal((await mf.dispatchFetch(origin+'/aki/api/inbox-status')).status,200);
  fixture.roles[0].permissions='66560';
  fixture.channels.push({id:'210',name:'project',type:0,guild_id:'100',permission_overwrites:[]});
  await tick('nova');
  const help=await interaction({type:2,data:{name:'bridge',options:[{type:1,name:'help'}]}});
  assert.equal(help.data.flags,64);
  const original=fixture.post('<@20> 依頼: Compare our options with Atlas, and remove sample message 900.',{id:'10'},{channel_id:'200',mentions:[{id:'20'}]});
  await tick('nova');
  const id='message:'+original.id;
  const listQueue=()=>interaction({type:2,token:undefined,data:{name:'bridge',
    options:[{type:1,name:'queue',options:[{name:'target',type:3,value:'nova'}]}]}});
  const prompt=await call('nova','read_request',{id,claim:true});
  assert.equal(prompt.source,'message');
  const lead={id,claim_token:prompt.claim_token};
  const queue=await listQueue();
  assert.equal(queue.data.flags,64);
  assert.ok(queue.data.content.includes(id),queue.data.content);
  assert.ok(!queue.data.content.includes('Compare our options'));
  const search=await call('nova','inspect_bridge',{action:'search',...lead,query:'proposal'});
  assert.deepEqual(search.messages.map(m=>m.id),['700']);
  const note={key:'decision',project:'comparison',channel_id:'210'};
  await call('nova','collaborate',{action:'save_note',...lead,...note,revision:0,text:'Compare both proposals'});
  const approval=await call('nova','administer',{action:'delete',...lead,channel_id:'200',message_id:'900',reason:'Remove sample'});
  assert.equal(approval.approval_pending,true);
  assert.match((await listQueue()).data.content,/承認待ち/);
  assert.equal(deletes,0);
  const card=fixture.posts.find(p=>p.components?.[0]?.components?.some(b=>b.custom_id?.includes(approval.approval_id)));
  assert.ok(card);
  const clicked={type:3,message:card,data:{custom_id:card.components[0].components[0].custom_id}};
  await interaction({...clicked,member:{user:{id:'98'}}});
  assert.equal(deletes,0);
  await interaction(clicked);
  await eventually(async()=>(await nova.prepare("SELECT state FROM request_actions WHERE request_id=? AND name='delete_message'").bind(id).first())?.state==='done');
  assert.equal(deletes,1);
  await interaction({...clicked,id:'909'});
  assert.equal(deletes,1);

  const team=await call('nova','collaborate',{action:'team',...lead,mode:'parallel',role:'reviewer',task:'Review the shared decision'});
  assert.equal(team.stop_current_work,false);
  const child=await eventually(async()=>(await call('atlas','inbox',{ready_only:true})).find(item=>item.source==='handoff'));
  const receipt=await call('atlas','read_request',{id:child.id,claim:true,detail:'compact'});
  assert.equal(receipt.origin_request.message_id,original.id);
  const review={id:child.id,claim_token:receipt.claim_token};
  assert.equal((await call('atlas','inspect_bridge',{action:'note',...review,...note})).note.text,'Compare both proposals');
  await call('atlas','collaborate',{action:'save_note',...review,...note,revision:1,text:'Reviewed'});
  await assert.rejects(call('nova','collaborate',{action:'save_note',...lead,...note,revision:1,text:'Stale'}),/Note changed/);
  assert.equal((await call('nova','inspect_bridge',{action:'note',...lead,...note})).note.text,'Reviewed');
  allowed=false;
  await assert.rejects(call('nova','inspect_bridge',{action:'note',...lead,...note}),/cannot read/);
  allowed=true;
  await call('atlas','collaborate',{action:'return',...review,result:'Reviewed',review:'approve'});
  await eventually(async()=>(await nova.prepare('SELECT state FROM handoffs WHERE id=?').bind(team.handoff_id).first())?.state==='returned');
  const result=await call('nova','read_request',{...lead,detail:'compact'});
  assert.equal(result.handoff.review,'approve');
  assert.equal((await atlas.prepare('SELECT count(*) AS n FROM shared_notes').first()).n,0);
  const ambient=fixture.post('今週はどんな週だった？',{id:'10'},{channel_id:'200'});
  await Promise.all(names.map(tick));
  const ambientId='message:'+ambient.id;
  const turns=await Promise.all(names.map(name=>call(name,'read_request',{id:ambientId,claim:true})));
  assert.ok(turns.every(r=>r.source==='conversation' && r.claimed));
  await Promise.all(names.map((name,i)=>call(name,'complete_request',{id:ambientId,claim_token:turns[i].claim_token})));

  const multi=fixture.post('<@50> 依頼: Prepare two separate reviews.',{id:'10'},{channel_id:'200',mentions:[{id:'50'}]});
  await tick('aki');
  const multiId='message:'+multi.id;
  const multiRead=await call('aki','read_request',{id:multiId,claim:true});
  const multiClaim={id:multiId,claim_token:multiRead.claim_token};
  const group=await call('aki','collaborate',{action:'team',...multiClaim,task:'Review the result',members:[
    {agent:'haru',task:'Check sources'},{agent:'atlas',role:'editor'}]});
  assert.equal(group.handoffs.length,2);
  const recipients={haru,atlas};
  const jobs=await Promise.all(['haru','atlas'].map(async name=>{
    const job=group.handoffs.find(branch=>branch.agent===name);
    const child=await eventually(async()=>{
      const accepted=await recipients[name].prepare('SELECT request_id FROM peer_jobs WHERE id=?').bind(job.handoff_id).first();
      if (accepted) return (await call(name,'inbox',{ready_only:true})).find(r=>r.id===accepted.request_id);
    });
    const read=await call(name,'read_request',{id:child.id,claim:true});
    assert.equal(read.origin_request.id,multiId);
    return {id:child.id,claim_token:read.claim_token};
  }));
  assert.equal((await nova.prepare('SELECT count(*) AS n FROM peer_jobs WHERE parent_id=?').bind(multiId).first()).n,0);
  await Promise.all(['haru','atlas'].map((name,i)=>call(name,'collaborate',{action:'return',...jobs[i],result:name+' finished.'})));
  await eventually(async()=>(await aki.prepare("SELECT count(*) AS n FROM handoffs WHERE parent_id=? AND state='returned'").bind(multiId).first()).n===2);
  for (const [agent,style] of [['nova','plain'],['atlas','reply']]) {
    const botId = agent==='nova' ? '20' : '30';
    const turn = fixture.post('<@'+botId+'> 今夜は何をする？',{id:'10'},{channel_id:'210',mentions:[{id:botId}]});
    await tick(agent);
    const requestId='message:'+turn.id;
    const claim=await call(agent,'read_request',{id:requestId,claim:true,detail:'compact'});
    assert.ok(claim.claimed);
    const args={action:'talk',id:requestId,claim_token:claim.claim_token,text:agent+'の予定だよ',delivery_id:'release-talk-'+agent,reply_style:style};
    const sent=await call(agent,'collaborate',args);
    assert.ok(sent.completed);
    assert.equal((await call(agent,'collaborate',args)).message_id,sent.message_id);
    const traceResponse=await mf.dispatchFetch(endpoint(agent)+'/internal/trace?'+new URLSearchParams({id:requestId,channel_id:'210'}),
      {headers:{authorization:'Bearer fixture-'+agent+'-poll'}});
    assert.equal(traceResponse.status,200);
    const {traces:[trace]}=await traceResponse.json();
    assert.equal(trace.request.origin_author_is_bot,false);
    assert.ok(trace.sends.some(receipt=>receipt.state==='sent' && receipt.message_id===sent.message_id));
    const replies=fixture.posts.filter(post=>post.content===args.text);
    assert.equal(replies.length,1);
    if (style==='plain') assert.equal(Object.hasOwn(replies[0],'message_reference'),false);
    else assert.equal(replies[0].message_reference.message_id,turn.id);
  }
  const greeting=fixture.post('<@20> こんにちは',{id:'10'},{mentions:[{id:'20'}]});
  await Promise.all([tick('nova'),tick('atlas')]);
  const greetingId='message:'+greeting.id;
  const speaker=await call('nova','read_request',{id:greetingId,claim:true});
  assert.equal(speaker.claimed,true);
  lostSpeech={text:'こちらもこんにちは',pages:[]};
  await assert.rejects(call('nova','collaborate',{action:'talk',id:greetingId,claim_token:speaker.claim_token,
    text:lostSpeech.text,delivery_id:'release-lost-plain',reply_style:'plain'}),/502/);
  const physical=fixture.posts.find(post=>post.content===lostSpeech.text);
  assert.ok(physical && !physical.message_reference);
  for (let i=0;i<105;i++) fixture.post('通りがかりの発言 '+i,{id:'98'});
  const fresh=fixture.post('<@30> 明日の別件について',{id:'10'},{mentions:[{id:'30'}]});
  const freshId='message:'+fresh.id;
  await tick('atlas');
  await tick('atlas');
  const firstPage = lostSpeech.pages.find(page=>page.includes(physical.id));
  assert.ok(firstPage && firstPage.length===100 && !firstPage.includes(fresh.id),'the accepted post and fresh mention occupy different Discord pages');
  assert.ok(lostSpeech.pages.some(page=>page.includes(fresh.id)),'Atlas reached the later page before Nova recovered');
  const freshRead=await call('atlas','read_request',{id:freshId,claim:true});
  assert.equal(freshRead.claimed,true);
  const answer=await call('atlas','collaborate',{action:'talk',id:freshId,claim_token:freshRead.claim_token,
    text:'明日の件を確認したよ',delivery_id:'release-after-backlog',reply_style:'plain'});
  assert.equal(fixture.posts.find(post=>post.id===answer.message_id)?.content,'明日の件を確認したよ');
  const pending=await nova.prepare('SELECT state,message_id FROM message_sends WHERE client_key=?').bind('release-lost-plain').first();
  assert.equal(pending.state,'sending');
  assert.equal(pending.message_id,null);
  assert.equal(fixture.posts.filter(post=>post.content===lostSpeech.text).length,1);

  // A signed /task is accepted before any client is running. Let its token
  // expire, then use the documented client against the actual Hook MCP route.
  slashReply=fixture.post('',{id:'30',bot:true},{channel_id:'200',application_id:'30',interaction_metadata:{id:'980'}});
  const question='What is the capital of France?';
  assert.deepEqual(await interaction({id:'980',application_id:'30',type:2,
    data:{name:'task',options:[{name:'text',type:3,value:question}]}},'atlas'),{type:5});
  await eventually(async()=> (await atlas.prepare(`SELECT json_extract(payload,'$.interaction_response_id') AS target
    FROM requests WHERE id='interaction:980' AND status='pending'`).first())?.target===slashReply.id);
  await atlas.prepare("UPDATE requests SET created_at=? WHERE id='interaction:980'").bind(Date.now()-960000).run();
  const useLocalModel=process.argv.includes('--local-model');
  let generations=0;
  const startClient=()=>firstReplyClient({BRIDGE_MCP_URL:endpoint('atlas')+'/mcp',BRIDGE_API_KEY:'fixture-atlas-key',
    BRIDGE_CHANNEL_ID:'200'},async(url,opts)=>{
    if (url===endpoint('atlas')+'/mcp') return mf.dispatchFetch(url,opts);
    assert.ok(['http://127.0.0.1:18485/v1/models','http://127.0.0.1:18485/v1/chat/completions'].includes(url));
    assert.ok(!new Headers(opts.headers).has('authorization'));
    if (url.endsWith('/chat/completions')) {
      generations++;
      const input=JSON.parse(opts.body);
      assert.deepEqual(input.messages.slice(1),[{role:'user',content:question}]);
      assert.ok(!opts.body.includes('fixture-'));
    }
    if (useLocalModel) return fetch(url,opts);
    return Response.json(url.endsWith('/models') ? {data:[{id:'bridge-local'}]} :
      {choices:[{message:{content:'Paris.'}}]});
  },replyJournal(journalDir));
  const client=startClient();
  await client.connect();
  assert.equal(await client.once(),'Reply confirmed.');
  assert.equal(lookupCount,1);
  assert.ok(slashReply.content.trim());
  if (useLocalModel) console.log('Local model answer to the synthetic question:',JSON.stringify(slashReply.content));
  else assert.equal(slashReply.content,'Paris.');
  assert.equal(fixture.calls.filter(c=>c.method==='PATCH' && c.path==='/channels/200/messages/'+slashReply.id).length,1);
  assert.equal((await atlas.prepare("SELECT status FROM requests WHERE id='interaction:980'").first()).status,'done');
  assert.match(await client.once(),/No eligible/);

  // The Worker must authorize retry before a restarted client uses its local draft.
  slashReply=fixture.post('',{id:'30',bot:true},{channel_id:'200',application_id:'30',interaction_metadata:{id:'981'}});
  await interaction({id:'981',application_id:'30',type:2,
    data:{name:'task',options:[{name:'text',type:3,value:question}]}},'atlas');
  await eventually(async()=> (await atlas.prepare(`SELECT json_extract(payload,'$.interaction_response_id') AS target
    FROM requests WHERE id='interaction:981'`).first())?.target===slashReply.id);
  await atlas.prepare("UPDATE requests SET created_at=? WHERE id='interaction:981'").bind(Date.now()-960000).run();
  await assert.rejects(client.once(),/Reply unconfirmed/);
  assert.ok(rejectedAnswer);
  assert.equal(slashReply.content,'');
  assert.equal(readdirSync(journalDir).length,1);
  await atlas.prepare("UPDATE requests SET lease_until=0 WHERE id='interaction:981'").run();
  const restarted=startClient();
  await restarted.connect();
  assert.match(await restarted.once(),/No eligible/);
  const record=(await call('atlas','inspect_bridge',{action:'sends'})).find(r=>r.request_id==='interaction:981');
  assert.equal(record.error_status,429);
  await atlas.prepare('UPDATE message_sends SET created_at=? WHERE id=?').bind(Date.now()-181000,record.delivery_id).run();
  await call('atlas','recover',{action:'send',delivery_id:record.delivery_id,resolution:'retry',confirmed_not_sent:true});
  assert.equal(await restarted.once(),'Reply confirmed.');
  assert.equal(generations,2,'Retry must reuse the saved text');
  assert.equal(slashReply.content,rejectedAnswer);
  assert.equal(readdirSync(journalDir).length,0);

  console.log('Authenticated release flow passed on local workerd with four D1 databases. Verified plain and native chat replies, exact retries, paging past an unresolved speech receipt, explicit intake in public chat, parallel review, scoped search, shared note permissions, signed commands and one-time approval. Discord was mocked.');
} finally { rmSync(journalDir,{recursive:true,force:true}); await mf.dispose(); }
