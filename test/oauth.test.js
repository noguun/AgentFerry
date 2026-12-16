import { test } from 'node:test';
import assert from 'node:assert/strict';
import { checkInbox } from '../scripts/oauth-inbox.mjs';
import { D1 } from './helpers/d1.js';
import { OAuth, digest } from '../src/oauth.js';
import worker from '../src/worker.js';
import { principal } from '../src/events.js';
const fixtureClient='https://client.example/metadata.json';
const fixtureRedirect='https://client.example/connect';
const origin = 'https://bridge.example';
const resource = origin + '/mcp';
const verifier = 'v'.repeat(64);
const ctx = { waitUntil() {} };
function setup() {
  const env = { DB: new D1(), MCP_AUTH:'oauth', OAUTH_CLIENTS:[{metadata_url:fixtureClient}], OAUTH_ISSUER: origin, MCP_TOKEN: 'a'.repeat(64), POLL_TOKEN: 'b'.repeat(64), DISCORD_USER_ID: 'owner', DISCORD_CHANNEL_ID: 'channel' };
  let fetches = 0;
  const oauth = new OAuth(env, async url => {
    assert.equal(url, fixtureClient); fetches++;
    return Response.json({ client_name:'Example App', client_id: fixtureClient, redirect_uris: [fixtureRedirect], token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'] });
  });
  return { env, oauth, fetches: () => fetches };
}
const post = (path, fields, extra = {}) => new Request(origin + path, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', ...extra }, body: new URLSearchParams(fields) });
async function form(oauth, changes = {}) {
  const query = new URLSearchParams({ response_type: 'code', client_id: fixtureClient, redirect_uri: fixtureRedirect, resource, scope: 'bridge', code_challenge_method: 'S256', code_challenge: await digest(verifier), state: 'opaque-chatgpt-state', ...changes });
  const response = await oauth.route(new Request(origin + '/oauth/authorize?' + query));
  if (response.status !== 200) return { response };
  const html = await response.text();
  return { response, html, transaction: /name="transaction" value="([^"]+)"/.exec(html)[1], cookie: response.headers.get('set-cookie').split(';')[0] };
}
async function consent(oauth, env, f, overrides = {}, extra = {}) {
  return oauth.route(post('/oauth/authorize', { transaction: f.transaction, owner_key: env.MCP_TOKEN, decision: 'allow', ...overrides }, { origin, cookie: f.cookie, ...extra }));
}
async function code(oauth, env) {
  const f = await form(oauth), response = await consent(oauth, env, f);
  assert.equal(response.status, 303);
  const url = new URL(response.headers.get('location'));
  assert.equal(url.origin + url.pathname, fixtureRedirect);
  assert.equal(url.searchParams.get('state'), 'opaque-chatgpt-state');
  assert.equal(url.searchParams.get('iss'), origin);
  return { code: url.searchParams.get('code'), form: f };
}
const exchange = (oauth, code, overrides = {}) => oauth.route(post('/oauth/token', { grant_type: 'authorization_code', client_id: fixtureClient, redirect_uri: fixtureRedirect, resource, code, code_verifier: verifier, ...overrides }));
const refresh = (oauth, token, overrides = {}) => oauth.route(post('/oauth/token', { grant_type: 'refresh_token', client_id: fixtureClient, resource, refresh_token: token, ...overrides }));
const ping = (env, token, path = '/mcp') => worker.fetch(new Request(origin + path, { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }) }), env, ctx);

test('OAuth discovery and unauthenticated MCP challenge advertise exact resource, CIMD and PKCE', async () => {
  const { env, oauth } = setup();
  const response = await ping(env, 'invalid'); assert.equal(response.status, 401);
  assert.match(response.headers.get('www-authenticate'), /oauth-protected-resource/);
  const metadata = await (await oauth.route(new Request(origin + '/.well-known/oauth-authorization-server'))).json();
  assert.equal(metadata.issuer, origin); assert.equal(metadata.client_id_metadata_document_supported, true);
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']); assert.deepEqual(metadata.token_endpoint_auth_methods_supported, ['none']);
  const protectedResource = await (await oauth.route(new Request(origin + '/.well-known/oauth-protected-resource/mcp'))).json();
  assert.equal(protectedResource.resource, resource);
  assert.equal((await oauth.route(new Request('https://other.example/.well-known/oauth-authorization-server'))).status, 400);
  assert.equal((await ping(env, env.MCP_TOKEN)).status, 401);
});

