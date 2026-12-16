import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decideApproval } from '../src/approval.js';
import { Bridge, toolDefinitions } from '../src/worker.js';
import { D1 } from './helpers/d1.js';

async function setup(user = '10', source = 'message', channelOnly = false) {
  const env = { DB: new D1(), DISCORD_CHANNEL_MODE: 'guild', DISCORD_GUILD_ID: '100', DISCORD_USER_ID: '10', DISCORD_USER_IDS: '11', DISCORD_APPLICATION_ID: '20', DISCORD_BOT_TOKEN: 'test-only', MCP_TOKEN: 'test-only' };
  if (channelOnly) { env.DISCORD_CHANNEL_MODE = 'channel'; env.DISCORD_CHANNEL_ID = '200'; }
  const writes = [];
  const bridge = new Bridge(env, async (url, options = {}) => {
    const path = new URL(url).pathname.replace('/api/v10', '');
    const method = options.method || 'GET';
    if (method !== 'GET') {
      writes.push({ path, method, ...options });
      if (method === 'POST' && path.endsWith('/threads')) return Response.json({ id: '204' });
      if (path === '/guilds/100/channels' && method === 'POST') return Response.json({ id: '205', name: 'new' });
      if (['POST', 'PATCH'].includes(method) && (path.includes('/messages') || path.startsWith('/webhooks/'))) return Response.json({ id: '400' });
      return new Response(null, { status: 204 });
    }
    if (/^\/channels\/\d+$/.test(path)) return Response.json({ id: path.split('/').at(-1), guild_id: path.endsWith('/201') ? '999' : '100', type: path.endsWith('/202') ? 4 : 0 });
    if (path === '/guilds/100') return Response.json({ id: '100', name: 'Test server' });
    if (path === '/guilds/100/channels') return Response.json([{ id: '200', guild_id: '100', name: 'general', type: 0 }]);
    if (path === '/guilds/100/roles') return Response.json([{ id: '100', name: '@everyone' }, { id: '40', name: 'member', managed: false, permissions: '1024', position: 1 }, { id: '41', managed: true }]);
    if (path === '/guilds/100/members/20') return Response.json({ roles: ['40'] });
    if (/\/messages\/\d+$/.test(path)) return Response.json({ id: '400', author: { id: '20' } });
    if (path.endsWith('/messages')) return Response.json([]);
    throw new Error(`Unexpected mock request: ${method} ${path}`);
  });
  const id = 'message:300';
  await bridge.save(id, source, '200', source === 'message' ? '300' : null, user, { message: { content: 'Explicit test request', attachments: [] }, context: [], ...(source === 'interaction' ? { application_id: '20', interaction_token: 'test-interaction' } : {}) });
  const claim = await bridge.tool('claim_request', { id });
  if (source === 'message') {
    assert.equal(writes.length, 1);
    assert.equal(writes[0].path, `/channels/200/messages/300/reactions/${encodeURIComponent('👀')}/@me`);
    writes.length = 0; // Assertions below cover mutations made after the initial receipt.
  }
  const args = { id, claim_token: claim.claim_token };
  const call = (name, extra = {}) => bridge.tool(name, { ...args, ...extra });
  return { bridge, env, args, call, writes };
}

test('13 public tools classify administrative changes and file limits', () => {
  assert.equal(toolDefinitions.length, 13);
  assert.equal(toolDefinitions.find(t => t.name === 'administer').annotations.destructiveHint, true);
  assert.equal(toolDefinitions.find(t => t.name === 'inspect_bridge').annotations.readOnlyHint, true);
  assert.equal(toolDefinitions.find(t => t.name === 'send_message').inputSchema.properties.files.maxItems, 10);
});

test('server information exposes exact targets without Discord writes or credentials', async () => {
  const { call, writes } = await setup();
  const result = await call('server_info');
  assert.equal(result.guild_id, '100'); assert.equal(result.channels[0].id, '200');
  assert.deepEqual(result.bot_role_ids, ['40']); assert.equal(writes.length, 0);
  assert.ok(!JSON.stringify(result).includes('test-only'));
});

