import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Bridge, toolDefinitions } from '../src/worker.js';
import { D1 } from './helpers/d1.js';
import { readHandoffOrigin } from '../src/handoff-origin.js';
import { Events, principal } from '../src/events.js';
import { ingest, applyControl } from '../src/workflow.js';
import { acceptsRoutedMessage } from '../src/routing.js';
import { ingestPeer, runCollaboration } from '../src/collaboration.js';
import { collaborationOverview } from '../src/collaboration-monitor.js';

function setup(self = 'nova', prepared = true) {
  const env = { BRIDGE_LANGUAGE:'ja', DB: new D1(), DISCORD_CHANNEL_MODE: 'guild', DISCORD_GUILD_ID: '100', DISCORD_USER_ID: '10',
    DISCORD_APPLICATION_ID: self === 'nova' ? '20' : '30', COLLAB_PEER_APPLICATION_ID: self === 'nova' ? '30' : '20',
    BRIDGE_AGENTS:{nova:'20',atlas:'30'},CHANNEL_SETUP_AGENT:'atlas',COLLAB_SELF: self, DISCORD_BOT_TOKEN: 'test-bot', MCP_TOKEN: `test-${self}` };
  const catalog = [{ id: '200', name: '一般', type: 0, guild_id: '100' }, ...(prepared ? [{ id: '900', name: 'bridge', type: 0, guild_id: '100' }] : [])], posts = [], writes = [];
  let next = self === 'nova' ? 1000 : 2000;
  const bridge = new Bridge(env, async (url, options = {}) => {
    const parsed = new URL(url), path = parsed.pathname.replace('/api/v10', ''), method = options.method || 'GET';
    if (method === 'GET') {
      if (path === '/guilds/100/channels') return Response.json(catalog);
      if (path === '/guilds/100/threads/active') return Response.json({ threads: [] });
      if (/^\/channels\/\d+$/.test(path)) return Response.json(catalog.find(c => c.id === path.split('/').at(-1)) || { id: path.split('/').at(-1), type: 0, name: '一般', guild_id: path === '/channels/999' ? '999' : '100' });
      if (/\/messages\/\d+$/.test(path)) return Response.json(posts.find(p => p.id === path.split('/').at(-1)) || { id: path.split('/').at(-1), author: { id: '10' }, content: '' });
      if (path.endsWith('/messages')) return Response.json(posts.filter(p => p.channel_id === path.split('/')[2] && (!parsed.searchParams.has('after') || BigInt(p.id) > BigInt(parsed.searchParams.get('after')))));
      throw new Error(`Unexpected GET ${path}`);
    }
    const body = options.body ? JSON.parse(options.body) : null;
    writes.push({ path, method, body });
    if (path.endsWith('/channels')) { const channel = { ...body, id: String(++next), guild_id: '100' }; catalog.push(channel); return Response.json(channel); }
    if (method === 'PATCH') { const existing = posts.find(p => p.id === path.split('/').at(-1)); Object.assign(existing, body); return Response.json(existing); }
    if (method === 'PUT') return new Response(null, { status: 204 });
    const message = { ...body, id: String(++next), channel_id: path.split('/')[2], author: { id: env.DISCORD_APPLICATION_ID, bot: true }, timestamp: new Date().toISOString() };
    posts.push(message); return Response.json(message);
  });
  if (prepared) env.DB.db.exec("INSERT INTO agent_channels VALUES('bridge','ready','900')");
  const enable = () => bridge.tool('configure_collaboration', { enabled: true, create_channels: false });
  const create = async (id = 'message:300', options = {}) => {
    await bridge.save(id, options.source || 'message', '200', '300', '10', { message: { id: '300', content: 'Original task', author: { id: '10' }, attachments: [] }, context: [] });
    const claim = await bridge.tool('claim_request', { id });
    await bridge.tool('read_request', { id }); return { id, claim_token: claim.claim_token };
  };
  return { bridge, env, posts, writes, catalog, enable, create };
}
let messageSequence = 500;
const message = (content = 'test', extra = {}) => ({ id: String(++messageSequence), author: { id: '10' }, content, mentions: [], ...extra });
const mention = (ids, extra = {}) => message(ids.map(id => `<@${id}>`).join(' ') + ' 依頼: task', { mentions: ids.map(id => ({ id })), ...extra });
async function delegation(self = 'nova') {
  const sender = setup(self), receiver = setup(self === 'nova' ? 'atlas' : 'nova');
  await sender.enable(); await receiver.enable();
  receiver.bridge.ctx = { waitUntil() {}, readHandoffOrigin: (id, options) => readHandoffOrigin(receiver.bridge, sender.bridge, id, options) };
  const args = await sender.create();
  const task = 'Compare the two options and return a concise recommendation.';
  const handed = await sender.bridge.tool('handoff_request', { ...args, task });
  await runCollaboration(sender.bridge);
  const envelope = sender.posts.find(p => p.channel_id === '900' && p.embeds?.[0]?.footer?.text === 'agentferry-handoff/v2');
  assert.equal(await ingestPeer(receiver.bridge, '900', envelope), true);
  const childId = `message:${envelope.id}`, claimed = await receiver.bridge.tool('claim_request', { id: childId });
  await receiver.bridge.tool('read_request', { id: childId, claim_token: claimed.claim_token });
  return { sender, receiver, args, task, handed, envelope, child: { id: childId, claim_token: claimed.claim_token } };
}

