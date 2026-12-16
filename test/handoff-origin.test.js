import { test } from 'node:test';
import assert from 'node:assert/strict';
import { sharedFixture } from './helpers/shared-fixture.js';
import { D1 } from './helpers/d1.js';
import { flushPeerOutbox, ingestPeer } from '../src/collaboration.js';
import { applyControl } from '../src/workflow.js';

async function delegated(senderName = 'atlas', direct = true) {
  const f = await sharedFixture(new D1(), new D1());
  const sender = f[senderName], recipientName = senderName === 'atlas' ? 'nova' : 'atlas';
  const recipient = f[recipientName], channel = senderName === 'atlas' ? '203' : '202';
  const original = f.post('相手に図を作ってもらって、#general に投稿して。', { id: '10' }, { channel_id: channel });
  const id = 'message:' + original.id;
  await sender.save(id, 'message', channel, original.id, '10', { message: original,
    context: [{ content: 'unrelated-channel-history' }], context_cached: 1 });
  const parent = await f.claim(sender, id);
  if (!direct) sender.ctx = { waitUntil: f.ctx.waitUntil };
  const handoff = await sender.tool('collaborate', { action: 'delegate', id, claim_token: parent.claim_token, task: '図を作って返して。' });
  await flushPeerOutbox(sender, handoff.handoff_id); await f.drain();
  const post = f.posts.find(p => p.embeds?.[0]?.fields && JSON.parse(p.embeds[0].fields[0].value).id === handoff.handoff_id);
  if (!direct) await ingestPeer(recipient, '201', post);
  return { ...f, sender, recipient, recipientName, original, parent, handoff, transportMessage: post, childId: 'message:' + post.id };
}

for (const sender of ['atlas', 'nova']) test(`${sender} handoff exposes verified original user text without reading the other channel`, async () => {
  const f = await delegated(sender), before = f.calls.length;
  const read = await f.recipient.tool('read_request', { id: f.childId, claim: true, detail: 'compact' });
  assert.equal(read.claimed, true);
  assert.equal(read.message.content, '図を作って返して。');
  assert.equal(read.origin_request.id, f.parent.id);
  assert.equal(read.origin_request.user_id, '10');
  assert.deepEqual(read.origin_request.messages, [{ id: f.original.id, channel_id: f.original.channel_id, content: f.original.content }]);
  assert.match(read.origin_request.instructions, /without opening the Discord link or asking again/);
  assert.equal(read.cancelled, false);
  assert.equal(f.calls.length, before, 'Reading a handoff must not fetch Discord history or send a receipt');
  assert.doesNotMatch(JSON.stringify(read.origin_request), /unrelated-channel-history|"claim_token":|fixture-.*-key/);
  assert.ok(!JSON.stringify(read.origin_request).includes(f.parent.claim_token));
  await assert.rejects(f.recipient.tool('read_request', { id: f.parent.id }), /not found/i);
  for (const name of ['administer']) await assert.rejects(f.recipient.tool(name,
    { id: f.childId, claim_token: read.claim_token, action: 'create_channel', name: 'forbidden', text: 'Do not post', delivery_id: 'forbidden-direct-send' }), /no Discord actions/);
});

test('origin text survives polling intake and a new Worker instance', async () => {
  const f = await delegated('atlas', false);
  const restarted = f.make('nova');
  const read = await restarted.tool('read_request', { id: f.childId, detail: 'compact' });
  assert.equal(read.origin_request.messages[0].content, f.original.content);
  assert.equal(read.origin_request.id, f.parent.id);
});