test('administrative operations use guild-scoped endpoints, reasons and history-preserving ban', async () => {
  const { bridge, call, writes } = await setup();
  const actions = [
    ['set_pin', { channel_id: '200', message_id: '301', pinned: true }, 'PUT', '/channels/200/messages/pins/301'],
    ['set_pin', { channel_id: '200', message_id: '301', pinned: false }, 'DELETE', '/channels/200/messages/pins/301'],
    ['create_channel', { name: 'new', type: 0, parent_id: '202' }, 'POST', '/guilds/100/channels'],
    ['set_member_role', { user_id: '30', role_id: '40', added: true }, 'PUT', '/guilds/100/members/30/roles/40'],
    ['set_member_role', { user_id: '30', role_id: '40', added: false }, 'DELETE', '/guilds/100/members/30/roles/40'],
    ['set_member_timeout', { user_id: '30', until: new Date(Date.now() + 60000).toISOString() }, 'PATCH', '/guilds/100/members/30'],
    ['set_member_timeout', { user_id: '30', until: '' }, 'PATCH', '/guilds/100/members/30'],
    ['set_member_ban', { user_id: '30', banned: true }, 'PUT', '/guilds/100/bans/30'],
    ['set_member_ban', { user_id: '30', banned: false }, 'DELETE', '/guilds/100/bans/30'],
    ['delete_message', { channel_id: '200', message_id: '302' }, 'DELETE', '/channels/200/messages/302']
  ];
  for (const [name, args, method, path] of actions) {
    const output = await call(name, { ...args, reason:'依頼された操作' });
    if (['set_member_role','set_member_timeout','set_member_ban','delete_message'].includes(name)) {
      assert.equal(output.approval_pending,true);
      const card = JSON.parse(writes.pop().body);
      await decideApproval(bridge,{channel_id:'200',message:{author:{id:'20'}},data:{custom_id:card.components[0].components[0].custom_id}},{id:'10'});
    } else assert.equal(output.applied,true);
    assert.equal(writes.at(-1).method, method); assert.equal(writes.at(-1).path, path);
    assert.equal(decodeURIComponent(writes.at(-1).headers['X-Audit-Log-Reason']), '依頼された操作');
  }
  assert.deepEqual(JSON.parse(writes[2].body), { name: 'new', type: 0, parent_id: '202' });
  assert.deepEqual(JSON.parse(writes[6].body), { communication_disabled_until: null });
  assert.deepEqual(JSON.parse(writes[7].body), { delete_message_seconds: 0 });
});

test('cross-guild targets, managed roles, protected users and invalid inputs cannot cause writes', async () => {
  const { call, writes } = await setup();
  const invalid = [
    ['set_pin', { channel_id: '201', message_id: '301', pinned: true }],
    ['delete_message', { channel_id: '200', message_id: '../anything' }],
    ['create_channel', { name: 'new', type: 0, parent_id: '201' }],
    ['create_channel', { name: 'new', type: 4, parent_id: '202' }],
    ['set_member_role', { user_id: '30', role_id: '41', added: true }],
    ['set_member_role', { user_id: '30', role_id: '100', added: true }],
    ['set_member_role', { user_id: '20', role_id: '40', added: true }],
    ['set_member_ban', { user_id: '10', banned: true }],
    ['set_member_timeout', { user_id: '30', until: new Date(Date.now() + 29 * 86400000).toISOString() }],
    ['set_pin', { channel_id: '200', message_id: '301', pinned: true, reason: '' }]
  ];
  for (const [name, args] of invalid) await assert.rejects(call(name, { reason: 'test', ...args }));
  assert.equal(writes.length, 0);
  const friend = await setup('11');
  for (const [name, args] of invalid) await assert.rejects(friend.call(name, { reason: 'test', ...args }), /Only the configured owner/);
  await assert.rejects(friend.call('server_info'), /Only the configured owner/);
  assert.equal(friend.writes.length, 0);
});