test('routing: shared defaults to both, dedicated channels and explicit single/both mentions agree in both Workers', async () => {
  const nova = setup(), atlas = setup('atlas'); await nova.enable(); await atlas.enable();
  const route = async (post, channel, parent) => Promise.all([nova, atlas].map(s => acceptsRoutedMessage(s.bridge, post, channel, parent)));
  assert.deepEqual(await route(message(), { id: '200', name: '一般', type: 0 }), [true, true]);
  assert.deepEqual(await route(message(), { id: '200', name: 'nova', type: 0 }), [true, false]);
  assert.deepEqual(await route(message(), { id: '200', name: 'atlas', type: 0 }), [false, true]);
  assert.deepEqual(await route(mention(['30']), { id: '200', name: 'nova', type: 0 }), [false, true]);
  assert.deepEqual(await route(mention(['20']), { id: '200', name: 'atlas', type: 0 }), [true, false]);
  assert.deepEqual(await route(mention(['30', '20']), { id: '200', name: 'atlas', type: 0 }), [true, true]);
  assert.deepEqual(await route(message(), { id: '201', type: 11 }, { name: 'atlas' }), [false, true]);
  assert.deepEqual(await route(message(), { id: '201', type: 11, owner_id: '30' }, { name: '一般' }), [false, true]);
  assert.deepEqual(await route(message('追加: 詳しく', { message_reference: { message_id: '400' }, referenced_message: mention(['30']) }), { id: '200', name: '一般', type: 0 }), [false, true]);
  assert.deepEqual(await route(message('ありがとう', { message_reference: { message_id: '400' }, referenced_message: { author: { id: '30', bot: true } } }), { id: '200', name: '一般', type: 0 }), [false, true]);
});

test('routing is opt-in, ordinary Bot/webhook posts remain excluded, off/mentions reception is preserved', async () => {
  const s = setup();
  assert.equal(await acceptsRoutedMessage(s.bridge, mention(['30']), { name: 'atlas' }), true);
  await s.enable();
  assert.equal(await ingest(s.bridge, '200', mention(['30']), [], 'explicit', { id: '200', name: '一般' }), false);
  assert.equal(await ingest(s.bridge, '200', mention(['20']), [], 'off', { id: '200', name: '一般' }), false);
  assert.equal(await ingest(s.bridge, '200', message(), [], 'mentions', { id: '200', name: '一般' }), false);
  assert.equal(await ingest(s.bridge, '200', message('Bot text', { author: { id: '30', bot: true } }), [], 'explicit'), false);
  assert.equal(await ingest(s.bridge, '200', message('Webhook text', { webhook_id: '123' }), [], 'explicit'), false);
  assert.equal(await ingest(s.bridge, '200', mention(['20']), [], 'explicit', { id: '200', name: '一般' }), true);
  assert.equal((await s.bridge.tool('inbox')).length, 1);
});

test('a deleted reply target falls back to channel ownership instead of blocking polling; forwards do not select an agent', async () => {
  const s = setup(); await s.enable(); const fetch = s.bridge.fetch;
  s.bridge.fetch = (url, opts) => {
    assert.ok(!url.endsWith('/messages/400'), 'Discord already marked this target deleted');
    return fetch(url, opts);
  };
  const reply = message('Reply to deleted message', { message_reference: { message_id: '400' }, referenced_message: null });
  assert.equal(await acceptsRoutedMessage(s.bridge, reply, { id: '200', name: 'atlas', type: 0 }), false);
  assert.equal(await acceptsRoutedMessage(s.bridge, { ...reply, id: '5999' }, { id: '200', name: '一般', type: 0 }), true);
  const forward = message('Forwarded quotation', { message_reference: { type: 1, message_id: '400' }, referenced_message: mention(['30']) });
  assert.equal(await acceptsRoutedMessage(s.bridge, forward, { id: '200', name: 'nova', type: 0 }), true);
});

test('channel setup creates three channels, reuses existing channels and activation stays local', async () => {
  const s = setup('atlas', false), other = setup('nova', false);
  const config = await s.bridge.tool('configure_collaboration', { enabled: true, create_channels: true });
  assert.deepEqual(config.channels.map(c => c.name), ['nova', 'atlas', 'bridge']);
  await s.bridge.tool('configure_collaboration', { enabled: true, create_channels: true });
  assert.equal(s.writes.length, 3);
  assert.equal((await s.bridge.tool('collaboration_status')).enabled, true);
  assert.equal((await other.bridge.tool('collaboration_status')).enabled, false);
});

test('uncertain channel creation is reconciled from Discord and never blindly retried', async () => {
  const s = setup('atlas', false), fetch = s.bridge.fetch;
  s.bridge.fetch = async (url, opts) => { const response = await fetch(url, opts); if (opts?.method === 'POST') throw new Error('lost response'); return response; };
  await assert.rejects(s.bridge.tool('configure_collaboration', { enabled: true, create_channels: true }), /lost response/);
  assert.equal((await s.bridge.tool('collaboration_status')).enabled, false);
  s.bridge.fetch = fetch;
  await s.bridge.tool('configure_collaboration', { enabled: true, create_channels: true });
  assert.equal(s.writes.length, 3);
  const t = setup('atlas', false); await t.bridge.sql("INSERT INTO agent_channels VALUES('nova','creating',NULL)").run();
  await assert.rejects(t.bridge.tool('configure_collaboration', { enabled: true, create_channels: true }), /manual reconciliation/);
  assert.equal(t.writes.length, 0);
});

