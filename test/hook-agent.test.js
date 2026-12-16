import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D1 } from './helpers/d1.js';
import hook, { hookEnv } from '../src/hook-agent.js';
import { Bridge } from '../src/worker.js';
import { prepareFiles } from '../src/files.js';

const key = 'hook-test-only-'.repeat(4);
const setup = () => ({ DB: new D1(), HOOK_API_KEY: key, MCP_TOKEN: 'legacy-key', POLL_TOKEN: 'admin',
  DISCORD_USER_ID: '10', DISCORD_CHANNEL_ID: '20', PUBLIC_BASE_URL: 'https://hook.example',
  OAUTH_ISSUER: 'https://legacy.example', EVENTS_ENABLED: 'true' });
const get = (env, token = key, path = '/api/inbox') => hook.fetch(new Request('https://hook.example' + path,
  { headers: { authorization: `Bearer ${token}` } }), env, {});
const rpc = (env, method, params) => hook.fetch(new Request('https://hook.example/mcp', {
  method: 'POST', headers: { authorization: `Bearer ${key}` }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
}), env, {});
const save = (bridge, n, user = '10', channel = '20') => bridge.save(`message:${n}`, 'message', channel, String(n), user, { message: { content: 'private content' } });

test('production accepts only Hook key, rejects inherited tokens and does not expose OAuth/events', async () => {
  const env = setup();
  for (const token of ['', 'legacy-key', 'admin']) {
    assert.equal((await get(env, token)).status, 401);
    assert.equal((await get(env, token, '/mcp')).status, 401);
  }
  assert.equal((await get({ ...env, HOOK_API_KEY: undefined })).status, 401);
  assert.equal((await get(env)).status, 200);
  assert.equal((await get(env, key, '/mcp')).status, 405);
  assert.equal((await get(env, key, '/.well-known/oauth-authorization-server')).status, 404);
  const info = (await (await rpc(env, 'initialize')).json()).result;
  assert.equal(info.serverInfo.name, 'hook-bridge');
  assert.equal(info.capabilities.events, undefined);
  assert.equal((await (await rpc(env, 'events/subscribe', {})).json()).error.code, -32601);
  const tools = (await (await rpc(env, 'tools/list')).json()).result.tools;
  assert.equal(tools.length, 13);
  assert.ok(tools.every(t => t.securitySchemes[0].scheme === 'bearer'));
});

test('Hook lists only ready scoped work, without reading, claiming or exposing content', async () => {
  const env = setup(), bridge = new Bridge(hookEnv(env));
  for (let n = 1; n <= 12; n++) await save(bridge, n);
  await save(bridge, 20, 'outsider'); await save(bridge, 21, '10', 'other');
  await bridge.sql("UPDATE requests SET scope_channel_id='other' WHERE id='message:21'").run();
  await bridge.sql("UPDATE requests SET status='claimed',lease_until=? WHERE id='message:2'", Date.now() + 300000).run();
  await bridge.sql("UPDATE requests SET status='claimed',lease_until=0 WHERE id='message:3'").run();
  await bridge.sql("UPDATE requests SET status='done' WHERE id='message:4'").run();
  await bridge.sql("UPDATE requests SET cancelled_at=1 WHERE id='message:5'").run();
  await bridge.sql("UPDATE requests SET ready_at=? WHERE id='message:6'", Date.now() + 60000).run();
  await bridge.sql("UPDATE requests SET status='sending' WHERE id='message:7'").run();
  await bridge.sql("UPDATE requests SET thread_state='creating' WHERE id='message:8'").run();
  for (const [n, state] of [[9, 'sending'], [10, 'failed']]) {
    await bridge.sql('INSERT INTO request_actions(request_id,action_key,name,target,state,created_at) VALUES (?,?,?,?,?,?)', `message:${n}`, 'a', 'set_pin', '20', state, 0).run();
  }
  for (const [n, state] of [[11, 'sending'], [12, 'failed']]) {
    await bridge.sql('INSERT INTO message_sends(id,principal_id,client_key,request_id,fingerprint,channel_id,state,created_at) VALUES (?,?,?,?,?,?,?,?)', String(n), 'p', 'key', `message:${n}`, 'f', '20', state, 0).run();
  }
  const before = (await bridge.sql('SELECT * FROM requests').all()).results;
  const response = await get(env);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { has_work: true, request_ids: ['message:1', 'message:3'] });
  const publicStatus = () => get(env, '', '/api/inbox-status');
  assert.deepEqual(await (await publicStatus()).json(), { has_work: true });
  assert.deepEqual((await bridge.sql('SELECT * FROM requests').all()).results, before);
  await bridge.sql("UPDATE requests SET status='done' WHERE id IN ('message:1','message:3')").run();
  // All remaining records are active, delayed, blocked, cancelled or out of scope.
  assert.deepEqual(await (await publicStatus()).json(), { has_work: false });
  assert.deepEqual(await (await get({ ...env, DISCORD_USER_ID: '' })).json(), { has_work: false, request_ids: [] });
});

