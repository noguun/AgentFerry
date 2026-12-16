import { test } from 'node:test';
import assert from 'node:assert/strict';
import shared from '../src/shared.js';
import { D1 } from './helpers/d1.js';
import { sharedFixture } from './helpers/shared-fixture.js';
import { refreshOriginProgress, runOriginProgress } from '../src/origin-progress.js';
import { flushPeerOutbox } from '../src/collaboration.js';
import { applyControl } from '../src/workflow.js';

test('an expired slash token edits the recorded original with the Bot and keeps one delivery on retry', async () => {
  const f = await sharedFixture(new D1(), new D1()), bot = f.nova, id = 'interaction:905';
  const original = f.post('', {id:'20',bot:true}, {channel_id:'200'});
  await bot.save(id, 'interaction', '200', null, '10', {message:{content:'調査して'}, context_cached:1,
    application_id:'20', interaction_token:'fixture-slash'});
  const claim = await f.claim(bot, id);
  const fetcher = bot.fetch;
  let expired = false, expiredWebhookCalls = 0;
  bot.fetch = async (url, options = {}) => {
    if (new URL(url).pathname.endsWith('/messages/@original')) {
      if (expired) { expiredWebhookCalls++; return new Response(null, {status:404}); }
      if (options.body) Object.assign(original, JSON.parse(options.body));
      return Response.json(original);
    }
    return fetcher(url, options);
  };
  await bot.sql('UPDATE requests SET first_claimed_at=? WHERE id=?', Date.now()-120000, id).run();
  await refreshOriginProgress(bot, id);
  assert.equal((await bot.get(id)).progress_id, original.id);
  await bot.sql('UPDATE requests SET created_at=? WHERE id=?', Date.now()-16*60000, id).run();
  expired = true;
  const args = {id, claim_token:claim.claim_token, text:'調査結果', delivery_id:'slash-after-16min', complete:true};
  assert.equal((await bot.tool('send_message', args)).message_id, original.id);
  assert.ok((await bot.tool('send_message', args)).already_sent);
  assert.equal(original.content, '調査結果');
  assert.equal(expiredWebhookCalls, 0);
  assert.equal(f.calls.filter(c=>c.method==='POST').length, 0);
});

test('a slash task with an expired token and no recorded target stops before reserving or posting', async () => {
  const f = await sharedFixture(new D1(), new D1()), id = 'interaction:906';
  await f.nova.save(id, 'interaction', '200', null, '10', {message:{content:'調査して'},context_cached:1,application_id:'20',interaction_token:'expired'});
  const claim = await f.claim(f.nova, id);
  await f.nova.sql('UPDATE requests SET created_at=? WHERE id=?', Date.now()-16*60000, id).run();
  await assert.rejects(f.nova.tool('send_message', {id,claim_token:claim.claim_token,text:'結果',delivery_id:'unknown-slash-original'}), /original message ID/);
  assert.equal(await f.nova.sql('SELECT id FROM message_sends WHERE request_id=?',id).first(), null);
  assert.ok(!f.calls.some(c=>c.method==='POST' || c.path.includes('/webhooks/')));
});

const setup = () => sharedFixture(new D1(), new D1());
const age = (bot, id) => bot.sql('UPDATE requests SET first_claimed_at=? WHERE id=?', Date.now() - 61000, id).run();
const cards = (f, parent) => f.posts.filter(p => p.channel_id === '200' &&
  p.message_reference?.message_id === parent.read.message.id && p.embeds?.some(e => e.title?.endsWith('依頼の進捗')));
const text = card => card.embeds.map(e => e.description).join('\n');
const jump = (channel, message) => `https://discord.com/channels/100/${channel}/${message}`;

