import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { Miniflare } from 'miniflare';

import { runtimeModules } from './runtime-modules.mjs';
const modules=runtimeModules();
modules['test/helpers/shared-fixture.js'] = { type: 'esm', contents: readFileSync(new URL('../test/helpers/shared-fixture.js', import.meta.url), 'utf8') };
modules['direct-runtime.js'] = { type: 'esm', contents: String.raw`
import { sharedFixture } from './test/helpers/shared-fixture.js';
import { ingestConversation } from './src/conversation.js';
import { flushPeerOutbox } from './src/collaboration.js';
import { applyControl } from './src/workflow.js';
import { runOriginProgress } from './src/origin-progress.js';
const check=(ok,message)=>{if(!ok)throw new Error(message);};
export default {async fetch(request,env) {
 const f=await sharedFixture(env.NOVA_DB,env.ATLAS_DB);
 const messageReads=()=>f.calls.filter(c=>c.path.includes('/messages/')&&c.method==='GET');
 // Direct ingestion and the scheduled poll can race against the same real D1 database.
 const forward=f.nova.ctx.forwardPeer;
 f.nova.ctx.forwardPeer=async(channel,message)=>Promise.all([forward(channel,message),ingestConversation(f.atlas,channel,message)]);
 let speech=await f.nova.tool('collaborate',{action:'talk',text:'共有Workerからの会話',delivery_id:'shared-runtime-start'});await f.drain();
 check(!messageReads().length,'Fresh delivery added a redundant message lookup');
 for(let i=0;i<6;i++) {
  const receiver=i%2?f.nova:f.atlas,rows=await receiver.tool('inbox');
  check(rows.length===1&&rows[0].id==='message:'+speech.message_id,'Direct speech was lost or duplicated');
  const reads=messageReads().length,turn=await f.claim(receiver,rows[0].id);
  const read=messageReads().slice(reads);
  check(read.length===1&&read[0].path==='/channels/201/messages/'+speech.message_id,'Claim did not read its current Discord source exactly once');
  speech=await receiver.tool('collaborate',{action:'talk',id:turn.id,claim_token:turn.claim_token,text:'相互会話 '+i,delivery_id:'shared-runtime-turn-'+i});await f.drain();
  check(messageReads().length===reads+1,'Fresh delivery added a redundant message lookup');
 }
 const parent=await f.create();await f.drain();
 const handoff=await f.nova.tool('collaborate',{action:'delegate',id:parent.id,claim_token:parent.claim_token,task:'添付レビュー',files:[{filename:'input.txt',data_base64:btoa('original bytes')}]});
 await flushPeerOutbox(f.nova,handoff.handoff_id);await f.drain();
 const childRow=(await f.atlas.tool('inbox')).find(r=>r.source==='handoff');check(childRow,'Handoff waited for a poll');
 const child=await f.claim(f.atlas,childRow.id);
 check(child.read.origin_request.id===parent.id&&child.read.origin_request.messages[0].content==='Review this','Verified original user text is missing');
 check(new TextDecoder().decode(f.binary.get(child.read.message.attachments[0].url))==='original bytes','Attachment bytes changed');
 await f.atlas.tool('collaborate',{action:'return',id:child.id,claim_token:child.claim_token,result:'確認済み',files:[{filename:'output.txt',data_base64:btoa('result bytes')}]});
 await flushPeerOutbox(f.atlas,handoff.handoff_id);await f.drain();
 check((await f.nova.get(parent.id)).status==='pending','Parent did not resume directly');
 const resumed=await f.claim(f.nova,parent.id);await f.drain();
 check(new TextDecoder().decode(f.binary.get(resumed.read.message.attachments[0].url))==='result bytes','Return bytes changed');
 const atlasParent=await f.create(f.atlas);await f.drain();
 const reverse=await f.atlas.tool('collaborate',{action:'delegate',id:atlasParent.id,claim_token:atlasParent.claim_token,task:'Novaへ委任'});
 await flushPeerOutbox(f.atlas,reverse.handoff_id);await f.drain();
 const novaChild=(await f.nova.tool('inbox')).find(r=>r.source==='handoff');
 const restarted=f.make('nova'),before=f.calls.length;
 const novaRead=await restarted.tool('read_request',{id:novaChild.id,claim:true,detail:'compact'});
 check(novaRead.origin_request.id===atlasParent.id&&novaRead.origin_request.messages[0].content==='Review this','Atlas origin was not readable from Nova after restart');
 check(f.calls.length===before,'Reading origin added Discord calls');
 const lookupStart=f.calls.length;
 const catalog=await restarted.tool('inspect_bridge',{action:'server',id:novaChild.id});
 check(catalog.channels.find(c=>c.name==='general')?.id==='200','Delegated channel ID lookup failed');
 check(!catalog.roles&&!catalog.bot_role_ids,'Delegated lookup exposed administrative metadata');
 check(f.calls.length-lookupStart===2&&f.calls.slice(lookupStart).every(c=>c.method==='GET'),'Channel lookup did extra work or changed Discord');
 await f.atlas.sql('UPDATE requests SET cancelled_at=? WHERE id=?',Date.now(),atlasParent.id).run();
 check((await restarted.tool('read_request',{id:novaChild.id})).cancelled,'Origin cancellation was not visible');
 const publishParent=await f.create(f.atlas);await f.drain();
 const publishJob=await f.atlas.tool('collaborate',{action:'delegate',id:publishParent.id,claim_token:publishParent.claim_token,task:'作成して指定チャンネルへ投稿'});
 await flushPeerOutbox(f.atlas,publishJob.handoff_id);await f.drain();
 await runOriginProgress(f.atlas);
 const card=f.posts.find(p=>p.message_reference?.message_id===publishParent.read.message.id && p.embeds?.[0]?.title==='依頼の進捗');
 check(card?.embeds[0].description.includes('Novaに引き継ぎ済み'),'Original progress missing after handoff');
 const publishRow=(await f.nova.tool('inbox')).find(r=>r.source==='handoff'&&r.id!==novaChild.id);
 const publishRead=await f.claim(f.nova,publishRow.id);
 const publication={id:publishRead.id,claim_token:publishRead.claim_token,channel_id:'202',delivery_id:publishRead.read.origin_request.delivery.delivery_id,text:'委任先からの成果物',files:[{filename:'published.txt',data_base64:btoa('published bytes')}]};
 const originalFetch=f.nova.fetch;let appended=false;
 f.nova.fetch=async(url,options)=>{
  const response=await originalFetch(url,options);
  if(!appended&&String(url).endsWith('/channels/202')){
   appended=true;const origin=await f.atlas.get(publishParent.id);
   const addition=f.post('追加: 別チャンネルにも資料を送って',{id:'10'},{channel_id:origin.channel_id,message_reference:{message_id:origin.message_id}});
   check((await applyControl(f.atlas,origin.channel_id,addition)).applied,'Runtime addition rejected');
  }
  return response;
 };
 let stopped=false;try{await f.nova.tool('send_message',publication);}catch(error){stopped=/additions must be read/.test(error.message);}
 check(stopped,'Unread origin addition did not stop the send');
 check((await f.nova.sql('SELECT COUNT(*) AS n FROM message_sends WHERE request_id=?',publishRead.id).first()).n===0,'Unattempted publication left an unresolved send');
 await f.nova.tool('read_request',{id:publishRead.id});
 check(JSON.parse((await f.nova.get(publishRead.id)).payload).origin_read_revision===publishRead.read.origin_request.revision,'Inspection acknowledged the new origin revision');
 await f.nova.tool('read_request',{id:publishRead.id,claim_token:publishRead.claim_token});
 const published=await f.nova.tool('send_message',publication);
 check(published.channel_id==='202','Peer-selected publication channel ignored');
 const finalPublication={...publication,destination:'channel',channel_id:'203',delivery_id:publishRead.read.origin_request.delivery.delivery_id_prefix+'second',complete:true};
 const second=await f.nova.tool('send_message',finalPublication);
 check(second.completed&&second.channel_id==='203','Second delegated publication failed');
 check((await f.nova.tool('send_message',finalPublication)).already_sent,'Known publication retried');
 await flushPeerOutbox(f.nova,publishJob.handoff_id);await f.drain();
 const publishResult=await f.claim(f.atlas,publishParent.id);
 check(publishResult.read.publications.length===2&&publishResult.read.publications.some(p=>p.message_id===published.message_id)&&publishResult.read.publications.some(p=>p.message_id===second.message_id),'Verified publication receipts missing');
 check(f.posts.filter(p=>['202','203'].includes(p.channel_id)&&p.author.id==='20'&&p.content===publication.text).length===2,'Publication duplicated');
 await f.atlas.tool('complete_request',{id:publishResult.id,claim_token:publishResult.claim_token});
 await runOriginProgress(f.make('atlas'));
 check(card.embeds[0].description.includes('https://discord.com/channels/100/202/'+published.message_id) &&
   card.embeds[0].description.includes('https://discord.com/channels/100/203/'+second.message_id),'Progress missed a verified publication');
 check(f.posts.filter(p=>p.message_reference?.message_id===publishParent.read.message.id && p.embeds?.length).length===1,'Duplicate progress after restart');
 f.bindings.SOCIAL_PUBLIC_GUILD_ID='100';
 const publicNova=f.make('nova'),publicAtlas=f.make('atlas');
 const topic=f.post('<@20> 今週末は？',{id:'10'},{channel_id:'200',mentions:[{id:'20'}]});
 await Promise.all([publicNova.poll(),publicAtlas.poll()]);
 const prompt=await f.claim(publicNova,'message:'+topic.id);
 const chat=await publicNova.tool('collaborate',{action:'talk',id:prompt.id,claim_token:prompt.claim_token,text:'花見に行こうかな',delivery_id:'runtime-public-chat'});
 await f.drain();
 const peer=await f.claim(publicAtlas,'message:'+chat.message_id);
 check(peer.read.conversation.group_id===topic.id && peer.read.conversation.turn_limit===100,'Public peer topic or budget lost');
 return Response.json({direct_turns:7,concurrent_intake:true,attachments:true,return:true,handoff_origin:true,delegated_channels:true,delegated_publication:true,public_chat:true,discord_mocked:true});
}};` };