test('blocked requests do not starve eligible work beyond the first fifty rows', async () => {
  const env = setup(), bridge = new Bridge(hookEnv(env));
  for (let n = 100; n < 155; n++) await save(bridge, n);
  await bridge.sql("UPDATE requests SET status='claimed',lease_until=?", Date.now() + 60000).run();
  await save(bridge, 200);
  assert.deepEqual((await (await get(env)).json()).request_ids, ['message:200']);
  assert.deepEqual(await (await get(env, '', '/api/inbox-status')).json(), { has_work: true });
});

test('Hook uploads use public base URL without OAuth and scoped upload credentials', async () => {
  const env = setup();
  const result = (await (await rpc(env, 'tools/call', { name: 'create_upload', arguments: { filename: 'paper.pdf', size: 4 } })).json()).result;
  assert.ok(!result.isError);
  const upload = JSON.parse(result.content[0].text);
  assert.ok(upload.upload_url.startsWith(env.PUBLIC_BASE_URL + '/files/uploads/'));
  assert.notEqual(upload.upload_token, key);
  const put = token => hook.fetch(new Request(upload.upload_url + '/0', { method: 'PUT', headers: { authorization: `Bearer ${token}` }, body: new Uint8Array([1,2,3,4]) }), env, {});
  assert.equal((await put(key)).status, 401);
  assert.equal((await put(upload.upload_token)).status, 200);
  const complete = async () => (await hook.fetch(new Request(upload.upload_url + '/complete', {
    method:'POST', headers:{authorization:'Bearer '+upload.upload_token}
  }),env,{})).json();
  const first = await complete();
  const stored = await env.DB.prepare('SELECT content_hash FROM file_uploads WHERE id=?').bind(upload.upload_id).first();
  assert.match(first.content_hash,/^[0-9a-f]{64}$/);
  assert.equal(first.content_hash,stored.content_hash);
  assert.deepEqual(await complete(),first);
  env.HOOK_API_KEY='replaced-fixture';
  // An upload (with no MCP key in the request) can be the first request after rotation.
  assert.equal((await put(upload.upload_token)).status,401);
  const stale=await hook.fetch(new Request(upload.upload_url+'/complete',{
    method:'POST',headers:{authorization:'Bearer '+upload.upload_token}
  }),env,{});
  assert.equal(stale.status,401);
  const fresh=new Bridge(hookEnv(env),()=>{ throw new Error('No Discord call expected'); });
  await assert.rejects(prepareFiles(fresh,[{filename:'paper.pdf',upload_id:upload.upload_id}]),/Upload unavailable/);
});

test('database outage is an error, never an empty inbox', async () => {
  assert.equal((await get({ ...setup(), DB: null })).status, 503);
});

test('public status reveals only a boolean, does not cache or accept mutations, and preserves private endpoints', async () => {
  const env = setup(), bridge = new Bridge(hookEnv(env));
  const status = () => get(env, '', '/api/inbox-status?limit=999&user_id=outsider');
  assert.deepEqual(await (await status()).json(), { has_work: false });
  await save(bridge, 42);
  const response = await status();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { has_work: true });
  assert.equal(response.headers.get('access-control-allow-origin'), null);
  for (const method of ['POST', 'PUT', 'DELETE', 'HEAD']) {
    const r = await hook.fetch(new Request('https://hook.example/api/inbox-status', { method }), env, {});
    assert.equal(r.status, 405); assert.equal(r.headers.get('allow'), 'GET');
  }
  assert.equal((await get(env, '', '/api/inbox')).status, 401);
  assert.equal((await get(env, '', '/mcp')).status, 401);
  assert.equal((await bridge.get('message:42')).status, 'pending');
  const failed = await get({ ...env, DB: null }, '', '/api/inbox-status');
  assert.equal(failed.status, 503);
  assert.deepEqual(await failed.json(), { error: 'Status unavailable' });
});

test('MCP batches preserve IDs, isolate errors and omit notifications without running tools', async()=>{
  const env=setup();
  const send=(items,token=key)=>hook.fetch(new Request('https://hook.example/mcp',{
    method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify(items)
  }),env,{});
  const ping={jsonrpc:'2.0',id:0,method:'ping'};
  const notification={jsonrpc:'2.0',method:'tools/call',params:{name:'create_upload',arguments:{filename:'silent.txt',size:3}}};
  const items=[ping,notification,{...ping,id:'tools',method:'tools/list'},null,
    {...ping,id:2,method:'unknown'},{...ping,id:3,params:42},{...ping,id:4,method:'tools/call',params:{name:'inbox',arguments:{}}}];
  assert.equal((await send(items,'bad')).status,401);
  const replies=await (await send(items)).json();
  assert.deepEqual(replies.map(r=>r.id),[0,'tools',null,2,3,4]);
  assert.deepEqual(replies[0].result,{});
  assert.equal(replies[1].result.tools.length,13);
  assert.deepEqual(replies.slice(2,5).map(r=>r.error.code),[-32600,-32601,-32602]);
  assert.deepEqual(JSON.parse(replies[5].result.content[0].text),[]);
  assert.equal((await env.DB.prepare('SELECT count(*) AS n FROM file_uploads').first()).n,0);
  assert.equal((await (await send([])).json()).error.code,-32600);
  assert.equal((await send(Array(33).fill(ping))).status,413);
  for (const data of [[notification],notification,[{jsonrpc:'2.0',id:1,result:{}}]]) {
    const res=await send(data);
    assert.equal(res.status,202);
    assert.equal(await res.text(),'');
  }
});