test('only Atlas creates missing channels; Nova records their IDs and renaming does not change ownership', async () => {
  const nova = setup('nova', false);
  await assert.rejects(nova.bridge.tool('configure_collaboration', { enabled: true, create_channels: true }), /Atlas first/);
  assert.equal(nova.writes.length, 0);
  nova.catalog.push({ id: '210', name: 'nova', type: 0, guild_id: '100' }, { id: '220', name: 'atlas', type: 0, guild_id: '100' }, { id: '230', name: 'bridge', type: 0, guild_id: '100' });
  await nova.bridge.tool('configure_collaboration', { enabled: true, create_channels: true });
  assert.equal(await acceptsRoutedMessage(nova.bridge, message(), { id: '220', name: 'renamed-atlas', type: 0 }), false);
  assert.equal(nova.writes.length, 0);
});

for (const self of ['nova', 'atlas']) test(`${self} delegates, waits without holding a claim, receives one result and resumes after rereading`, async () => {
  const { sender, receiver, args, child, task, handed, envelope } = await delegation(self);
  assert.equal((await sender.bridge.get(args.id)).status, 'waiting_peer');
  assert.equal((await sender.bridge.get(args.id)).claim_token, null);
  assert.equal((await sender.bridge.tool('inbox')).length, 0);
  assert.equal((await sender.bridge.tool('claim_request', { id: args.id })).claimed, false);
  await assert.rejects(sender.bridge.tool('complete_request', args), /Claim expired/);
  assert.equal((await sender.bridge.tool('handoff_request', { ...args, task })).already_queued, true);
  await assert.rejects(sender.bridge.tool('handoff_request', { ...args, task: 'changed' }), /Existing round content/);
  const read = await receiver.bridge.tool('read_request', { id: child.id });
  assert.equal(read.source, 'handoff'); assert.equal(read.handoff.id, handed.handoff_id);
  for (const name of ['handoff_request', 'complete_request', 'acknowledge_request', 'create_channel']) {
    await assert.rejects(receiver.bridge.tool(name, { ...child, task: 'recurse' }), /no Discord actions or nested handoffs/);
  }
  await assert.rejects(new Bridge(receiver.env, receiver.bridge.fetch).tool('send_message', { ...child, text: 'Unverified direct post', delivery_id: `handoff:${handed.handoff_id}:test` }), /verified owner handoff/);
  assert.equal(await ingestPeer(receiver.bridge, '900', { ...envelope, id: '9999' }), false);
  assert.equal((await receiver.bridge.tool('inbox')).length, 1);
  await receiver.bridge.tool('finish_handoff', { ...child, result: 'Option B is clearer.' });
  assert.equal((await receiver.bridge.tool('finish_handoff', { ...child, result: 'Option B is clearer.' })).already_queued, true);
  await assert.rejects(receiver.bridge.tool('finish_handoff', { ...child, result: 'changed' }), /immutable/);
  await runCollaboration(receiver.bridge);
  const result = receiver.posts.at(-1); await ingestPeer(sender.bridge, '900', result);
  const ready = await sender.bridge.get(args.id); assert.equal(ready.status, 'pending'); assert.equal(ready.revision, 1);
  await ingestPeer(sender.bridge, '900', { ...result, id: '9998' }); assert.equal((await sender.bridge.get(args.id)).revision, 1);
  const claimed = await sender.bridge.tool('claim_request', { id: args.id });
  await assert.rejects(sender.bridge.tool('complete_request', { id: args.id, claim_token: claimed.claim_token }), /unread/);
  const combined = await sender.bridge.tool('read_request', { id: args.id, claim_token: claimed.claim_token }); assert.match(combined.message.content, /Option B/);
  await sender.bridge.tool('complete_request', { id: args.id, claim_token: claimed.claim_token });
  assert.equal((await sender.bridge.get(args.id)).status, 'done');
});

test('actual polling consumes peer envelopes once, while ordinary peer Bot replies never form a conversation loop', async () => {
  const s = setup(), r = setup('atlas'); await s.enable(); await r.enable(); const args = await s.create();
  await s.bridge.tool('handoff_request', { ...args, task: 'Review this.' }); await runCollaboration(s.bridge);
  r.posts.push(s.posts.filter(p => p.embeds?.[0]?.footer?.text === 'agentferry-handoff/v2')[0], { id: '1002', channel_id: '200', author: { id: '20', bot: true }, content: 'ordinary answer' });
  assert.equal((await r.bridge.poll()).inserted, 1);
  assert.equal((await r.bridge.poll()).inserted, 0);
  assert.equal((await r.bridge.tool('inbox')).length, 1);
});

test('disabled peer intake is durable and does not block later posts or other channels; activation replays once after restart', async () => {
  const { envelope } = await delegation(), r = setup('atlas');
  r.catalog.push({ id: '250', name: 'another', type: 0, guild_id: '100' });
  r.posts.push(envelope, message('依頼: same channel', { id: '3000', channel_id: '200' }), message('依頼: other channel', { id: '3500', channel_id: '250' }));
  assert.equal((await r.bridge.poll()).inserted, 2);
  assert.equal((await r.bridge.poll()).inserted, 0);
  assert.equal((await r.bridge.sql('SELECT message_id FROM cursors WHERE channel_id=?', '200').first()).message_id, '3000');
  assert.equal((await r.bridge.tool('inbox')).length, 2);
  assert.equal((await r.bridge.tool('collaboration_status')).deferred_tasks, 1);
  await ingestPeer(r.bridge, '900', { ...envelope, id: '9999' });
  assert.equal((await r.bridge.tool('collaboration_status')).deferred_tasks, 1);
  const restarted = new Bridge(r.env, r.bridge.fetch);
  await r.enable(); await runCollaboration(restarted); await runCollaboration(restarted);
  const delegated = (await restarted.tool('inbox')).filter(row => row.source === 'handoff');
  assert.equal(delegated.length, 1); assert.equal(delegated[0].id, `message:${envelope.id}`);
  assert.equal((await restarted.tool('collaboration_status')).deferred_tasks, 0);
});

