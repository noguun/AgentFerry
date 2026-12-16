import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D1 } from './helpers/d1.js';
import { readFileSync } from 'node:fs';
import { createHmac } from 'node:crypto';
import worker, { Bridge } from '../src/worker.js';
import { Events } from '../src/events.js';
import { Webhook } from 'standardwebhooks';


const pdf = readFileSync(new URL('./fixtures/paper.pdf', import.meta.url));
const png = readFileSync(new URL('./fixtures/pixel.png', import.meta.url));
const imageArgs = { text: '画像です', files: [{ filename: 'image.png', data_base64: png.toString('base64') }] };
const message = (id = '100') => ({ id, channel_id: '200', content: '依頼: この論文の題名を返して', author: { id: '10' }, attachments: [{ id: 'pdf', filename: 'paper.pdf', content_type: 'application/pdf', size: pdf.length, url: 'https://cdn.discordapp.com/attachments/200/pdf/paper.pdf' }] });
function setup() {
  const env = { DB: new D1(), DISCORD_CHANNEL_ID: '200', DISCORD_USER_ID: '10', DISCORD_APPLICATION_ID: '20', DISCORD_BOT_TOKEN: 'secret', EVENTS_ENABLED: 'true', EVENTS_ALLOWED_ORIGINS: 'https://chatgpt.com', MCP_TOKEN: 'mcp-secret', POLL_TOKEN: 'poll-secret' };
  const subscription = { name: 'discord.request.created', arguments: { channel_id: '200', user_id: '10' }, delivery: { mode: 'webhook', url: 'https://chatgpt.com/mock-callback', secret: `whsec_${Buffer.alloc(32, 7).toString('base64')}` } };
  const calls = []; let incoming = [message()];
  const fetcher = async (url, options = {}) => {
    calls.push({ url: String(url), options });
    if (String(url).startsWith('https://chatgpt.com/')) {
      const body = JSON.parse(options.body);
      return body.type === 'verification' ? Response.json({ challenge: body.challenge }) : new Response(null, { status: 204 });
    }
    if (String(url).startsWith('https://cdn.discordapp.com')) return new Response(pdf);
    if (options.method === 'POST' && String(url).endsWith('/threads')) return Response.json({ id: '400' });
    if (options.method === 'POST' || options.method === 'PATCH') return Response.json({ id: '500' });
    const parsed = new URL(url);
    if (/\/channels\/\d+$/.test(parsed.pathname)) return Response.json({ id: parsed.pathname.split('/').at(-1), parent_id: '200', type: 0 });
    if (parsed.pathname.endsWith('/messages/@original')) return Response.json({ id:'500' });
    if (/\/messages\/\d+$/.test(parsed.pathname)) return Response.json(message());
    if (parsed.searchParams.has('before')) return Response.json([{ ...message('99'), content: '前の会話' }]);
    return Response.json(incoming.filter(m => !parsed.searchParams.has('after') || BigInt(m.id) > BigInt(parsed.searchParams.get('after'))));
  };
  return { env, calls, bridge: new Bridge(env, fetcher), events: new Events(env, fetcher), subscription, incoming: value => incoming = value };
}
test('PDF request → signed event → simulated Nova → original Bot reply, with replay protection', async () => {
  const { bridge, calls, events, subscription } = setup();
  await events.handle('events/subscribe', subscription);
  assert.deepEqual(await bridge.poll(), { inserted: 1 });
  assert.deepEqual(await bridge.poll(), { inserted: 0 });
  assert.equal((await bridge.events()).delivered, 1);
  assert.equal((await bridge.events()).delivered, 0);
  const event = calls.find(c => c.url === subscription.delivery.url && JSON.parse(c.options.body).eventId);
  const expected = createHmac('sha256', Buffer.alloc(32, 7)).update(`${event.options.headers['webhook-id']}.${event.options.headers['webhook-timestamp']}.${event.options.body}`).digest('base64');
  assert.equal(event.options.headers['webhook-signature'], `v1,${expected}`);
  assert.equal(new Webhook(subscription.delivery.secret).verify(event.options.body, event.options.headers).eventId, 'message:100');
  const id = JSON.parse(event.options.body).data.request_id;
  const request = await bridge.tool('read_request', { id });
  assert.equal(request.context[0].content, '前の会話');
  assert.equal(request.message.content, 'この論文の題名を返して');
  const claim = await bridge.tool('claim_request', { id });
  assert.equal((await bridge.tool('claim_request', { id })).claimed, false);
  const attachment = await bridge.tool('read_attachment', { id, attachment_id: 'pdf' });
  // Simulate PDF extraction without invoking an external agent.
  const title = Buffer.from(attachment.content[0].resource.blob, 'base64').toString().match(/\(([^)]+)\) Tj/)[1];
  await bridge.tool('send_message', { delivery_id: 'test-final-send', complete: true, id, claim_token: claim.claim_token, text: title });
  assert.equal((await bridge.tool('send_message', { delivery_id: 'test-final-send', complete: true, id, claim_token: claim.claim_token, text: title })).already_sent, true);
  const replies = calls.filter(c => c.options.method === 'POST' && c.url.endsWith('/messages'));
  assert.equal(replies.length, 1);
  const sent = JSON.parse(replies[0].options.body);
  assert.equal(sent.content, 'A Mock Paper About Stars');
  assert.equal(sent.message_reference.message_id, '100');
  assert.deepEqual(sent.allowed_mentions.parse, []);
  assert.equal((await bridge.tool('inbox')).length, 0);
});
test('filters unauthorized users, bots, webhooks; durable cursor', async () => {
  const { bridge, incoming } = setup();
  incoming([{ ...message('101'), author: { id: 'other' } }, { ...message('102'), author: { id: '10', bot: true } }, { ...message('103'), webhook_id: 'x' }]);
  assert.equal((await bridge.poll()).inserted, 0);
  assert.equal((await bridge.sql('SELECT message_id FROM cursors').first()).message_id, '103');
  const ownReplies = Array.from({ length: 12 }, (_, i) => ({ ...message(String(104+i)), author: { id: '20', bot: true } }));
  incoming([...ownReplies, { ...message('116'), author: { id: 'other' } }, message('117'), message('118')].reverse());
  assert.equal((await bridge.poll()).inserted, 2);
  const context = async id => JSON.parse((await bridge.get('message:'+id)).payload).context.map(m => m.id);
  assert.deepEqual(await context('117'), ownReplies.slice(-10).map(m => m.id));
  assert.deepEqual(await context('118'), [...ownReplies.slice(-9).map(m => m.id), '117']);
});
test('concurrent claims allow exactly one owner; expired lease can be reclaimed', async () => {
  const { bridge } = setup(); await bridge.poll();
  const results = await Promise.all([bridge.tool('claim_request', { id: 'message:100' }), bridge.tool('claim_request', { id: 'message:100' })]);
  assert.equal(results.filter(r => r.claimed).length, 1);
  await bridge.sql('UPDATE requests SET lease_until=0').run();
  assert.equal((await bridge.tool('claim_request', { id: 'message:100' })).claimed, true);
});
test('ambiguous reply stays sending and cannot post twice', async () => {
  const { bridge } = setup(); await bridge.poll();
  const id = 'message:100'; const claim = await bridge.tool('claim_request', { id });
  const fetcher = bridge.fetch; bridge.fetch = (url, opts) => opts.method === 'POST' ? Promise.reject(new Error('network timeout after server accepted')) : fetcher(url, opts);
  await assert.rejects(bridge.tool('send_message', { delivery_id: 'test-final-send', complete: true, id, claim_token: claim.claim_token, text: 'Title' }), /network timeout/);
  assert.equal((await bridge.tool('list_sends'))[0].state, 'sending');
  assert.equal((await bridge.tool('claim_request', { id })).claimed, false);
});
test('failed events remain durable, signed retry uses stable event ID', async () => {
  const { bridge, calls, events, subscription } = setup(); await events.handle('events/subscribe', subscription); await bridge.poll(); const original = bridge.fetch;
  bridge.fetch = async () => new Response(null, { status: 503 });
  assert.equal((await bridge.events()).delivered, 0);
  const row = await bridge.sql('SELECT * FROM outbox').first();
  assert.equal(row.delivered_at, null); assert.equal(row.attempts, 1); assert.ok(row.next_at > Date.now());
  await bridge.sql('UPDATE outbox SET next_at=0').run(); bridge.fetch = original;
  assert.equal((await bridge.events()).delivered, 1);
  assert.equal(calls.at(-1).options.headers['webhook-id'], 'message:100');
});
test('long task uses one dedicated thread; subsequent reply goes there', async () => {
  const { bridge, calls } = setup(); await bridge.poll();
  const id = 'message:100'; const claim = await bridge.tool('claim_request', { id });
  const args = { id, claim_token: claim.claim_token, name: '論文を読む' };
  assert.equal((await bridge.tool('start_thread', args)).thread_id, '400');
  assert.equal((await bridge.tool('start_thread', args)).thread_id, '400');
  await bridge.tool('send_message', { delivery_id: 'test-final-send', complete: true, ...args, text: 'Done' });
  assert.ok(calls.at(-1).url.endsWith('/channels/400/messages'));
  assert.equal(calls.filter(c => c.url.endsWith('/threads')).length, 1);
});
test('untrusted attachment hosts are rejected before download', async () => {
  const { bridge } = setup(); const msg = message(); msg.attachments[0].url = 'https://evil.test/file';
  await bridge.save('interaction:1', 'interaction', '200', null, '10', { message: msg });
  await assert.rejects(bridge.tool('read_attachment', { id: 'interaction:1', attachment_id: 'pdf' }), /Invalid attachment/);
});
test('HTTP MCP authenticates and exposes tools; unknown methods are JSON-RPC errors', async () => {
  const { env } = setup(); const ctx = { waitUntil() {} };
  assert.equal((await worker.fetch(new Request('https://bridge/mcp', { method: 'POST', body: '{}' }), env, ctx)).status, 401);
  const call = async method => (await worker.fetch(new Request('https://bridge/mcp', { method: 'POST', headers: { authorization: 'Bearer mcp-secret' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method }) }), env, ctx)).json();
  const tools = (await call('tools/list')).result.tools;
  assert.equal(tools.length, 13);
  assert.equal(tools.find(t => t.name === 'send_message').annotations.idempotentHint, true);
  assert.deepEqual((await call('initialize')).result.capabilities.events, {});
  assert.equal((await call('events/list')).result.events[0].name, 'discord.request.created');
  assert.equal((await call('not-a-method')).error.code, -32601);
});
test('Discord signature, ping, slash command persistence and duplicate delivery', async () => {
  const { bridge, env } = setup();
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  env.DISCORD_PUBLIC_KEY = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('hex');
  const signed = async (data, age = 0) => {
    const body = JSON.stringify(data); const timestamp = String(Math.floor(Date.now() / 1000) - age);
    const signature = Buffer.from(await crypto.subtle.sign('Ed25519', pair.privateKey, new TextEncoder().encode(timestamp + body))).toString('hex');
    return new Request('https://bridge/interactions', { method: 'POST', headers: { 'x-signature-ed25519': signature, 'x-signature-timestamp': timestamp }, body });
  };
  assert.deepEqual(await (await bridge.interaction(await signed({ type: 1 }))).json(), { type: 1 });
  await assert.rejects(bridge.interaction(await signed({ type: 1 }, 600)), /Invalid signature/);
  const data = { id: '200', type: 2, application_id: '20', token: 'private-token', channel_id: '200', member: { user: { id: '10' } }, data: { name: 'task', options: [{ name: 'text', value: 'hello' }] } };
  assert.equal((await (await bridge.interaction(await signed(data))).json()).type, 5);
  await bridge.interaction(await signed(data));
  assert.equal((await bridge.tool('inbox')).length, 1);
  const readable = await bridge.tool('read_request', { id: 'interaction:200' });
  assert.ok(!JSON.stringify(readable).includes('private-token'));
  const claim = await bridge.tool('claim_request', { id: 'interaction:200' });
  await bridge.tool('send_message', { delivery_id: 'test-final-send', complete: true, id: 'interaction:200', claim_token: claim.claim_token, text: 'hello' });
  assert.ok(!(await bridge.get('interaction:200')).payload.includes('private-token'));
  data.id = '201'; data.channel_id = 'other';
  assert.equal((await (await bridge.interaction(await signed(data))).json()).data.flags, 64);
});

