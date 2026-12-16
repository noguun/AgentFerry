import { test } from 'node:test';
import assert from 'node:assert/strict';
import shared, { agentEnvironment, agentContext, runSharedTick } from '../src/shared.js';
import { Bridge } from '../src/worker.js';
import { principal } from '../src/events.js';
import { ingestPeer, flushPeerOutbox, runCollaboration } from '../src/collaboration.js';
import { ingestConversation } from '../src/conversation.js';
import { setTopicLead } from '../src/social-routing.js';
import { D1 } from './helpers/d1.js';
import { sharedFixture } from './helpers/shared-fixture.js';

const fixture = () => sharedFixture(new D1(), new D1());

test('every eligible agent independently receives a new ambient topic in public channels and #bridge', async () => {
  const f = await fixture();
  f.bindings.SOCIAL_PUBLIC_GUILD_ID = '100';
  const bots = [f.make('nova'), f.make('atlas')];
  const roots = ['201','200'].map(channel_id => Array.from({length:8}, (_,i) =>
    f.post('新しい話題 ' + i, {id:'10'}, {channel_id})));
  await Promise.all(bots.map(bot => bot.poll()));
  for (const topics of roots) {
    for (const msg of topics) {
      const matches=await Promise.all(bots.map(bot=>bot.sql("SELECT payload FROM requests WHERE id=? AND source='conversation'",'message:'+msg.id).first()));
      assert.ok(matches.every(row=>row && JSON.parse(row.payload).conversation.group_id===msg.id));
      assert.ok(matches.every(row=>JSON.parse(row.payload).conversation.route==='ambient'));
    }
  }
});

test('both agents can continue a public conversation, with recipient-side reads and confirmed peer speech only', async () => {
  const f = await fixture();
  f.bindings.SOCIAL_PUBLIC_GUILD_ID = '100';
  const nova = f.make('nova'), atlas = f.make('atlas');
  const human = f.post('<@20> 桜は咲いた？',{id:'10'},{channel_id:'200',mentions:[{id:'20'}]});
  await Promise.all([nova.poll(), atlas.poll()]);
  const ask = await f.claim(nova, 'message:'+human.id);
  const sent = await nova.tool('collaborate',{action:'talk',id:ask.id,claim_token:ask.claim_token,text:'一本だけ咲いてたよ',delivery_id:'public-blossom'});
  await f.drain();
  const peerTurn = await f.claim(atlas,'message:'+sent.message_id);
  assert.equal(peerTurn.read.conversation.group_id,human.id);
  assert.ok(f.calls.some(c => c.agent==='atlas' && c.path==='/channels/200/messages/'+sent.message_id));
  const publication = f.post('<@30> 別件の作業結果',{id:'20',bot:true},{channel_id:'200',mentions:[{id:'30'}],message_reference:{message_id:human.id}});
  await atlas.poll();
  assert.equal(await atlas.sql('SELECT 1 FROM conversation_messages WHERE message_id=?', publication.id).first(),null);
  atlas.forwardPeer = () => {}; // Let only the ordinary poll see the next confirmed reply.
  const again = await atlas.tool('collaborate',{action:'talk',id:peerTurn.id,claim_token:peerTurn.claim_token,text:'こっちはまだつぼみだった',delivery_id:'public-buds'});
  await nova.poll();
  const latest = await f.claim(nova, 'message:'+again.message_id);
  assert.equal(latest.read.conversation.group_id,human.id);
  assert.equal(latest.read.message.message_reference.message_id,sent.message_id);
  assert.equal(f.posts.filter(m=>m.author.bot).length,3);
});