const sharedOrigin = 'https://shared.example';
const profiles = Object.fromEntries(['nova','atlas'].map(agent => [agent, {
  ...(agent==='nova' ? {MCP_AUTH:'both',OAUTH_CLIENTS:[{metadata_url:'https://chatgpt.com/oauth/client.json'}]} : {MCP_AUTH:'bearer'}),
  TRANSPORT:agent==='nova'?'events':'hook', PATH:agent==='nova'?'':'/atlas',
  ...(agent === 'nova' ? { EVENTS_ENABLED: 'true', EVENTS_ALLOWED_ORIGINS: 'https://chatgpt.com' } : {}),
  DISCORD_APPLICATION_ID: agent === 'nova' ? '20' : '30', DISCORD_USER_ID: '10', DISCORD_GUILD_ID: '100', DISCORD_CHANNEL_MODE: 'guild'
}]));
const jsonBindings = value => Object.fromEntries(Object.entries(value).map(([key, value]) => [key, { type: 'json', value }]));
const databases = { NOVA_DB: { type: 'd1', id: 'shared-nova-runtime' }, ATLAS_DB: { type: 'd1', id: 'shared-atlas-runtime' } };
const coreEnv = { ...databases, ...jsonBindings({ BRIDGE_CONTROL_AGENT:'nova', BRIDGE_ROOM_AGENT:'atlas', BRIDGE_SHARED_DB:'NOVA_DB', AGENTS: profiles, SHARED_ORIGIN: sharedOrigin, INTAKE_AGENTS: [],
  NOVA_DISCORD_BOT_TOKEN: 'fixture-nova-bot', ATLAS_DISCORD_BOT_TOKEN: 'fixture-atlas-bot',
  NOVA_MCP_TOKEN: 'fixture-nova-key'.repeat(4), ATLAS_API_KEY: 'fixture-atlas-key'.repeat(4), NOVA_POLL_TOKEN: 'fixture-nova-poll', ATLAS_POLL_TOKEN: 'fixture-atlas-poll' }) };