test('more than 19 threads rotate fairly while main channel is polled every tick', async () => {
  const { bridge } = setup();
  for (let i = 0; i < 25; i++) {
    const id = `message:${1000 + i}`;
    await bridge.save(id, 'message', '200', String(1000 + i), '10', { message: message(String(1000 + i)) });
    await bridge.sql('UPDATE requests SET thread_id=? WHERE id=?', `thread-${String(i).padStart(2, '0')}`, id).run();
  }
  const visited = [];
  bridge.fetch = async url => { visited.push(new URL(url).pathname.split('/')[4]); return Response.json([]); };
  await bridge.poll(); await bridge.poll();
  assert.equal(visited.filter(c => c === '200').length, 2);
  assert.equal(new Set(visited).size, 26);
  assert.equal(visited.length, 40);
});

test('unreadable thread leaves its cursor intact and does not stop other threads', async () => {
  const { bridge } = setup();
  for (const thread of ['thread-a', 'thread-b']) {
    await bridge.save(thread, 'message', '200', '100', '10', { message: message() });
    await bridge.sql('UPDATE requests SET thread_id=? WHERE id=?', thread, thread).run();
  }
  const visited = [];
  bridge.fetch = async url => {
    const channel = new URL(url).pathname.split('/')[4]; visited.push(channel);
    return channel === 'thread-a' ? new Response(null, { status: 403 }) : Response.json([]);
  };
  const result = await bridge.poll();
  assert.deepEqual(result.errors, [{ channel_id: 'thread-a', status: 403 }]);
  assert.deepEqual(visited, ['200', 'thread-a', 'thread-b']);
  assert.equal(await bridge.sql('SELECT * FROM cursors WHERE channel_id=?', 'thread-a').first(), null);
});

