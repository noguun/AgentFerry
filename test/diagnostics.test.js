import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync,readFileSync,rmSync,writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import worker, { Bridge } from '../src/worker.js';
import { Events,principal } from '../src/events.js';
import { bridgeDiagnostics,retryNotification } from '../src/diagnostics.js';
import { D1 } from './helpers/d1.js';
import { collectTrace } from '../scripts/trace-live.mjs';
import { validateStagingConfig } from '../scripts/validate-staging.mjs';

function fixture(t) {
  const db=new D1();
  t.after(()=>db.db.close());
  const env={DB:db,BRIDGE_AGENT:'nova',DISCORD_USER_ID:'10',DISCORD_CHANNEL_MODE:'guild',
    DISCORD_GUILD_ID:'100',DISCORD_APPLICATION_ID:'11',DISCORD_BOT_TOKEN:'fixture-bot',
    MCP_TOKEN:'fixture-mcp',POLL_TOKEN:'fixture-poll',EVENTS_ENABLED:'true',OAUTH_ISSUER:'https://example.test'};
  return new Bridge(env,()=>Response.json({}, {status:403}));
}
test('trace joins only the origin, preserves initial wake generation and exposes observed timings without content',async t=>{
  const b=fixture(t);
  const owner=await principal(b.env);
  await b.sql("INSERT INTO subscriptions(id,principal_id,name,channel_id,user_id,url,secret,expires_at,verified_until) VALUES('s',?,'wake','guild:100','10','https://example.test/private','private',?,?)",owner,Date.now()+1000000,Date.now()+1000000).run();
  await b.save('message:123','message','25','123','10',{message:{timestamp:new Date(1000).toISOString(),content:'no disclosure'}});
  await b.sql("UPDATE requests SET created_at=1100,intake_received_at=1100,first_claimed_at=1350,completed_at=1500,status='done',reply_id='200' WHERE id='message:123'").run();
  await b.sql("UPDATE outbox SET generation=1,delivered_at=1490,first_delivered_at=1150,attempts=2 WHERE id='message:123'").run();
  await b.sql("INSERT INTO message_sends(id,principal_id,client_key,request_id,fingerprint,channel_id,state,created_at,sent_at,message_id) VALUES('d',?,'k','message:123','fp','25','sent',1390,1440,'200')",owner).run();
  const result=await bridgeDiagnostics(b,'123',false,'25');
  const trace=result.traces[0];
  assert.deepEqual(trace.latency_ms,{discord_to_intake:100,intake_to_notify:50,notify_to_claim:200,intake_to_claim:250,claim_to_confirmed_reply:90,intake_to_complete:400});
  assert.equal(trace.observations.repeated_notification_attempts,1);
  assert.equal(trace.observations.no_reply_receipt,false);
  assert.equal(trace.milestones.model_started_at,null);
  assert.doesNotMatch(JSON.stringify(result),/no disclosure|private/);
  await assert.rejects(bridgeDiagnostics(b,'123',false,'26'),e=>e.status===404);
  b.env.MCP_TOKEN='rotated';
  assert.equal((await bridgeDiagnostics(b,'123',false,'25')).traces.length,1);
  b.env.DISCORD_USER_ID='11';
  await assert.rejects(bridgeDiagnostics(b,'123',false,'25'),e=>e.status===503);
});

test('HTTP failure buckets retain count and retry delay without recording route secrets; status never calls Discord',async t=>{
  const b=fixture(t);
  b.fetch=()=>new Response(null,{status:429,headers:{'Retry-After':'1.75'}});
  for(let i=0;i<2;i++) await assert.rejects(b.discord('/webhooks/15/fixture-token?param=body'),e=>e.retryAfterMs===1750);
  b.fetch=()=>{throw new Error('Unexpected call');};
  const info=await bridgeDiagnostics(b);
  assert.equal(info.discord_failures.length,1);
  assert.equal(info.discord_failures[0].family,'webhooks');
  assert.equal(info.discord_failures[0].count,2);
  assert.equal(info.discord_failures[0].max_retry_after_ms,1750);
  assert.doesNotMatch(JSON.stringify(info),/fixture-token|param=body/);
  assert.equal(info.wake.active_subscriptions,0);
});