test('deferred tasks do not wake an agent before activation; replay creates one event', async () => {
  const { envelope } = await delegation(), r = setup('atlas'), owner = await principal(r.env);
  await r.bridge.sql('INSERT INTO subscriptions(id,principal_id,name,channel_id,user_id,url,secret,expires_at,verified_until) VALUES(?,?,?,?,?,?,?,?,?)', 'sub', owner, 'test', 'guild:100', '10', 'https://test.example/callback', 'fixture-only', Date.now() + 99999999, Date.now() + 99999999).run();
  await ingestPeer(r.bridge, '900', envelope); await runCollaboration(r.bridge);
  assert.equal((await r.bridge.sql('SELECT COUNT(*) AS n FROM outbox').first()).n, 0);
  await r.enable(); await runCollaboration(r.bridge); await runCollaboration(r.bridge);
  assert.equal((await r.bridge.sql('SELECT COUNT(*) AS n FROM outbox').first()).n, 1);
});

test('cancelled, expired and revoked deferred tasks cannot start after activation', async () => {
  const { envelope } = await delegation();
  for (const reason of ['cancel', 'expired', 'owner', 'peer']) {
    const r = setup('atlas'); await ingestPeer(r.bridge, '900', envelope);
    if (reason === 'cancel') {
      const cancel = structuredClone(envelope), meta = JSON.parse(cancel.embeds[0].fields[0].value); meta.kind = 'cancel';
      cancel.embeds[0].fields[0].value = JSON.stringify(meta);
      await ingestPeer(r.bridge, '900', cancel); await ingestPeer(r.bridge, '900', envelope);
    } else if (reason === 'expired') await r.bridge.sql('UPDATE deferred_peer_tasks SET expires_at=1').run();
    else if (reason === 'owner') {
      r.env.DISCORD_USER_ID = '99';
      await assert.rejects(r.enable(), /another bot, owner or scope/);
      assert.equal((await r.bridge.sql('SELECT COUNT(*) AS n FROM requests').first()).n,0);
      continue;
    }
    else r.env.BRIDGE_AGENTS.nova = r.env.COLLAB_PEER_APPLICATION_ID = '40';
    await r.enable(); await runCollaboration(r.bridge);
    assert.equal((await r.bridge.tool('inbox')).length, 0, reason);
    assert.equal((await r.bridge.sql('SELECT COUNT(*) AS n FROM deferred_peer_tasks').first()).n, 0, reason);
  }
});

test('disabling during deferred replay retains the task instead of losing or starting it', async () => {
  const { envelope } = await delegation(), r = setup('atlas');
  await ingestPeer(r.bridge, '900', envelope); await r.enable();
  const batch = r.env.DB.batch.bind(r.env.DB); let disable = true;
  r.env.DB.batch = async statements => {
    if (disable) { disable = false; await r.bridge.sql('UPDATE collaboration_config SET enabled=0').run(); }
    return batch(statements);
  };
  await runCollaboration(r.bridge);
  assert.equal((await r.bridge.tool('inbox')).length, 0);
  assert.equal((await r.bridge.tool('collaboration_status')).deferred_tasks, 1);
  await r.enable(); await runCollaboration(r.bridge);
  assert.equal((await r.bridge.tool('inbox')).length, 1);
  assert.equal((await r.bridge.tool('collaboration_status')).deferred_tasks, 0);
});

test('failure to durably hold a task does not advance the Discord cursor', async () => {
  const { envelope } = await delegation(), r = setup('atlas'); r.posts.push(envelope);
  const sql = r.bridge.sql.bind(r.bridge);
  r.bridge.sql = (query, ...args) => query.startsWith('INSERT OR IGNORE INTO deferred_peer_tasks') ? { run: async () => { throw new Error('storage unavailable'); } } : sql(query, ...args);
  await assert.rejects(r.bridge.poll(), /storage unavailable/);
  assert.equal(await sql('SELECT message_id FROM cursors WHERE channel_id=?', '200').first(), null);
  r.bridge.sql = sql; await r.bridge.poll();
  assert.equal((await r.bridge.tool('collaboration_status')).deferred_tasks, 1);
});