test('reply waits for an in-flight thread creation instead of posting to the main channel', async () => {
  const { bridge, calls } = setup(); await bridge.poll();
  const id = 'message:100'; const claim = await bridge.tool('claim_request', { id });
  const args = { id, claim_token: claim.claim_token, name: 'Long task' };
  let release, started;
  const gate = new Promise(resolve => release = resolve);
  const reached = new Promise(resolve => started = resolve);
  const original = bridge.fetch;
  bridge.fetch = async (url, options) => {
    if (String(url).endsWith('/threads')) { started(); await gate; }
    return original(url, options);
  };
  const creating = bridge.tool('start_thread', args); await reached;
  await assert.rejects(bridge.tool('send_message', { delivery_id: 'test-final-send', complete: true, ...args, text: 'done' }), /in progress/);
  assert.equal((await bridge.get(id)).status, 'claimed');
  release(); await creating;
  await bridge.tool('send_message', { delivery_id: 'test-final-send', complete: true, ...args, text: 'done' });
  assert.ok(calls.at(-1).url.endsWith('/channels/400/messages'));
});

test('reply uses a thread created between the first read and acquisition of the send lock', async () => {
  const { bridge, calls } = setup(); await bridge.poll();
  const id = 'message:100'; const claim = await bridge.tool('claim_request', { id });
  const original = bridge.sql.bind(bridge);
  bridge.sql = (query, ...args) => {
    const stmt = original(query, ...args);
    if (query.startsWith('INSERT OR IGNORE INTO request_actions')) {
      const run = stmt.run.bind(stmt);
      stmt.run = async () => {
        await original("UPDATE requests SET thread_id='400', thread_state='created' WHERE id=?", id).run();
        return run();
      };
    }
    return stmt;
  };
  await bridge.tool('send_message', { delivery_id: 'test-final-send', complete: true, id, claim_token: claim.claim_token, text: 'done' });
  assert.ok(calls.at(-1).url.endsWith('/channels/400/messages'));
});

test('subscription verifies once, canonicalizes arguments, refreshes expiry, and survives a new instance', async () => {
  const { env, bridge, events, subscription, calls } = setup();
  const first = await events.handle('events/subscribe', { ...subscription, ttlMs: 1000 });
  const second = await events.handle('events/subscribe', { ...subscription, arguments: { user_id: '10', channel_id: '200' }, ttlMs: 2000 });
  assert.equal(first.id, second.id);
  assert.ok(Date.parse(second.refreshBefore) >= Date.parse(first.refreshBefore));
  assert.equal(calls.length, 1);
  const verification = calls[0];
  assert.equal(new Webhook(subscription.delivery.secret).verify(verification.options.body, verification.options.headers).type, 'verification');
  assert.equal(verification.options.redirect, 'manual');
  await bridge.poll();
  assert.equal((await new Events(env, events.fetch).deliver()).delivered, 1);
});

test('invalid callback challenge produces the documented error and cannot activate a subscription', async () => {
  const { events, subscription, bridge } = setup();
  events.fetch = async () => Response.json({ challenge: 'wrong' });
  await assert.rejects(events.handle('events/subscribe', subscription), error => error.rpcCode === -32015 && error.rpcData.reason === 'challenge_failed');
  assert.equal((await bridge.sql('SELECT COUNT(*) AS n FROM subscriptions').first()).n, 0);
});

