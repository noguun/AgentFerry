import { test } from 'node:test';
import assert from 'node:assert/strict';
import shared from '../src/shared.js';
import { sharedFixture } from './helpers/shared-fixture.js';
import { D1 } from './helpers/d1.js';
import { flushPeerOutbox, ingestPeer } from '../src/collaboration.js';
import { applyControl } from '../src/workflow.js';

const inline = (name = 'figure.txt', text = 'real result bytes') => ({ filename: name, data_base64: btoa(text) });

function changeOrigin(f, content) {
  const message = f.post(content, {id:'10'}, {channel_id:'200', message_reference:{message_id:f.parent.read.message.id}});
  return applyControl(f.sender, '200', message);
}

test('only the live claimant can acknowledge additions, including after a reclaim', async () => {
  const f = await sharedFixture(new D1(), new D1()), sender = f.nova, parent = await f.create(sender);
  const viewer = f.make('nova');
  assert.ok((await changeOrigin({...f, sender, parent}, '追加：日曜に変更')).applied);
  const read = await viewer.tool('read_request', {id:parent.id, claim:false});
  assert.match(read.message.content, /日曜/);
  const send = {id:parent.id, claim_token:parent.claim_token, text:'土曜に集合', delivery_id:'meeting-answer'};
  await assert.rejects(sender.tool('send_message', send), /additions/);
  await sender.tool('read_request', {id:parent.id, claim_token:parent.claim_token});
  await sender.sql('UPDATE requests SET lease_until=0 WHERE id=?', parent.id).run();
  const next = await viewer.tool('claim_request', {id:parent.id});
  await assert.rejects(sender.tool('read_request', {id:parent.id, claim_token:parent.claim_token}), /claim/i);
  await assert.rejects(viewer.tool('send_message', {...send, claim_token:next.claim_token}), /additions/);
  await viewer.tool('read_request', {id:parent.id, claim_token:next.claim_token});
  assert.ok((await viewer.tool('send_message', {...send, claim_token:next.claim_token, text:'日曜に集合'})).message_id);
});

for (const [sender, change] of [['nova','止めて'], ['atlas','追加：日曜に変更']]) {
  test(`a ${sender} origin change during return file staging prevents queueing stale results`, async () => {
    const f = await setup(sender), original = f.recipient.sql.bind(f.recipient);
    f.recipient.sql = (sql, ...params) => {
      const statement = original(sql, ...params);
      if (sql.startsWith("UPDATE file_uploads SET state='ready'")) {
        const save = statement.run;
        statement.run = async () => {
          const result = await save();
          assert.ok((await changeOrigin(f, change)).applied);
          return result;
        };
      }
      return statement;
    };
    const args = {action:'return', id:f.child.id, claim_token:f.child.claim_token, result:'旧案', files:[inline()]};
    await assert.rejects(f.recipient.tool('collaborate', args), /original request/i);
    assert.equal(await f.recipient.sql("SELECT id FROM peer_outbox WHERE kind='result'").first(), null);
    assert.equal(await f.recipient.sql("SELECT id FROM file_uploads WHERE token_hash='internal-peer'").first(), null);
    assert.equal((await f.recipient.get(f.child.id)).status, 'claimed');
    if (change.startsWith('追加')) {
      await f.make(f.recipientName).tool('read_request', {id:f.child.id});
      await assert.rejects(f.recipient.tool('collaborate', {...args, files:[]}), /additions/i);
      await f.recipient.tool('read_request', {id:f.child.id, claim_token:f.child.claim_token});
      assert.ok((await f.recipient.tool('collaborate', {...args, result:'日曜の案', files:[]})).result_queued);
    }
  });
}