for (const assigned of ['nova', 'atlas']) test(`reply chains keep ${assigned} as assignee after restart/deletion and cancellation reaches the current request`, async () => {
  const nova = setup(), atlas = setup('atlas'), both = [nova, atlas]; await nova.enable(); await atlas.enable();
  const channel = { id: '200', name: assigned === 'nova' ? 'atlas' : 'nova', type: 0 };
  let previous = mention([assigned === 'nova' ? '20' : '30'], { id: '300' });
  for (const s of both) await ingest(s.bridge, '200', previous, [], 'explicit', channel);
  for (let n = 1; n <= 30; n++) {
    const next = mention([assigned === 'nova' ? '20' : '30'], { id: String(300 + n), message_reference: { message_id: previous.id }, referenced_message: previous });
    for (const s of both) await ingest(s.bridge, '200', next, [], 'explicit', channel);
    previous = next;
  }
  const stop = message('キャンセル', { id: '399', message_reference: { message_id: previous.id }, referenced_message: null });
  for (const s of both) {
    const restarted = new Bridge(s.env, (url, opts) => /\/messages\/\d+$/.test(new URL(url).pathname) ? Promise.resolve(new Response(null, { status: 404 })) : s.bridge.fetch(url, opts));
    await ingest(restarted, '200', stop, [], 'explicit', channel);
  }
  const target = assigned === 'nova' ? nova : atlas, other = assigned === 'nova' ? atlas : nova;
  assert.ok((await target.bridge.get('message:330')).cancelled_at);
  assert.equal(other.writes.length, 0);
  assert.equal((await other.bridge.tool('inbox')).length, 0);
});

test('pre-migration reply chains are resolved through Discord; explicit overrides and both-assignee replies are preserved', async () => {
  const s = setup(); await s.enable();
  const original = mention(['30'], { id: '300', channel_id: '200' });
  const reply = message('continuation', { id: '301', channel_id: '200', message_reference: { message_id: '300' } });
  s.posts.push(original, reply);
  const channel = { id: '200', name: 'nova', type: 0 };
  assert.equal(await acceptsRoutedMessage(s.bridge, message('continuation again', { message_reference: { message_id: '301' } }), channel), false);
  assert.equal(await acceptsRoutedMessage(s.bridge, mention(['20'], { message_reference: { message_id: '301' } }), channel), true);
  const shared = message('both please', { id: '400' });
  assert.equal(await acceptsRoutedMessage(s.bridge, shared, { ...channel, name: '一般' }), true);
  const response = message('follow-up', { message_reference: { message_id: '400' } });
  assert.equal(await acceptsRoutedMessage(s.bridge, response, { ...channel, name: 'atlas' }), true);
});

test('routing decisions survive key rotation, are scoped to the channel and forwarded posts do not inherit them', async () => {
  const s = setup(); await s.enable(); const original = mention(['30'], { id: '300' });
  await acceptsRoutedMessage(s.bridge, original, { id: '200', name: '一般' });
  const reply = () => message('continue', { message_reference: { message_id: '300' }, referenced_message: { id: '300', author: { id: '10' }, content: '', mentions: [] } });
  assert.equal(await acceptsRoutedMessage(s.bridge, reply(), { id: '201', name: 'nova' }), true);
  assert.equal(await acceptsRoutedMessage(s.bridge, message('forward', { message_reference: { type: 1, message_id: '300' } }), { id: '200', name: 'nova' }), true);
  s.env.MCP_TOKEN = crypto.randomUUID();
  assert.equal(await acceptsRoutedMessage(s.bridge, reply(), { id: '200', name: 'nova' }), false);
});

test('peer envelopes require the exact Bot identity, destination, allowed owner and protocol', async () => {
  const { envelope } = await delegation();
  for (const mutate of [
    e => { e.author.id = '40'; }, e => { e.author.bot = false; }, e => { e.webhook_id = '400'; },
    e => { e.embeds[0].footer.text = 'ordinary'; }, e => { e.embeds[0].fields[0].value = 'bad JSON'; },
    e => { const m = JSON.parse(e.embeds[0].fields[0].value); m.owner = '99'; e.embeds[0].fields[0].value = JSON.stringify(m); },
    e => { const m = JSON.parse(e.embeds[0].fields[0].value); m.channel = '999'; e.embeds[0].fields[0].value = JSON.stringify(m); },
    e => { const m = JSON.parse(e.embeds[0].fields[0].value); m.expires = 1; e.embeds[0].fields[0].value = JSON.stringify(m); }
  ]) {
    const r = setup('atlas'); await r.enable(); const bad = structuredClone(envelope); mutate(bad);
    assert.equal(await ingestPeer(r.bridge, '900', bad), false); assert.equal((await r.bridge.tool('inbox')).length, 0);
  }
});

