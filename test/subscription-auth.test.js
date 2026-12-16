import { test } from 'node:test';
import assert from 'node:assert/strict';
import shared from '../src/shared.js';
import { digest } from '../src/oauth.js';
import { D1 } from './helpers/d1.js';
import { sharedFixture } from './helpers/shared-fixture.js';

const fixtureClient='https://client.example/metadata.json';
const fixtureRedirect='https://client.example/connect';
const direct = 'https://shared.example';
async function fixture(t) {
  const f = await sharedFixture(new D1(), new D1());
  f.bindings.NOVA_MCP_TOKEN = crypto.randomUUID();
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => url === fixtureClient
    ? Response.json({ client_name:'Example App', client_id: fixtureClient, redirect_uris: [fixtureRedirect], token_endpoint_auth_methods_supported: ['none'] })
    : f.fetcher(url, options);
  t.after(() => { globalThis.fetch = original; });
  const send = request => shared.fetch(request, f.bindings, f.ctx);
  const form = (base, path, fields, headers = {}) => send(new Request(base + path, {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers }, body: new URLSearchParams(fields)
  }));
  const authorize = async (base,ownerKey=f.bindings.NOVA_MCP_TOKEN,client=fixtureClient,redirect=fixtureRedirect) => {
    const verifier = 'v'.repeat(64);
    const query = new URLSearchParams({ response_type: 'code', client_id: client, redirect_uri: redirect,
      resource: base + '/mcp', scope: 'bridge', code_challenge_method: 'S256', code_challenge: await digest(verifier), state: 'fixture-state' });
    const page = await send(new Request(base + '/oauth/authorize?' + query)); assert.equal(page.status, 200);
    const cookie = page.headers.get('set-cookie').split(';')[0], transaction = /name="transaction" value="([^"]+)"/.exec(await page.text())[1];
    const consent = await form(base, '/oauth/authorize', { transaction, decision: 'allow', owner_key: ownerKey }, { origin: new URL(base).origin, cookie });
    assert.equal(consent.status, 303);
    const token = await form(base, '/oauth/token', { grant_type: 'authorization_code', client_id: client, redirect_uri: redirect,
      resource: base + '/mcp', code: new URL(consent.headers.get('location')).searchParams.get('code'), code_verifier: verifier });
    assert.equal(token.status, 200); return token.json();
  };
  const raw = (base, token, method, params) => send(new Request(base + '/mcp', { method: 'POST',
    headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) }));
  const rpc = async (...args) => {
    const response = await raw(...args); assert.equal(response.status, 200);
    const data = await response.json(); assert.ok(data.result && !data.error, JSON.stringify(data)); return data.result;
  };
  const params = path => ({ name: 'discord.request.created', arguments: { guild_id: '100', user_id: '10' },
    delivery: { mode: 'webhook', url: 'https://chatgpt.com/' + path, secret: 'whsec_' + btoa('fixture-signing-key'.repeat(2)) } });
  const revoke = (base, token) => form(base, '/oauth/revoke', { client_id: fixtureClient, token });
  const refresh = (base, token) => form(base, '/oauth/token', { grant_type: 'refresh_token', client_id: fixtureClient, resource: base + '/mcp', refresh_token: token });
  const bridge = f.make('nova');
  const state = id => bridge.sql('SELECT active,secret FROM subscriptions WHERE id=?', id).first();
  return { ...f, bridge, send, form, authorize, raw, rpc, params, revoke, refresh, state };
}

test('revoking one connection preserves another connection and actual event delivery', async t => {
  const f = await fixture(t), old = await f.authorize(direct), next = await f.authorize(direct);
  const oldSub = await f.rpc(direct, old.access_token, 'events/subscribe', f.params('old'));
  const nextSub = await f.rpc(direct, next.access_token, 'events/subscribe', f.params('new'));
  assert.equal((await f.revoke(direct, old.refresh_token)).status, 200);
  assert.equal((await f.state(oldSub.id)).active, 0);
  assert.equal((await f.state(nextSub.id)).active, 1);
  assert.equal((await f.raw(direct, old.access_token, 'ping')).status, 401);
  await f.rpc(direct, next.access_token, 'ping');
  await f.bridge.save('message:900', 'message', '200', '900', '10', { message: { content: 'after cutover' } });
  assert.equal((await f.bridge.events()).delivered, 1);
  assert.equal(f.calls.filter(c => c.host === 'chatgpt.com' && c.path === '/new').length, 2); // challenge + event
  assert.equal(f.calls.filter(c => c.host === 'chatgpt.com' && c.path === '/old').length, 1); // challenge only
  assert.equal((await f.revoke(direct, next.refresh_token)).status, 200);
  assert.equal((await f.state(nextSub.id)).active, 0);
});