test('invalid callback destinations and invalid signing keys are rejected before network access', async () => {
  const { events, subscription, calls } = setup();
  for (const url of ['http://chatgpt.com/a', 'https://127.0.0.1/a', 'https://chatgpt.com.evil.test/a', 'https://evil.test/a', 'https://chatgpt.com:8443/a', 'https://u:p@chatgpt.com/a', 'https://chatgpt.com/a#fragment', 'https://api.openai.com/a']) {
    await assert.rejects(events.handle('events/subscribe', { ...subscription, delivery: { ...subscription.delivery, url } }));
  }
  for (const secret of ['raw-secret', 'whsec_YQ==', `whsec_${Buffer.alloc(65).toString('base64')}`]) {
    await assert.rejects(events.handle('events/subscribe', { ...subscription, delivery: { ...subscription.delivery, secret } }));
  }
  assert.equal(calls.length, 0);
});

test('unauthorized subscription filters never create a subscription', async () => {
  const { events, subscription, calls } = setup();
  for (const args of [{ channel_id: 'other', user_id: '10' }, { channel_id: '200', user_id: 'other' }, { channel_id: '200', user_id: '10', extra: true }]) {
    await assert.rejects(events.handle('events/subscribe', { ...subscription, arguments: args }), /unauthorized filter/);
  }
  assert.equal(calls.length, 0);
});

test('no historical replay: only requests created during an active subscription are enqueued', async () => {
  const { events, subscription, bridge } = setup();
  await bridge.poll();
  await events.handle('events/subscribe', subscription);
  assert.equal((await events.deliver()).delivered, 0);
  await bridge.save('message:101', 'message', '200', '101', '10', { message: message('101') });
  assert.equal((await events.deliver()).delivered, 1);
  await bridge.sql('UPDATE subscriptions SET expires_at=0').run();
  await bridge.save('message:102', 'message', '200', '102', '10', { message: message('102') });
  await events.handle('events/subscribe', subscription);
  assert.equal((await events.deliver()).delivered, 0);
});

test('expiry and token revocation stop delivery; unsubscribe cancels pending deliveries permanently', async () => {
  const { env, events, subscription, bridge } = setup();
  await events.handle('events/subscribe', subscription); await bridge.poll();
  await bridge.sql('UPDATE subscriptions SET expires_at=0').run();
  assert.equal((await events.deliver()).delivered, 0);
  await events.handle('events/subscribe', subscription);
  env.MCP_TOKEN = 'rotated';
  assert.equal((await events.deliver()).delivered, 0);
  assert.equal((await bridge.sql('SELECT failed_reason FROM outbox').first()).failed_reason,'credential_rotated');
  await events.handle('events/subscribe', subscription);
  await bridge.save('message:105','message','200','105','10',{message:message('105')});
  const unsubscribe = { ...subscription, delivery: { mode: 'webhook', url: subscription.delivery.url } };
  await events.handle('events/unsubscribe', unsubscribe);
  await events.handle('events/unsubscribe', unsubscribe);
  await events.handle('events/subscribe', subscription);
  assert.equal((await events.deliver()).delivered, 0);
  assert.equal((await bridge.sql("SELECT failed_reason FROM outbox WHERE id='message:105'").first()).failed_reason, 'unsubscribed');
});

test('key rotation signs with both keys during the rotation window', async () => {
  const { events, subscription, bridge, calls } = setup();
  await events.handle('events/subscribe', subscription);
  const replacement = `whsec_${Buffer.alloc(32, 8).toString('base64')}`;
  await events.handle('events/subscribe', { ...subscription, delivery: { ...subscription.delivery, secret: replacement } });
  await bridge.poll(); await events.deliver();
  const sent = calls.at(-1).options;
  assert.equal(sent.headers['webhook-signature'].split(' ').length, 2);
  assert.equal(new Webhook(subscription.delivery.secret).verify(sent.body, sent.headers).eventId, 'message:100');
  assert.equal(new Webhook(replacement).verify(sent.body, sent.headers).eventId, 'message:100');
});

test('410 and 413 are terminal; transient failures stop after eight attempts', async () => {
  for (const status of [410, 413, 503]) {
    const { events, subscription, bridge } = setup();
    await events.handle('events/subscribe', subscription); await bridge.poll();
    let sends = 0; events.fetch = async () => { sends++; return new Response(null, { status }); };
    for (let attempt = 0; attempt < 10; attempt++) {
      await bridge.sql('UPDATE outbox SET next_at=0').run(); await events.deliver();
    }
    assert.equal(sends, status === 503 ? 8 : 1);
    assert.equal((await bridge.sql('SELECT failed_reason FROM outbox').first()).failed_reason, status === 503 ? 'attempts_exhausted' : `http_${status}`);
  }
});

test('changing the configured owner or channel hides historical requests and task threads', async () => {
  const { bridge, env, calls, incoming } = setup(); await bridge.poll();
  await bridge.sql("UPDATE requests SET thread_id='old-thread'").run();
  env.DISCORD_USER_ID = 'new-owner';
  const mismatch = /another bot, owner or scope/;
  await assert.rejects(bridge.tool('read_request', { id: 'message:100' }), mismatch);
  await assert.rejects(bridge.tool('inbox'), mismatch);
  env.DISCORD_USER_ID = '10'; env.DISCORD_CHANNEL_ID = 'new-channel';
  await assert.rejects(bridge.tool('read_request', { id: 'message:100' }), mismatch);
  incoming([]); calls.length = 0;
  await assert.rejects(bridge.poll(),mismatch);
  assert.equal(calls.length,0);
});