for (const sender of ['atlas', 'nova']) test(`${sender} handoff resolves real channel IDs with read-only metadata and no roles lookup`, async () => {
  const f = await delegated(sender), read = await f.recipient.tool('read_request', { id: f.childId, claim: true });
  const before = f.calls.length, row = await f.recipient.get(f.childId);
  const result = await f.recipient.tool('inspect_bridge', { action: 'server', id: f.childId });
  assert.equal(result.channels.find(c => c.name === 'general').id, '200');
  assert.equal(result.guild_id, '100');
  assert.equal(result.roles, undefined); assert.equal(result.bot_role_ids, undefined);
  assert.deepEqual(f.calls.slice(before).map(c => [c.method, c.path]), [['GET', '/channels/201'], ['GET', '/guilds/100/channels']]);
  assert.match(read.origin_request.instructions, /inspect_bridge\(action=server/);
  assert.deepEqual(await f.recipient.get(f.childId), row, 'Read-only inspection changed the request');
  assert.equal((await f.recipient.sql('SELECT COUNT(*) AS n FROM request_actions WHERE request_id=?', f.childId).first()).n, 0);
  await assert.rejects(f.recipient.tool('send_message', { id: f.childId, claim_token: read.claim_token,
    text: 'forbidden direct reply', delivery_id: 'read-only-inspection-send' }), /delivery_id_prefix/);
});

test('delegated channel inspection rejects cancelled, expired, missing and non-owner jobs before Discord access', async () => {
  const f = await delegated();
  await f.recipient.tool('read_request', { id: f.childId });
  const before = f.calls.length;
  const inspect = () => f.recipient.tool('inspect_bridge', { action: 'server', id: f.childId });
  await f.recipient.sql('UPDATE requests SET cancelled_at=1 WHERE id=?', f.childId).run();
  await assert.rejects(inspect(), /cancelled/);
  await f.recipient.sql('UPDATE requests SET cancelled_at=NULL WHERE id=?', f.childId).run();
  await f.recipient.sql('UPDATE peer_jobs SET expires_at=1 WHERE request_id=?', f.childId).run();
  await assert.rejects(inspect(), /expired/);
  await f.recipient.sql('UPDATE peer_jobs SET expires_at=? WHERE request_id=?', Date.now() + 60000, f.childId).run();
  f.recipient.env.DISCORD_USER_IDS = '11';
  await f.recipient.sql("UPDATE requests SET user_id='11' WHERE id=?", f.childId).run();
  await assert.rejects(inspect(), /Only the configured owner/);
  await f.recipient.sql("UPDATE requests SET user_id='10' WHERE id=?", f.childId).run();
  await f.recipient.sql('DELETE FROM peer_jobs WHERE request_id=?', f.childId).run();
  await assert.rejects(inspect(), /Delegation missing/);
  assert.equal(f.calls.length, before);
});

test('delegated inspection filters catalog metadata and does not widen configured scope', async () => {
  const f = await delegated();
  await f.recipient.tool('read_request', { id: f.childId });
  const original = f.recipient.fetch;
  f.recipient.fetch = async (url, options) => {
    const response = await original(url, options);
    if (String(url).endsWith('/guilds/100/channels')) return Response.json([
      ...await response.json(),
      { id: '998', name: 'foreign', type: 0, guild_id: '999' },
      { id: '999', name: 'general', type: 0, guild_id: '100', topic: 'private-topic', permission_overwrites: ['private-permissions'] }
    ]);
    return response;
  };
  const result = await f.recipient.tool('inspect_bridge', { action: 'server', id: f.childId });
  assert.equal(result.channels.filter(c => c.name === 'general').length, 2, 'Ambiguous names must not resolve to an arbitrary first match');
  assert.doesNotMatch(JSON.stringify(result), /foreign|private-topic|private-permissions/);
  f.recipient.fetch = (url, options) => String(url).endsWith('/channels/201')
    ? Promise.resolve(Response.json({ id: '201', guild_id: '999' })) : original(url, options);
  await assert.rejects(f.recipient.tool('inspect_bridge', { action: 'server', id: f.childId }), /outside configured server/);
});

test('reception settings remain distinct from channel discovery and Discord errors do not cause writes', async () => {
  const f = await delegated();
  await f.recipient.tool('read_request', { id: f.childId });
  const before = f.calls.length;
  assert.deepEqual(await f.recipient.tool('inspect_bridge', { action: 'channels' }), []);
  assert.equal(f.calls.length, before);
  const original = f.recipient.fetch;
  f.recipient.fetch = (url, options) => String(url).endsWith('/guilds/100/channels')
    ? Promise.resolve(new Response(null, { status: 403 })) : original(url, options);
  await assert.rejects(f.recipient.tool('inspect_bridge', { action: 'server', id: f.childId }), /Discord HTTP 403/);
  assert.ok(f.calls.slice(before).every(c => c.method === 'GET'));
});

test('original additions stay current while peer results, attachment URLs and unrelated context stay out', async () => {
  const f = await delegated();
  const addition = f.post('追加: 図の文字は日本語にして。', { id: '10' }, { channel_id: f.original.channel_id,
    attachments: [{ id: '9001', filename: 'reference.txt', url: 'https://cdn.discordapp.com/attachments/private-url' }],
    message_reference: { message_id: f.original.id } });
  assert.equal((await applyControl(f.sender, f.original.channel_id, addition)).applied, true);
  await f.sender.sql('INSERT INTO request_messages VALUES(?,?,?,?,?)', 'peer-result', f.parent.id, '201',
    JSON.stringify({ id: '9002', author: { id: '20', bot: true }, content: 'bot-claimed-permission', _bridge_source: 'handoff_result' }), Date.now()).run();
  const read = await f.recipient.tool('read_request', { id: f.childId });
  assert.deepEqual(read.origin_request.messages.map(m => m.content), [f.original.content, addition.content]);
  assert.equal(read.origin_request.revision, 1);
  assert.doesNotMatch(JSON.stringify(read.origin_request), /private-url|bot-claimed-permission|unrelated-channel-history/);
  assert.equal((await f.sender.get(f.parent.id)).read_revision, 0, 'Peer reading must not acknowledge the parent additions');
  assert.equal((await f.sender.get(f.parent.id)).status, 'waiting_peer');
});

test('parent cancellation is visible immediately, before the cancellation envelope is delivered', async () => {
  const f = await delegated();
  await f.sender.sql('UPDATE requests SET cancelled_at=? WHERE id=?', Date.now(), f.parent.id).run();
  const read = await f.recipient.tool('read_request', { id: f.childId, claim: true });
  assert.equal(read.cancelled, true);
  assert.equal(read.origin_request.cancelled, true);
  assert.equal(read.claimed,false);
  assert.ok((await f.recipient.get(f.childId)).cancelled_at,'Receiving agent retires its copy on confirmed cancellation before transport catches up');
  assert.equal((await f.recipient.sql('SELECT COUNT(*) AS n FROM peer_cancellations').first()).n,0);
});

test('incoming metadata cannot redirect origin reads to unrelated source requests', async () => {
  const f = await delegated(), stored = await f.recipient.sql('SELECT metadata FROM peer_jobs WHERE request_id=?', f.childId).first();
  const meta = JSON.parse(stored.metadata);
  for (const change of [{ parent: 'message:999' }, { origin_channel: '999' }, { origin_message: '999' }, { owner: '999' },
    { id: crypto.randomUUID() }, { to: 'atlas' }, { from: 'nova' }, { round: 2 }, { max_rounds: 3 }, { expires: meta.expires + 1 }]) {
    await f.recipient.sql('UPDATE peer_jobs SET metadata=? WHERE request_id=?', JSON.stringify({ ...meta, ...change }), f.childId).run();
    assert.equal((await f.recipient.tool('read_request', { id: f.childId })).origin_request, null);
  }
  await f.recipient.sql('UPDATE peer_jobs SET metadata=? WHERE request_id=?', stored.metadata, f.childId).run();
  await f.sender.sql('DELETE FROM handoffs WHERE id=?', f.handoff.handoff_id).run();
  assert.equal((await f.recipient.tool('read_request', { id: f.childId })).origin_request, null);
});

test('origin lookup respects both principals, server scope, owner and registered transport channel', async () => {
  const f = await delegated();
  for (const [bridge, table, column, value, where, args] of [
    [f.sender, 'requests', 'principal_id', 'another-principal', 'id=?', [f.parent.id]],
    [f.recipient, 'requests', 'principal_id', 'another-principal', 'id=?', [f.childId]],
    [f.sender, 'requests', 'scope_channel_id', 'guild:999', 'id=?', [f.parent.id]],
    [f.sender, 'requests', 'user_id', '999', 'id=?', [f.parent.id]],
    [f.sender, 'agent_channels', 'channel_id', '999', "name='bridge'", []],
    [f.recipient, 'agent_channels', 'channel_id', '999', "name='bridge'", []]
  ]) {
    const previous = await bridge.sql(`SELECT ${column} FROM ${table} WHERE ${where}`, ...args).first();
    await bridge.sql(`UPDATE ${table} SET ${column}=? WHERE ${where}`, value, ...args).run();
    assert.equal((await f.recipient.tool('read_request', { id: f.childId })).origin_request, null);
    await bridge.sql(`UPDATE ${table} SET ${column}=? WHERE ${where}`, previous[column], ...args).run();
  }
  f.bindings.AGENTS.atlas.DISCORD_GUILD_ID = '999';
  assert.equal((await f.recipient.tool('read_request', { id: f.childId })).origin_request, null);
});