async function delegate(f, name = 'atlas') {
  const sender = f[name], peer = name === 'nova' ? f.atlas : f.nova;
  const parent = await f.create(sender);
  const job = await sender.tool('collaborate', { action: 'delegate', ...parent, task: '成果物を投稿して' });
  await flushPeerOutbox(sender, job.handoff_id);
  await f.drain();
  await runOriginProgress(sender, parent.id);
  const child = await f.claim(peer, (await peer.tool('inbox')).find(r => r.source === 'handoff').id);
  const send = { id: child.id, claim_token: child.claim_token, text: '成果物', channel_id: '203',
    delivery_id: child.read.origin_request.delivery.delivery_id };
  return { sender, peer, parent, child, job, send };
}

test('short work stays quiet, including an early progress note and later ticks', async () => {
  const f = await setup(), parent = await f.create();
  const early = await f.nova.tool('progress', { action: 'update', ...parent, text: '計算中' });
  assert.equal(early.pending, true);
  await runOriginProgress(f.nova);
  await f.nova.tool('send_message', { ...parent, text: '答え', delivery_id: 'quick-answer', complete: true });
  await runOriginProgress(f.make('nova'));
  assert.equal(cards(f, parent).length, 0);
  assert.equal(f.posts.filter(p => p.content === '答え').length, 1);
  assert.equal((await f.nova.get(parent.id)).progress_due_at, null);
  assert.equal(f.calls.filter(c => c.path.includes('/reactions/')).length, 1);
});

test('minute tick, manual note and confirmed answer share one reply, preserving content and file bytes', async () => {
  const f = await setup(), parent = await f.create();
  await age(f.nova, parent.id);
  await runOriginProgress(f.nova);
  const [card] = cards(f, parent);
  assert.match(text(card), /作業中/);
  assert.deepEqual(card.allowed_mentions, { parse: [], replied_user: false });
  await f.nova.tool('progress', { ...parent, action: 'update', text: '画像を確認中' });
  assert.match(text(card), /画像を確認中/);
  const before = f.calls.length;
  await refreshOriginProgress(f.make('nova'), parent.id);
  assert.equal(f.calls.length, before, 'unchanged status has no Discord cost');
  const sent = await f.nova.tool('send_message', { ...parent, delivery_id: 'long-result', complete: true,
    text: '完成', files: [{ filename: 'result.txt', data_base64: btoa('result') }] });
  await runOriginProgress(f.make('nova'));
  assert.equal(sent.message_id, card.id);
  assert.equal(card.content, '完成');
  assert.equal(new TextDecoder().decode(f.binary.get(card.attachments[0].url)), 'result');
  assert.ok(text(card).includes(jump('200', sent.message_id)));
  assert.doesNotMatch(text(card), /作業中|確認中/);
  assert.equal(cards(f, parent).length, 1);
  assert.equal((await f.nova.get(parent.id)).progress_due_at, null);
});

test('long work finishing between ticks adds the verified link to its actual answer', async () => {
  const f = await setup(), parent = await f.create();
  await age(f.nova, parent.id);
  const sent = await f.nova.tool('send_message', { ...parent, delivery_id: 'between-ticks', text: 'ここです', complete: true });
  await runOriginProgress(f.nova);
  assert.deepEqual(cards(f, parent).map(p => p.id), [sent.message_id]);
  assert.equal(f.calls.filter(c => c.method === 'POST' && c.path === '/channels/200/messages').length, 1);
});

for (const name of ['nova','atlas']) test(name + ' handoff shows the recipient immediately and each verified peer link before and after return', async () => {
  const f = await setup(), { sender, peer, parent, child, job, send } = await delegate(f, name);
  const [card] = cards(f, parent);
  assert.ok(text(card).includes((name === 'nova' ? 'Atlas' : 'Nova') + 'に引き継ぎ済み'));
  assert.equal(card.author.id, sender.env.DISCORD_APPLICATION_ID);
  await refreshOriginProgress(peer, child.id);
  const first = await peer.tool('send_message', send);
  await refreshOriginProgress(sender, parent.id);
  assert.ok(text(card).includes(jump('203', first.message_id)));
  const second = await peer.tool('send_message', { ...send, channel_id: '202', delivery_id: send.delivery_id + ':second', complete: true });
  await flushPeerOutbox(peer, job.handoff_id); await f.drain();
  const resumed = await f.claim(sender, parent.id);
  await sender.tool('complete_request', resumed);
  await runOriginProgress(f.make(name));
  assert.ok(text(card).includes(jump('203', first.message_id)));
  assert.ok(text(card).includes(jump('202', second.message_id)));
  assert.equal(cards(f, parent).length, 1);
  assert.equal(f.posts.filter(p => p.channel_id === '201' && p.embeds?.some(e => e.title?.endsWith('依頼の進捗'))).length, 0);
});

