import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Miniflare } from 'miniflare';

const origin = 'https://hook-runtime.example', key = 'hook-runtime-test-only-'.repeat(3);
import { runtimeModules } from './runtime-modules.mjs';
const modules=runtimeModules();
const config = { name: 'hook-runtime-test', compatibilityDate: '2026-11-01', manifest: { mainModule: 'src/hook-agent.js', modules }, env: {
  DB: { type: 'd1', id: 'hook-runtime-isolated' },
  ...Object.fromEntries(Object.entries({ PUBLIC_BASE_URL: origin, HOOK_API_KEY: key, MCP_TOKEN: 'legacy',
    OAUTH_ISSUER: origin, EVENTS_ENABLED: 'true', DISCORD_USER_ID: '10', DISCORD_CHANNEL_ID: '20' }).map(([name, value]) => [name, { type: 'json', value }]))
} };
const mf = new Miniflare({ workers: [{ config }] });
const headers = { authorization: `Bearer ${key}`, 'content-type': 'application/json' };
const rpc = async (method, params) => (await (await mf.dispatchFetch(origin + '/mcp', {
  method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
})).json()).result;
try {
  const db = await mf.getD1Database('DB');
  const directory = new URL('../migrations/', import.meta.url);
  for (const file of readdirSync(directory).filter(f => f.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(new URL(file, directory), 'utf8').replace(/^--.*$/gm, '').replace(/\n/g, ' '));
  }
  assert.equal((await mf.dispatchFetch(origin + '/api/inbox')).status, 401);
  assert.deepEqual(await (await mf.dispatchFetch(origin + '/api/inbox-status')).json(), { has_work: false });
  assert.equal((await mf.dispatchFetch(origin + '/mcp', { headers: { authorization: 'Bearer legacy' } })).status, 401);
  const init = await rpc('initialize');
  assert.equal(init.protocolVersion,'2025-03-26');
  assert.deepEqual(init.capabilities,{tools:{}});
  const batch = await mf.dispatchFetch(origin+'/mcp',{method:'POST',headers,body:JSON.stringify([
    {jsonrpc:'2.0',method:'notifications/initialized'},
    {jsonrpc:'2.0',method:'ping',id:0},
    {jsonrpc:'2.0',method:'tools/list',id:'catalog'}
  ])});
  assert.equal(batch.status,200);
  const replies = await batch.json();
  assert.deepEqual(replies.map(r=>r.id),[0,'catalog']);
  assert.equal(replies[1].result.tools.length,13);
  assert.equal((await rpc('tools/list')).tools.length, 13);
  assert.equal((await mf.dispatchFetch(origin + '/.well-known/oauth-authorization-server')).status, 404);
  await db.prepare("INSERT INTO requests(id,source,channel_id,message_id,user_id,payload,created_at,scope_channel_id) VALUES ('message:123','message','20','123','10',?,0,'20')").bind(JSON.stringify({message:{content:'fixture'},context:[],context_cached:true})).run();
  const publicStatus = await mf.dispatchFetch(origin + '/api/inbox-status');
  assert.equal(publicStatus.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await publicStatus.json(), { has_work: true });
  assert.deepEqual(await (await mf.dispatchFetch(origin + '/api/inbox', { headers })).json(), { has_work: true, request_ids: ['message:123'] });
  const claimed = await rpc('tools/call', { name: 'read_request', arguments: { id: 'message:123', claim: true, detail: 'compact' } });
  assert.equal(JSON.parse(claimed.content[0].text).claimed, true);
  assert.deepEqual(await (await mf.dispatchFetch(origin + '/api/inbox-status')).json(), { has_work: false });
  assert.deepEqual(await (await mf.dispatchFetch(origin + '/api/inbox', { headers })).json(), { has_work: false, request_ids: [] });
  const upload = JSON.parse((await rpc('tools/call', { name: 'create_upload', arguments: { filename: 'test.pdf', size: 4 } })).content[0].text);
  assert.equal(upload.upload_url, origin + '/files/uploads/' + upload.upload_id);
  assert.equal((await mf.dispatchFetch(upload.upload_url + '/0', { method: 'PUT', headers: { authorization: `Bearer ${upload.upload_token}` }, body: new Uint8Array([1,2,3,4]) })).status, 200);
  assert.equal((await mf.dispatchFetch(upload.upload_url + '/complete', { method: 'POST', headers: { authorization: `Bearer ${upload.upload_token}` } })).status, 200);
  const {principal_id:owner}=await db.prepare('SELECT principal_id FROM bridge_identity').first();
  await db.prepare("INSERT INTO channel_settings VALUES(?,'20','off')").bind(owner).run();
  // Replace the Worker secret and restart with the same local D1 database.
  const replacement='rotated-hook-test-'.repeat(4);
  await mf.setOptions({workers:[{config:{...config,env:{...config.env,HOOK_API_KEY:{type:'json',value:replacement}}}}]});
  const restarted=await mf.getD1Database('DB');
  assert.equal((await mf.dispatchFetch(origin+'/api/inbox',{headers})).status,401);
  assert.equal((await mf.dispatchFetch(upload.upload_url+'/complete',{method:'POST',
    headers:{authorization:'Bearer '+upload.upload_token}})).status,401);
  const response=await mf.dispatchFetch(origin+'/mcp',{method:'POST',
    headers:{...headers,authorization:'Bearer '+replacement},
    body:JSON.stringify({jsonrpc:'2.0',id:2,method:'tools/call',params:{name:'inspect_bridge',arguments:{action:'channels'}}})});
  assert.equal(response.status,200);
  assert.deepEqual(JSON.parse((await response.json()).result.content[0].text),[{channel_id:'20',mode:'off'}]);
  const bound=await restarted.prepare('SELECT principal_id,generation FROM bridge_identity').first();
  assert.equal(bound.principal_id,owner);
  assert.equal(bound.generation,2);
  console.log('Hook adapter: Bearer isolation, 13 tools, Hook inbox/claim, key rotation passed in workerd + local D1. No live connections.');
} finally { await mf.dispose(); }