test('connections on the same issuer and callback cannot unsubscribe each other', async t => {
  const f = await fixture(t), first = await f.authorize(direct), second = await f.authorize(direct), params = f.params('same-callback');
  const a = await f.rpc(direct, first.access_token, 'events/subscribe', params);
  const b = await f.rpc(direct, second.access_token, 'events/subscribe', params);
  assert.notEqual(a.id, b.id);
  await f.rpc(direct, first.access_token, 'events/unsubscribe', params);
  assert.equal((await f.state(a.id)).active, 0); assert.equal((await f.state(b.id)).active, 1);
  // Even a late re-registration on the old grant has its own ID and ownership.
  assert.equal((await f.rpc(direct, first.access_token, 'events/subscribe', params)).id, a.id);
  await f.revoke(direct, first.refresh_token);
  assert.equal((await f.state(b.id)).active, 1);
});

test('refresh keeps subscription identity and refresh replay revokes only that grant', async t => {
  const f = await fixture(t), first = await f.authorize(direct), second = await f.authorize(direct), params = f.params('refresh');
  const a = await f.rpc(direct, first.access_token, 'events/subscribe', params);
  const b = await f.rpc(direct, second.access_token, 'events/subscribe', params);
  const rotated = await (await f.refresh(direct, first.refresh_token)).json();
  assert.equal((await f.rpc(direct, rotated.access_token, 'events/subscribe', params)).id, a.id);
  assert.equal((await f.refresh(direct, first.refresh_token)).status, 400);
  assert.equal((await f.state(a.id)).active, 0); assert.equal((await f.state(b.id)).active, 1);
});

test('owner-key registrations remain independent of OAuth revocation', async t => {
  const f = await fixture(t), tokens = await f.authorize(direct), params = f.params('owner');
  const owner = await f.rpc(direct, f.bindings.NOVA_MCP_TOKEN, 'events/subscribe', params);
  await f.rpc(direct, tokens.access_token, 'events/subscribe', params);
  await f.revoke(direct, tokens.refresh_token);
  assert.equal((await f.state(owner.id)).active, 1);
  await f.rpc(direct, f.bindings.NOVA_MCP_TOKEN, 'events/unsubscribe', params);
  assert.equal((await f.state(owner.id)).active, 0);
});

test('unowned registrations are ignored without copying pending notifications', async t => {
  const f = await fixture(t), tokens = await f.authorize(direct), params = f.params('existing');
  const key = f.bindings.NOVA_MCP_TOKEN;
  const before = await f.rpc(direct, key, 'events/subscribe', params);
  await f.bridge.sql('DELETE FROM subscription_auth WHERE subscription_id=?', before.id).run(); // pre-upgrade record
  await f.bridge.save('message:901', 'message', '200', '901', '10', { message: { content: 'old work' } });
  const next = await f.rpc(direct, tokens.access_token, 'events/subscribe', params);
  assert.equal((await f.state(before.id)).active, 1); assert.equal((await f.state(next.id)).active, 1);
  assert.equal((await f.bridge.sql('SELECT COUNT(*) n FROM outbox WHERE id=? AND subscription_id=?', 'message:901', next.id).first()).n, 0);
  assert.equal((await f.bridge.events()).delivered, 0);
  assert.equal((await f.bridge.get('message:901')).status, 'pending');
});


test('revocation during callback verification cannot recreate an active subscription', async t => {
  const f = await fixture(t), tokens = await f.authorize(direct), params = f.params('race');
  const priorFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    if (url === params.delivery.url) await f.revoke(direct, tokens.refresh_token);
    return priorFetch(url, options);
  };
  const response = await f.raw(direct, tokens.access_token, 'events/subscribe', params);
  assert.ok((await response.json()).error);
  assert.equal((await f.bridge.sql('SELECT COUNT(*) n FROM subscriptions WHERE active=1').first()).n, 0);
});

test('ownership is derived from the authenticated token, not caller-supplied grant fields', async t => {
  const f = await fixture(t), a = await f.authorize(direct), b = await f.authorize(direct);
  const grantB = await f.bridge.sql('SELECT id FROM oauth_grants WHERE access_hash=?', await digest(b.access_token)).first();
  const result = await f.rpc(direct, a.access_token, 'events/subscribe', { ...f.params('spoof'), oauth_grant_id: grantB.id });
  await f.revoke(direct, a.refresh_token);
  assert.equal((await f.state(result.id)).active, 0);
});