test('handoffs require #bridge and reject the retired protocol without posting or taking a claim', async () => {
  const s = setup('nova', false); await s.enable(); const args = await s.create();
  const before = s.writes.length;
  await assert.rejects(s.bridge.tool('collaborate', { action: 'delegate', ...args, task: 'Review' }), /Prepare #bridge/);
  assert.equal(s.writes.length, before);
  assert.equal((await s.bridge.get(args.id)).status, 'claimed');
  assert.equal((await s.bridge.sql('SELECT COUNT(*) n FROM handoffs').first()).n, 0);

  const { envelope } = await delegation();
  const r = setup('atlas'); await r.enable();
  const retired = structuredClone(envelope), meta = JSON.parse(retired.embeds[0].fields[0].value);
  meta.v = 1; delete meta.origin_channel; delete meta.round; delete meta.max_rounds;
  retired.embeds[0].footer.text = 'agentferry-handoff/v1';
  retired.embeds[0].fields[0].value = JSON.stringify(meta);
  assert.equal(await ingestPeer(r.bridge, '900', retired), false);
  assert.equal((await r.bridge.tool('inbox')).length, 0);
  assert.equal((await r.bridge.sql('SELECT COUNT(*) n FROM deferred_peer_tasks').first()).n, 0);
  assert.equal(await ingestPeer(r.bridge, '900', envelope), true);
});

test('lost transport response retries the same handoff ID without duplicating the receiver task', async () => {
  const s = setup(), r = setup('atlas'); await s.enable(); await r.enable(); const args = await s.create();
  await s.bridge.tool('handoff_request', { ...args, task: 'Review this.' });
  const fetch = s.bridge.fetch;
  s.bridge.fetch = async (url, opts) => { const response = await fetch(url, opts); if (opts?.method === 'POST') throw new Error('lost response'); return response; };
  await runCollaboration(s.bridge); assert.equal(s.posts.filter(p => p.embeds?.[0]?.footer?.text === 'agentferry-handoff/v2').length, 1);
  await ingestPeer(r.bridge, '900', s.posts.filter(p => p.embeds?.[0]?.footer?.text === 'agentferry-handoff/v2')[0]);
  s.bridge.fetch = fetch; await s.bridge.sql('UPDATE peer_outbox SET lease_until=0').run(); await runCollaboration(s.bridge);
  assert.equal(s.posts.filter(p => p.embeds?.[0]?.footer?.text === 'agentferry-handoff/v2').length, 2); assert.equal(s.posts.filter(p => p.embeds?.[0]?.footer?.text === 'agentferry-handoff/v2')[0].nonce, s.posts.filter(p => p.embeds?.[0]?.footer?.text === 'agentferry-handoff/v2')[1].nonce);
  assert.equal(await ingestPeer(r.bridge, '900', s.posts.filter(p => p.embeds?.[0]?.footer?.text === 'agentferry-handoff/v2')[1]), false);
  assert.equal((await r.bridge.tool('inbox')).length, 1);
});

test('transport failures stop after eight attempts and remain visible for diagnosis', async () => {
  const s = setup(); await s.enable(); const args = await s.create();
  await s.bridge.tool('handoff_request', { ...args, task: 'Review' });
  const fetch = s.bridge.fetch;
  s.bridge.fetch = (url, opts) => opts?.method === 'POST' ? Promise.resolve(new Response(null, { status: 403 })) : fetch(url, opts);
  for (let n = 0; n < 9; n++) { await s.bridge.sql('UPDATE peer_outbox SET lease_until=0').run(); await runCollaboration(s.bridge); }
  const status = await s.bridge.tool('collaboration_status');
  assert.equal(status.transport.find(t => t.kind === 'task').state, 'failed'); assert.equal(status.transport.find(t => t.kind === 'task').attempts, 8); assert.equal(status.transport.find(t => t.kind === 'task').last_error, '403');
});

test('cancel propagates to the delegated task and late results cannot reopen the parent', async () => {
  const { sender, receiver, args, child } = await delegation();
  const control = await applyControl(sender.bridge, '200', message('キャンセル', { id: '600', message_reference: { message_id: '300' } }));
  assert.equal(control.applied, true); await runCollaboration(sender.bridge);
  await ingestPeer(receiver.bridge, '900', sender.posts.at(-1));
  assert.ok((await receiver.bridge.get(child.id)).cancelled_at);
  await assert.rejects(receiver.bridge.tool('finish_handoff', { ...child, result: 'late result' }), /cancelled/);
  assert.equal((await sender.bridge.tool('inbox')).length, 0);
  assert.ok((await sender.bridge.get(args.id)).cancelled_at);
});

test('cancellation arriving before a delayed task leaves a tombstone and prevents the task starting', async () => {
  const { sender, args, envelope } = await delegation();
  const r = setup('atlas'); await r.enable();
  await sender.bridge.sql('UPDATE requests SET cancelled_at=1 WHERE id=?', args.id).run(); await runCollaboration(sender.bridge);
  await ingestPeer(r.bridge, '900', sender.posts.at(-1));
  assert.equal(await ingestPeer(r.bridge, '900', envelope), false); assert.equal((await r.bridge.tool('inbox')).length, 0);
});

test('one-hour timeout resumes the original request with a failure note, queues cancellation and resets the Nova event', async () => {
  const s = setup(); await s.enable();
  const owner = await principal(s.env);
  await s.bridge.sql('INSERT INTO subscriptions(id,principal_id,name,channel_id,user_id,url,secret,expires_at,verified_until) VALUES(?,?,?,?,?,?,?,?,?)', 'sub', owner, 'test', 'guild:100', '10', 'https://test.example/callback', 'fixture-not-a-key', Date.now() + 99999999, Date.now() + 99999999).run();
  const args = await s.create();
  await s.bridge.sql('UPDATE outbox SET delivered_at=1,attempts=2,failed_reason=?', 'old failure').run();
  await s.bridge.tool('handoff_request', { ...args, task: 'Slow task' });
  await s.bridge.sql('UPDATE handoffs SET expires_at=1').run();
  await runCollaboration(s.bridge);
  assert.equal((await s.bridge.get(args.id)).status, 'pending');
  const read = await s.bridge.tool('read_request', { id: args.id }); assert.match(read.message.content, /期限内/);
  const event = await s.bridge.sql('SELECT * FROM outbox WHERE id=?', args.id).first();
  assert.equal(event.delivered_at, null); assert.equal(event.attempts, 0); assert.equal(event.failed_reason, null);
  await runCollaboration(s.bridge); assert.equal((await s.bridge.get(args.id)).revision, 1);
  assert.equal(s.posts.filter(p => p.embeds?.[0]?.footer?.text === 'agentferry-handoff/v2').length, 1); assert.equal(JSON.parse(s.posts.filter(p => p.embeds?.[0]?.footer?.text === 'agentferry-handoff/v2')[0].embeds[0].fields[0].value).kind, 'cancel');
});

test('additions remain on the waiting parent and must be read together with the returned result', async () => {
  const { sender, receiver, child, args } = await delegation();
  assert.equal((await applyControl(sender.bridge, '200', message('追加: 費用も比較して', { id: '600', message_reference: { message_id: '300' } }))).applied, true);
  assert.equal((await sender.bridge.get(args.id)).status, 'waiting_peer');
  await assert.rejects(receiver.bridge.tool('finish_handoff', { ...child, result: 'Initial comparison' }), /additions/);
  await receiver.bridge.tool('read_request', child);
  await receiver.bridge.tool('finish_handoff', { ...child, result: 'Updated comparison' }); await runCollaboration(receiver.bridge);
  await ingestPeer(sender.bridge, '900', receiver.posts.at(-1));
  const read = await sender.bridge.tool('read_request', { id: args.id }); assert.equal(read.revision, 2); assert.match(read.message.content, /費用/); assert.match(read.message.content, /Updated comparison/);
});

test('reaction-only acknowledgement completes once with no textual message or send ledger entry', async () => {
  const s = setup(), args = await s.create();
  assert.deepEqual(await s.bridge.tool('acknowledge_request', { ...args, emoji: '✅' }), { completed: true, reaction: '✅', message_sent: false });
  assert.equal((await s.bridge.get(args.id)).status, 'done');
  assert.equal((await s.bridge.tool('acknowledge_request', { ...args, emoji: '✅' })).already_completed, true);
  assert.deepEqual(s.writes.map(w=>[w.method, decodeURIComponent(w.path)]), [
    ['PUT', '/channels/200/messages/300/reactions/👀/@me'],
    ['PUT', '/channels/200/messages/300/reactions/✅/@me']
  ]);
  assert.equal((await s.bridge.tool('list_sends')).length, 0);
});

test('reaction-only completion rejects expired/unread/cancelled/uncertain/slash/progress requests before reacting', async () => {
  for (const mutation of [
    "UPDATE requests SET lease_until=1", "UPDATE requests SET revision=1", "UPDATE requests SET cancelled_at=1",
    "UPDATE requests SET source='interaction'", "UPDATE requests SET progress_id='700'",
    "INSERT INTO request_actions VALUES('message:300','failure','send_message','200','failed',1,NULL)"
  ]) {
    const s = setup(), args = await s.create(); await s.bridge.sql(mutation).run();
    const before = s.writes.length;
    await assert.rejects(s.bridge.tool('acknowledge_request', { ...args, emoji: '✅' })); assert.equal(s.writes.length, before);
  }
});

test('reaction failure never marks the request complete and does not post a replacement reply', async () => {
  const s = setup(), args = await s.create(), fetch = s.bridge.fetch;
  s.bridge.fetch = (url, opts) => opts?.method === 'PUT' ? Promise.resolve(new Response(null, { status: 403 })) : fetch(url, opts);
  await assert.rejects(s.bridge.tool('acknowledge_request', { ...args, emoji: '👍' }), /Discord HTTP 403/);
  assert.equal((await s.bridge.get(args.id)).status, 'claimed');
  await assert.rejects(s.bridge.tool('acknowledge_request', { ...args, emoji: '👍' }), /unresolved/);
  assert.equal(s.posts.filter(p => p.embeds?.[0]?.footer?.text === 'agentferry-handoff/v2').length, 0);
});

test('collaboration tools retain precise schemas and read/write annotations', () => {
  const tools = new Map(toolDefinitions.map(t => [t.name, t]));
  assert.equal(tools.get('inspect_bridge').annotations.readOnlyHint, true);
  assert.equal(tools.get('administer').annotations.destructiveHint, true);
  assert.equal(tools.get('collaborate').inputSchema.properties.task.maxLength, 3000);
});

test('resumed Nova events use a new delivery ID but retain the original request ID; an old delivery cannot consume the new wake', async () => {
  const s = setup(); await s.enable();
  s.env.EVENTS_ENABLED = 'true'; s.env.EVENTS_ALLOWED_ORIGINS = 'https://chatgpt.com';
  const owner = await principal(s.env), secret = 'whsec_' + Buffer.alloc(32, 7).toString('base64');
  await s.bridge.sql('INSERT INTO subscriptions(id,principal_id,name,channel_id,user_id,url,secret,expires_at,verified_until) VALUES(?,?,?,?,?,?,?,?,?)', 'sub', owner, 'test', 'guild:100', '10', 'https://chatgpt.com/test-only', secret, Date.now() + 99999999, Date.now() + 99999999).run();
  await s.bridge.sql("INSERT INTO subscription_auth VALUES('sub',NULL)").run();
  const args = await s.create(), deliveries = [];
  // Only a claimable request wakes an Events agent; the consumer then claims it.
  await s.bridge.sql("UPDATE requests SET status='pending',claim_token=NULL,lease_until=0 WHERE id=?",args.id).run();
  const events = new Events(s.env, async (_url, options) => {
    deliveries.push({ headers: options.headers, body: JSON.parse(options.body) });
    if (deliveries.length === 1) {
      const {claim_token}=await s.bridge.tool('claim_request',{id:args.id});
      await s.bridge.tool('handoff_request', { ...args,claim_token, task: 'Review this.' });
      await s.bridge.sql('UPDATE handoffs SET expires_at=1').run();
      await runCollaboration(s.bridge);
    }
    return new Response(null, { status: 204 });
  });
  await events.deliver();
  let outbox = await s.bridge.sql('SELECT * FROM outbox').first();
  assert.equal(outbox.generation, 1); assert.equal(outbox.delivered_at, null);
  await s.bridge.sql('UPDATE requests SET ready_at=0').run(); await s.bridge.sql('UPDATE outbox SET next_at=0').run();
  await events.deliver();
  assert.equal(deliveries.length, 2);
  assert.equal(deliveries[0].body.eventId, args.id);
  assert.equal(deliveries[1].body.eventId, `${args.id}:handoff:1`);
  assert.equal(deliveries[1].headers['webhook-id'], `${args.id}:handoff:1`);
  assert.equal(deliveries[1].body.data.request_id, args.id);
  outbox = await s.bridge.sql('SELECT * FROM outbox').first(); assert.ok(outbox.delivered_at);
});

test('an idle collaboration tick skips empty maintenance writes and still cancels newly due tasks', async () => {
  const s = setup();
  await s.enable();
  const parent = await s.create();
  await s.bridge.sql('UPDATE requests SET deadline_at=? WHERE id=?', Date.now()+60000, parent.id).run();
  const sql = s.bridge.sql.bind(s.bridge), statements = [];
  s.bridge.sql = (query,...args) => { statements.push(query); return sql(query,...args); };
  await runCollaboration(s.bridge);
  const expiryWrites = () => statements.filter(query=>query.startsWith('UPDATE requests SET cancelled_at=') && query.includes('FROM peer_jobs'));
  assert.equal(expiryWrites().length,0);
  assert.equal(statements.some(query=>query.startsWith('DELETE FROM deferred_peer_tasks')),false);
  assert.equal(statements.some(query=>query.includes('AS dispatch_error,o.state AS dispatch_state FROM handoffs')),false);
  await sql('UPDATE requests SET deadline_at=1 WHERE id=?',parent.id).run();
  await runCollaboration(s.bridge);
  assert.equal(expiryWrites().length,1);
  assert.ok((await s.bridge.get(parent.id)).cancelled_at);
});


test('completed peer job receipts do not trigger expiry writes and all unfinished statuses can still expire', async () => {
  const {bridge} = setup();
  const add = async (id,status,expires,cancelled=null) => {
    await bridge.sql(`INSERT INTO requests(id,source,channel_id,user_id,payload,created_at,status,cancelled_at)
      VALUES(?,'handoff','900','10','{}',0,?,?)`,id,status,cancelled).run();
    await bridge.sql("INSERT INTO peer_jobs(id,request_id,parent_id,channel_id,expires_at,fingerprint) VALUES(?,?,'parent','900',?,'original')",id,id,expires).run();
  };
  await add('finished','done',1);
  await add('cancelled','pending',1,3);
  await add('live','claimed',Date.now()+60000);
  const sql = bridge.sql.bind(bridge), writes = [];
  bridge.sql = (query,...args) => {
    if (query.startsWith('UPDATE requests SET cancelled_at=') && query.includes('FROM peer_jobs')) writes.push(query);
    return sql(query,...args);
  };
  await runCollaboration(bridge);
  assert.equal(writes.length,0);
  await add('legacy','legacy_processing',1);
  await runCollaboration(bridge);
  assert.equal(writes.length,1);
  const cancelledAt=async id=>(await sql('SELECT cancelled_at FROM requests WHERE id=?',id).first()).cancelled_at;
  assert.ok(await cancelledAt('legacy'));
  assert.equal(await cancelledAt('finished'),null);
  assert.equal(await cancelledAt('cancelled'),3);
  assert.equal(await cancelledAt('live'),null);
});

test('dashboard applies the overall limit after combining unfinished work and recent completions in scope', async t => {
  const {bridge,env} = setup();
  const now=Date.now(), cutoff=now-3600000, owner=await principal(env);
  t.mock.method(Date,'now',()=>now);
  const insert=bridge.db.db.prepare(`INSERT INTO requests(id,source,channel_id,user_id,payload,created_at,status,
    completed_at,cancelled_at,scope_channel_id,principal_id) VALUES(?,?,'900',?,'{}',?,?,?,?,?,?)`);
  for(let i=0;i<31;i++) insert.run('recent-'+i,'message','10',now-1000+i,'done',cutoff+1,null,'guild:100',owner);
  insert.run('legacy','handoff','10',cutoff-1,'legacy_processing',cutoff-1,null,'guild:100',owner);
  insert.run('open','interaction','10',cutoff-2,'claimed',null,null,'guild:100',owner);
  insert.run('at-cutoff','message','10',now,'done',cutoff,null,'guild:100',owner);
  insert.run('without-timestamp','message','10',now,'done',null,null,'guild:100',owner);
  insert.run('stopped','message','10',now,'claimed',null,now,'guild:100',owner);
  insert.run('other-user','message','23',now,'pending',null,null,'guild:100',owner);
  insert.run('other-scope','message','10',now,'pending',null,null,'guild:123',owner);
  insert.run('former-principal','message','10',now,'pending',null,null,'guild:100','former');
  insert.run('chat','conversation','10',now,'pending',null,null,'guild:100',owner);
  const {work}=await collaborationOverview(bridge);
  assert.deepEqual(work.map(row=>row.id),['legacy','open',...Array.from({length:28},(_,i)=>'recent-'+(30-i))]);
});