test('a result claiming publication in prose gives no link; expiry and a definite rejection have distinct outcomes', async () => {
  const f = await setup(), { sender, peer, parent, child, job } = await delegate(f);
  const [card] = cards(f, parent);
  await peer.tool('collaborate', { ...child, action: 'return', result: '投稿済み https://discord.com/channels/100/203/999' });
  await flushPeerOutbox(peer, job.handoff_id); await f.drain();
  await runOriginProgress(sender);
  assert.match(text(card), /作業中/); assert.doesNotMatch(text(card), /投稿済み|999/);

  const next = await delegate(f);
  const [failed] = cards(f, next.parent);
  next.peer.fetch = async (url, options) => options?.method === 'POST' && String(url).endsWith('/channels/203/messages') ? new Response(null, { status: 403 }) : f.fetcher(url, options);
  await assert.rejects(next.peer.tool('send_message', next.send), /403/);
  await refreshOriginProgress(next.sender, next.parent.id);
  assert.match(text(failed), /失敗（投稿）/); assert.doesNotMatch(text(failed), /投稿済み|確認中/);

  const slow = await f.create(f.nova);
  const slowJob = await f.nova.tool('collaborate', { ...slow, action: 'delegate', task: '別の仕事' });
  await f.nova.sql("UPDATE handoffs SET state='expired' WHERE id=?", slowJob.handoff_id).run();
  await runOriginProgress(f.nova);
  assert.match(text(cards(f, slow)[0]), /失敗（引き継ぎ）/);
});

test('unknown delegated POST stays checking until the original Bot and nonce match; reconciliation never publishes', async () => {
  const f = await setup(), { sender, peer, parent, send } = await delegate(f);
  const [card] = cards(f, parent), realFetch = peer.fetch;
  let attempts = 0, accepted;
  peer.fetch = async (url, options) => {
    const response = await realFetch(url, options);
    if (options.method === 'POST') { attempts++; accepted = await response.json(); throw new Error('response lost'); }
    return response;
  };
  await assert.rejects(peer.tool('send_message', send), /lost/);
  await assert.rejects(peer.tool('send_message', { ...send, delivery_id: send.delivery_id + ':new' }), /unresolved/);
  await refreshOriginProgress(sender, parent.id);
  assert.match(text(card), /送信結果を確認中/);
  assert.doesNotMatch(text(card), /投稿済み|失敗/);
  const actual = f.posts.find(p => p.id === accepted.id);
  const nonce = actual.nonce; delete actual.nonce;
  f.post('偽の一致', { id: '10' }, { channel_id: '203', nonce });
  f.post('別の送信', actual.author, { channel_id: '203', nonce: nonce + 'x' });
  await peer.sql('UPDATE message_sends SET created_at=0 WHERE request_id=?', send.id).run();
  await refreshOriginProgress(sender, parent.id);
  assert.match(text(card), /送信結果を確認中/);
  actual.nonce = nonce;
  await refreshOriginProgress(f.make('atlas'), parent.id);
  assert.ok(text(card).includes(jump('203', accepted.id)));
  assert.deepEqual((await peer.tool('list_sends')).map(s => [s.original_delivery_id,s.state]), [[send.delivery_id,'sent']]);
  assert.equal((await peer.tool('send_message', send)).already_sent, true);
  await assert.rejects(peer.tool('send_message', { ...send, delivery_id: send.delivery_id + ':replacement' }), /original delivery_id/);
  assert.equal(attempts, 1); assert.equal(cards(f, parent).length, 1);
});