test('subscriptions with a foreign resource or expired grant cannot deliver', async t => {
  const f = await fixture(t);
  for (const [index, invalid] of ['resource','expiry'].entries()) {
    const token = await f.authorize(direct);
    await f.rpc(direct, token.access_token, 'events/subscribe', f.params(invalid));
    if (invalid === 'resource') await f.bridge.sql('UPDATE oauth_grants SET resource=? WHERE access_hash=?', 'https://retired.example/mcp', await digest(token.access_token)).run();
    else await f.bridge.sql('UPDATE oauth_grants SET refresh_expires=0 WHERE access_hash=?', await digest(token.access_token)).run();
    await f.bridge.save('message:' + (910+index), 'message', '200', String(910+index), '10', { message: { content: 'ignore invalid subscription' } });
  }
  assert.equal((await f.bridge.events()).delivered, 0);
  assert.equal((await new (await import('../src/events.js')).Events(f.bridge.env).status()).active_subscriptions, 0);
});


test('registered Events profile routes its public discovery documents, authenticates and delivers only its own subscription', async t => {
  const f=await fixture(t), b=f.bindings, db=new D1(), id='haru', base=direct+'/research';
  t.after(()=>db.db.close());
  b.AGENTS[id]={...b.AGENTS.nova,DISCORD_APPLICATION_ID:'40',PATH:'/research',TRANSPORT:'events'};
  Object.assign(b,{HARU_DB:db,HARU_MCP_TOKEN:'fixture-haru-owner-'.repeat(3),
    HARU_DISCORD_BOT_TOKEN:'fixture-haru-bot',HARU_POLL_TOKEN:'fixture-haru-poll'});
  const authDoc=await f.send(new Request(direct+'/.well-known/oauth-authorization-server/research'));
  assert.equal((await authDoc.json()).issuer,base);
  const resourceDoc=await f.send(new Request(direct+'/.well-known/oauth-protected-resource/research/mcp'));
  assert.equal((await resourceDoc.json()).resource,base+'/mcp');
  const a=await f.authorize(direct), bTokens=await f.authorize(base,b.HARU_MCP_TOKEN);
  assert.equal((await f.raw(direct,bTokens.access_token,'ping')).status,401);
  assert.equal((await f.raw(base,a.access_token,'ping')).status,401);
  const subscribed=await f.rpc(base,bTokens.access_token,'events/subscribe',f.params('research'));
  const agent=f.make(id);
  await agent.save('message:712','message','200','712','10',{message:{}});
  assert.equal((await agent.events()).delivered,1);
  assert.equal(await f.state(subscribed.id),null);
  await f.revoke(direct,a.refresh_token);
  assert.equal((await agent.sql('SELECT active FROM subscriptions WHERE id=?',subscribed.id).first()).active,1);
});

test('rotating the Events owner key revokes grants and both kinds of subscriptions without replay',async t=>{
  const f=await fixture(t), key=f.bindings.NOVA_MCP_TOKEN, tokens=await f.authorize(direct);
  const params=f.params('rotation');
  const ownerSub=await f.rpc(direct,key,'events/subscribe',params);
  const grantSub=await f.rpc(direct,tokens.access_token,'events/subscribe',params);
  await f.bridge.save('message:992','message','200','992','10',{message:{content:'old work'}});
  const replacement=f.bindings.NOVA_MCP_TOKEN=crypto.randomUUID();
  assert.equal((await f.raw(direct,tokens.access_token,'ping')).status,401);
  assert.equal((await f.raw(direct,key,'ping')).status,401);
  assert.equal((await f.refresh(direct,tokens.refresh_token)).status,400);
  for (const {id} of [ownerSub,grantSub]) {
    const row=await f.state(id);
    assert.equal(row.active,0);
    assert.equal(row.secret,'');
  }
  const current=await f.rpc(direct,replacement,'events/subscribe',params);
  assert.notEqual(current.id,ownerSub.id);
  const b=f.make('nova');
  assert.equal((await b.events()).delivered,0);
  assert.equal((await b.tool('inbox'))[0].id,'message:992');
  await b.save('message:993','message','200','993','10',{message:{content:'new work'}});
  assert.equal((await b.events()).delivered,1);
  const fresh=await f.authorize(direct);
  assert.equal((await f.raw(direct,fresh.access_token,'ping')).status,200);
});

test('a pending owner subscription challenge cannot reissue a capability during key rotation',async t=>{
  const f=await fixture(t), key=f.bindings.NOVA_MCP_TOKEN, params=f.params('rotating-callback');
  const fetcher=globalThis.fetch;
  globalThis.fetch=async(url,options)=>{
    if (url===params.delivery.url) {
      f.bindings.NOVA_MCP_TOKEN=crypto.randomUUID();
      await f.rpc(direct,f.bindings.NOVA_MCP_TOKEN,'ping');
    }
    return fetcher(url,options);
  };
  const response=await f.raw(direct,key,'events/subscribe',params);
  assert.match((await response.json()).error.message,/revoked/);
  assert.equal((await f.bridge.sql('SELECT count(*) n FROM subscriptions WHERE active=1').first()).n,0);
});

