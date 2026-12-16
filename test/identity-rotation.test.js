import test from 'node:test';
import assert from 'node:assert/strict';
import { D1 } from './helpers/d1.js';
import { sharedFixture } from './helpers/shared-fixture.js';
import { principal } from '../src/events.js';
import { channelReception } from '../src/workflow.js';
import { pauseIntake, intakePaused, resumeIntake } from '../src/bridge-controls.js';
import { runSchedules } from '../src/messaging.js';
import { prepareFiles } from '../src/files.js';
import { readyPeerFiles } from '../src/peer-files.js';
import shared from '../src/shared.js';

const post = { destination:'channel',channel_id:'200',delivery_id:'standalone-once',text:'one post' };
const receipt = b=>b.tool('inspect_bridge',{action:'sends'});
const send = b=>b.tool('send_message',post);
const fixture = ()=>sharedFixture(new D1(),new D1());
const ping = (f,key)=>shared.fetch(new Request(f.bindings.SHARED_ORIGIN+'/atlas/mcp',{
  method:'POST',headers:{authorization:'Bearer '+key},
  body:JSON.stringify({jsonrpc:'2.0',id:1,method:'ping'})
}),f.bindings,f.ctx);
function rotate(f) {
  f.bindings.ATLAS_API_KEY='replacement-'+crypto.randomUUID();
  return f.make('atlas');
}

test('Hook rotation preserves reception intervals, delivery IDs, nonces and scheduled work',async()=>{
  const f=await fixture(), a=f.atlas, key=f.bindings.ATLAS_API_KEY;
  const reminder={schedule_id:'stable-schedule',at:new Date(Date.now()+3600000).toISOString(),channel_id:'200',text:'reminder'};
  const scheduled=await a.tool('schedule_message',reminder);
  const sent=await send(a);
  assert.equal((await send(a)).already_sent,true);
  const original=await receipt(a);
  assert.equal(f.posts[0].nonce,original[0].delivery_id.slice(0,24));
  await a.tool('set_channel_mode',{channel_id:'200',mode:'off'});
  await pauseIntake(a,'200','800');
  const b=rotate(f);
  assert.equal((await ping(f,key)).status,401);
  assert.equal((await ping(f,f.bindings.ATLAS_API_KEY)).status,200);
  assert.deepEqual(await channelReception(b,'200'),{mode:'off',paused:true});
  await resumeIntake(b,'200','900');
  assert.equal(await intakePaused(b,'200','850'),true);
  assert.equal(await intakePaused(b,'200','901'),false);
  assert.deepEqual(await receipt(b),original);
  const replay=await send(b);
  assert.equal(replay.already_sent,true);
  assert.equal(replay.message_id,sent.message_id);
  await assert.rejects(b.tool('send_message',{...post,text:'changed'}),e=>e.status===409);
  assert.equal(f.posts.length,1);
  assert.equal((await b.tool('list_schedules'))[0].schedule_id,scheduled.schedule_id);
  assert.equal((await b.tool('schedule_message',reminder)).already_exists,true);
  await b.sql('UPDATE scheduled_messages SET due_at=0').run();
  assert.equal((await runSchedules(b)).sent,1);
  assert.equal((await runSchedules(rotate(f))).sent,0);
  assert.deepEqual(f.posts.map(p=>p.content),['one post','reminder']);
});

test('policy versions, denials and consumed hourly slots persist across key changes',async()=>{
  const f=await fixture(), a=f.atlas;
  const {id,claim_token}=await f.create(a);
  await a.tool('administer',{action:'policy',id,claim_token,policy:{denied_tools:['send_message'],bot_hourly:1}});
  await assert.rejects(send(a),e=>e.status===403);
  await receipt(a);
  const b=rotate(f);
  await assert.rejects(send(b),e=>e.status===403);
  await assert.rejects(receipt(b),e=>e.status===429);
  const policy=await b.tool('inspect_bridge',{action:'policy',id});
  assert.equal(policy.version,1);
  assert.equal(policy.audit.filter(row=>row.decision==='allowed').length,1);
  assert.equal(f.posts.filter(p=>p.content===post.text).length,0);
  assert.deepEqual(await receipt(f.nova),[]);
});