test('an uncertain final PATCH can show checking without overwriting evidence, even if stopped in flight', async () => {
  const f = await setup(), parent = await f.create();
  await age(f.nova, parent.id); await runOriginProgress(f.nova);
  const [card] = cards(f, parent), realFetch = f.nova.fetch;
  f.nova.fetch = async (url, options) => {
    const response = await realFetch(url, options);
    if (options.method === 'PATCH' && JSON.parse(options.body).content === '実際の答え') throw new Error('response lost');
    return response;
  };
  const args = { ...parent, delivery_id: 'lost-final-patch', text: '実際の答え' };
  await assert.rejects(f.nova.tool('send_message', args), /lost/);
  const stop = f.post('止めて', { id: '10' }, { channel_id: '200', message_reference: { message_id: parent.read.message.id } });
  assert.ok((await applyControl(f.nova, '200', stop)).in_flight_may_finish);
  await runOriginProgress(f.nova);
  assert.match(text(card), /送信結果を確認中/); assert.equal(card.content, args.text);
  await f.nova.sql('UPDATE message_sends SET created_at=0').run();
  card.content = 'ほかの本文';
  await refreshOriginProgress(f.nova, parent.id);
  assert.match(text(card), /送信結果を確認中/);
  card.content = args.text;
  await refreshOriginProgress(f.nova, parent.id);
  assert.ok(text(card).includes(jump('200', card.id))); assert.match(text(card), /停止/);
  assert.equal(card.content, args.text); assert.equal((await f.nova.tool('list_sends'))[0].state, 'sent');
});

test('a lost status POST survives restart and missing history without creating another reply or blocking work', async () => {
  const f = await setup(), parent = await f.create();
  await age(f.nova, parent.id);
  const realFetch = f.nova.fetch;
  f.nova.fetch = async (url, options) => {
    const response = await realFetch(url, options);
    if (options.method === 'POST') throw new Error('status response lost');
    return response;
  };
  await runOriginProgress(f.nova);
  const actual = cards(f, parent)[0];
  assert.equal((await f.nova.get(parent.id)).progress_id, null);
  const restarted = f.make('nova');
  restarted.fetch = (url, options) => String(url).includes('/messages?limit=100')
    ? Promise.resolve(Response.json([{ ...actual, author: { id: '30', bot: true } }])) : realFetch(url, options);
  assert.equal((await refreshOriginProgress(restarted, parent.id)).pending, true);
  const sent = await restarted.tool('send_message', { ...parent, delivery_id: 'after-status-timeout', text: '答え', complete: true });
  assert.notEqual(sent.message_id, actual.id);
  restarted.fetch = realFetch;
  await runOriginProgress(restarted);
  assert.equal((await restarted.get(parent.id)).progress_id, actual.id);
  assert.ok(text(actual).includes(jump('200', sent.message_id)));
  assert.equal(cards(f, parent).length, 1);
});

test('simultaneous long requests on the same original have one progress writer and one final author', async () => {
  const f = await setup(), nova = await f.create(), message = f.posts.find(p => p.id === nova.read.message.id);
  await f.atlas.save(nova.id, 'message', '200', message.id, '10', { message, context: [] });
  const atlas = await f.claim(f.atlas, nova.id);
  for (const bot of [f.nova,f.atlas]) await age(bot, nova.id);
  await Promise.all([runOriginProgress(f.nova), runOriginProgress(f.atlas)]);
  const [card] = cards(f, nova);
  assert.deepEqual(card.embeds.map(e => e.title), ['Atlas · 依頼の進捗','Nova · 依頼の進捗']);
  for (const [bot,args] of [[f.atlas,atlas],[f.nova,nova]]) {
    assert.equal((await bot.get(args.id)).progress_id,card.author.id===bot.env.DISCORD_APPLICATION_ID ? card.id : null);
  }
  await f.atlas.tool('progress',{...atlas,action:'update',text:'仕上げ'});
  await assert.rejects(f.nova.tool('send_message',{...nova,delivery_id:'losing-final',text:'Second final',complete:true}),/assigned to atlas/);
  await f.atlas.tool('send_message',{...atlas,delivery_id:'winning-final',text:'Joint answer',complete:true});
  await runOriginProgress(f.nova); await runOriginProgress(f.atlas);
  assert.equal(cards(f,nova).length,1);
  assert.equal(f.posts.filter(p=>p.content==='Joint answer').length,1);
  assert.equal(f.posts.filter(p=>p.content==='Second final').length,0);
  assert.equal(card.embeds.filter(e=>e.description.includes('✅ 投稿済み')).length,1);
});