test('guild discovery respects public visibility, task channels, thread parents, off mode and permission revocation', async () => {
  const f = await fixture();
  f.bindings.SOCIAL_PUBLIC_GUILD_ID = '100';
  const bot = f.make('nova');
  const overwrite = (id,allow,deny) => ({id,type:0,allow,deny});
  const general = f.channels[0];
  general.permission_overwrites = [overwrite('100','1024','0')];
  f.roles[0].permissions = '0';
  f.channels.push(
    {id:'204',name:'private',type:0,guild_id:'100',permission_overwrites:[overwrite('42','1024','0')]},
    {id:'205',name:'topic',type:11,guild_id:'100',parent_id:'200'},
    {id:'206',name:'secret',type:12,guild_id:'100',parent_id:'200'},
    {id:'207',name:'hidden topic',type:11,guild_id:'100',parent_id:'204'},
    {id:'208',name:'renamed task thread',type:11,guild_id:'100',parent_id:'202'}
  );
  f.channels[2].name = 'renamed-task'; f.channels[2].permission_overwrites = general.permission_overwrites;
  const list = async () => (await bot.sql('SELECT channel_id FROM public_conversation_channels ORDER BY channel_id').all()).results.map(r=>r.channel_id);
  const msg = f.post('<@20> 散歩に行く？',{id:'10'},{channel_id:'205',mentions:[{id:'20'}]});
  const off = f.post('<@20> 読まないで',{id:'10'},{channel_id:'200',mentions:[{id:'20'}]});
  await bot.tool('set_chat_mode',{channel_id:'200',mode:'off'});
  await bot.tool('set_chat_mode',{channel_id:'205',mode:'all'});
  await bot.poll();
  assert.deepEqual(await list(),['200','205']);
  assert.equal(await bot.sql('SELECT 1 FROM requests WHERE id=?','message:'+off.id).first(),null);
  const turn = await f.claim(bot,'message:'+msg.id);
  general.permission_overwrites = [overwrite('100','0','1024')];
  await assert.rejects(bot.tool('read_request',{id:turn.id}),/disabled/);
  await assert.rejects(bot.tool('collaborate',{action:'talk',id:turn.id,claim_token:turn.claim_token,text:'送らない',delivery_id:'was-public'}),/enable/);
  await bot.poll();
  assert.deepEqual(await list(),[]);
  assert.deepEqual(await bot.tool('inbox'),[]); assert.equal(f.posts.length,2);
});
const request = (agent, path = '/mcp', key = `fixture-${agent}-key`, rpc = { method: 'initialize' }) => new Request(`https://shared.example${agent === 'atlas' ? '/atlas' : ''}${path}`, {
  method: path === '/mcp' ? 'POST' : 'GET', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
  ...(path === '/mcp' ? { body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...rpc }) } : {})
});
const rpc = async (f, agent, method, params) => (await (await shared.fetch(request(agent, '/mcp', undefined, { method, params }), f.bindings, f.ctx)).json()).result;
const tool = async (f, agent, name, args) => JSON.parse((await rpc(f, agent, 'tools/call', { name, arguments: args })).content[0].text);
const inline = (filename, text) => ({ filename, data_base64: btoa(text) });
const direct = (f, path, options = {}) => shared.fetch(new Request('https://shared.example' + path, options), f.bindings, f.ctx);
const directRpc = (f, agent, method, params, key = `fixture-${agent}-key`) => direct(f, (agent === 'atlas' ? '/atlas' : '') + '/mcp', {
  method: 'POST', headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })
});

test('direct agent endpoints share one public Worker and retain distinct authentication', async () => {
  const f = await fixture();
  for (const agent of ['nova', 'atlas']) {
    const initialized = await (await directRpc(f, agent, 'initialize')).json();
    assert.equal(initialized.result.serverInfo.name, agent + '-bridge');
    const listed = await (await directRpc(f, agent, 'tools/list')).json();
    assert.equal(listed.result.tools.length, 13);
    assert.equal(listed.result.tools[0].securitySchemes[0].type, agent === 'nova' ? 'oauth2' : 'http');
    assert.equal((await directRpc(f, agent, 'ping', undefined, `fixture-${agent === 'nova' ? 'atlas' : 'nova'}-key`)).status, 401);
  }
  assert.deepEqual(await (await direct(f, '/atlas/api/inbox-status')).json(), { has_work: false });
  assert.equal((await direct(f, '/atlas/api/inbox')).status, 401);
  assert.equal((await direct(f, '/api/inbox-status')).status, 404);
  assert.equal((await direct(f, '/atlas/.well-known/oauth-authorization-server')).status, 404);
  assert.equal((await direct(f, '/atlas-other/mcp', { headers: { 'x-agent': 'atlas' } })).status, 404);
  assert.equal(f.calls.length, 0, 'Metadata access made an external call');
});