test('fresh bindings isolate bots, guilds, owners and identical configurations on distinct D1s',async()=>{
  const f=await fixture(), env=f.atlas.env, owner=await principal(env);
  for (const change of [{DISCORD_APPLICATION_ID:'20'},{DISCORD_GUILD_ID:'201'},{DISCORD_USER_ID:'77'},
    {DISCORD_CHANNEL_MODE:'channel',DISCORD_CHANNEL_ID:'200'}]) {
    await assert.rejects(principal({...env,...change,MCP_TOKEN:'must-not-rotate'}),/another bot, owner or scope/);
  }
  assert.equal((await f.atlas.sql('SELECT generation FROM bridge_identity').first()).generation,1);
  assert.notEqual(await principal({...env,DB:new D1()}),owner);
  assert.notEqual(await principal(f.nova.env),owner);
  const other=await send(f.nova);
  await send(f.atlas);
  const b=rotate(f);
  assert.equal((await send(f.nova)).message_id,other.message_id);
  assert.notEqual((await send(b)).message_id,other.message_id);
  assert.equal(f.posts.length,2);
});

test('a failed revocation rolls back completely and concurrent retries perform one rotation',async()=>{
  const f=await fixture(), db=f.bindings.ATLAS_DB.db, a=f.atlas, initial=await principal(a.env);
  const upload=await a.tool('create_upload',{filename:'retry.pdf',size:1});
  db.exec("CREATE TRIGGER interrupted BEFORE UPDATE ON file_uploads BEGIN SELECT RAISE(ABORT,'interrupted'); END");
  const b=rotate(f);
  await assert.rejects(send(b),/interrupted/);
  assert.equal(f.posts.length,0);
  assert.equal(db.prepare('SELECT generation FROM bridge_identity').get().generation,1);
  assert.equal(db.prepare('SELECT count(*) n FROM retired_bridge_keys').get().n,0);
  assert.ok(db.prepare('SELECT expires_at FROM file_uploads WHERE id=?').get(upload.upload_id).expires_at>0);
  db.exec('DROP TRIGGER interrupted');
  const owners=await Promise.all([principal(b.env),principal(f.make('atlas').env)]);
  assert.deepEqual(owners,[initial,initial]);
  assert.equal(db.prepare('SELECT generation FROM bridge_identity').get().generation,2);
  assert.equal(db.prepare('SELECT count(*) n FROM retired_bridge_keys').get().n,1);
  assert.equal(db.prepare('SELECT expires_at FROM file_uploads WHERE id=?').get(upload.upload_id).expires_at,0);
  await assert.rejects(principal({...a.env}),/retired/);
  assert.equal(db.prepare('SELECT generation FROM bridge_identity').get().generation,2);
});

test('an unresolved standalone send stays blocked across rotation until the same nonce is verified',async()=>{
  const f=await fixture(), a=f.atlas;
  a.fetch=async(url,options)=>{
    const response=await f.fetcher(url,options);
    if (options.method==='POST') throw new Error('lost response');
    return response;
  };
  await assert.rejects(send(a));
  const b=rotate(f), [entry]=await receipt(b);
  assert.equal(entry.state,'sending');
  assert.equal(entry.delivery_id.slice(0,24),f.posts[0].nonce);
  await assert.rejects(send(b),e=>e.status===409);
  await b.sql('UPDATE message_sends SET created_at=0').run();
  await b.tool('recover',{action:'send',delivery_id:entry.delivery_id,resolution:'sent',message_id:f.posts[0].id});
  assert.equal((await send(b)).already_sent,true);
  assert.equal(f.posts.length,1);
});

test('rotation preserves queued peer copies but they cannot be selected as a client upload',async()=>{
  const f=await fixture(), owner=await principal(f.atlas.env);
  const file={filename:'peer.pdf',upload_id:'peer-copy',content_hash:'digest',size:4};
  await f.atlas.sql(`INSERT INTO file_uploads(id,principal_id,token_hash,filename,size,expires_at,state,content_hash)
    VALUES(?,?,'internal-peer',?,?,?,'ready',?)`,file.upload_id,owner,file.filename,file.size,Date.now()+3600000,file.content_hash).run();
  const b=rotate(f);
  assert.deepEqual(await readyPeerFiles(b,[file]),[file]);
  await assert.rejects(prepareFiles(b,[file]),/Upload unavailable/);
});