test('event retry preserves subscription and generation and refuses cancelled or disabled work',async t=>{
  const b=fixture(t), owner=await principal(b.env), stamp=Date.now();
  await b.sql("INSERT INTO subscriptions(id,principal_id,name,channel_id,user_id,url,secret,expires_at,verified_until) VALUES('s',?,'wake','guild:100','10','https://example.test/private','',?,?)",owner,stamp+60000,stamp+60000).run();
  await b.sql("INSERT INTO subscription_auth VALUES('s',NULL)").run();
  await b.save('message:123','message','25','123','10',{message:{}});
  await b.sql("UPDATE outbox SET generation=2,attempts=8,failed_reason='attempts_exhausted'").run();
  assert.deepEqual(await retryNotification(b,{id:'123'}),{requeued:1});
  assert.deepEqual(await retryNotification(b,{id:'123'}),{requeued:0});
  assert.equal((await b.sql('SELECT generation FROM outbox').first()).generation,2);
  await b.sql("UPDATE outbox SET failed_reason='http_403'").run();
  await b.sql("UPDATE requests SET cancelled_at=? WHERE id='message:123'",stamp).run();
  assert.deepEqual(await retryNotification(b,{id:'123'}),{requeued:0});
  const e=new Events(b.env);
  await b.sql("INSERT INTO agent_channels VALUES('bridge','ready','20')").run();
  await e.connectionIssue('接続解除','opaque',stamp);
  await e.connectionIssue('接続解除','opaque',stamp);
  assert.equal((await b.sql("SELECT COUNT(*) AS n FROM peer_outbox WHERE kind='alert'").first()).n,1);
});

test('live collector performs only authenticated scoped GETs and reports missing agent observations separately',async t=>{
  const b=fixture(t), config={vars:{BRIDGE_CONTROL_AGENT:'nova',BRIDGE_ROOM_AGENT:'atlas',BRIDGE_SHARED_DB:'NOVA_DB',SHARED_ORIGIN:'https://example.test',AGENTS:{nova:{MCP_AUTH:'bearer',TRANSPORT:'events',PATH:''},atlas:{MCP_AUTH:'bearer',TRANSPORT:'hook',PATH:'/atlas'}}}};
  await b.save('message:123','message','25','123','10',{message:{}});
  let calls=0;
  const report=await collectTrace(config,'25','123',{nova:'fixture-poll',atlas:'other'},async(url,opts)=>{
    assert.equal(opts.method,'GET');assert.equal(opts.redirect,'error');calls++;
    if (url.pathname.startsWith('/atlas/')) return Response.json({error:'Request not found'},{status:404});
    return worker.fetch(new Request(url,opts),b.env,{});
  });
  assert.equal(calls,2);assert.equal(report.observed,true);
  assert.equal(report.agents[0].traces[0].request.id,'message:123');
  assert.deepEqual(report.agents[1].traces,[]);
  const partial=await collectTrace(config,'25','123',{nova:'fixture-poll',atlas:'other'},(url,opts)=>
    url.pathname.startsWith('/atlas/') ? Promise.reject(new Error('offline')) : worker.fetch(new Request(url,opts),b.env,{}));
  assert.equal(partial.observed,true);assert.equal(partial.complete,false);assert.equal(partial.agents[1].unavailable,true);
  assert.equal((await worker.fetch(new Request('https://example.test/internal/trace?id=123&channel_id=25'),b.env,{})).status,401);
});

test('staging validator requires separate workers, bot identities, guilds and D1 bindings', t=>{
  const dir=mkdtempSync(join(tmpdir(),'bridge-stage-'));t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const source=JSON.parse(readFileSync(new URL('../wrangler.example.jsonc',import.meta.url),'utf8'));
  const path=join(dir,'staging.json'),save=config=>writeFileSync(path,JSON.stringify(config));
  save(source);assert.throws(()=>validateStagingConfig(path,source),/own Worker/);
  const config=structuredClone(source);
  config.name='bridge-staging';config.vars.SHARED_ORIGIN='https://bridge-staging.example.workers.dev';
  for(const [i,db] of config.d1_databases.entries()) {db.database_id=crypto.randomUUID();db.database_name='stage-db-'+i;}
  for(const [i,agent] of Object.values(config.vars.AGENTS).entries()){agent.DISCORD_GUILD_ID='100';agent.DISCORD_APPLICATION_ID=String(1000+i);}
  save(config); assert.equal(validateStagingConfig(path,source).name,'bridge-staging');
  config.d1_databases[0].database_id=source.d1_databases[0].database_id;
  save(config);assert.throws(()=>validateStagingConfig(path,source),/own Worker/);
});

