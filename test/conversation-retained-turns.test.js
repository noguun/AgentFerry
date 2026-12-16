import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expireConversations } from '../src/conversation.js';
import { Events } from '../src/events.js';
import { D1 } from './helpers/d1.js';
import { sharedFixture } from './helpers/shared-fixture.js';

const minutesAgo = minutes => new Date(Date.now() - minutes * 60000).toISOString();
const fixture = () => sharedFixture(new D1(), new D1());

test('a delayed owner message with a legacy turn deadline can wake, be claimed and receive one reply', async () => {
  const f = await fixture(), bot = f.nova;
  const events = new Events(bot.env, f.fetcher);
  await events.handle('events/subscribe', {
    name: 'discord.request.created', arguments: {guild_id:'100', user_id:'10'},
    delivery: {mode:'webhook', url:'https://chatgpt.com/wake', secret:'whsec_' + btoa('fixture-retained-turn-secret-123')}
  });
  const message = f.post('少し遅くても、答えてほしい', undefined, {timestamp:minutesAgo(45)});
  const id = 'message:' + message.id;
  await bot.poll();
  const row = await bot.get(id);
  assert.equal(row.created_at, Date.parse(message.timestamp));
  await bot.sql("UPDATE requests SET payload=json_set(payload,'$.conversation.expires_at',?) WHERE id=?",
    row.created_at + 30 * 60000, id).run();
  await expireConversations(bot);
  assert.deepEqual((await bot.tool('inbox', {ready_only:true})).map(r => r.id), [id]);
  assert.equal((await events.deliver()).delivered, 1);
  const turn = await f.claim(bot, id);
  assert.equal(turn.read.message.content, message.content);
  assert.equal(turn.read.conversation.expires_at, row.created_at + 24 * 3600000);
  assert.equal(turn.read.lease_seconds, 300);
  const args = {id, claim_token:turn.claim_token, text:'遅くなったけれど、話せるよ', delivery_id:'retained-owner-talk'};
  const sent = await bot.tool('talk_to_peer', args);
  assert.equal(sent.completed, true);
  assert.equal((await bot.tool('talk_to_peer', args)).message_id, sent.message_id);
  await f.drain();
  assert.deepEqual(f.posts.filter(m => m.author.bot).map(m => m.message_reference.message_id), [message.id]);
});

test('attachments without a written request receive a hint and create no job', async () => {
  const f = await fixture(), bot = f.nova;
  const attachment = {id:'302', filename:'map.png', size:2, content_type:'image/png', url:'https://cdn.discordapp.com/attachments/201/302/map.png'};
  const message = f.post('', undefined, {timestamp:minutesAgo(40), attachments:[attachment]});
  f.binary.set(attachment.url, new Uint8Array([1,2]));
  await bot.poll();
  assert.equal(await bot.sql('SELECT id FROM requests WHERE id=?','message:'+message.id).first(),null);
  assert.ok(f.posts.some(m=>m.author.bot && m.content.includes('依頼:')));

});

test('an upgrade cannot reactivate cancelled or scrubbed rows that are still within the current retention window', async () => {
  const f = await fixture(), bot = f.nova;
  const stopped = f.post('停止された会話'), scrubbed = f.post('削除された本文');
  await bot.poll();
  const ids = [stopped, scrubbed].map(m => 'message:' + m.id);
  await bot.sql("UPDATE requests SET payload=json_set(payload,'$.conversation.expires_at',?)", Date.parse(minutesAgo(1))).run();
  await bot.sql('UPDATE requests SET cancelled_at=? WHERE id=?', Date.now(), ids[0]).run();
  await bot.sql("UPDATE requests SET payload=json_remove(payload,'$.message.content') WHERE id=?", ids[1]).run();
  scrubbed.content = 'Discordにだけ残る編集済み本文';
  await expireConversations(bot);
  assert.deepEqual(await bot.tool('inbox', {ready_only:true}), []);
  for (const id of ids) await assert.rejects(bot.tool('read_request', {id, claim:true}));
  await assert.rejects(bot.tool('read_request', {id:ids[1], refresh_context:true}));
  assert.ok((await bot.get(ids[0])).cancelled_at);
  assert.equal(JSON.parse((await bot.get(ids[1])).payload).message.content, undefined);
  assert.equal(f.posts.filter(m => m.author.bot).length, 0);
});

test('an in-flight Discord edit cannot rewrite a concurrently scrubbed conversation', async () => {
  const f = await fixture(), bot = f.nova;
  const original = f.post('元の本文');
  await bot.poll();
  const turn = await f.claim(bot, 'message:' + original.id);
  original.content = 'Discordで編集した本文';
  original.edited_timestamp = new Date().toISOString();
  const fetch = bot.fetch;
  let scrubbed = false;
  bot.fetch = async (url, options) => {
    const response = await fetch(url, options);
    if (!scrubbed && new URL(url).pathname.endsWith('/messages/' + original.id)) {
      await bot.sql("UPDATE requests SET payload=json_remove(payload,'$.message.content') WHERE id=?", turn.id).run();
      scrubbed = true;
    }
    return response;
  };
  await assert.rejects(bot.tool('read_request', {id:turn.id, claim_token:turn.claim_token}), /changed concurrently/);
  assert.equal(scrubbed, true);
  await assert.rejects(bot.tool('talk_to_peer', {
    id:turn.id, claim_token:turn.claim_token, text:'消去された会話には送らない', delivery_id:'scrubbed-source-edit'
  }));
  const saved = await bot.get(turn.id);
  assert.equal(saved.revision, turn.read.revision);
  assert.equal(JSON.parse(saved.payload).message.content, undefined);
  assert.equal(f.calls.filter(c => c.host === 'discord.com' && c.method === 'POST').length, 0);
});

for (const reason of ['retention', 'forget_before']) {
  test(reason + ' prevents an active claimant from reloading or publishing erased content', async () => {
    const f = await fixture(), bot = f.nova;
    const message = f.post('保存中の元発言', undefined, {timestamp:minutesAgo(90)});
    await bot.poll();
    const turn = await f.claim(bot, 'message:' + message.id);
    if (reason === 'retention') bot.env.SOCIAL_RETENTION_HOURS = 1;
    else bot.env.SOCIAL_CHANNELS = {'201':{guild_id:'100', forget_before:minutesAgo(5)}};
    message.content = '削除後のDiscord側の編集';
    const args = {id:turn.id, claim_token:turn.claim_token, delivery_id:'erased-turn', text:'返信しない'};
    await assert.rejects(bot.tool('read_request', {id:turn.id, refresh_context:true}));
    await assert.rejects(bot.tool('talk_to_peer', args));
    await expireConversations(bot);
    assert.deepEqual(await bot.tool('inbox'), []);
    const erased = await bot.get(turn.id);
    assert.equal(JSON.parse(erased.payload).message.content, undefined);
    assert.ok(erased.cancelled_at);
    assert.equal(erased.claim_token, null);
    assert.equal(f.posts.filter(m => m.author.bot).length, 0);
  });
}