test('a queued result superseded before transport reopens the same child and only sends the revised result', async () => {
  const f = await setup(), args = {action:'return', id:f.child.id, claim_token:f.child.claim_token, result:'旧案', files:[inline()]};
  await f.recipient.tool('collaborate', args);
  assert.ok((await changeOrigin(f, '追加：日曜に変更')).applied);
  assert.equal((await flushPeerOutbox(f.recipient, f.handoff.handoff_id)).sent, 0);
  assert.equal((await f.recipient.get(f.child.id)).status, 'pending');
  assert.equal(await f.recipient.sql("SELECT id FROM file_uploads WHERE token_hash='internal-peer'").first(), null);
  const revised = await f.claim(f.recipient, f.child.id);
  assert.match(revised.read.origin_request.messages.at(-1).content, /日曜/);
  await f.recipient.tool('collaborate', {...args, claim_token:revised.claim_token, result:'日曜の案', files:[]});
  await flushPeerOutbox(f.recipient, f.handoff.handoff_id); await f.drain();
  assert.deepEqual(f.posts.filter(p=>p.embeds?.[0]?.title.endsWith('作業結果')).map(p=>p.embeds[0].description), ['日曜の案']);
  assert.equal((await f.sender.get(f.parent.id)).status, 'pending');
});

test('a stopped origin blocks the queued result after file preparation and prior to the Discord POST', async () => {
  const f = await setup('nova');
  await f.recipient.tool('collaborate', {action:'return', ...f.child, result:'返却予定', files:[inline()]});
  const original = f.recipient.sql.bind(f.recipient);
  f.recipient.sql = (sql, ...params) => {
    const statement = original(sql, ...params);
    if (sql.startsWith('SELECT size,content_hash FROM file_uploads')) {
      const read = statement.first;
      statement.first = async () => {
        const metadata = await read();
        assert.ok((await changeOrigin(f, '止めて')).applied);
        return metadata;
      };
    }
    return statement;
  };
  await flushPeerOutbox(f.recipient, f.handoff.handoff_id);
  assert.equal((await original("SELECT state FROM peer_outbox WHERE kind='result'").first()).state, 'cancelled');
  assert.equal(await original("SELECT id FROM file_uploads WHERE token_hash='internal-peer'").first(), null);
  assert.ok(!f.posts.some(p=>p.embeds?.[0]?.title.endsWith('作業結果')));
});

test('a legacy queued result with no frozen revision reacquires its original job after an addition', async () => {
  const f = await setup(), bot = f.recipient;
  await bot.tool('collaborate', {action:'return',id:f.child.id,claim_token:f.child.claim_token,result:'旧案'});
  await bot.sql("UPDATE peer_outbox SET payload=json_remove(payload,'$._origin_revision') WHERE kind='result'").run();
  assert.ok((await changeOrigin(f, '追加：日程を変更')).applied);
  // v0.9.0 could advance this field via inspection even after the result was queued.
  await bot.sql("UPDATE requests SET payload=json_set(payload,'$.origin_read_revision',1) WHERE id=?", f.child.id).run();
  assert.equal((await flushPeerOutbox(bot, f.handoff.handoff_id)).sent, 0);
  assert.equal((await bot.get(f.child.id)).status, 'pending');
});