test('reconciliation finds missing notifications only for continuously active subscriptions and duplicate confirmed IDs within a single agent',async t=>{
  const b=fixture(t), owner=await principal(b.env), stamp=Date.now();
  const subscribe=async (id, started, active=1)=>{
    await b.sql("INSERT INTO subscriptions(id,principal_id,name,channel_id,user_id,url,secret,expires_at,verified_until,active) VALUES(?,?,'wake','guild:100','10','https://example.test/private','',?,?,?)", id,owner,stamp+60000,stamp+60000,active).run();
    await b.sql("INSERT INTO subscription_auth VALUES(?,NULL)",id).run();
    if(active) await b.sql("UPDATE diagnostic_subscription_windows SET since_ms=? WHERE subscription_id=?",started,id).run();
  };
  await subscribe('during',stamp-60000);
  await subscribe('later',stamp+30000);
  await subscribe('renewed_after_gap',stamp-60000);
  await subscribe('disabled',stamp-60000,0);
  await b.save('message:456','message','25','456','10',{message:{}});
  await b.sql("UPDATE requests SET reply_id='999',created_at=?1,intake_received_at=?1 WHERE id='message:456'",stamp-1000).run();
  await b.sql("UPDATE subscriptions SET active=0 WHERE id='renewed_after_gap'").run();
  await b.sql("UPDATE subscriptions SET active=1 WHERE id='renewed_after_gap'").run();
  await b.sql("DELETE FROM outbox WHERE id='message:456'").run();
  const send=async(key,principalId,channel,id)=>b.sql("INSERT INTO message_sends(id,principal_id,client_key,request_id,fingerprint,channel_id,state,created_at,message_id) VALUES(?,?,?,'message:456','fp',?,'sent',?,?)",key,principalId,key,channel,stamp,id).run();
  await send('part1',owner,'25','601');await send('part2',owner,'25','602'); await send('otherbot','peer','25','601');
  const read=async()=>(await bridgeDiagnostics(b,'456',false,'25')).traces[0].observations;
  let obs=await read();assert.equal(obs.missing_notification_receipts,1);assert.equal(obs.covered_subscriptions,1);
  assert.deepEqual(obs.duplicate_confirmed_messages,[]);assert.equal(obs.no_reply_receipt,true);
  await send('different-delivery',owner,'25','601');
  await b.sql("INSERT INTO outbox(id,subscription_id,generation,attempts) VALUES('message:456','during',2,2)").run();
  obs=await read();assert.equal(obs.missing_notification_receipts,0);assert.equal(obs.repeated_notification_attempts,1);
  assert.deepEqual(obs.duplicate_confirmed_messages.map(d=>[d.message_id,d.distinct_delivery_ids]),[['601',2]]);
});

test('legacy rows with only a Discord timestamp have no observed intake or intake latency', async t=>{
  const b=fixture(t), owner=await principal(b.env);
  await b.sql("INSERT INTO requests(id,source,channel_id,message_id,user_id,payload,created_at,first_claimed_at,principal_id,scope_channel_id) VALUES('message:123','conversation','25','123','10',?,1000,2500,?,'guild:100')",JSON.stringify({message:{timestamp:new Date(1000).toISOString()}}),owner).run();
  const trace=(await bridgeDiagnostics(b,'123',false,'25')).traces[0];
  assert.equal(trace.milestones.discord_created_at,1000);
  assert.equal(trace.milestones.received_at,null);
  assert.equal(trace.request.origin_author_is_bot,null);
  assert.equal(trace.latency_ms.discord_to_intake,null);
  assert.equal(trace.latency_ms.intake_to_claim,null);
});

test('trace reports the stored origin author kind without exposing identity or changing the completed request',async t=>{
  const b=fixture(t);
  const human='678900000000000001', bot='678900000000000002';
  b.env.DISCORD_USER_ID=human;
  for (const [id,source,author,expected] of [
    ['51','conversation',{id:human,bot:false},false],
    ['52','conversation',{id:bot,bot:true},true],
    ['53','message',{id:human},false], // Discord can omit bot for a human.
    ['54','message',{id:bot},null],
    ['55','handoff',{id:bot,bot:true},null],
    ['56','interaction',{id:human,bot:false},null],
    ['57','conversation',{id:human,bot:'false'},null],
    ['58','conversation',{id:human},null],
    ['59','conversation',{id:bot,bot:false},null],
    ['60','message',{bot:false},null],
    ['61','conversation',{bot:true},null],
    ['62','message',{id:'legacy-name',bot:true},null],
  ]) {
    const requestId=(source==='conversation' ? 'message' : source)+':'+id;
    await b.save(requestId,source,'25',id,human,{message:{author,content:'private source text'}});
    await b.sql("UPDATE requests SET status='done', completed_at=? WHERE id=?",Date.now(),requestId).run();
    const changes=()=>b.env.DB.db.prepare('SELECT total_changes() AS n').get().n;
    const before=changes();
    const result=await b.tool('inspect_bridge',{action:'trace',id:requestId,channel_id:'25'});
    assert.equal(result.traces[0].request.origin_author_is_bot,expected);
    assert.doesNotMatch(JSON.stringify(result),/67890000000000000|private source text|author_bot_type/);
    assert.equal(changes(),before);
  }
});


