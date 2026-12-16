import { test } from 'node:test';
import assert from 'node:assert/strict';
import { D1 } from './helpers/d1.js';
import { expireConversationContent } from '../src/conversation-retention.js';
import { principal } from '../src/events.js';

const bridgeFor = (db,env={}) => ({db,env,sql:(query,...args)=>db.prepare(query).bind(...args)});
const scope = (db,key,room,owner='owner',channel='201') => db.prepare(
  "INSERT INTO conversation_state(scope_key,room_key,channel_id,principal_id,cursor_id,baseline_order) VALUES(?,?,?,?,'0','0')"
).run(key,room,channel,owner);
const message = (db,key,id,created) => db.prepare(
  "INSERT INTO conversation_messages(scope_key,message_id,sort_id,author_id,is_bot,content,normalized,created_at) VALUES(?1,?2,?2,'20',1,'hello','',?3)"
).run(key,id,created);

test('an unchanged channel cutoff handles late inserts between its probe and cleanup without reopening access',async()=>{
  const db=new D1(),sql=db.db,cutoff=Date.now()-60000;
  const bridge=bridgeFor(db,{DB:db,DISCORD_USER_ID:'10',DISCORD_CHANNEL_MODE:'guild',MCP_TOKEN:'owner',DISCORD_GUILD_ID:'100',SOCIAL_CHANNELS:{'201':{guild_id:'100',forget_before:new Date(cutoff).toISOString()}}});
  const owner=await principal(bridge.env);
  scope(sql,'room',null,owner);
  scope(sql,'topic','room',owner);
  scope(sql,'other-owner',null,'other');
  scope(sql,'other-room',null,owner,'202');
  message(sql,'topic','20',cutoff+1);
  message(sql,'other-owner','21',cutoff);
  message(sql,'other-room','22',cutoff);
  const swept=()=>sql.prepare('SELECT swept_before FROM conversation_message_sweeps WHERE channel_id=? AND principal_id=?').get('201',owner)?.swept_before;
  const roomCutoff=()=>sql.prepare("SELECT forgotten_before FROM conversation_state WHERE scope_key='room'").get().forgotten_before;
  await expireConversationContent(bridge);
  assert.equal(swept(),cutoff);
  const writes=()=>sql.prepare('SELECT total_changes() AS n').get().n;
  const before=writes();
  message(sql,'topic','23',cutoff+2);
  assert.equal(writes()-before,1);
  message(sql,'other-room','24',cutoff);
  assert.equal(swept(),cutoff);

  bridge.db={async batch(statements){
    message(sql,'topic','25',cutoff);
    assert.equal(swept(),undefined);
    assert.equal(roomCutoff(),cutoff);
    return db.batch(statements);
  }};
  await expireConversationContent(bridge);
  bridge.db=db;
  assert.equal(swept(),cutoff);
  assert.equal(sql.prepare("SELECT paused_reason FROM conversation_state WHERE scope_key='topic'").get().paused_reason,null);
  assert.deepEqual(sql.prepare('SELECT message_id FROM conversation_messages ORDER BY message_id').all().map(m=>m.message_id),['20','21','22','23','24']);
  sql.prepare("UPDATE conversation_messages SET created_at=? WHERE message_id='23'").run(cutoff-1);
  assert.equal(swept(),undefined);
  await expireConversationContent(bridge);
  assert.equal(swept(),cutoff);
  assert.equal(sql.prepare("SELECT 1 FROM conversation_messages WHERE message_id='23'").get(),undefined);
});

test('live triggers pin receipts and GC reclaims a topic after its last receipt is removed',async()=>{
  const db=new D1(),sql=db.db,bridge=bridgeFor(db);
  scope(sql,'room',null);
  for(const key of ['confirmed','uncertain','orphan','locked','override','paused']) scope(sql,key,'room');
  sql.prepare("UPDATE conversation_state SET send_until=? WHERE scope_key='locked'").run(Date.now()+60000);
  sql.exec("UPDATE conversation_state SET primary_override='20' WHERE scope_key='override'");
  sql.exec("UPDATE conversation_state SET paused_reason='user_stopped' WHERE scope_key='paused'");
  const receipt=sql.prepare("INSERT INTO conversation_sends(delivery_key,scope_key,input_hash,text,created_at,message_id) VALUES(?,?,'hash','',1,?)");
  receipt.run('first','confirmed','123');
  receipt.run('second','confirmed','124');
  receipt.run('pending','uncertain',null);
  const pinned=()=>sql.prepare('SELECT scope_key FROM conversation_state WHERE has_sends=1 ORDER BY scope_key').all().map(r=>r.scope_key);
  const keys=()=>sql.prepare('SELECT scope_key FROM conversation_state ORDER BY scope_key').all().map(r=>r.scope_key);
  assert.deepEqual(pinned(),['confirmed','uncertain']);
  await expireConversationContent(bridge);
  assert.deepEqual(keys(),['confirmed','locked','override','paused','room','uncertain']);
  sql.exec("DELETE FROM conversation_sends WHERE delivery_key='first'");
  sql.exec("UPDATE conversation_sends SET scope_key='locked' WHERE delivery_key='pending'");
  assert.deepEqual(pinned(),['confirmed','locked']);
  await expireConversationContent(bridge);
  assert.ok(!keys().includes('uncertain'));

  receipt.run('post-migration','confirmed',null);
  sql.exec("UPDATE conversation_sends SET message_id='125' WHERE delivery_key='post-migration'");
  sql.exec("DELETE FROM conversation_sends WHERE scope_key='confirmed'");
  sql.exec("UPDATE conversation_state SET send_until=0,primary_override=NULL WHERE scope_key IN ('locked','override')");
  await expireConversationContent(bridge);
  assert.deepEqual(keys(),['locked','paused','room']);
  sql.exec("DELETE FROM conversation_sends WHERE delivery_key='pending'");
  await expireConversationContent(bridge);
  assert.deepEqual(keys(),['paused','room']);
});