test('single-channel mode denies other channels and creation', async () => {
  const { bridge, writes } = await setup('10','message',true);
  await bridge.save('new', 'message', '200', '303', '10', { message: {} });
  const claim = await bridge.tool('claim_request', { id: 'new' });
  const args = { id: 'new', claim_token: claim.claim_token, reason: 'test' };
  await assert.rejects(bridge.tool('delete_message', { ...args, channel_id: '203', message_id: '304' }), /outside configured scope/);
  await assert.rejects(bridge.tool('create_channel', { ...args, name: 'new', type: 0, parent_id: '' }), /server-wide/);
  assert.deepEqual(writes.map(w=>[w.method, decodeURIComponent(w.path)]), [['PUT','/channels/200/messages/303/reactions/👀/@me']]);
});

test('identical and concurrent creates produce only one Discord channel', async () => {
  const { call, writes } = await setup();
  const args = { name: 'new', type: 0, parent_id: '', reason: 'test' };
  const results = await Promise.allSettled([call('create_channel', args), call('create_channel', args)]);
  assert.ok(results.some(r => r.status === 'fulfilled'));
  assert.equal(writes.length, 1);
  assert.equal((await call('create_channel', args)).already_applied, true);
  assert.equal(writes.length, 1);
});

test('uncertain writes block retries, replies, thread creation and later reclaim', async () => {
  const { bridge, call, args } = await setup();
  const original = bridge.fetch;
  let attempts = 0;
  bridge.fetch = async (url, options) => {
    if (options.method === 'DELETE') { attempts++; throw new Error('timeout'); }
    return original(url, options);
  };
  const target = { channel_id: '200', message_id: '301', reason: 'test' };
  const proposal = await call('delete_message',target);
  await assert.rejects(decideApproval(bridge,{channel_id:'200',message:{author:{id:'20'}},
    data:{custom_id:'bridge:approve:'+proposal.approval_id}},{id:'10'}), /timeout/);
  await assert.rejects(call('delete_message', target), /uncertain/);
  await assert.rejects(call('send_message', { delivery_id: 'test-final-send', complete: true, text: 'Done' }), /in progress/);
  await assert.rejects(call('start_thread', { name: 'Work' }), /reconciliation/);
  await bridge.sql('UPDATE requests SET lease_until=0 WHERE id=?', args.id).run();
  assert.equal((await bridge.tool('claim_request', { id: args.id })).claimed, false);
  assert.equal(attempts, 1);
});

test('explicit permission rejection records failure and permits an explanatory final reply', async () => {
  const { bridge, call, args } = await setup();
  const original = bridge.fetch;
  bridge.fetch = (url, options) => options.method === 'DELETE' ? Promise.resolve(new Response(null, { status: 403 })) : original(url, options);
  const target = { channel_id: '200', message_id: '301', reason: 'test' };
  const proposal = await call('delete_message',target);
  await assert.rejects(decideApproval(bridge,{channel_id:'200',message:{author:{id:'20'}},
    data:{custom_id:'bridge:approve:'+proposal.approval_id}},{id:'10'}), /403/);
  assert.equal((await bridge.sql('SELECT state FROM request_actions WHERE request_id=?', args.id).first()).state, 'failed');
  await assert.rejects(call('delete_message', target), /Previous action failed/);
  await call('send_message', { delivery_id: 'test-final-send', complete: true, text: '権限不足で削除できませんでした' });
  assert.equal((await bridge.get(args.id)).status, 'done');
});

test('claim expiry during target checks prevents the external mutation', async () => {
  const { bridge, call, args, writes } = await setup();
  const original = bridge.fetch;
  bridge.fetch = async (...params) => { await bridge.sql('UPDATE requests SET lease_until=0 WHERE id=?', args.id).run(); return original(...params); };
  await assert.rejects(call('delete_message', { channel_id: '200', message_id: '301', reason: 'test' }), /expired/);
  assert.equal(writes.length, 0);
});