test('disabling one client stops only its pending notifications, credentials and subscriptions',async t=>{
  const f=await fixture(t), profiles=f.bindings.AGENTS.nova.OAUTH_CLIENTS;
  profiles.push({client_id:'portal',client_name:'Portal',redirect_uris:['https://portal.example/cb']});
  const a=await f.authorize(direct);
  const b=await f.authorize(direct,undefined,'portal','https://portal.example/cb');
  const subA=await f.rpc(direct,a.access_token,'events/subscribe',f.params('a'));
  const subB=await f.rpc(direct,b.access_token,'events/subscribe',f.params('b'));
  const saved=f.make('nova');
  await saved.save('message:900','message','200','900','10',{message:{content:'queued work'}});
  const pending=()=>saved.sql("SELECT failed_reason,delivered_at FROM outbox WHERE id='message:900' AND subscription_id=?",subA.id).first();
  assert.equal((await pending()).failed_reason,null);
  profiles[0].enabled=false;
  assert.equal((await f.make('nova').events()).delivered,1);
  assert.equal((await pending()).failed_reason,'client_revoked');
  assert.equal((await f.state(subA.id)).secret,'');
  assert.equal((await f.state(subA.id)).active,0);
  assert.equal((await f.state(subB.id)).active,1);
  assert.equal(f.calls.filter(c=>c.host==='chatgpt.com' && c.path==='/a').length,1);
  assert.equal(f.calls.filter(c=>c.host==='chatgpt.com' && c.path==='/b').length,2);
  profiles[0].enabled=true;
  assert.equal((await f.raw(direct,a.access_token,'ping')).status,401);
  assert.equal((await f.refresh(direct,a.refresh_token)).status,400);
  await f.rpc(direct,b.access_token,'ping');
  await f.rpc(direct,(await f.authorize(direct)).access_token,'ping');
  assert.equal((await f.state(subA.id)).active,0);
});

test('a registered OAuth client on Hook discovers, claims and replies without Events or owner-key access',async t=>{
  const f=await fixture(t),base=direct+'/atlas',owner='fixture-atlas-owner-'.repeat(3);
  f.bindings.ATLAS_API_KEY=owner;
  Object.assign(f.bindings.AGENTS.atlas,{MCP_AUTH:'oauth',OAUTH_CLIENTS:[
    {client_id:'local-mcp',client_name:'Local MCP',type:'native',redirect_uris:['http://127.0.0.1/callback']}
  ]});
  const metadata=async path=>(await f.send(new Request(direct+'/.well-known/'+path))).json();
  assert.equal((await metadata('oauth-authorization-server/atlas')).issuer,base);
  assert.equal((await metadata('oauth-protected-resource/atlas/mcp')).resource,base+'/mcp');
  const unauthorized=await f.raw(base,owner,'ping');
  assert.equal(unauthorized.status,401);
  assert.match(unauthorized.headers.get('www-authenticate'),/protected-resource\/atlas\/mcp/);
  assert.equal((await f.send(new Request(base+'/api/inbox',{headers:{authorization:'Bearer '+owner}}))).status,404);
  const {access_token}=await f.authorize(base,owner,'local-mcp','http://127.0.0.1:38888/callback');
  assert.equal((await f.raw(direct,access_token,'ping')).status,401);
  const rpc=(...args)=>f.rpc(base,access_token,...args);
  assert.deepEqual((await rpc('initialize')).capabilities,{tools:{}});
  const {tools}=await rpc('tools/list');
  assert.ok(tools.some(t=>t.name==='inbox'));
  for (const tool of tools) assert.deepEqual(tool.securitySchemes,[{type:'oauth2',scopes:['bridge']}]);
  const call=async(name,args)=>{
    const result=await rpc('tools/call',{name,arguments:args});
    assert.ok(!result.isError,result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const message=f.post('<@30> 依頼: check the patch',{id:'10'},{channel_id:'200',mentions:[{id:'30'}]});
  await f.make('atlas').poll();
  const inbox=await call('inbox',{ready_only:true}),id='message:'+message.id;
  assert.deepEqual(inbox.map(item=>item.id),[id]);
  const task=await call('read_request',{id,claim:true,detail:'compact'});
  assert.equal(task.claimed,true);
  assert.equal(task.message.content,'check the patch');
  const reply={id,claim_token:task.claim_token,delivery_id:'oauth-test',text:'Checked the patch',complete:true};
  await call('send_message',reply);
  await call('send_message',reply);
  await f.drain();
  assert.equal(f.posts.filter(m=>m.author.id==='30' && m.content==='Checked the patch').length,1);
  assert.equal(f.calls.some(c=>c.host==='chatgpt.com'),false);
});