test('OAuth consent and PKCE produce scoped tokens, persist hashes, and cannot authorize admin endpoints', async () => {
  const { env, oauth } = setup(); const c = await code(oauth, env);
  assert.match(c.form.response.headers.get('set-cookie'), /Secure; HttpOnly; SameSite=Lax/);
  assert.match(c.form.response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(c.form.response.headers.get('referrer-policy'), 'same-origin');
  assert.ok(c.form.response.headers.get('content-security-policy').includes("form-action 'self' " + new URL(fixtureRedirect).origin + ';'));
  assert.ok(!c.form.html.includes(env.MCP_TOKEN));
  const response = await exchange(oauth, c.code); assert.equal(response.status, 200);
  const tokens = await response.json(); assert.equal(tokens.scope, 'bridge'); assert.equal(tokens.expires_in, 3600);
  assert.equal((await ping(env, tokens.access_token)).status, 200);
  assert.equal((await ping(env, tokens.refresh_token)).status, 401);
  assert.equal((await ping(env, tokens.access_token, '/internal/setup')).status, 401);
  const get = await worker.fetch(new Request(resource, { headers: { authorization: 'Bearer ' + tokens.access_token } }), env, ctx);
  assert.equal(get.status, 405);
  const rows = JSON.stringify(env.DB.db.prepare('SELECT * FROM oauth_grants').all());
  for (const secret of [tokens.access_token, tokens.refresh_token, env.MCP_TOKEN, c.code]) assert.ok(!rows.includes(secret));
});

test('OAuth rejects non-PKCE, wrong-resource, forged-client and foreign-redirect authorization', async () => {
  const { oauth, fetches } = setup();
  for (const change of [{ code_challenge_method: 'plain' }, { code_challenge: 'invalid' }, { resource: 'https://elsewhere/mcp' }, { scope: 'admin' }, { client_id: 'https://attacker/client.json' }, { redirect_uri: 'https://chatgpt.com.attacker/callback' }, { state: '' }]) {
    assert.equal((await form(oauth, change)).response.status, 400);
  }
  assert.equal(fetches(), 1); // Only the approved client with an invalid redirect required a lookup.
});

test('OAuth consent rejects wrong origin, missing cookie, wrong owner key and transaction tampering', async () => {
  const { oauth, env } = setup(); const f = await form(oauth);
  assert.equal((await consent(oauth, env, f, {}, { origin: 'https://attacker' })).status, 403);
  assert.equal((await consent(oauth, env, f, {}, { origin: 'null' })).status, 403);
  assert.equal((await consent(oauth, env, f, {}, { cookie: '' })).status, 403);
  assert.equal((await consent(oauth, env, f, { owner_key: 'wrong' })).status, 403);
  const pieces = f.transaction.split('.'); pieces[1] = (pieces[1][0] === 'a' ? 'b' : 'a') + pieces[1].slice(1);
  assert.equal((await consent(oauth, env, f, { transaction: pieces.join('.') })).status, 403);
  assert.equal(env.DB.db.prepare('SELECT count(*) n FROM oauth_codes').get().n, 0);
});

test('OAuth binds authorization codes to verifier, client, redirect and resource without consuming valid codes on mismatch', async () => {
  const { oauth, env } = setup(); const c = await code(oauth, env);
  for (const override of [{ code_verifier: 'x'.repeat(64) }, { client_id: 'another' }, { redirect_uri: 'https://attacker' }, { resource: 'https://elsewhere/mcp' }]) {
    assert.notEqual((await exchange(oauth, c.code, override)).status, 200);
  }
  assert.equal((await exchange(oauth, c.code)).status, 200);
  assert.equal((await exchange(oauth, c.code)).status, 400);
  assert.equal((await consent(oauth, env, c.form)).status, 403);
  assert.equal(env.DB.db.prepare('SELECT count(*) n FROM oauth_grants').get().n, 1);
});

test('OAuth refresh rotates tokens and refresh-token replay revokes the grant', async () => {
  const { oauth, env } = setup(); const c = await code(oauth, env);
  const first = await (await exchange(oauth, c.code)).json();
  assert.equal((await refresh(oauth, first.refresh_token, { client_id: 'wrong' })).status, 401);
  const response = await refresh(oauth, first.refresh_token); assert.equal(response.status, 200);
  const next = await response.json(); assert.notEqual(next.refresh_token, first.refresh_token);
  assert.equal((await ping(env, first.access_token)).status, 401);
  assert.equal((await ping(env, next.access_token)).status, 200);
  assert.equal((await refresh(oauth, first.refresh_token)).status, 400);
  assert.equal((await ping(env, next.access_token)).status, 401);
  assert.equal((await refresh(oauth, next.refresh_token)).status, 400);
});

test('OAuth denies expired codes and access tokens, and owner-key rotation revokes old grants', async () => {
  const { oauth, env } = setup(); const expired = await code(oauth, env);
  env.DB.db.prepare('UPDATE oauth_codes SET expires_at=0').run();
  assert.equal((await exchange(oauth, expired.code)).status, 400);
  const c = await code(oauth, env), tokens = await (await exchange(oauth, c.code)).json();
  env.DB.db.prepare('UPDATE oauth_grants SET access_expires=0').run();
  assert.equal((await ping(env, tokens.access_token)).status, 401);
  const next = await (await refresh(oauth, tokens.refresh_token)).json();
  assert.equal((await ping(env, next.access_token)).status, 200);
  const unused=await code(oauth,env);
  env.MCP_TOKEN = 'new-key'.repeat(10);
  assert.equal((await ping(env, next.access_token)).status, 401);
  assert.equal((await refresh(oauth, next.refresh_token)).status, 400);
  assert.equal((await exchange(oauth,unused.code)).status,400);
  assert.equal((await exchange(oauth,(await code(oauth,env)).code)).status,200);
});

test('OAuth denial returns state and issuer but no authorization code', async () => {
  const { oauth, env } = setup(); const f = await form(oauth);
  const response = await consent(oauth, env, f, { decision: 'deny', owner_key: '' });
  const redirect = new URL(response.headers.get('location'));
  assert.equal(response.status, 303); assert.equal(redirect.searchParams.get('error'), 'access_denied');
  assert.equal(redirect.searchParams.get('iss'), origin); assert.equal(redirect.searchParams.get('state'), 'opaque-chatgpt-state');
  assert.equal(redirect.searchParams.has('code'), false);
  assert.equal(env.DB.db.prepare('SELECT count(*) n FROM oauth_codes').get().n, 0);
});

test('OAuth revocation invalidates access and refresh tokens, and invalid tokens reveal nothing', async () => {
  const { oauth, env } = setup(); const c = await code(oauth, env), tokens = await (await exchange(oauth, c.code)).json();
  assert.equal((await oauth.route(post('/oauth/revoke', { client_id: fixtureClient, token: 'unknown' }))).status, 200);
  assert.equal((await ping(env, tokens.access_token)).status, 200);
  await oauth.sql("INSERT INTO subscriptions (id, principal_id, name, channel_id, user_id, url, secret, expires_at, verified_until) VALUES ('sub', ?, 'discord.request.created', 'channel', 'owner', 'https://chatgpt.com/callback', 'mock-signing-key', ?, ?)", await principal(env), Date.now() + 60000, Date.now() + 60000).run();
  await oauth.sql("INSERT INTO subscription_auth SELECT 'sub',id FROM oauth_grants WHERE access_hash=?", await digest(tokens.access_token)).run();
  assert.equal((await oauth.route(post('/oauth/revoke', { client_id: fixtureClient, token: tokens.refresh_token }))).status, 200);
  const subscription = await oauth.sql("SELECT active, secret FROM subscriptions WHERE id='sub'").first();
  assert.equal(subscription.active, 0); assert.equal(subscription.secret, '');
  assert.equal((await ping(env, tokens.access_token)).status, 401);
  assert.equal((await refresh(oauth, tokens.refresh_token)).status, 400);
});

test('OAuth rejects duplicate parameters and oversized forms, limits guessing, and cleans expired storage', async () => {
  const { oauth, env } = setup(); const f = await form(oauth);
  const duplicate = new Request(origin + '/oauth/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'client_id=x&client_id=y' });
  assert.equal((await oauth.route(duplicate)).status, 400);
  assert.equal((await oauth.route(post('/oauth/token', { padding: 'x'.repeat(9000) }))).status, 413);
  for (let i = 0; i < 20; i++) assert.equal((await consent(oauth, env, f, { owner_key: 'wrong' })).status, 403);
  assert.equal((await consent(oauth, env, f)).status, 429);
  env.DB.db.prepare('UPDATE oauth_limits SET expires_at=0').run();
  await oauth.cleanup(); assert.equal(env.DB.db.prepare('SELECT count(*) n FROM oauth_limits').get().n, 0);
});


test('OAuth uses Workers-supported manual redirects and rejects a redirected CIMD document', async () => {
  const { env } = setup();
  const oauth = new OAuth(env, async (_url, options) => {
    assert.equal(options.redirect, 'manual');
    return new Response(null, { status: 302, headers: { location: 'https://untrusted.example/client.json' } });
  });
  assert.equal((await form(oauth)).response.status, 503);
});

test('second Events connection has its own discovery, consent cookie, resource and revocation', async t => {
  const root=setup(), third=setup(), issuer=origin+'/haru', thirdResource=issuer+'/mcp';
  t.after(()=>{root.env.DB.db.close();third.env.DB.db.close();});
  Object.assign(third.env,{BRIDGE_AGENT:'haru',OAUTH_ISSUER:issuer,MCP_TOKEN:crypto.randomUUID()});
  const document=await (await third.oauth.route(new Request(origin+'/.well-known/oauth-authorization-server/haru'))).json();
  assert.equal(document.issuer,issuer);assert.equal(document.authorization_endpoint,issuer+'/oauth/authorize');
  assert.equal(document.token_endpoint,issuer+'/oauth/token');assert.equal(document.revocation_endpoint,issuer+'/oauth/revoke');
  assert.deepEqual((await (await third.oauth.route(new Request(origin+'/.well-known/oauth-protected-resource/haru/mcp'))).json()).authorization_servers,[issuer]);
  assert.match(third.oauth.challenge().headers.get('www-authenticate'),/oauth-protected-resource\/haru\/mcp/);
  const rootForm=await form(root.oauth), agentForm=await form(third.oauth,{resource:thirdResource});
  assert.match(agentForm.html,/action="\/haru\/oauth\/authorize"/);
  assert.match(agentForm.cookie,/^__Host-bridge-oauth-haru=/);
  assert.equal((await consent(third.oauth,third.env,agentForm,{},{cookie:rootForm.cookie})).status,403);
  const mix=rootForm.cookie+'; '+agentForm.cookie;
  const response=await consent(third.oauth,third.env,agentForm,{},{cookie:mix});
  assert.equal(response.status,303);
  const returned=new URL(response.headers.get('location'));assert.equal(returned.searchParams.get('iss'),issuer);
  const redeemed=await exchange(third.oauth,returned.searchParams.get('code'),{resource:thirdResource});
  assert.equal(redeemed.status,200);
  const tokens=await redeemed.json();
  const access=token=>new Request(origin+'/mcp',{headers:{authorization:'Bearer '+token}});
  assert.ok(await third.oauth.authenticatedGrant(access(tokens.access_token)));
  assert.equal(await root.oauth.authenticatedGrant(access(tokens.access_token)),null);
  const renewed=await refresh(third.oauth,tokens.refresh_token,{resource:thirdResource});
  assert.equal(renewed.status,200);
  const current=await renewed.json(), revoke={client_id:fixtureClient,token:current.access_token};
  await root.oauth.route(post('/oauth/revoke',revoke));
  assert.ok(await third.oauth.authenticatedGrant(access(current.access_token)));
  await third.oauth.route(post('/oauth/revoke',revoke));
  assert.equal(await third.oauth.authenticatedGrant(access(current.access_token)),null);
  assert.equal((await consent(root.oauth,root.env,rootForm,{},{cookie:mix})).status,303);
});

test('one D1 lookup per invocation, stable on rotation and closed on a scope change',async t=>{
  const {env}=setup();
  const db=t.mock.method(env.DB,'prepare');
  const one=await principal(env), count=db.mock.callCount();
  assert.equal(await principal(env),one);
  assert.equal(db.mock.callCount(),count);
  env.DISCORD_CHANNEL_ID='101';
  await assert.rejects(principal(env),/another bot, owner or scope/);
  env.DISCORD_CHANNEL_ID='channel';env.MCP_TOKEN='new';
  assert.equal(await principal(env),one);
});

const local={client_id:'local-mcp',client_name:'<Local & MCP>',type:'native',redirect_uris:['http://127.0.0.1/callback?session=1','http://[::1]/cb']};
const nativeRequest={client_id:local.client_id,redirect_uri:'http://127.0.0.1:41233/callback?session=1'};

test('a native client varies only the loopback port and exchanges the exact authorized URI',async()=>{
  const {oauth,env,fetches}=setup();
  env.OAUTH_CLIENTS=[local];
  const metadata=await (await oauth.route(new Request(origin+'/.well-known/oauth-authorization-server'))).json();
  assert.equal(metadata.client_id_metadata_document_supported,false);
  assert.equal(metadata.registration_endpoint,undefined);
  assert.equal(metadata.authorization_response_iss_parameter_supported,true);
  for (const redirect_uri of ['http://localhost:41233/callback?session=1','http://127.0.0.2/callback?session=1',
    'http://127.0.0.1:41233/callback?session=2','https://127.0.0.1:41233/callback?session=1',
    'http://127.0.0.1:41233/sub/../callback?session=1','http://[::1]:41233/callback?session=1',
    'http://127.0.0.1/callback?session=1#','http://127.0.0.1:0/callback?session=1']) {
    const {response}=await form(oauth,{...nativeRequest,redirect_uri});
    assert.equal(response.status,400,redirect_uri);
    assert.equal(response.headers.has('location'),false);
  }
  assert.equal((await form(oauth,{...nativeRequest,redirect_uri:'http://[::1]:34111/cb'})).response.status,200);
  const f=await form(oauth,nativeRequest);
  assert.match(f.html,/&lt;Local &amp; MCP&gt;/);
  assert.ok(f.html.includes('local-mcp') && f.html.includes('127.0.0.1:41233'));
  const response=await consent(oauth,env,f);
  assert.equal(response.status,303);
  const url=new URL(response.headers.get('location'));
  assert.equal(url.searchParams.get('session'),'1');
  const value=url.searchParams.get('code');
  assert.equal((await exchange(oauth,value,{...nativeRequest,redirect_uri:local.redirect_uris[0]})).status,400);
  assert.equal((await exchange(oauth,value,{...nativeRequest,client_secret:''})).status,401);
  assert.equal((await exchange(oauth,value,nativeRequest)).status,200);
  assert.equal(fetches(),0);
});

test('two registered clients cannot exchange, refresh or revoke each other’s credentials',async()=>{
  const {oauth,env}=setup();
  env.OAUTH_CLIENTS.push(local);
  const {code:value}=await code(oauth,env);
  assert.equal((await exchange(oauth,value,nativeRequest)).status,400);
  const first=await (await exchange(oauth,value)).json();
  const wrong={client_id:local.client_id};
  assert.equal((await refresh(oauth,first.refresh_token,wrong)).status,400);
  const second=await (await refresh(oauth,first.refresh_token)).json();
  assert.equal((await refresh(oauth,first.refresh_token,wrong)).status,400);
  await oauth.route(post('/oauth/revoke',{...wrong,token:second.access_token}));
  assert.equal((await ping(env,second.access_token)).status,200);
  const f=await form(oauth,nativeRequest);
  const response=await consent(oauth,env,f);
  const tokens=await (await exchange(oauth,new URL(response.headers.get('location')).searchParams.get('code'),nativeRequest)).json();
  assert.equal((await ping(env,tokens.access_token)).status,200);
  await oauth.route(post('/oauth/revoke',{...wrong,token:tokens.access_token}));
  assert.equal((await ping(env,tokens.access_token)).status,401);
  assert.equal((await ping(env,second.access_token)).status,200);
});

test('removing and restoring a registration invalidates consent, unused codes and grants permanently',async()=>{
  const {oauth,env,fetches}=setup();
  const first=await (await exchange(oauth,(await code(oauth,env)).code)).json();
  const unused=await code(oauth,env), pending=await form(oauth);
  const previous=env.OAUTH_CLIENTS, count=fetches();
  env.OAUTH_CLIENTS=[];
  assert.equal((await ping(env,first.access_token)).status,401);
  assert.equal((await form(oauth)).response.status,400);
  assert.equal((await consent(oauth,env,pending)).status,400);
  assert.equal(fetches(),count);
  env.OAUTH_CLIENTS=previous;
  assert.equal((await consent(oauth,env,pending)).status,403);
  assert.equal((await exchange(oauth,unused.code)).status,400);
  assert.equal((await ping(env,first.access_token)).status,401);
  assert.equal((await refresh(oauth,first.refresh_token)).status,400);
  assert.equal((await exchange(oauth,(await code(oauth,env)).code)).status,200);
});

test('CIMD draft -03 resolution checks exact approval, redirects, public auth and response limits',async()=>{
  const {env}=setup();
  const base={client_name:'Example',client_id:fixtureClient,redirect_uris:[fixtureRedirect]};
  let reply=()=>Response.json(base), count=0;
  const oauth=new OAuth(env,async (url,options)=>{
    assert.equal(url,fixtureClient);
    assert.equal(options.redirect,'manual');
    assert.deepEqual(Object.keys(options.headers).sort(),['accept','cache-control']);
    assert.ok(options.signal);
    count++;
    return reply();
  });
  for (const client_id of [fixtureClient+'?',fixtureClient+'#',fixtureClient.replace('client','CLIENT'),fixtureClient.replace('.example/','.example:443/')]) {
    assert.equal((await form(oauth,{client_id})).response.status,400);
  }
  assert.equal(count,0);
  const f=await form(oauth);
  assert.equal(f.response.status,200);
  reply=()=>Response.json({...base,redirect_uris:[fixtureRedirect+'/changed']});
  const denied=await consent(oauth,env,f);
  assert.equal(denied.status,400);
  assert.equal(denied.headers.has('location'),false);
  for(const document of [{client_id:fixtureClient+'/'},{client_name:''},{redirect_uris:[]},
      {redirect_uris:[fixtureRedirect,'https://client.example/#fragment']},{grant_types:['client_credentials']},
      {response_types:['token']},{token_endpoint_auth_methods_supported:['private_key_jwt'],token_endpoint_auth_method:'none'},
      {token_endpoint_auth_method:'client_secret_post'}]) {
    reply=()=>Response.json({...base,...document});
    assert.equal((await form(oauth)).response.status,400);
  }
  for(const methods of [{token_endpoint_auth_method:'none'},
      {token_endpoint_auth_methods_supported:['none','private_key_jwt'],token_endpoint_auth_method:'private_key_jwt'}]) {
    reply=()=>Response.json({...base,...methods});
    assert.equal((await form(oauth)).response.status,200);
  }
  for (const redirect_uri of [fixtureRedirect+'/',fixtureRedirect+'?x=1',fixtureRedirect.replace('client','sub.client')]) {
    assert.equal((await form(oauth,{redirect_uri})).response.status,400);
  }
  reply=()=>new Response('not JSON',{headers:{'content-type':'application/json'}});
  assert.equal((await form(oauth)).response.status,400);
  reply=()=>new Response(JSON.stringify(base),{headers:{'content-type':'text/html'}});
  assert.equal((await form(oauth)).response.status,503);
  let cancelled=false;
  reply=()=>new Response(new ReadableStream({
    pull(c){c.enqueue(new Uint8Array(32769));},cancel(){cancelled=true;}
  }),{headers:{'content-length':'1','content-type':'application/json'}});
  assert.equal((await form(oauth)).response.status,400);
  assert.equal(cancelled,true);
});

test('the Node native sample checks issuer and state on a real loopback listener, then revokes its grant',async t=>{
  const {env,oauth}=setup();
  t.after(()=>env.DB.db.close());
  env.OAUTH_CLIENTS=[{...local,redirect_uris:['http://127.0.0.1/callback']}];
  const http=async(url,options)=>{
    assert.equal(options.redirect,'error');
    assert.equal(new URL(url).origin,origin);
    const request=new Request(url,options);
    return url===resource ? worker.fetch(request,env,ctx) : oauth.route(request);
  };
  const open=async url=>{
    const page=await oauth.route(new Request(url));
    const transaction=/name="transaction" value="([^"]+)"/.exec(await page.text())[1];
    const response=await consent(oauth,env,{transaction,cookie:page.headers.get('set-cookie').split(';')[0]});
    assert.equal(response.status,303);
    const target=new URL(response.headers.get('location'));
    assert.equal(target.hostname,'127.0.0.1');
    for(const key of ['iss','state']){
      const bad=new URL(target);
      bad.searchParams.set(key,'invalid');
      assert.equal((await fetch(bad)).status,400);
    }
    assert.equal((await fetch(target)).status,200);
  };
  await assert.rejects(checkInbox('http://bridge.example',open,http),/HTTPS issuer/);
  assert.equal(await checkInbox(origin,open,http),0);
  assert.equal(env.DB.db.prepare('SELECT revoked FROM oauth_grants').get().revoked,1);
});