test('OAuth metadata advertises only the shared origin', async () => {
  const f = await fixture();
  const metadata = await (await direct(f, '/.well-known/oauth-authorization-server')).json();
  assert.equal(metadata.issuer, 'https://shared.example');
  assert.equal(metadata.authorization_endpoint, 'https://shared.example/oauth/authorize');
  assert.equal(metadata.token_endpoint, 'https://shared.example/oauth/token');
  const resource = await (await direct(f, '/.well-known/oauth-protected-resource')).json();
  assert.equal(resource.resource, 'https://shared.example/mcp');
  assert.deepEqual(resource.authorization_servers, ['https://shared.example']);
  const challenge = await direct(f, '/mcp');
  assert.equal(challenge.status, 401);
  assert.ok(challenge.headers.get('www-authenticate').includes('https://shared.example/.well-known/oauth-protected-resource'));
  assert.equal((await (await shared.fetch(request('nova', '/.well-known/oauth-authorization-server'), f.bindings, f.ctx)).json()).issuer, 'https://shared.example');
});

test('direct Discord interaction routes preserve signed bodies and isolate application keys', async () => {
  const f = await fixture(), pairs = {};
  for (const agent of ['nova', 'atlas']) {
    pairs[agent] = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    f.bindings.AGENTS[agent].DISCORD_PUBLIC_KEY = Buffer.from(await crypto.subtle.exportKey('raw', pairs[agent].publicKey)).toString('hex');
  }
  const body = JSON.stringify({ type: 1 }), timestamp = String(Math.floor(Date.now() / 1000));
  for (const agent of ['nova', 'atlas']) {
    const signature = Buffer.from(await crypto.subtle.sign('Ed25519', pairs[agent].privateKey, new TextEncoder().encode(timestamp + body))).toString('hex');
    const options = { method: 'POST', body, headers: { 'x-signature-ed25519': signature, 'x-signature-timestamp': timestamp } };
    const response = await direct(f, (agent === 'atlas' ? '/atlas' : '') + '/interactions', options);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { type: 1 });
    assert.equal((await direct(f, (agent === 'nova' ? '/atlas' : '') + '/interactions', options)).status, 401);
  }
  await f.drain();
});

test('direct Atlas upload preserves its prefix, real body and same DB with isolated storage', async () => {
  const f = await fixture();
  const result = await (await directRpc(f, 'atlas', 'tools/call', { name: 'create_upload', arguments: { filename: 'direct.txt', size: 4 } })).json();
  const upload = JSON.parse(result.result.content[0].text);
  assert.equal(upload.upload_url, 'https://shared.example/atlas/files/uploads/' + upload.upload_id);
  const headers = { authorization: 'Bearer ' + upload.upload_token };
  const path = new URL(upload.upload_url).pathname;
  assert.notEqual((await direct(f, path.replace('/atlas/', '/') + '/0', { method: 'PUT', headers, body: new Uint8Array([1,2,3,4]) })).status, 200);
  assert.equal((await direct(f, path + '/0', { method: 'PUT', headers, body: new Uint8Array([1,2,3,4]) })).status, 200);
  assert.equal((await direct(f, path + '/complete', { method: 'POST', headers })).status, 200);
  assert.equal((await f.atlas.sql('SELECT state FROM file_uploads WHERE id=?', upload.upload_id).first()).state, 'ready');
  assert.equal((await f.nova.sql('SELECT COUNT(*) AS n FROM file_uploads').first()).n, 0);
  assert.equal(f.calls.length, 0);
});