test('an uncertain return preserves its original job and reconciles the actual envelope without another POST', async () => {
  const f = await setup(), bot = f.recipient, original = bot.fetch, jobId = f.handoff.handoff_id + ':result';
  await bot.tool('collaborate', {action:'return', ...f.child, result:'成果物', files:[inline()]});
  let posts = 0, hideMessage = true;
  bot.fetch = async (url, options = {}) => {
    const response = await original(url, options);
    if (new URL(url).pathname.endsWith('/channels/201/messages')) {
      if (options.method === 'POST') { posts++; throw new Error('Lost response'); }
      if (hideMessage) return Response.json([]);
    }
    return response;
  };
  const flush = async () => {
    await bot.sql('UPDATE peer_outbox SET lease_until=0 WHERE id=?', jobId).run();
    await flushPeerOutbox(bot, f.handoff.handoff_id);
    return bot.sql('SELECT state,last_error,message_id FROM peer_outbox WHERE id=?', jobId).first();
  };
  assert.equal((await flush()).last_error, 'result_needs_reconciliation');
  assert.ok((await changeOrigin(f, '追加：条件を変更')).applied);
  assert.equal((await flush()).last_error, 'result_needs_reconciliation');
  assert.equal((await bot.get(f.child.id)).status, 'done');
  hideMessage = false;
  const confirmed = await flush(); await f.drain();
  assert.equal(confirmed.state, 'sent');
  assert.equal(confirmed.message_id, f.posts.find(p=>p.embeds?.[0]?.title.endsWith('作業結果')).id);
  assert.equal(posts, 1);
});
async function setup(senderName = 'atlas', preset = true) {
  const f = await sharedFixture(new D1(), new D1());
  const sender = f[senderName], recipientName = senderName === 'atlas' ? 'nova' : 'atlas', recipient = f[recipientName];
  const parent = await f.create(sender); await f.drain();
  const handoff = await sender.tool('collaborate', { action: 'delegate', id: parent.id, claim_token: parent.claim_token,
    task: '図を作ってgeneralへ投稿して', max_rounds: 3, ...(preset ? { delivery_channel_id: '200' } : {}) });
  await flushPeerOutbox(sender, handoff.handoff_id); await f.drain();
  const child = await f.claim(recipient, (await recipient.tool('inbox'))[0].id);
  const send = { id: child.id, claim_token: child.claim_token, delivery_id: child.read.origin_request.delivery?.delivery_id || 'ungranted-publish',
    text: '作成した図です', files: [inline()], complete: true };
  const publications = () => f.posts.filter(p => p.channel_id === '200' && p.author?.id === recipient.env.DISCORD_APPLICATION_ID);
  return { ...f, sender, recipient, recipientName, parent, handoff, child, send, publications };
}

for (const senderName of ['atlas', 'nova']) test(`${senderName} delegates publication through the peer Bot and receives one verified receipt`, async () => {
  const f = await setup(senderName);
  assert.equal(f.child.read.origin_request.delivery.channel_id, '200');
  const sent = await f.recipient.tool('send_message', f.send);
  assert.equal(sent.completed, true); assert.equal(sent.channel_id, '200');
  assert.equal(sent.handoff_id, f.handoff.handoff_id);
  assert.equal(f.publications().length, 1);
  const post = f.publications()[0];
  assert.equal(post.author.id, f.recipient.env.DISCORD_APPLICATION_ID);
  assert.equal(new TextDecoder().decode(f.binary.get(post.attachments[0].url)), 'real result bytes');
  assert.equal(post.message_reference, undefined, 'Do not reply to the internal #bridge transfer');
  assert.equal((await f.recipient.tool('send_message', f.send)).already_sent, true);
  await flushPeerOutbox(f.recipient, f.handoff.handoff_id); await f.drain();
  const resumed = await f.claim(f.sender, f.parent.id);
  assert.deepEqual(resumed.read.publications, [{ agent: f.recipientName, delivery_id: f.send.delivery_id, channel_id: '200', message_id: post.id,
    url: `https://discord.com/channels/100/200/${post.id}` }]);
  assert.match(resumed.read.publication_instructions, /Do not resend/);
  await f.sender.tool('complete_request', { id: resumed.id, claim_token: resumed.claim_token });
  assert.equal(f.publications().length, 1);
});

test('invalid delivery IDs, internal transport targets and unknown replies cannot publish', async () => {
  const f = await setup();
  for (const change of [{ delivery_id: 'new-publication-id' }, { channel_id: '201' }, { destination: 'channel', channel_id: '201' }, { reply_to: '999' }])
    await assert.rejects(f.recipient.tool('send_message', { ...f.send, ...change }));
  assert.equal(f.publications().length, 0);
  assert.equal((await f.recipient.sql('SELECT COUNT(*) AS n FROM message_sends').first()).n, 0);
  await assert.rejects(f.recipient.tool('administer', { action: 'create_channel', id: f.child.id, claim_token: f.child.claim_token, name: 'forbidden' }), /no Discord actions/);
});

