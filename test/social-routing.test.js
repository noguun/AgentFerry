import assert from 'node:assert/strict';
import test from 'node:test';
import { roomFor, routeSpeech } from '../src/social-routing.js';
import { fixture } from './helpers/social.js';

test('rooms and topics return the inserted row, reading again only when another caller creates it', async () => {
  const {nova} = await fixture();
  const policy = {channel:'801', thread:true, mode:'all'};
  const message = {id:'12345', author:{id:'10'}, content:'hello'};
  const cursor = '10000000000000000001';
  await nova.sql('INSERT INTO cursors VALUES(?,?)',policy.channel,cursor).run();

  // Count executed statements and place a competing creator after an empty SELECT.
  const observed = Object.create(nova);
  let calls = 0, onMiss = null;
  observed.sql = (query,...params) => {
    const statement = nova.sql(query,...params);
    return {async first() {
      calls++;
      const row = await statement.first();
      if (!row && onMiss) {
        const compete = onMiss;
        onMiss = null;
        await compete();
      }
      return row;
    }};
  };
  const room = await roomFor(observed,policy);
  assert.equal(calls,2);
  assert.equal(room.cursor_id,cursor);
  assert.equal(room.baseline_order,cursor);
  const topic = await routeSpeech(observed,policy,room,message,false);
  assert.equal(calls,4);
  assert.equal(topic.state.group_id,policy.channel);
  assert.equal(topic.state.room_key,room.scope_key);
  assert.deepEqual(await roomFor(observed,policy),room);
  assert.deepEqual((await routeSpeech(observed,policy,room,message,false)).state,topic.state);
  assert.equal(calls,6);

  const next = {...policy,channel:'802'};
  let winningRoom, winningTopic;
  onMiss = async () => { winningRoom = await roomFor(nova,next); };
  assert.deepEqual(await roomFor(observed,next),winningRoom);
  assert.equal(calls,9);
  assert.equal(winningRoom.cursor_id,'0');
  assert.equal(winningRoom.baseline_order,'00000000000000000000');
  onMiss = async () => { winningTopic = await routeSpeech(nova,next,winningRoom,message,false); };
  assert.deepEqual(await routeSpeech(observed,next,winningRoom,message,false),winningTopic);
  assert.equal(calls,12);
});