test('initial deployment without Discord settings stays idle and reports configuration pending', async () => {
  const env = { EVENTS_ENABLED: 'false', DISCORD_CHANNEL_ID: 'REPLACE_ME' };
  const bridge = new Bridge(env, async () => { throw new Error('Must not contact Discord'); });
  assert.deepEqual(await bridge.poll(), { disabled: true, reason: 'discord_not_configured' });
  const health = await worker.fetch(new Request('https://bridge/health'), env, { waitUntil() {} });
  assert.equal(health.status, 200);
  assert.equal((await health.json()).discord_configured, false);
  const response = await worker.fetch(new Request('https://bridge/interactions', { method: 'POST' }), env, { waitUntil() {} });
  assert.equal(response.status, 503);
});

test('guild mode discovers text, voice text and active forum threads, excluding other guilds and other authors', async () => {
  const { bridge, env } = setup();
  env.DISCORD_CHANNEL_MODE = 'guild'; env.DISCORD_GUILD_ID = 'guild'; delete env.DISCORD_CHANNEL_ID;
  const visited = [];
  bridge.fetch = async url => {
    const path = new URL(url).pathname;
    if (path.endsWith('/guilds/guild/channels')) return Response.json([
      { id: 'text', type: 0, guild_id: 'guild' }, { id: 'voice', type: 2, guild_id: 'guild' },
      { id: 'news', type: 5, guild_id: 'guild' }, { id: 'forum', type: 15, guild_id: 'guild' },
      { id: 'category', type: 4, guild_id: 'guild' }, { id: 'foreign', type: 0, guild_id: 'another' }
    ]);
    if (path.endsWith('/guilds/guild/threads/active')) return Response.json({ threads: [
      { id: 'thread', guild_id: 'guild', parent_id: 'forum' },
      { id: 'foreign-thread', guild_id: 'another', parent_id: 'forum' }
    ] });
    const channel = path.split('/')[4]; visited.push(channel);
    const id = String(1000 + ['news', 'text', 'thread', 'voice'].indexOf(channel) * 10);
    return Response.json([{ ...message(id), channel_id: channel }, { ...message(String(Number(id) + 1)), author: { id: 'outsider' } }]);
  };
  assert.equal((await bridge.poll()).inserted, 4);
  assert.deepEqual(visited, ['news', 'text', 'thread', 'voice']);
  const requests = await bridge.tool('inbox'); assert.equal(requests.length, 4);
  assert.equal((await bridge.get(requests[0].id)).scope_channel_id, 'guild:guild');
});

test('guild rotation covers all channels over successive ticks, despite an unreadable channel', async () => {
  const { bridge, env } = setup(); env.DISCORD_CHANNEL_MODE = 'guild'; env.DISCORD_GUILD_ID = 'guild';
  const channels = Array.from({ length: 25 }, (_, i) => ({ id: `channel-${String(i).padStart(2, '0')}`, type: 0 }));
  const visited = [];
  bridge.fetch = async url => {
    const path = new URL(url).pathname;
    if (path.endsWith('/guilds/guild/channels')) return Response.json(channels);
    if (path.endsWith('/threads/active')) return Response.json({ threads: [] });
    const channel = path.split('/')[4]; visited.push(channel);
    return channel === 'channel-00' ? new Response(null, { status: 403 }) : Response.json([]);
  };
  assert.equal((await bridge.poll()).errors[0].status, 403);
  await bridge.poll();
  assert.equal(new Set(visited).size, 25); assert.equal(visited.length, 40);
  assert.equal(await bridge.sql("SELECT * FROM cursors WHERE channel_id='channel-00'").first(), null);
});

test('guild slash commands accept configured users across channels and reject other guilds, DMs and unknown users', async () => {
  const { bridge, env } = setup(); env.DISCORD_CHANNEL_MODE = 'guild'; env.DISCORD_GUILD_ID = 'guild'; env.DISCORD_USER_IDS = 'friend';
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  env.DISCORD_PUBLIC_KEY = Buffer.from(await crypto.subtle.exportKey('raw', pair.publicKey)).toString('hex');
  const send = async (id, guild, user, channel) => {
    const body = JSON.stringify({ id, type: 2, application_id: '20', guild_id: guild, channel_id: channel, member: { user: { id: user } }, token: 'interaction-secret', data: { name: 'task', options: [{ name: 'text', value: 'hello' }] } });
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = Buffer.from(await crypto.subtle.sign('Ed25519', pair.privateKey, new TextEncoder().encode(timestamp + body))).toString('hex');
    return (await bridge.interaction(new Request('https://bridge/interactions', { method: 'POST', body, headers: { 'x-signature-ed25519': signature, 'x-signature-timestamp': timestamp } }))).json();
  };
  assert.equal((await send('200', 'guild', '10', 'first')).type, 5);
  assert.equal((await send('201', 'guild', 'friend', 'second')).type, 5);
  assert.equal((await send('202', 'other', '10', 'first')).data.flags, 64);
  assert.equal((await send('203', undefined, '10', 'dm')).data.flags, 64);
  assert.equal((await send('204', 'guild', 'outsider', 'first')).data.flags, 64);
  assert.equal((await bridge.tool('inbox')).length, 2);
});