test('default publication destinations reject foreign channels, #bridge and guest requests before creating work', async () => {
  const f = await sharedFixture(new D1(), new D1()), parent = await f.create(f.atlas); await f.drain();
  const args = { action: 'delegate', id: parent.id, claim_token: parent.claim_token, task: 'Publish' };
  await assert.rejects(f.atlas.tool('collaborate', { ...args, delivery_channel_id: '201' }), /outside #bridge/);
  await assert.rejects(f.atlas.tool('collaborate', { ...args, delivery_channel_id: 200 }), /Invalid delegated/);
  const original = f.atlas.fetch;
  f.atlas.fetch = (url, options) => String(url).endsWith('/channels/999')
    ? Promise.resolve(Response.json({ id: '999', guild_id: 'foreign', type: 0 })) : original(url, options);
  await assert.rejects(f.atlas.tool('collaborate', { ...args, delivery_channel_id: '999' }), /outside configured server/);
  f.atlas.env.DISCORD_USER_IDS = '11';
  await f.atlas.sql("UPDATE requests SET user_id='11' WHERE id=?", parent.id).run();
  await assert.rejects(f.atlas.tool('collaborate', { ...args, delivery_channel_id: '200' }), /Only the owner/);
  assert.equal((await f.atlas.sql('SELECT COUNT(*) AS n FROM handoffs').first()).n, 0);
});

test('live original additions must be read before publication', async () => {
  const f = await setup();
  const original = await f.sender.get(f.parent.id);
  const addition = f.post('追加: 文字を大きくして', { id: '10' }, { channel_id: original.channel_id, message_reference: { message_id: original.message_id } });
  assert.equal((await applyControl(f.sender, original.channel_id, addition)).applied, true);
  await assert.rejects(f.recipient.tool('send_message', f.send), /additions must be read/);
  assert.equal(f.publications().length, 0);
  const read = await f.recipient.tool('read_request', { id:f.child.id, claim_token:f.child.claim_token });
  assert.equal(read.origin_request.messages.at(-1).content, addition.content);
  assert.equal((await f.recipient.tool('send_message', f.send)).channel_id, '200');
});

test('parent cancellation and claim expiry just before POST prevent delegated publication', async () => {
  for (const change of ['cancel', 'lease']) {
    const f = await setup(), original = f.recipient.fetch;
    f.recipient.fetch = async (url, options) => {
      const response = await original(url, options);
      if (String(url).endsWith('/channels/200')) {
        if (change === 'cancel') await f.sender.sql('UPDATE requests SET cancelled_at=1 WHERE id=?', f.parent.id).run();
        else await f.recipient.sql('UPDATE requests SET lease_until=1 WHERE id=?', f.child.id).run();
      }
      return response;
    };
    await assert.rejects(f.recipient.tool('send_message', f.send), /stopped|claim|expired/);
    assert.equal(f.publications().length, 0);
  }
});

test('an uncertain publication blocks changed IDs and false completion reports', async () => {
  const f = await setup(), original = f.recipient.fetch; let attempts = 0;
  f.recipient.fetch = (url, options) => {
    if (String(url).endsWith('/channels/200/messages') && options?.method === 'POST') { attempts++; throw new Error('unknown delivery outcome'); }
    return original(url, options);
  };
  await assert.rejects(f.recipient.tool('send_message', f.send), /unknown delivery/);
  await assert.rejects(f.recipient.tool('send_message', f.send), /unresolved/);
  await assert.rejects(f.recipient.tool('send_message', { ...f.send, delivery_id: f.child.read.origin_request.delivery.delivery_id_prefix + 'replacement', channel_id: '203' }), /unresolved/);
  await assert.rejects(f.recipient.tool('collaborate', { action: 'return', id: f.child.id, claim_token: f.child.claim_token, result: 'sent' }), /unresolved/);
  assert.equal(attempts, 1); assert.equal((await f.sender.get(f.parent.id)).status, 'waiting_peer');
});

test('a known send survives completion failure and finishes after reclaim without another Discord post', async () => {
  const f = await setup(), original = f.recipient.fetch;
  f.recipient.fetch = async (url, options) => {
    const response = await original(url, options);
    if (String(url).endsWith('/channels/200/messages') && options?.method === 'POST') await f.recipient.sql('UPDATE requests SET lease_until=1 WHERE id=?', f.child.id).run();
    return response;
  };
  const sent = await f.recipient.tool('send_message', f.send);
  assert.ok(sent.message_id); assert.equal(sent.completed, false); assert.equal(f.publications().length, 1);
  const reclaimed = await f.claim(f.recipient, f.child.id);
  const again = await f.recipient.tool('send_message', { ...f.send, claim_token: reclaimed.claim_token });
  assert.equal(again.completed, true); assert.equal(again.already_sent, true);
  assert.equal(f.publications().length, 1);
});

test('concurrent publication attempts send once and cannot return while the send is in flight', async () => {
  const f = await setup(), original = f.recipient.fetch;
  let start, release;
  const started = new Promise(resolve => { start = resolve; }), gate = new Promise(resolve => { release = resolve; });
  f.recipient.fetch = async (url, options) => {
    if (String(url).endsWith('/channels/200/messages') && options?.method === 'POST') { start(); await gate; }
    return original(url, options);
  };
  const sending = f.recipient.tool('send_message', f.send);
  await started;
  try {
    await assert.rejects(f.recipient.tool('send_message', f.send), /unresolved|progress/);
    await assert.rejects(f.recipient.tool('collaborate', { action: 'return', id: f.child.id, claim_token: f.child.claim_token, result: 'finished' }), /unresolved/);
  } finally { release(); }
  assert.equal((await sending).completed, true); assert.equal(f.publications().length, 1);
});

test('parent accepts only publication receipts verified against the publishing Bot ledger', async () => {
  const f = await setup();
  await f.recipient.tool('send_message', f.send);
  f.recipient.ctx.forwardPeer = async () => {};
  await flushPeerOutbox(f.recipient, f.handoff.handoff_id); await f.drain();
  const result = f.posts.find(p => p.embeds?.[0]?.fields && JSON.parse(p.embeds[0].fields[0].value).kind === 'result');
  const forged = structuredClone(result), meta = JSON.parse(forged.embeds[0].fields[0].value);
  meta.publication.digest = '0'.repeat(64); forged.embeds[0].fields[0].value = JSON.stringify(meta);
  await ingestPeer(f.sender, '201', forged);
  assert.equal((await f.sender.get(f.parent.id)).status, 'waiting_peer');
  await ingestPeer(f.make(f.sender.env.COLLAB_SELF), '201', result);
  assert.equal((await f.sender.get(f.parent.id)).status, 'pending');
  const before = (await f.sender.get(f.parent.id)).revision;
  await ingestPeer(f.sender, '201', result);
  assert.equal((await f.sender.get(f.parent.id)).revision, before);
});

test('a return racing a completed publication must reread its receipt before resuming the parent', async () => {
  const f = await setup(), original = f.recipient.sql.bind(f.recipient);
  let raced = false;
  f.recipient.sql = (query, ...values) => {
    const statement = original(query, ...values);
    if (!raced && query.startsWith('SELECT state,client_key AS delivery_id,channel_id,message_id FROM message_sends')) return {
      async all() {
        const stale = await statement.all(); raced = true;
        await f.recipient.tool('send_message', { ...f.send, complete: false });
        return stale;
      }
    };
    return statement;
  };
  const returning = { action: 'return', id: f.child.id, claim_token: f.child.claim_token, result: '作業完了' };
  await assert.rejects(f.recipient.tool('collaborate', returning), /publication changed/);
  assert.equal((await f.sender.get(f.parent.id)).status, 'waiting_peer');
  assert.equal((await f.recipient.sql('SELECT COUNT(*) AS n FROM peer_outbox WHERE kind=\'result\'').first()).n, 0);
  await f.recipient.tool('collaborate', returning);
  await flushPeerOutbox(f.recipient, f.handoff.handoff_id); await f.drain();
  assert.equal((await f.claim(f.sender, f.parent.id)).read.publications[0].message_id, f.publications()[0].id);
  assert.equal(f.publications().length, 1);
});

test('MCP send/complete queues the publication receipt without a second agent call or Cron', async () => {
  const f = await setup(), original = globalThis.fetch;
  globalThis.fetch = f.fetcher;
  try {
    const response = await shared.fetch(new Request('https://shared.example/mcp', {
      method: 'POST', headers: { authorization: 'Bearer fixture-nova-key', 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'send_message', arguments: f.send } })
    }), f.bindings, f.ctx);
    const rpc = await response.json();
    assert.equal(rpc.result.isError, undefined);
    assert.equal(JSON.parse(rpc.result.content[0].text).completed, true);
    await f.drain();
    assert.equal((await f.sender.get(f.parent.id)).status, 'pending');
    assert.equal((await f.claim(f.sender, f.parent.id)).read.publications[0].message_id, f.publications()[0].id);
  } finally { globalThis.fetch = original; }
});