test('REST inbox and MCP claims share the same state', async () => {
  const f = await fixture(), message = f.post('same pending request', { id: '10' }, { channel_id: '200' });
  await f.atlas.save('message:' + message.id, 'message', '200', message.id, '10', { message, context: [] });
  const headers = { authorization: 'Bearer fixture-atlas-key' };
  assert.deepEqual(await (await direct(f, '/atlas/api/inbox', { headers })).json(), { has_work: true, request_ids: ['message:' + message.id] });
  await f.claim(f.atlas, 'message:' + message.id); await f.drain();
  assert.deepEqual(await (await direct(f, '/atlas/api/inbox-status')).json(), { has_work: false });
  assert.deepEqual(await (await shared.fetch(request('atlas', '/api/inbox'), f.bindings, f.ctx)).json(), { has_work: false, request_ids: [] });
});

test('shared origin routing preserves both authentication schemes, public metadata and compact tools', async () => {
  const f = await fixture();
  for (const agent of ['nova', 'atlas']) {
    const initialized = await rpc(f, agent, 'initialize');
    assert.deepEqual(initialized.serverInfo, { name: agent + '-bridge', version: '1.0.0' });
    const health = await direct(f, agent === 'atlas' ? '/atlas/health' : '/health');
    assert.equal((await health.json()).version, initialized.serverInfo.version);
    const { tools } = await rpc(f, agent, 'tools/list');
    assert.equal(tools.length, 13);
    assert.equal(tools[0].securitySchemes[0].type, agent === 'nova' ? 'oauth2' : 'http');
    assert.equal((await shared.fetch(request(agent, '/mcp', `fixture-${agent === 'nova' ? 'atlas' : 'nova'}-key`), f.bindings, f.ctx)).status, 401);
  }
  const metadata = await shared.fetch(request('nova', '/.well-known/oauth-authorization-server'), f.bindings, f.ctx);
  assert.equal((await metadata.json()).issuer, 'https://shared.example');
  assert.equal((await shared.fetch(request('atlas', '/.well-known/oauth-authorization-server'), f.bindings, f.ctx)).status, 404);
  assert.deepEqual(await (await shared.fetch(request('atlas', '/api/inbox-status', 'wrong'), f.bindings, f.ctx)).json(), { has_work: false });
  const unknown = new Request('https://core.example/mcp?agent=nova', { headers: { host: 'nova.example', 'x-forwarded-host': 'nova.example', authorization: 'Bearer fixture-nova-key' } });
  assert.equal((await shared.fetch(unknown, f.bindings, f.ctx)).status, 404);
});

test('each execution receives only its own DB and credentials; invalid peer availability is isolated', async () => {
  const f = await fixture();
  f.bindings.AGENTS.nova.MCP_TOKEN = crypto.randomUUID();
  f.bindings.AGENTS.atlas.EVENTS_ENABLED = 'true';
  const y = agentEnvironment(f.bindings, 'nova'), m = agentEnvironment(f.bindings, 'atlas');
  assert.equal(y.DB, f.bindings.NOVA_DB); assert.equal(m.DB, f.bindings.ATLAS_DB);
  assert.equal(y.MCP_TOKEN, 'fixture-nova-key'); assert.equal(m.MCP_TOKEN, 'fixture-atlas-key');
  assert.equal(m.EVENTS_ENABLED, 'false'); assert.equal(m.OAUTH_ISSUER, undefined);
  assert.ok(!Object.keys(y).some(key => key.startsWith('ATLAS_')));
  assert.ok(!Object.keys(m).some(key => key.startsWith('NOVA_')));
  delete f.bindings.ATLAS_DB;
  f.bindings.AGENTS.atlas.PUBLIC_BASE_URL = 'invalid';
  assert.equal((await shared.fetch(request('nova'), f.bindings, f.ctx)).status, 200);
  assert.deepEqual(await runSharedTick({}, { ...f.bindings, INTAKE_AGENTS: [] }, f.ctx), []);
});