test('public MCP delegation and the existing tick update the original without calling the progress tool', async () => {
  const f = await setup(), parent = await f.create(f.atlas);
  const realFetch = globalThis.fetch;
  globalThis.fetch = f.fetcher;
  try {
    const rpc = async (path, key, name, args) => {
      const response = await shared.fetch(new Request('https://shared.example' + path, { method: 'POST',
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
      }), f.bindings, f.ctx);
      const { result } = await response.json();
      assert.equal(result.isError, undefined, result.content[0].text);
      await f.drain();
      return JSON.parse(result.content[0].text);
    };
    await rpc('/atlas/mcp', 'fixture-atlas-key', 'collaborate', { ...parent, action: 'delegate', task: '投稿して' });
    const [card] = cards(f, parent);
    assert.match(text(card), /Nova/);
    const child = await f.claim(f.nova, (await f.nova.tool('inbox')).find(r => r.source === 'handoff').id);
    const sent = await rpc('/mcp', 'fixture-nova-key', 'send_message', { ...child, text: '結果', channel_id: '202',
      delivery_id: child.read.origin_request.delivery.delivery_id, complete: true });
    const tick = await shared.fetch(new Request('https://shared.example/atlas/internal/tick', {
      method: 'POST', headers: { authorization: 'Bearer fixture-atlas-poll' }
    }), f.bindings, f.ctx);
    assert.equal(tick.status, 200); await f.drain();
    assert.ok(text(card).includes(jump('202', sent.message_id)));
    assert.equal(cards(f, parent).length, 1);
  } finally { globalThis.fetch = realFetch; }
});

test('cosmetic updates skip a revoked requester and a different guild or principal', async () => {
  const f = await setup(), parent = await f.create();
  await age(f.nova, parent.id); await f.drain();
  const before = f.calls.length;
  for (const [field, invalid] of [['scope_channel_id','guild:999'],['user_id','90'],['principal_id','revoked']]) {
    const valid = (await f.nova.get(parent.id))[field];
    await f.nova.sql(`UPDATE requests SET ${field}=? WHERE id=?`, invalid, parent.id).run();
    await runOriginProgress(f.nova);
    assert.equal((await refreshOriginProgress(f.nova, parent.id)).progress_id, undefined);
    await f.nova.sql(`UPDATE requests SET ${field}=? WHERE id=?`, valid, parent.id).run();
  }
  assert.equal(f.calls.length, before);
});

test('long slash completion between ticks keeps the original response address and drops its token', async () => {
  const f = await setup(), id = 'interaction:900';
  const original = f.post('', { id: '20', bot: true }, { channel_id: '200' });
  await f.nova.save(id, 'interaction', '200', null, '10', {
    message: { content: '確認して' }, context_cached: 1, application_id: '20', interaction_token: 'fixture-slash'
  });
  const claimed = await f.claim(f.nova, id);
  await age(f.nova, id);
  const fetcher = f.nova.fetch;
  f.nova.fetch = (url, opts) => String(url).endsWith('/webhooks/20/fixture-slash/messages/@original') && !opts.method
    ? Response.json(original) : fetcher(url, opts);
  await f.nova.tool('complete_request', claimed);
  assert.equal(JSON.parse((await f.nova.get(id)).payload).interaction_token, undefined);
  await runOriginProgress(f.make('nova'));
  assert.equal((await f.nova.get(id)).progress_id, original.id);
  assert.match(text(original), /✅ 完了/);
  assert.equal(f.calls.filter(c => c.method === 'POST').length, 0);
});