test('additional users have separate subscriptions and removing a user revokes reads and pending events', async () => {
  const { env, events, subscription, bridge, calls } = setup();
  env.DISCORD_CHANNEL_MODE = 'guild'; env.DISCORD_GUILD_ID = 'guild'; env.DISCORD_USER_IDS = ' friend,friend, ';
  const definition = (await events.handle('events/list')).events[0];
  assert.deepEqual(definition.inputSchema.required, ['guild_id', 'user_id']);
  assert.deepEqual(definition.inputSchema.properties.user_id.enum, ['10', 'friend']);
  const ownerSubscription = { ...subscription, arguments: { guild_id: 'guild', user_id: '10' } };
  const friendSubscription = { ...subscription, arguments: { guild_id: 'guild', user_id: 'friend' } };
  const owner = await events.handle('events/subscribe', ownerSubscription);
  const friend = await events.handle('events/subscribe', friendSubscription);
  assert.notEqual(owner.id, friend.id);
  await assert.rejects(events.handle('events/subscribe', { ...friendSubscription, arguments: { guild_id: 'another', user_id: 'friend' } }), /unauthorized filter/);
  await bridge.save('message:100', 'message', 'first', '100', '10', { message: message() });
  await bridge.save('message:101', 'message', 'second', '101', 'friend', { message: { ...message('101'), author: { id: 'friend' } } });
  assert.equal((await bridge.tool('inbox')).length, 2);
  env.DISCORD_USER_IDS = '';
  assert.equal((await bridge.tool('inbox')).length, 1);
  await assert.rejects(bridge.tool('read_request', { id: 'message:101' }), /Request not found/);
  assert.equal((await events.deliver()).delivered, 1);
  assert.equal(calls.at(-1).options.headers['X-MCP-Subscription-Id'], owner.id);
  assert.equal(JSON.parse(calls.at(-1).options.body).data.user_id, '10');
  assert.equal(bridge.allowed({ author: { id: 'friend' } }), false);
});

test('setup validates the bot and guild, then upserts /task and /bridge without exposing secrets', async () => {
  const { bridge, env } = setup(); env.DISCORD_GUILD_ID = 'guild'; env.BRIDGE_COMMAND_OWNER = true;
  const calls = [];
  bridge.fetch = async (url, options) => {
    calls.push({ url, options });
    if (url.endsWith('/users/@me')) return Response.json({ id: '20', bot: true });
    if (url.endsWith('/guilds/guild')) return Response.json({ id: 'guild' });
    return Response.json({ id: 'command' });
  };
  assert.equal((await bridge.setupDiscord()).task_registered, false);
  assert.equal(calls.length, 2);
  const result = await bridge.setupDiscord({ register_task: true });
  assert.equal(result.task_registered, true); assert.equal(result.command_id, 'command');
  assert.equal(calls.at(-1).url, 'https://discord.com/api/v10/applications/20/guilds/guild/commands');
  assert.equal(calls.at(-1).options.method, 'POST');
  assert.deepEqual(calls.filter(c=>c.options.method==='POST').map(c=>JSON.parse(c.options.body).name), ['task','bridge']);
  assert.ok(!JSON.stringify(result).includes('secret'));
});

test('setup refuses a token for the wrong bot before making any registration writes', async () => {
  const { bridge, env } = setup(); env.DISCORD_GUILD_ID = 'guild'; env.BRIDGE_COMMAND_OWNER = true; let count = 0;
  bridge.fetch = async () => { count++; return Response.json({ id: 'another-bot', bot: true }); };
  await assert.rejects(bridge.setupDiscord({ register_task: true }), /does not match/);
  assert.equal(count, 1);
  await assert.rejects(bridge.setupDiscord({ register_task: true, guild_id: 'another' }), /Invalid setup options/);
});

test('setup endpoint requires the administration key; MCP authentication alone cannot register commands', async () => {
  const { env } = setup();
  for (const token of ['', env.MCP_TOKEN]) {
    const response = await worker.fetch(new Request('https://bridge/internal/setup', { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: '{"register_task":true}' }), env, { waitUntil() {} });
    assert.equal(response.status, 401);
  }
});


test('native-compatible fetchers are called without a class instance receiver', async () => {
  const { env } = setup();
  let calls = 0;
  const fetcher = async function () {
    assert.equal(this, undefined);
    calls++;
    return Response.json({ ok: true });
  };
  assert.deepEqual(await new Bridge(env, fetcher).discord('/users/@me'), { ok: true });
  assert.deepEqual(await (await new Events(env, fetcher).fetch('https://example.com')).json(), { ok: true });
  assert.equal(calls, 2);
});


test('attachments and webhook verification reject redirects without following them', async () => {
  const { env, bridge, subscription } = setup();
  const original = bridge.fetch;
  bridge.fetch = async (url, options) => {
    if (!url.startsWith('https://cdn.discordapp.com/')) return original(url, options);
    assert.equal(options.redirect, 'manual');
    return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/private' } });
  };
  await bridge.save('message:100', 'message', '200', '100', '10', { message: message() });
  await assert.rejects(bridge.tool('read_attachment', { id: 'message:100', attachment_id: 'pdf' }), /Attachment download failed/);
  const events = new Events(env, async (_url, options) => {
    assert.equal(options.redirect, 'manual');
    return new Response(null, { status: 302, headers: { location: 'https://untrusted.example/callback' } });
  });
  await assert.rejects(events.handle('events/subscribe', subscription), /Callback verification failed/);
});


test('event status is admin-only, excludes secrets, and reports only post-subscription deliveries', async () => {
  const { env, bridge, events, subscription } = setup();
  for (const token of ['', env.MCP_TOKEN]) {
    const response = await worker.fetch(new Request('https://bridge/internal/events', { headers: { authorization: `Bearer ${token}` } }), env, { waitUntil() {} });
    assert.equal(response.status, 401);
  }
  await bridge.save('message:old', 'message', '200', '99', '10', { message: message('99') });
  assert.equal((await events.status()).active_subscriptions, 0);
  await events.handle('events/subscribe', subscription);
  assert.equal((await events.status()).deliveries.pending, 0);
  await bridge.save('message:new', 'message', '200', '100', '10', { message: message() });
  const response = await worker.fetch(new Request('https://bridge/internal/events', { headers: { authorization: `Bearer ${env.POLL_TOKEN}` } }), env, { waitUntil() {} });
  assert.equal(response.status, 200); const status = await response.json();
  assert.equal(status.active_subscriptions, 1); assert.equal(status.deliveries.pending, 1);
  assert.deepEqual(status.callback_origins, ['https://chatgpt.com']);
  assert.deepEqual(status.subscribed_users, ['10']);
  const serialized = JSON.stringify(status);
  for (const sensitive of [subscription.delivery.secret, subscription.delivery.url, env.MCP_TOKEN, env.POLL_TOKEN]) assert.ok(!serialized.includes(sensitive));
  await events.deliver(); assert.equal((await events.status()).deliveries.delivered, 1);
  await events.handle('events/unsubscribe', subscription); assert.equal((await events.status()).active_subscriptions, 0);
});