for (const senderName of ['atlas', 'nova']) test(`${senderName} peer selects multiple destinations without a preset and returns every verified publication`, async () => {
  const f = await setup(senderName, false);
  const prefix = f.child.read.origin_request.delivery.delivery_id_prefix;
  const first = { ...f.send, channel_id: '202', delivery_id: prefix + 'figure', complete: false };
  const a = await f.recipient.tool('send_message', first);
  await assert.rejects(f.recipient.tool('send_message', { ...first, channel_id: '203' }), /different content or destination/);
  const second = { ...f.send, destination: 'channel', channel_id: '203', delivery_id: prefix + 'data', files: [inline('data.csv', 'name,value\na,1')] };
  const b = await f.recipient.tool('send_message', second);
  assert.equal(b.completed, true);
  assert.equal((await f.recipient.tool('send_message', second)).already_sent, true);
  await flushPeerOutbox(f.recipient, f.handoff.handoff_id); await f.drain();
  const resumed = await f.claim(f.sender, f.parent.id);
  assert.deepEqual(resumed.read.publications.map(p => [p.delivery_id, p.channel_id, p.message_id]).sort(),
    [[first.delivery_id, '202', a.message_id], [second.delivery_id, '203', b.message_id]].sort());
  assert.equal(f.posts.filter(p => ['202','203'].includes(p.channel_id) && p.author.id === f.recipient.env.DISCORD_APPLICATION_ID).length, 2);
  const result = f.posts.find(p => p.embeds?.[0]?.fields && JSON.parse(p.embeds[0].fields[0].value).kind === 'result');
  assert.equal(JSON.parse(result.embeds[0].fields[0].value).publication.count, 2);
  assert.ok(result.embeds[0].fields[0].value.length <= 1024);
  await f.sender.tool('complete_request', { id: resumed.id, claim_token: resumed.claim_token });
});