test('shared config enforces separated identities and the single HTTPS origin', async () => {
  const f = await fixture();
  for (const [a, b] of [['NOVA_DB','ATLAS_DB'],['NOVA_DISCORD_BOT_TOKEN','ATLAS_DISCORD_BOT_TOKEN'],['NOVA_MCP_TOKEN','ATLAS_API_KEY'],['NOVA_POLL_TOKEN','ATLAS_POLL_TOKEN'],['NOVA_MCP_TOKEN','ATLAS_POLL_TOKEN'],['NOVA_POLL_TOKEN','ATLAS_API_KEY']]) {
    assert.throws(() => agentEnvironment({ ...f.bindings, [a]: f.bindings[b] }, 'nova'), /distinct/);
  }
  const bindings = { ...f.bindings, AGENTS: { ...f.bindings.AGENTS, atlas: { ...f.bindings.AGENTS.atlas, DISCORD_APPLICATION_ID: f.bindings.AGENTS.nova.DISCORD_APPLICATION_ID } } };
  assert.throws(() => agentEnvironment(bindings, 'nova'), /distinct/);
  assert.throws(() => agentEnvironment(f.bindings, 'caller-selected-agent'), /Unknown agent/);
  assert.throws(() => agentEnvironment({ ...f.bindings, SHARED_ORIGIN: 'http://insecure.example' }, 'nova'), /HTTPS/);
  assert.throws(() => agentEnvironment({ ...f.bindings, SHARED_ORIGIN: 'https://shared.example/path' }, 'nova'), /origin/);
  // Profiles and request headers cannot override the one configured origin.
  f.bindings.AGENTS.nova.OAUTH_ISSUER = 'https://retired.example';
  f.bindings.AGENTS.atlas.PUBLIC_BASE_URL = 'https://retired.example';
  assert.equal(agentEnvironment(f.bindings, 'nova').OAUTH_ISSUER, 'https://shared.example');
  assert.equal(agentEnvironment(f.bindings, 'atlas').PUBLIC_BASE_URL, 'https://shared.example/atlas');
  for (const host of ['nova.example','atlas.example']) assert.equal((await shared.fetch(new Request('https://' + host + '/mcp', { headers: { 'x-forwarded-host': 'shared.example' } }), f.bindings, f.ctx)).status, 404);
});

test('identical request IDs, claims, principals and file upload capabilities remain agent-scoped', async () => {
  const f = await fixture();
  for (const [agent, bridge] of [['nova', f.nova], ['atlas', f.atlas]]) await bridge.save('message:500', 'message', '200', '500', '10', {
    message: { id: '500', content: agent + ' private context', author: { id: '10' }, attachments: [] }, context: []
  });
  assert.notEqual(await principal(f.nova.env), await principal(f.atlas.env));
  const y = await f.claim(f.nova, 'message:500'); await f.drain();
  assert.equal((await f.atlas.get(y.id)).status, 'pending');
  const m = await f.claim(f.atlas, 'message:500'); await f.drain();
  assert.notEqual(y.claim_token, m.claim_token);
  assert.equal(y.read.message.content, 'nova private context'); assert.equal(m.read.message.content, 'atlas private context');
  const upload = await tool(f, 'atlas', 'create_upload', { filename: 'note.txt', size: 4 });
  assert.ok(upload.upload_url.startsWith('https://shared.example/atlas/files/uploads/'));
  const send = prefix => shared.fetch(new Request(upload.upload_url.replace('/atlas/', prefix) + '/0', {
    method: 'PUT', headers: { authorization: `Bearer ${upload.upload_token}` }, body: new Uint8Array([1,2,3,4])
  }), f.bindings, f.ctx);
  assert.notEqual((await send('/')).status, 200);
  assert.equal((await send('/atlas/')).status, 200);
  assert.equal((await f.nova.sql('SELECT COUNT(*) AS n FROM file_uploads').first()).n, 0);
});