test('reactions only touch original request or final reply and can mark completed requests', async () => {
  const { call, writes } = await setup('11');
  const seen = { target: 'request', emoji: '👀', added: true };
  await call('set_reaction', seen);
  assert.ok(writes[0].path.endsWith('/300/reactions/%F0%9F%91%80/@me'));
  assert.equal((await call('set_reaction', seen)).already_applied, true);
  await call('send_message', { delivery_id: 'test-final-send', complete: true, text: 'Done' });
  await call('set_reaction', { target: 'reply', emoji: '✅', added: true });
  assert.ok(writes.at(-1).path.includes('/messages/400/reactions/'));
  await call('set_reaction', { target: 'request', emoji: '👀', added: false });
  assert.equal(writes.at(-1).method, 'DELETE');
});

async function longRequest(source = 'message') {
  const f = await setup('10', source);
  await f.bridge.sql('UPDATE requests SET first_claimed_at=? WHERE id=?', Date.now() - 60000, f.args.id).run();
  return f;
}

test('progress is updated and replaced by the final reply in the same message', async () => {
  for (const source of ['message', 'interaction']) {
    const { bridge, call, args, writes } = await longRequest(source);
    await call('update_progress', { text: '作業中' });
    assert.equal((await bridge.get(args.id)).progress_id, '400');
    await call('update_progress', { text: '確認中' });
    await call('send_message', { delivery_id: 'test-final-send', complete: true, text: '完了' });
    assert.deepEqual(writes.map(w => w.method), source === 'message' ? ['POST', 'PATCH', 'PATCH'] : ['PATCH', 'PATCH', 'PATCH']);
    assert.ok(writes[1].path.endsWith(source === 'message' ? '/messages/400' : '/messages/@original'));
    assert.equal(writes[1].path, writes[2].path);
    assert.deepEqual(JSON.parse(writes[2].body).allowed_mentions, { parse: [], replied_user: false });
    assert.equal((await bridge.get(args.id)).status, 'done');
  }
});

test('progress stays on the original while the final answer follows the created thread', async () => {
  const a = await longRequest();
  await a.call('start_thread', { name: 'Work' });
  await a.call('update_progress', { text: 'Working' });
  assert.equal(a.writes.at(-1).path, '/channels/200/messages');
  assert.equal(JSON.parse(a.writes.at(-1).body).message_reference.message_id, '300');
  await a.call('send_message', { delivery_id: 'thread-answer', text: 'Done' });
  assert.equal(a.writes.at(-1).path, '/channels/204/messages');
  const b = await longRequest();
  await b.call('update_progress', { text: 'Working' });
  assert.equal((await b.call('start_thread', { name: 'Work' })).thread_id, '204');
});