test('a preset is only a default; a handoff may select another channel or thread but cannot leave the server or use #bridge', async () => {
  const f = await setup(), original = f.recipient.fetch;
  const channels = {
    '990': { id:'990', guild_id:'100', type:11, parent_id:'201' },
    '991': { id:'991', guild_id:'100', type:4 },
    '992': { id:'992', guild_id:'foreign', type:0 },
    '993': { id:'993', guild_id:'100', type:11, parent_id:'200' }
  };
  f.recipient.fetch = (url, options) => {
    const id = String(url).match(/\/channels\/(99[0-4])$/)?.[1];
    if (id === '994') return Promise.resolve(new Response(null, { status:403 }));
    return id ? Promise.resolve(Response.json(channels[id])) : original(url, options);
  };
  for (const channel_id of ['201','990','991','992','994']) await assert.rejects(f.recipient.tool('send_message', { ...f.send, channel_id }));
  assert.equal((await f.recipient.sql('SELECT COUNT(*) AS n FROM message_sends').first()).n, 0);
  const target = f.post('Reply here', {id:'10'}, {channel_id:'993'});
  const sent = await f.recipient.tool('send_message', { ...f.send, channel_id:'993', reply_to:target.id });
  assert.equal(sent.channel_id, '993');
  assert.equal(f.posts.find(p => p.id === sent.message_id).message_reference.message_id, target.id);
});

