import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Miniflare } from 'miniflare';
import { createHash } from 'node:crypto';
const origin = 'https://runtime.example';
const ownerKey = 'test-only-owner-key-'.repeat(4);
const client = 'https://chatgpt.com/oauth/client.json';
const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
import { runtimeModules } from './runtime-modules.mjs';
const modules=runtimeModules();
modules['runtime.js'] = { type: 'esm', contents: `
import worker, { Bridge } from './src/worker.js';
import { OAuth } from './src/oauth.js';
import { uploadRoute, CHUNK_BYTES } from './src/files.js';
import { runSchedules } from './src/messaging.js';
export default { async fetch(request, env, ctx) {
 if(new URL(request.url).pathname === '/unified-check') {
  let observed;
  const bridge=new Bridge(env,async(url,options)=>{
   if(!options.method)return Response.json({id:'200',guild_id:'100',type:0});
   const form=await new Request(url,options).formData(),file=form.get('files[0]'),bytes=new Uint8Array(await file.arrayBuffer());
   observed={filename:file.name,size:bytes.length,first:bytes[0],last:bytes.at(-1),content:JSON.parse(form.get('payload_json')).content};
   return Response.json({id:'499'});
  });
  const size=9*1024*1024,upload=await bridge.tool('create_upload',{filename:'big.pdf',size});
  for(let i=0;i<size/CHUNK_BYTES;i++)await uploadRoute(bridge,new Request(upload.upload_url+'/'+i,{method:'PUT',headers:{authorization:'Bearer '+upload.upload_token},body:new Uint8Array(CHUNK_BYTES).fill(37)}));
  await uploadRoute(bridge,new Request(upload.upload_url+'/complete',{method:'POST',headers:{authorization:'Bearer '+upload.upload_token}}));
  const input={destination:'channel',id:'',claim_token:'',channel_id:'200',reply_to:'',text:'Large file',files:[{filename:'big.pdf',upload_id:upload.upload_id,data_base64:''}],delivery_id:'runtime-large-send'};
  const sent=await bridge.tool('send_message',input);
  await bridge.sql('DELETE FROM file_uploads').run();
  const repeated=await bridge.tool('send_message',input);
  if(!repeated.already_sent||repeated.message_id!==sent.message_id)throw new Error('Expired upload replay failed');
  return Response.json({sent,observed});
 }
 if(new URL(request.url).pathname === '/schedule-recovery-check') {
  let blocked=true,writes=0;
  const bridge=new Bridge(env,async(url,options)=>{
   if(blocked)return new Response(null,{status:403});
   if(!options.method)return Response.json({id:'200',guild_id:'100',type:0});
   writes++;return Response.json({id:'498'});
  });
  blocked=false;
  const saved=await bridge.tool('schedule_message',{schedule_id:'runtime-reminder',channel_id:'200',text:'Runtime reminder',at:new Date(Date.now()+60000).toISOString()});
  await bridge.sql('UPDATE scheduled_messages SET due_at=0').run();
  blocked=true;await runSchedules(bridge);
  if((await bridge.tool('list_sends')).some(s=>s.original_delivery_id.startsWith('reminder:')))throw new Error('Preflight unexpectedly created ledger');
  await bridge.sql('UPDATE scheduled_messages SET started_at=0').run();
  await bridge.tool('recover_schedule',{schedule_id:saved.schedule_id,resolution:'retry',confirmed_not_sent:true});
  blocked=false;await runSchedules(bridge);await runSchedules(bridge);
  return Response.json({writes,state:(await bridge.tool('list_schedules'))[0].state});
 }
 if(new URL(request.url).pathname === '/actions-check') {
  const input=await request.json(), writes=[];
  const scoped={...env,DISCORD_BOT_TOKEN:'fixture-actions-bot'};
  const bridge=new Bridge(scoped,async (url,options)=>{
   const wire=new Request(url,options);
   if(wire.method==='GET') return Response.json({id:'200',guild_id:'100',type:0});
   let payload,files=[];
   if(wire.headers.get('content-type')?.startsWith('multipart/')) {
    const form=await wire.formData();payload=JSON.parse(form.get('payload_json'));
    for(let i=0;form.has('files['+i+']');i++) { const f=form.get('files['+i+']');files.push({name:f.name,mime:f.type,bytes:Array.from(new Uint8Array(await f.arrayBuffer()))}); }
   } else if(options.body) payload=await wire.json();
   writes.push({path:new URL(url).pathname,method:wire.method,payload,files});
   return wire.method==='PUT'?new Response(null,{status:204}):Response.json({id:'400'});
  });
  const id='message:actions-runtime';
  await bridge.save(id,'message','200','300','10',{message:{content:'Explicit mock request'}});
  const claim=await bridge.tool('claim_request',{id});const args={id,claim_token:claim.claim_token};
  await bridge.tool('set_pin',{...args,channel_id:'200',message_id:'301',pinned:true,reason:'test'});
  await bridge.sql('UPDATE requests SET first_claimed_at=? WHERE id=?',Date.now()-60000,id).run();
  await bridge.tool('update_progress',{...args,text:'Working'});
  await bridge.tool('update_progress',{...args,text:'Checking'});
  await bridge.tool('send_message',{delivery_id:'runtime-files-final',complete:true,...args,text:'Done',files:input.files});
  return Response.json({writes,status:(await bridge.get(id)).status,actions:(await bridge.sql('SELECT name,state FROM request_actions WHERE request_id=?',id).all()).results});
 }
 if(new URL(request.url).pathname === '/image-check') {
  const input=await request.json();let observed;
  const bridge=new Bridge(env,async (url,options)=>{
   if(!options.method)return Response.json({id:'200',guild_id:'100',type:0});
   const wire=new Request(url,options), form=await wire.formData(), file=form.get('files[0]');
   observed={contentType:wire.headers.get('content-type'),payload:JSON.parse(form.get('payload_json')),filename:file.name,mime:file.type,bytes:Array.from(new Uint8Array(await file.arrayBuffer()))};
   return Response.json({id:'501'});
  });
  await bridge.save('message:image-test','message','200','100','10',{message:{content:'Send an image'}});
  const claim=await bridge.tool('claim_request',{id:'message:image-test'});
  await bridge.tool('send_message',{id:'message:image-test',claim_token:claim.claim_token,delivery_id:'runtime-image-final',complete:true,text:'画像',files:[{filename:'pixel.png',data_base64:input.image_base64}]});
  return Response.json({observed,status:(await bridge.get('message:image-test')).status});
 }
 if(new URL(request.url).pathname === '/native-check') {
  const results=[];
  for(const instance of [new Bridge(env),new OAuth(env)]) {
   try { await instance.fetch('https://example.com',{redirect:'manual',signal:AbortSignal.abort()});results.push('unexpected'); }
   catch(error) { results.push(error.name); }
  }
  try { await new OAuth(env, (url, options) => fetch(url,{...options,signal:AbortSignal.abort()})).client('${client}', '${redirect}');results.push('unexpected'); } catch(error) { results.push(error.name); }
  return Response.json(results);
 }
 const oauth = new OAuth(env, async () => Response.json({client_name:'Runtime client',client_id:'${client}',redirect_uris:['${redirect}'],token_endpoint_auth_methods_supported:['none','private_key_jwt']}));
 const response=await oauth.route(request);return response || worker.fetch(request,env,ctx);
}};` };
const config = { name: 'oauth-runtime-test', compatibilityDate: '2026-11-01', manifest: { mainModule: 'runtime.js', modules }, env: {
  DB: { type: 'd1', id: 'oauth-runtime-isolated' },
  ...Object.fromEntries(Object.entries({ MCP_AUTH:'oauth',OAUTH_CLIENTS:[{metadata_url:client}],OAUTH_ISSUER: origin, MCP_TOKEN: ownerKey, POLL_TOKEN: 'admin-test-only', DISCORD_USER_ID:'10', DISCORD_GUILD_ID:'100', DISCORD_CHANNEL_MODE:'guild', DISCORD_APPLICATION_ID:'20' }).map(([name, value]) => [name, { type: 'json', value }]))
} };
const mf = new Miniflare({ workers: [{ config }] });
const post = (path, fields, headers = {}) => mf.dispatchFetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(fields).toString(), redirect: 'manual' });
try {
  const db = await mf.getD1Database('DB');
  const directory = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(directory).filter(f => f.endsWith('.sql')).sort()) {
    const sql = readFileSync(new URL(file, directory), 'utf8').replace(/^--.*$/gm, '').replace(/\n/g, ' ');
    await db.exec(sql);
  }
  const native = await (await mf.dispatchFetch(origin + '/native-check')).json();
  assert.deepEqual(native, ['AbortError', 'AbortError', 'AbortError']);
  const png=readFileSync(new URL('../test/fixtures/pixel.png',import.meta.url));
  const upload=await (await mf.dispatchFetch(origin+'/image-check',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({image_base64:png.toString('base64')})})).json();
  assert.equal(upload.status,'done');assert.match(upload.observed.contentType,/^multipart\/form-data; boundary=/);
  assert.equal(upload.observed.filename,'pixel.png');assert.equal(upload.observed.mime,'image/png');
  assert.deepEqual(upload.observed.bytes,[...png]);assert.equal(upload.observed.payload.content,'画像');
  assert.equal(upload.observed.payload.message_reference.message_id,'100');
  const pdf=readFileSync(new URL('../test/fixtures/paper.pdf',import.meta.url));
  const actions=await (await mf.dispatchFetch(origin+'/actions-check',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({files:[{filename:'paper.pdf',data_base64:pdf.toString('base64')},{filename:'pixel.png',data_base64:png.toString('base64')}]})})).json();
  assert.equal(actions.status,'done');assert.deepEqual(actions.writes.map(w=>w.method),['PUT','PUT','POST','PATCH','PATCH']);
  assert.equal(decodeURIComponent(actions.writes[0].path),'/api/v10/channels/200/messages/300/reactions/👀/@me');
  assert.equal(actions.writes[1].path,'/api/v10/channels/200/messages/pins/301');
  assert.equal(actions.writes[3].path,actions.writes[4].path);
  assert.deepEqual(actions.writes[4].files.map(f=>f.bytes),[[...pdf],[...png]]);
  assert.ok(actions.actions.every(a=>a.state==='done'));assert.equal(actions.actions.length,4);assert.equal(actions.actions.filter(a=>a.name==='send_message').length,1);
  const unified=await(await mf.dispatchFetch(origin+'/unified-check')).json();
  assert.equal(unified.sent.message_id,'499');assert.deepEqual(unified.observed,{filename:'big.pdf',size:9*1024*1024,first:37,last:37,content:'Large file'});
  const verifier = 'r'.repeat(64), challenge = createHash('sha256').update(verifier).digest('base64url');
  const query = new URLSearchParams({ client_id: client, redirect_uri: redirect, resource: origin + '/mcp', response_type: 'code', scope: 'bridge', state: 'runtime-test-state', code_challenge_method: 'S256', code_challenge: challenge });
  const page = await mf.dispatchFetch(origin + '/oauth/authorize?' + query, { redirect: 'manual' });
  assert.equal(page.status, 200);
  const cookie = page.headers.get('set-cookie').split(';')[0];
  const transaction = /name="transaction" value="([^"]+)"/.exec(await page.text())[1];
  const consent = await post('/oauth/authorize', { transaction, decision: 'allow', owner_key: ownerKey }, { origin, cookie });
  assert.equal(consent.status, 303);
  const code = new URL(consent.headers.get('location')).searchParams.get('code');
  const tokenFields = { grant_type: 'authorization_code', client_id: client, redirect_uri: redirect, resource: origin + '/mcp', code, code_verifier: verifier };
  const attempts = await Promise.all([post('/oauth/token', tokenFields), post('/oauth/token', tokenFields)]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [200, 400]);
  const tokens = await attempts.find(r => r.status === 200).json();
  const ping = token => mf.dispatchFetch(origin + '/mcp', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) });
  assert.equal((await ping(tokens.access_token)).status, 200);
  const rotated = await post('/oauth/token', { grant_type: 'refresh_token', client_id: client, resource: origin + '/mcp', refresh_token: tokens.refresh_token });
  assert.equal(rotated.status, 200);
  const next = await rotated.json();
  assert.equal((await ping(next.access_token)).status, 200);
  assert.equal((await ping(tokens.access_token)).status, 401);
  const revoked = await post('/oauth/revoke', { client_id: client, token: next.refresh_token });
  assert.equal(revoked.status, 200); assert.equal((await ping(next.access_token)).status, 401);
  assert.deepEqual(await (await mf.dispatchFetch(origin+'/schedule-recovery-check')).json(),{writes:1,state:'sent'});
  console.log('workerd + local D1: migrations, 9 MiB raw chunk upload + streaming multipart, image/multiple-file serialization, action ledger, progress/final edits, native fetch, OAuth consent, concurrent code exchange, MCP access, refresh and revocation passed (Discord/CIMD HTTP mocked).');
} finally { await mf.dispose(); }