test('unapproved OpenAI callback reports only its origin and sends no verification request', async () => {
  const { events, subscription, calls } = setup();
  const url = 'https://events.openai.com/private/callback?key=do-not-expose';
  await assert.rejects(events.handle('events/subscribe', { ...subscription, delivery: { ...subscription.delivery, url } }), error => {
    assert.equal(error.rpcData.callback_origin, 'https://events.openai.com');
    assert.equal(error.rpcData.reason, 'invalid_url');
    assert.ok(!JSON.stringify(error).includes('do-not-expose'));
    return true;
  });
  assert.equal(calls.length, 0);
  await assert.rejects(events.handle('events/subscribe', { ...subscription, delivery: { ...subscription.delivery, url: 'https://untrusted.example/private' } }), error => !error.rpcData.callback_origin);
});

test('subscription failures persist safe stages for admin diagnosis without changing the error', async () => {
  const { env, events, subscription, calls } = setup();
  const call = async (params, token = env.MCP_TOKEN) => worker.fetch(new Request('https://bridge/mcp', {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'events/subscribe', params })
  }), env, { waitUntil() {} });
  assert.equal((await call(subscription, 'wrong')).status, 401);
  assert.deepEqual((await events.diagnostics()).authenticated_subscription_attempts, []);
  const url = 'https://events.openai.com/private-path?key=private-query';
  const result = await (await call({ ...subscription, delivery: { ...subscription.delivery, url } })).json();
  assert.equal(result.error.code, -32015);
  assert.equal(result.error.data.callback_origin, 'https://events.openai.com');
  let rows = (await events.diagnostics()).authenticated_subscription_attempts;
  assert.equal(rows.length, 1); assert.equal(rows[0].stage, 'callback_url');
  assert.equal(rows[0].outcome, 'failed'); assert.equal(rows[0].reason, 'invalid_url');
  assert.equal(rows[0].callback_origin, 'https://events.openai.com');
  assert.ok(rows[0].finished_at >= rows[0].started_at); assert.equal(calls.length, 0);
  events.fetch = async () => new Response('private-response-content', { status: 403 });
  await assert.rejects(events.handle('events/subscribe', subscription), /Callback verification failed/);
  rows = (await events.diagnostics()).authenticated_subscription_attempts;
  assert.equal(rows[0].stage, 'callback_verification'); assert.equal(rows[0].callback_http_status, 403);
  assert.equal(rows[0].reason, 'challenge_failed');
  assert.equal((await events.status()).active_subscriptions, 0);
  const persisted = JSON.stringify((await env.DB.prepare('SELECT * FROM event_subscription_attempts').all()).results);
  for (const sensitive of [url, 'private-path', 'private-query', 'private-response-content', subscription.delivery.secret, env.MCP_TOKEN, env.POLL_TOKEN]) assert.ok(!persisted.includes(sensitive));
});

test('diagnostics bound retention, isolate principals, and distinguish successful subscriptions', async () => {
  const { env, events, subscription } = setup();
  for (let i = 0; i < 22; i++) await assert.rejects(events.handle('events/subscribe', { ...subscription, arguments: {} }));
  assert.equal((await events.diagnostics()).authenticated_subscription_attempts.length, 20);
  await events.handle('events/subscribe', subscription);
  let rows = (await events.diagnostics()).authenticated_subscription_attempts;
  assert.equal(rows.length, 20); assert.equal(rows[0].outcome, 'succeeded');
  assert.equal(rows[0].stage, 'complete'); assert.equal(rows[0].callback_http_status, 200);
  assert.equal(rows[0].error_code, null); assert.equal((await events.status()).active_subscriptions, 1);
  env.MCP_TOKEN = 'rotated';
  assert.deepEqual((await events.diagnostics()).authenticated_subscription_attempts, rows);
  env.DISCORD_USER_ID = 'changed-owner';
  assert.equal((await events.diagnostics()).available,false);
});

test('missing diagnostic storage cannot break a subscription or misreport diagnostics availability', async () => {
  const { env, events, subscription } = setup();
  await events.status(); // Bind this installation before simulating a storage failure.
  env.DB.db.exec('DROP TABLE event_subscription_attempts');
  await events.handle('events/subscribe', subscription);
  assert.equal((await events.status()).active_subscriptions, 1);
  assert.deepEqual((await events.status()).diagnostics, { available: false });
});

test('image reply uploads exact bytes with caption, original reference and no mentions', async () => {
  const { bridge, calls } = setup(); await bridge.poll();
  const id = 'message:100', claim = await bridge.tool('claim_request', { id });
  await bridge.tool('send_message', { delivery_id: 'test-final-send', complete: true, id, claim_token: claim.claim_token, ...imageArgs });
  const sent = calls.at(-1);
  assert.ok(sent.url.endsWith('/channels/200/messages'));
  assert.equal(sent.options.headers['Content-Type'], undefined);
  const wire = new Request(sent.url, sent.options);
  assert.match(wire.headers.get('content-type'), /^multipart\/form-data; boundary=/);
  const form = await wire.formData(), body = JSON.parse(form.get('payload_json'));
  assert.equal(body.content, imageArgs.text);
  assert.equal(body.message_reference.message_id, '100');
  assert.deepEqual(body.attachments, [{ id: 0, filename: 'image.png' }]);
  assert.deepEqual(body.allowed_mentions, { parse: [], replied_user: false });
  assert.equal(body.enforce_nonce, true);
  const file = form.get('files[0]');
  assert.equal(file.name, 'image.png'); assert.equal(file.type, 'image/png');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), png);
  assert.equal((await bridge.get(id)).status, 'done');
  assert.ok(!JSON.stringify(await bridge.get(id)).includes(imageArgs.files[0].data_base64));
  await assert.rejects(bridge.tool('send_message', { delivery_id: 'test-final-send', complete: true, id, claim_token: claim.claim_token, text: 'duplicate' }), /different content/);
});