test('guest handoffs cannot gain owner publication authority by omitting a destination', async () => {
  const f = await sharedFixture(new D1(), new D1());
  for (const name of ['nova','atlas']) { f[name].env.DISCORD_USER_IDS = '11'; f.bindings.AGENTS[name].DISCORD_USER_IDS = '11'; }
  const original = f.post('Review this', {id:'11'}, {channel_id:'200'}), id = 'message:' + original.id;
  await f.atlas.save(id, 'message', '200', original.id, '11', {message:original,context:[]});
  const parent = await f.claim(f.atlas, id);
  const job = await f.atlas.tool('collaborate', {action:'delegate',id,claim_token:parent.claim_token,task:'Review'});
  await flushPeerOutbox(f.atlas, job.handoff_id); await f.drain();
  const child = await f.claim(f.nova, (await f.nova.tool('inbox'))[0].id);
  assert.equal(child.read.origin_request.delivery, null);
  await assert.rejects(f.nova.tool('send_message', {id:child.id,claim_token:child.claim_token,channel_id:'203',text:'No',delivery_id:`handoff:${job.handoff_id}:attempt`}), /verified owner handoff/);
  assert.equal((await f.nova.sql('SELECT COUNT(*) AS n FROM message_sends').first()).n, 0);
});

test('an addition before the Discord POST releases the unattempted send and permits a reread with a new destination', async () => {
  const f = await setup(), original = f.recipient.fetch;
  let injected = false;
  f.recipient.fetch = async (url, options) => {
    const response = await original(url, options);
    if (!injected && String(url).endsWith('/channels/200')) {
      injected = true;
      const parent = await f.sender.get(f.parent.id);
      const addition = f.post('追加: 投稿先をatlasへ変えて', {id:'10'}, {channel_id:parent.channel_id,message_reference:{message_id:parent.message_id}});
      assert.equal((await applyControl(f.sender, parent.channel_id, addition)).applied, true);
    }
    return response;
  };
  await assert.rejects(f.recipient.tool('send_message', f.send), /additions must be read/);
  assert.equal(f.calls.filter(c => c.agent === f.recipientName && c.path === '/channels/200/messages' && c.method === 'POST').length, 0);
  assert.equal((await f.recipient.sql('SELECT COUNT(*) AS n FROM message_sends').first()).n, 0);
  assert.equal((await f.recipient.sql('SELECT COUNT(*) AS n FROM request_actions WHERE request_id=?', f.child.id).first()).n, 0);
  const read = await f.recipient.tool('read_request', {id:f.child.id, claim_token:f.child.claim_token});
  assert.match(read.origin_request.messages.at(-1).content, /投稿先をatlas/);
  const sent = await f.recipient.tool('send_message', {...f.send,channel_id:'203'});
  assert.equal(sent.channel_id, '203'); assert.equal(sent.completed, true);
});

test('new user additions after publication can send distinct files and delegate new work within the remaining budget', async () => {
  const f = await setup();
  await f.recipient.tool('send_message', f.send);
  await flushPeerOutbox(f.recipient, f.handoff.handoff_id); await f.drain();
  const parent = await f.sender.get(f.parent.id);
  const addition = f.post('追加: 元データのCSVも添付して、相手に別の案も作ってもらって', {id:'10'}, {channel_id:parent.channel_id,message_reference:{message_id:parent.message_id}});
  assert.equal((await applyControl(f.sender, parent.channel_id, addition)).applied, true);
  const resumed = await f.claim(f.sender, f.parent.id);
  assert.equal(resumed.read.publications.length, 1);
  const sent = await f.sender.tool('send_message', {id:resumed.id,claim_token:resumed.claim_token,files:[inline('data.csv','a,b\n1,2')],delivery_id:'additional-distinct-csv'});
  assert.ok(sent.message_id);
  const next = await f.sender.tool('collaborate', {action:'delegate',id:resumed.id,claim_token:resumed.claim_token,task:'追加で依頼された別案を作る',round_key:'new-user-addition'});
  assert.equal(next.round, 2);
  assert.equal(next.state, 'waiting');
});