test('a fresh confirmed speech reaches the peer without another Discord GET or poll; retries deduplicate', async () => {
  const f = await fixture(), args = { action: 'talk', text: '直接届く会話', delivery_id: 'shared-chat-first' };
  const sent = await f.nova.tool('collaborate', args); await f.drain();
  const incoming = await f.atlas.tool('inbox');
  assert.deepEqual(incoming.map(r => [r.id, r.source]), [['message:' + sent.message_id, 'conversation']]);
  assert.equal(f.calls.filter(c => c.agent === 'atlas' && c.host === 'discord.com').length, 0);
  assert.equal(f.calls.filter(c => /\/messages\/\d+$/.test(c.path) && c.method === 'GET').length, 0);
  assert.equal((await f.nova.tool('collaborate', args)).already_sent, true); await f.drain();
  await f.atlas.poll();
  assert.equal((await f.atlas.sql("SELECT COUNT(*) AS n FROM requests WHERE source='conversation'").first()).n, 1);
  assert.equal(f.posts.filter(m => m.content === args.text).length, 1);
  const turn = await f.claim(f.atlas, incoming[0].id);
  await assert.rejects(f.atlas.tool('send_message', { id: turn.id, claim_token: turn.claim_token, text: 'not authorized' }), /conversation|conversational/i);
});

test('Atlas direct speech immediately uses the existing Nova event subscription, without duplication', async () => {
  const f = await fixture(), owner = await principal(f.nova.env);
  await f.nova.sql('INSERT INTO subscriptions(id,principal_id,name,channel_id,user_id,url,secret,expires_at,verified_until) VALUES(?,?,?,?,?,?,?,?,?)',
    'existing', owner, 'discord.request.created', 'guild:100', '10', 'https://chatgpt.com/mock', 'whsec_' + btoa('x'.repeat(32)), Date.now()+86400000, Date.now()+86400000).run();
  await f.nova.sql('INSERT INTO subscription_auth VALUES(?,NULL)', 'existing').run();
  const args = { action: 'talk', text: '既存の購読へ通知', delivery_id: 'shared-event-first' };
  const sent = await f.atlas.tool('collaborate', args); await f.drain();
  assert.equal(f.calls.filter(c => c.host === 'chatgpt.com').length, 1);
  assert.equal((await f.nova.sql('SELECT subscription_id FROM outbox WHERE id=?', 'message:' + sent.message_id).first()).subscription_id, 'existing');
  await f.atlas.tool('collaborate', args); await f.drain(); await f.nova.poll(); await f.nova.events();
  assert.equal(f.calls.filter(c => c.host === 'chatgpt.com').length, 1);
  assert.equal((await f.nova.sql('SELECT COUNT(*) AS n FROM subscriptions').first()).n, 1);
});

test('confirmed attachment handoff and result resume the parent directly and deduplicate a later poll', async () => {
  const f = await fixture(), parent = await f.create(); await f.drain();
  const handoff = await f.nova.tool('collaborate', { action: 'delegate', id: parent.id, claim_token: parent.claim_token,
    task: 'Review this file', files: [inline('review.txt', 'original bytes')] });
  await flushPeerOutbox(f.nova, handoff.handoff_id); await f.drain();
  const inbox = await f.atlas.tool('inbox'); assert.equal(inbox.length, 1); assert.equal(inbox[0].source, 'handoff');
  const child = await f.claim(f.atlas, inbox[0].id), attachment = child.read.message.attachments[0];
  assert.equal(new TextDecoder().decode(f.binary.get(attachment.url)), 'original bytes');
  await f.atlas.tool('collaborate', { action: 'return', id: child.id, claim_token: child.claim_token,
    result: 'Reviewed', files: [inline('result.txt', 'result bytes')] });
  await flushPeerOutbox(f.atlas, handoff.handoff_id); await f.drain();
  assert.equal((await f.nova.get(parent.id)).status, 'pending');
  const before = (await f.nova.get(parent.id)).revision;
  const result = f.posts.find(m => m.embeds?.[0]?.fields && JSON.parse(m.embeds[0].fields[0].value).kind === 'result');
  await ingestPeer(f.nova, '201', result);
  assert.equal((await f.nova.get(parent.id)).revision, before);
  const resumed = await f.claim(f.nova, parent.id); await f.drain();
  assert.equal(resumed.read.message.attachments[0].filename, 'result.txt');
  assert.equal(new TextDecoder().decode(f.binary.get(resumed.read.message.attachments[0].url)), 'result bytes');
  assert.equal((await f.nova.sql("SELECT COUNT(*) AS n FROM requests WHERE source='conversation'").first()).n, 0);
  assert.equal(f.calls.filter(c => /\/messages\/\d+$/.test(c.path) && c.method === 'GET').length, 0);
});