test('collector visits only the registered agent addresses and preserves results when one credential is absent',async()=>{
  const cfg={vars:{BRIDGE_CONTROL_AGENT:'nova',BRIDGE_ROOM_AGENT:'atlas',BRIDGE_SHARED_DB:'NOVA_DB',SHARED_ORIGIN:'https://trace.example',AGENTS:{nova:{MCP_AUTH:'bearer',TRANSPORT:'events',PATH:''},atlas:{MCP_AUTH:'bearer',TRANSPORT:'hook',PATH:'/atlas'},haru:{PATH:'/research',MCP_AUTH:'bearer',TRANSPORT:'events'}}}};
  const visited=[];
  const report=await collectTrace(cfg,'25','123',{atlas:'fixture-a',haru:'fixture-b'},(url,opts)=>{
    visited.push(url.pathname);
    assert.ok(opts.headers.authorization.startsWith('Bearer fixture-'));
    const agent=url.pathname.startsWith('/research')?'haru':'atlas';
    return Response.json({agent,traces:[{request:{id:'message:123'}}]});
  });
  assert.deepEqual(visited,['/atlas/internal/trace','/research/internal/trace']);
  assert.equal(report.complete,false);assert.equal(report.observed,true);
  assert.equal(report.agents[0].reason,'missing_poll_credential');
});

test('Events and notification retry skip a live approval and leased work, then deliver once the same request is ready',async t=>{
  const b=fixture(t), owner=await principal(b.env), stamp=Date.now();
  const secret='whsec_'+btoa('fixture-signature-key'.repeat(2));
  await b.sql("INSERT INTO subscriptions(id,principal_id,name,channel_id,user_id,url,secret,expires_at,verified_until) VALUES('s',?,'wake','guild:100','10','https://chatgpt.com/fixture',?,?,?)",owner,secret,stamp+120000,stamp+120000).run();
  await b.sql("INSERT INTO subscription_auth VALUES('s',NULL)").run();
  await b.save('message:786','message','25','786','10',{message:{}});
  await b.sql("UPDATE requests SET status='claimed',lease_until=? WHERE id='message:786'",stamp+60000).run();
  let sent=0;
  const events=new Events({...b.env,EVENTS_ALLOWED_ORIGINS:'https://chatgpt.com'},()=>{sent++;return new Response(null,{status:204});});
  assert.equal((await events.deliver()).delivered,0);
  await b.sql("UPDATE requests SET lease_until=0 WHERE id='message:786'").run();
  await b.sql("INSERT INTO operation_approvals(id,request_id,action_key,revision,name,args,channel_id,user_id,expires_at,state) VALUES('a','message:786','a',0,'ban','{}','25','10',?,'pending')",stamp+60000).run();
  assert.equal((await events.deliver()).delivered,0);
  await b.sql("UPDATE outbox SET failed_reason='attempts_exhausted'").run();
  assert.equal((await retryNotification(b,{id:'786'})).requeued,0);
  await b.sql("UPDATE operation_approvals SET expires_at=0 WHERE id='a'").run();
  await b.sql("UPDATE outbox SET failed_reason='attempts_exhausted'").run();
  assert.equal((await retryNotification(b,{id:'786'})).requeued,1);
  // Retries defer until a ready wall-clock tick.
  await b.sql("UPDATE outbox SET next_at=0").run();
  assert.equal((await events.deliver()).delivered,1);
  assert.equal(sent,1);
});

test('metrics count all unresolved receipts and time only pending work in scope',async t=>{
  const b=fixture(t), owner=await principal(b.env);
  const idle=await bridgeDiagnostics(b);
  assert.equal(idle.oldest_pending_age_ms,null);
  assert.equal(idle.unresolved_send_count,0);
  await b.save('message:123','message','25','123','10',{message:{content:'private'}});
  await b.sql('UPDATE requests SET created_at=?',Date.now()-60000).run();
  for (let i=0;i<23;i++) {
    await b.sql(`INSERT INTO message_sends(id,principal_id,client_key,request_id,fingerprint,channel_id,state,created_at)
      VALUES(?,?,?,'message:123','fp','25',?,?)`,'d'+i,i===22?'other':owner,'key'+i,i===21?'sent':'failed',Date.now()).run();
  }
  const info=await bridgeDiagnostics(b);
  assert.ok(info.oldest_pending_age_ms>=60000);
  assert.equal(info.unresolved_send_count,21);
  assert.equal(info.unresolved_sends.length,20);
  assert.doesNotMatch(JSON.stringify(info),/private/);
});