test('image replies honor dedicated threads and interaction original-response edits', async () => {
  for (const source of ['thread', 'interaction']) {
    const { bridge, calls } = setup();
    const id = source === 'interaction' ? 'interaction:200' : 'message:100';
    if (source === 'interaction') await bridge.save(id, 'interaction', '200', null, '10', { message: { content: 'image' }, application_id: '20', interaction_token: 'test-only-token' });
    else await bridge.poll();
    const claim = await bridge.tool('claim_request', { id });
    if (source === 'thread') await bridge.tool('start_thread', { id, claim_token: claim.claim_token, name: 'Image' });
    await bridge.tool('send_message', { delivery_id: 'test-final-send', complete: true, id, claim_token: claim.claim_token, ...imageArgs, text: '' });
    const sent = calls.at(-1), form = sent.options.body;
    assert.equal(JSON.parse(form.get('payload_json')).content, '');
    assert.equal(JSON.parse(form.get('payload_json')).message_reference, undefined);
    assert.equal(form.get('files[0]').type, 'image/png');
    if (source === 'thread') assert.ok(sent.url.endsWith('/channels/400/messages'));
    else { assert.equal(sent.options.method, 'PATCH'); assert.ok(sent.url.endsWith('/messages/@original')); assert.ok(!(await bridge.get(id)).payload.includes('test-only-token')); }
  }
});

test('invalid image arguments cannot acquire the send lock or make external requests', async () => {
  const { bridge, calls } = setup(); await bridge.poll();
  const id = 'message:100', claim = await bridge.tool('claim_request', { id });
  const before = calls.length;
  for (const change of [
    { filename: '../image.png' }, { filename: 'image.jpg' }, { filename: 'bad\r\n.png' },
    { data_base64: 'https://example.com/image.png' }, { data_base64: 'data:image/png;base64,' + imageArgs.files[0].data_base64 },
    { data_base64: '<svg />' }, { data_base64: Buffer.from('<svg/>').toString('base64') },
    { data_base64: 'A'.repeat(4 * Math.ceil(8 * 1024 * 1024 / 3) + 4) },
    { data_base64: Buffer.alloc(8 * 1024 * 1024 + 1).toString('base64') }
  ]) {
    await assert.rejects(bridge.tool('send_message', { id, claim_token: claim.claim_token, delivery_id: 'test-final-send', complete: true,
      text: imageArgs.text, files: [{ ...imageArgs.files[0], ...change }] }));
    assert.equal((await bridge.get(id)).status, 'claimed');
  }
  await assert.rejects(bridge.tool('send_message', { id, claim_token: claim.claim_token, delivery_id: 'test-final-send', text: 'a'.repeat(32001) }));
  assert.equal(calls.length, before);
  await assert.rejects(bridge.tool('send_message', { delivery_id: 'test-final-send', complete: true, id, claim_token: 'wrong', ...imageArgs }), /Valid claim/);
  await bridge.tool('send_message', { delivery_id: 'test-final-send', complete: true, id, claim_token: claim.claim_token, ...imageArgs });
});

test('image and text replies share a single send lock, including ambiguous image failures', async () => {
  const { bridge, calls } = setup(); await bridge.poll();
  const id = 'message:100', claim = await bridge.tool('claim_request', { id });
  const args = { id, claim_token: claim.claim_token, ...imageArgs };
  const results = await Promise.allSettled([bridge.tool('send_message', { ...args, delivery_id: 'image-test-send', complete: true }), bridge.tool('send_message', { id, claim_token: args.claim_token, text: 'other answer', delivery_id: 'text-test-send', complete: true })]);
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(calls.filter(c => c.options.method === 'POST' && c.url.endsWith('/messages')).length, 1);
  const other = setup(); await other.bridge.poll();
  const otherClaim = await other.bridge.tool('claim_request', { id });
  const fetcher = other.bridge.fetch; other.bridge.fetch = (url, opts) => opts.method === 'POST' ? Promise.reject(new Error('unknown upload outcome')) : fetcher(url, opts);
  await assert.rejects(other.bridge.tool('send_message', { delivery_id: 'test-final-send', complete: true, ...args, claim_token: otherClaim.claim_token }), /unknown upload outcome/);
  assert.equal((await other.bridge.tool('list_sends'))[0].state, 'sending');
  assert.equal((await other.bridge.tool('claim_request', { id })).claimed, false);
  await assert.rejects(other.bridge.tool('send_message', { delivery_id: 'test-final-send', complete: true, ...args, claim_token: otherClaim.claim_token }), /unresolved/);
});

test('MCP bounds image request bodies even without a Content-Length header', async () => {
  const { env } = setup();
  const request = new Request('https://bridge/mcp', { method: 'POST', headers: { authorization: 'Bearer mcp-secret' }, body: ' '.repeat(12 * 1024 * 1024 + 1) });
  assert.equal((await worker.fetch(request, env, { waitUntil() {} })).status, 413);
  const malformed = new Request('https://bridge/mcp', { method: 'POST', headers: { authorization: 'Bearer mcp-secret' }, body: '{broken' });
  assert.equal((await worker.fetch(malformed, env, { waitUntil() {} })).status, 400);
});