test('direct cancellation withdraws peer work and rejects a late return', async () => {
  const f = await fixture(), parent = await f.create(); await f.drain();
  const h = await f.nova.tool('handoff_request', { id: parent.id, claim_token: parent.claim_token, task: 'Review' });
  await flushPeerOutbox(f.nova, h.handoff_id); await f.drain();
  const child = await f.claim(f.atlas, (await f.atlas.tool('inbox'))[0].id);
  await f.nova.sql('UPDATE requests SET cancelled_at=? WHERE id=?', Date.now(), parent.id).run();
  await runCollaboration(f.nova); await f.drain();
  assert.ok((await f.atlas.get(child.id)).cancelled_at);
  await assert.rejects(f.atlas.tool('finish_handoff', { id: child.id, claim_token: child.claim_token, result: 'late' }), /cancelled/);
  assert.equal((await f.atlas.tool('inbox')).length, 0);
});

test('direct delivery failure preserves one confirmed send and normal polling recovers it', async () => {
  const f = await fixture();
  f.nova.ctx = { ...f.nova.ctx, async forwardPeer() { throw new Error('temporary unavailable'); } };
  const sent = await f.nova.tool('collaborate', { action: 'talk', text: '次の巡回で届く', delivery_id: 'shared-fallback' }); await f.drain();
  assert.ok(sent.sent); assert.equal((await f.atlas.tool('inbox')).length, 0);
  assert.equal(f.posts.length, 1);
  await f.atlas.poll(); assert.equal((await f.atlas.tool('inbox'))[0].id, 'message:' + sent.message_id);
});

test('unconfirmed sends never reach the peer, and an exact retry cannot send again', async () => {
  const f = await fixture(), fetcher = f.nova.fetch;
  f.nova.fetch = async (url, options) => {
    if (options?.method === 'POST') throw new Error('network outcome unknown');
    return fetcher(url, options);
  };
  const args = { action: 'talk', text: '結果不明', delivery_id: 'shared-uncertain' };
  await assert.rejects(f.nova.tool('collaborate', args)); await f.drain();
  await assert.rejects(f.nova.tool('collaborate', args), /unresolved/);
  assert.equal((await f.atlas.tool('inbox')).length, 0); assert.equal(f.posts.length, 0);
});

test('the confirmed Discord author, fixed channel and peer configuration gate direct delivery', async () => {
  const f = await fixture(), forward = agentContext(f.bindings, 'nova', f.ctx, f.fetcher).forwardPeer;
  const message = f.post('guarded', { id: '20', bot: true });
  for (const extra of [{ author: { id: '999', bot: true } }, { author: { id: '20', bot: false } }, { webhook_id: '500' }, { channel_id: '200' }]) {
    await forward('201', { ...message, ...extra });
  }
  await forward('200', { ...message, channel_id: '200' });
  assert.equal((await f.atlas.tool('inbox')).length, 0);
  const previous = f.bindings.AGENTS.atlas.DISCORD_USER_ID;
  f.bindings.AGENTS.atlas.DISCORD_USER_ID = '11'; await forward('201', message);
  assert.equal((await f.atlas.tool('inbox')).length, 0);
  f.bindings.AGENTS.atlas.DISCORD_USER_ID = previous;
  await forward('201', message); assert.equal((await f.atlas.tool('inbox')).length, 1);
});