test('a progress call with a stale initial row updates the newly created message', async () => {
  const { bridge, call, writes } = await longRequest();
  const original = bridge.fetch;
  let release, reached;
  const waiting = new Promise(resolve => { reached = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  let first = true;
  bridge.fetch = async (url, options) => {
    if (!options.method && first) { first = false; reached(); await gate; }
    return original(url, options);
  };
  const stale = call('update_progress', { text: 'Later progress' });
  await waiting;
  await call('update_progress', { text: 'First progress' });
  release(); await stale;
  assert.deepEqual(writes.map(w => w.method), ['POST', 'PATCH']);
  assert.equal(writes[1].path, '/channels/200/messages/400');
});

test('in-flight actions exclude concurrent replies and thread creation', async () => {
  const { bridge, call, writes } = await setup();
  const original = bridge.fetch;
  let release, reached;
  const waiting = new Promise(resolve => { reached = resolve; });
  const gate = new Promise(resolve => { release = resolve; });
  bridge.fetch = async (url, options) => {
    if (options.method === 'PUT') { reached(); await gate; }
    return original(url, options);
  };
  const pending = call('set_pin', { channel_id: '200', message_id: '301', pinned: true, reason: 'test' });
  await waiting;
  await assert.rejects(call('send_message', { delivery_id: 'test-final-send', complete: true, text: 'Done' }), /in progress/);
  await assert.rejects(call('start_thread', { name: 'Work' }), /reconciliation/);
  release(); await pending;
  await call('send_message', { delivery_id: 'test-final-send', complete: true, text: 'Done' });
  assert.deepEqual(writes.map(w => w.method), ['PUT', 'POST']);
});

test('edit earlier reply requires same requester and Bot authorship and preserves attachments', async () => {
  const { bridge, call, writes } = await setup();
  await bridge.save('earlier', 'message', '200', '299', '10', { message: {} });
  await bridge.sql("UPDATE requests SET status='done', reply_id='399' WHERE id='earlier'").run();
  await call('edit_reply', { target_id: 'earlier', text: 'Corrected' });
  assert.equal(writes.at(-1).path, '/channels/200/messages/399');
  const body = JSON.parse(writes.at(-1).body);
  assert.equal(body.attachments, undefined); assert.deepEqual(body.allowed_mentions.parse, []);
  assert.equal((await bridge.get('earlier')).reply_text, 'Corrected');
  await bridge.sql("UPDATE requests SET user_id='11' WHERE id='earlier'").run();
  await assert.rejects(call('edit_reply', { target_id: 'earlier', text: 'Wrong user' }), /this requester/);
  await bridge.sql("UPDATE requests SET user_id='10' WHERE id='earlier'").run();
  const original = bridge.fetch;
  bridge.fetch = (url, options) => String(url).endsWith('/messages/399') ? Promise.resolve(Response.json({ author: { id: '99' } })) : original(url, options);
  await assert.rejects(call('edit_reply', { target_id: 'earlier', text: 'Wrong author' }), /Bot own/);
  assert.equal(writes.length, 1);
});

test('multiple attachments preserve exact PDF/image bytes and can replace progress', async () => {
  const { call, writes } = await longRequest();
  const pdf = readFileSync(new URL('./fixtures/paper.pdf', import.meta.url));
  const png = readFileSync(new URL('./fixtures/pixel.png', import.meta.url));
  await call('update_progress', { text: 'Generating' });
  await call('send_message', { delivery_id: 'test-final-send', complete: true, text: 'Files', files: [
    { filename: 'paper.pdf', data_base64: pdf.toString('base64') },
    { filename: 'first.png', data_base64: png.toString('base64') },
    { filename: 'second.png', data_base64: png.toString('base64') }
  ] });
  const { body, path, method } = writes.at(-1);
  assert.equal(path, '/channels/200/messages/400'); assert.equal(method, 'PATCH');
  const payload = JSON.parse(body.get('payload_json'));
  assert.deepEqual(payload.attachments, [{ id: 0, filename: 'paper.pdf' }, { id: 1, filename: 'first.png' }, { id: 2, filename: 'second.png' }]);
  for (const [i, expected] of [pdf, png, png].entries()) assert.deepEqual(Buffer.from(await body.get(`files[${i}]`).arrayBuffer()), expected);
  assert.equal(body.get('files[0]').type, 'application/pdf');
});

test('invalid or oversized attachment sets do not consume the claim or write to Discord', async () => {
  const { call, writes, bridge, args } = await setup();
  const file = { filename: 'file.txt', data_base64: 'aGk=' };
  const large = Buffer.alloc(5 * 1024 * 1024).toString('base64');
  for (const files of [[], Array(11).fill(file), [file, { ...file, filename: 'FILE.txt' }], [{ ...file, filename: '../file.txt' }], [{ ...file, data_base64: 'https://example.com/file' }], [{ ...file, filename: 'wrong.png' }], [{ ...file, data_base64: large }, { filename: 'second.txt', data_base64: large }]]) await assert.rejects(call('send_message', { delivery_id: 'test-final-send', complete: true, text: '', files }));
  assert.equal(writes.length, 0); assert.equal((await bridge.get(args.id)).status, 'claimed');
});