const client = 'https://chatgpt.com/oauth/client.json', redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
const outbound = { type: 'fetcher', handler: async request => {
  if (request.url === 'https://chatgpt.com/fixture-subscription') {
    const body = await request.json(); assert.equal(body.type, 'verification');
    return Response.json({ challenge: body.challenge });
  }
  assert.equal(request.url, client, 'Unmocked external request');
  return Response.json({ client_name:'Runtime client', client_id: client, redirect_uris: [redirect], token_endpoint_auth_methods_supported: ['none'] });
} };
const worker = (name, mainModule, env) => ({ config: { name, compatibilityDate: '2026-11-01', manifest: { mainModule, modules }, env }, dev: { outboundService: outbound } });
const mf = new Miniflare({ workers: [worker('shared-core', 'src/shared.js', coreEnv)] });
const post = (path, fields, headers = {}) => mf.dispatchFetch(sharedOrigin + path, {
  method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(fields).toString(), redirect: 'manual'
});
const rpc = (base, token, method, params) => mf.dispatchFetch(base + '/mcp', {
  method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
});
const migrate = async (binding, name) => {
  const db = await mf.getD1Database(binding, name), directory = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(directory).filter(f => f.endsWith('.sql')).sort())
    await db.exec(readFileSync(new URL(file, directory), 'utf8').replace(/^--.*$/gm, '').replace(/\n/g, ' '));
  return db;
};
try {
  const novaDB = await migrate('NOVA_DB', 'shared-core'), atlasDB = await migrate('ATLAS_DB', 'shared-core');
  for (const agent of ['nova','atlas']) {
    const base = sharedOrigin + (agent === 'atlas' ? '/atlas' : ''), key = ('fixture-' + agent + '-key').repeat(4);
    const tools = await (await rpc(base, key, 'tools/list')).json();
    assert.equal(tools.result.tools.length, 13);
    assert.equal(tools.result.tools[0].securitySchemes[0].type, agent === 'nova' ? 'oauth2' : 'http');
    assert.equal((await rpc(base, ('fixture-' + (agent === 'nova' ? 'atlas' : 'nova') + '-key').repeat(4), 'ping')).status, 401);
    for (const name of ['reply','reply_image','reply_files','claim_request','list_schedules']) {
      assert.equal((await (await rpc(base, key, 'tools/call', { name, arguments: {} })).json()).result.isError, true);
    }
  }
  for (const host of ['nova.example','atlas.example']) assert.equal((await mf.dispatchFetch('https://' + host + '/health', { headers: { 'x-forwarded-host': 'shared.example' } })).status, 404);
  const authorize = async () => {
    const verifier = 'v'.repeat(64), query = new URLSearchParams({ client_id: client, redirect_uri: redirect, resource: sharedOrigin + '/mcp', response_type: 'code', scope: 'bridge', state: 'preserved-state', code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') });
    const page = await mf.dispatchFetch(sharedOrigin + '/oauth/authorize?' + query);
    assert.equal(page.status, 200); const cookie = page.headers.get('set-cookie').split(';')[0];
    const transaction = /name="transaction" value="([^"]+)"/.exec(await page.text())[1];
    const consent = await post('/oauth/authorize', { transaction, decision: 'allow', owner_key: 'fixture-nova-key'.repeat(4) }, { origin: sharedOrigin, cookie });
    assert.equal(consent.status, 303); const location = new URL(consent.headers.get('location'));
    assert.equal(location.searchParams.get('state'), 'preserved-state'); assert.equal(location.searchParams.get('iss'), sharedOrigin);
    const response = await post('/oauth/token', { grant_type: 'authorization_code', client_id: client, redirect_uri: redirect, resource: sharedOrigin + '/mcp', code: location.searchParams.get('code'), code_verifier: verifier });
    assert.equal(response.status, 200); return response.json();
  };
  const first = await authorize(), second = await authorize();
  const subscription = { name: 'discord.request.created', arguments: { guild_id: '100', user_id: '10' },
    delivery: { mode: 'webhook', url: 'https://chatgpt.com/fixture-subscription', secret: 'whsec_' + Buffer.from('fixture-key'.repeat(3)).toString('base64') } };
  assert.ok(await novaDB.prepare("SELECT name FROM sqlite_master WHERE name='subscription_auth'").first());
  const firstSub = (await (await rpc(sharedOrigin, first.access_token, 'events/subscribe', subscription)).json()).result;
  const secondSub = (await (await rpc(sharedOrigin, second.access_token, 'events/subscribe', subscription)).json()).result;
  assert.ok(firstSub?.id && secondSub?.id); assert.notEqual(firstSub.id, secondSub.id);
  assert.equal((await post('/oauth/revoke', { client_id: client, token: first.refresh_token })).status, 200);
  assert.equal((await novaDB.prepare('SELECT active FROM subscriptions WHERE id=?').bind(firstSub.id).first()).active, 0);
  assert.equal((await novaDB.prepare('SELECT active FROM subscriptions WHERE id=?').bind(secondSub.id).first()).active, 1);
  assert.equal((await rpc(sharedOrigin, first.access_token, 'ping')).status, 401);
  assert.equal((await rpc(sharedOrigin, second.access_token, 'ping')).status, 200);
  const refreshed = await post('/oauth/token', { grant_type: 'refresh_token', client_id: client, resource: sharedOrigin + '/mcp', refresh_token: second.refresh_token });
  assert.equal(refreshed.status, 200);
  assert.equal((await rpc(sharedOrigin, (await refreshed.json()).access_token, 'ping')).status, 200);
  await atlasDB.prepare("INSERT INTO requests(id,source,channel_id,message_id,user_id,payload,created_at,scope_channel_id) VALUES ('message:500','message','200','500','10','{}',0,'guild:100')").run();
  const atlasBase = sharedOrigin + '/atlas', key = 'fixture-atlas-key'.repeat(4);
  assert.deepEqual(await (await mf.dispatchFetch(atlasBase + '/api/inbox-status')).json(), { has_work: true });
  assert.deepEqual(await (await mf.dispatchFetch(atlasBase + '/api/inbox', { headers: { authorization: 'Bearer ' + key } })).json(), { has_work: true, request_ids: ['message:500'] });
  assert.equal((await novaDB.prepare('SELECT COUNT(*) AS n FROM requests').first()).n, 0);
  const upload = await (await rpc(atlasBase, key, 'tools/call', { name: 'create_upload', arguments: { filename: 'direct.txt', size: 4 } })).json();
  const file = JSON.parse(upload.result.content[0].text), headers = { authorization: 'Bearer ' + file.upload_token };
  assert.equal(file.upload_url, atlasBase + '/files/uploads/' + file.upload_id);
  assert.notEqual((await mf.dispatchFetch(file.upload_url.replace('/atlas/', '/') + '/0', { method: 'PUT', headers, body: new Uint8Array([4,3,2,1]) })).status, 200);
  assert.equal((await mf.dispatchFetch(file.upload_url + '/0', { method: 'PUT', headers, body: new Uint8Array([4,3,2,1]) })).status, 200);
  assert.equal((await mf.dispatchFetch(file.upload_url + '/complete', { method: 'POST', headers })).status, 200);
  // Run internal intake/transport races against separate real D1 databases and mocked Discord.
  await mf.setOptions({ workers: [worker('direct-runtime', 'direct-runtime.js', {
    NOVA_DB: { type: 'd1', id: 'direct-nova-runtime' }, ATLAS_DB: { type: 'd1', id: 'direct-atlas-runtime' }
  })] });
  for (const binding of ['NOVA_DB','ATLAS_DB']) await migrate(binding, 'direct-runtime');
  const direct = await mf.dispatchFetch('https://fixture.example/');
  assert.equal(direct.status, 200, await direct.clone().text());
  assert.deepEqual(await direct.json(), { direct_turns: 7, concurrent_intake: true, attachments: true, return: true, handoff_origin: true, delegated_channels: true, delegated_publication: true, public_chat: true, discord_mocked: true });
  console.log('Shared-only workerd + D1: 13 tools, auth/DB isolation, verified handoff origin, channel lookup, peer-selected multiple publication channels, pre-send addition recovery, verified receipts and identical retry, and concurrent intake passed. External HTTP mocked.');
} finally { await mf.dispose(); }