test('human stop and collaboration disable still suppress incoming direct speech', async () => {
  const f = await fixture(), stopped = f.post('止めて');
  await ingestConversation(f.atlas, '201', stopped);
  const speech = f.post('既に送信中だった発言', { id: '20', bot: true });
  await agentContext(f.bindings, 'nova', f.ctx, f.fetcher).forwardPeer('201', speech);
  assert.equal((await f.atlas.tool('inbox')).length, 0);
  await f.atlas.tool('configure_collaboration', { enabled: false, create_channels: false });
  await agentContext(f.bindings, 'nova', f.ctx, f.fetcher).forwardPeer('201', f.post('無効時の発言', { id: '20', bot: true }));
  assert.equal((await f.atlas.tool('inbox')).length, 0);
});

test('cron starts only selected agents and an unavailable peer does not block the healthy poll', async () => {
  const f = await fixture(), previous = globalThis.fetch;
  globalThis.fetch = f.fetcher;
  try {
    assert.deepEqual(await runSharedTick({}, f.bindings, f.ctx), []); assert.equal(f.calls.length, 0);
    f.bindings.INTAKE_AGENTS = ['nova', 'atlas']; delete f.bindings.ATLAS_DB;
    assert.deepEqual(await runSharedTick({}, f.bindings, f.ctx), [{ agent: 'nova', ok: true }, { agent: 'atlas', ok: false }]);
    await f.drain(); assert.ok(f.calls.some(c => c.agent === 'nova')); assert.ok(!f.calls.some(c => c.agent === 'atlas'));
    await assert.rejects(runSharedTick({}, { ...f.bindings, INTAKE_AGENTS: ['nova', 'nova'] }, f.ctx), /Invalid intake/);
  } finally { globalThis.fetch = previous; }
});

test('topic lead mirroring skips out-of-scope and invisible agents while updating eligible peers', async () => {
  const f = await sharedFixture(new D1(),new D1(),{haru:new D1(),aki:new D1()});
  const root = f.post('話題',{id:'10'},{channel_id:'201'});
  Object.assign(f.bindings.AGENTS.haru,{DISCORD_CHANNEL_MODE:'channel',DISCORD_CHANNEL_ID:'200'});
  const forbidden = (url,options) => {
    if (new Headers(options?.headers).get('authorization') === 'Bot fixture-aki-bot') return new Response(null,{status:403});
    return f.fetcher(url,options);
  };
  const bridge = new Bridge(agentEnvironment(f.bindings,'nova'),forbidden,agentContext(f.bindings,'nova',f.ctx,forbidden));
  await setTopicLead(bridge,'201',root.id,'atlas');
  const recorded = id => f.agents[id].sql('SELECT primary_override FROM conversation_state WHERE group_id=?',root.id).first();
  assert.equal((await recorded('atlas')).primary_override,'30');
  assert.equal(await recorded('haru'),null);
  assert.equal(await recorded('aki'),null);
  await assert.rejects(setTopicLead(bridge,'201',root.id,'haru'),/outside this channel/);
});

test('scheduled diagnostics retain the failed stage without logging exception text', async t=>{
  const f=await fixture();
  f.bindings.INTAKE_AGENTS=['atlas'];
  t.mock.method(globalThis,'fetch',f.fetcher);
  const failures=t.mock.method(console,'error',()=>{});
  const successes=t.mock.method(console,'info',()=>{});
  const poll=t.mock.method(Bridge.prototype,'poll',async()=>{throw new Error('D1_ERROR: private request text');});
  assert.deepEqual(await runSharedTick({},f.bindings,f.ctx),[{agent:'atlas',ok:false}]);
  assert.deepEqual(failures.mock.calls.at(-1).arguments,['agent_tick_failed',{agent:'atlas',stage:'poll',category:'database'}]);
  poll.mock.restore();
  f.bindings.BRIDGE_TICK_LOGS='true';
  assert.deepEqual(await runSharedTick({},f.bindings,f.ctx),[{agent:'atlas',ok:true}]);
  await f.drain();
  const [event,info]=successes.mock.calls.at(-1).arguments;
  assert.equal(event,'agent_tick_completed');
  assert.equal(info.agent,'atlas');
  assert.ok(info.completed_at>0);
});
