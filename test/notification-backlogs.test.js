import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Events, principal } from '../src/events.js';
import { expireConversations, ingestConversation } from '../src/conversation.js';
import { updateCollaborationMonitor } from '../src/collaboration-monitor.js';
import { sha } from '../src/files.js';
import { D1 } from './helpers/d1.js';
import { fixture } from './helpers/social.js';

async function subscribe(bridge) {
  const stamp = Date.now() + 3600000;
  await bridge.sql(`INSERT INTO subscriptions(id,principal_id,name,channel_id,user_id,url,secret,expires_at,verified_until)
    VALUES('sub',?,'request','guild:100','10','https://chatgpt.com/fixture',?,?,?)`,
    await principal(bridge.env),'whsec_'+btoa('fixture-signature-key'.repeat(2)),stamp,stamp).run();
  await bridge.sql("INSERT INTO subscription_auth VALUES('sub',NULL)").run();
}

test('notification cancellation affects only pending conversations and keeps terminal evidence', () => {
  const db = new D1().db;
  db.exec("INSERT INTO subscriptions(id,principal_id,name,channel_id,user_id,url,secret,expires_at,verified_until) VALUES('sub','p','request','room','u','','',999,999)");
  const add = db.prepare(`INSERT INTO requests(id,source,channel_id,user_id,payload,created_at,scope_channel_id,principal_id,cancelled_at)
    VALUES(?,?,'room','u','{}',1,'room','p',?)`);
  for (const [id,source,cancel] of [
    ['missing','conversation',2],['live','conversation',null],['sent','conversation',2],
    ['failed','conversation',2],['ordinary','message',2]
  ]) add.run(id,source,null);
  db.exec("UPDATE outbox SET delivered_at=1 WHERE id='sent'; UPDATE outbox SET failed_reason='http_410' WHERE id='failed'");
  db.exec("UPDATE requests SET cancelled_at=2 WHERE id!='live'");
  const read = () => db.prepare('SELECT id,failed_reason,delivered_at FROM outbox ORDER BY id').all().map(Object.values);
  assert.deepEqual(read(),[
    ['failed','http_410',null],['live',null,null],['missing','cancelled',null],['ordinary',null,null],['sent',null,1]
  ]);
  // Late failures cannot reopen a cancelled notification.
  const lateFailure = db.prepare(`UPDATE outbox SET next_at=?,lease_until=0,failed_reason=?
    WHERE id=? AND subscription_id='sub' AND generation=0`);
  for (const reason of [null,'http_403','attempts_exhausted']) {
    assert.equal(lateFailure.run(20,reason,'missing').changes,0);
    assert.deepEqual(read()[2],['missing','cancelled',null]);
  }
  assert.equal(lateFailure.run(20,null,'live').changes,1);
  assert.equal(lateFailure.run(25,'http_403','ordinary').changes,1);
  db.exec("UPDATE outbox SET delivered_at=7,first_delivered_at=7,lease_until=0 WHERE id='missing'");
  assert.deepEqual(read()[2],['missing','cancelled',7]);
  db.exec(`INSERT INTO operation_approvals(id,request_id,action_key,revision,name,args,channel_id,user_id,expires_at,state)
    VALUES('a','live','op',0,'test','{}','room','u',100,'pending')`);
  db.exec("UPDATE requests SET cancelled_at=3 WHERE id='live'; UPDATE requests SET revision=revision+1 WHERE id='live'");
  assert.deepEqual(read()[1], ['live','cancelled',null]);
});

test('superseding, stopping and forgetting cancel the matching wakes, and a resumed turn gets its own wake', async () => {
  const {nova,post} = await fixture();
  await subscribe(nova);
  const ingest = message => ingestConversation(nova,'201',message);
  const reason = async message => (await nova.sql('SELECT failed_reason FROM outbox WHERE id=?','message:'+message.id).first()).failed_reason;
  const first = post('おはよう');
  assert.equal(await ingest(first),true);
  const next = post('映画を観よう',undefined,{message_reference:{message_id:first.id}});
  assert.equal(await ingest(next),true);
  assert.equal(await reason(first),'cancelled');
  assert.equal(await reason(next),null);
  assert.equal(await ingest(post('二人とも止めて')),false);
  assert.equal(await reason(next),'cancelled');
  const later = post('何を観ようか？');
  assert.equal(await ingest(later),true);
  assert.equal(await reason(later),null);
  nova.env.SOCIAL_CHANNELS['201'] = {guild_id:'100',forget_before:new Date().toISOString()};
  await expireConversations(nova);
  assert.equal(await reason(later),'cancelled');
});

test('an in-flight webhook failure cannot reopen a cancelled conversation wake', async () => {
  for (const status of [429,403,204]) {
    const {nova,post} = await fixture();
    await subscribe(nova);
    const message = post('映画を観よう'), id = 'message:'+message.id;
    assert.equal(await ingestConversation(nova,'201',message),true);
    let calls = 0;
    const events = new Events({...nova.env,EVENTS_ENABLED:'true',EVENTS_ALLOWED_ORIGINS:'https://chatgpt.com'},async () => {
      calls++;
      await nova.sql('UPDATE requests SET cancelled_at=? WHERE id=?',Date.now(),id).run();
      return new Response(null,{status});
    });
    assert.equal((await events.deliver()).delivered,status===204 ? 1 : 0);
    const receipt = await nova.sql('SELECT delivered_at,failed_reason,attempts FROM outbox WHERE id=?',id).first();
    assert.equal(receipt.failed_reason,'cancelled');
    assert.equal(receipt.delivered_at!==null,status===204);
    assert.equal(receipt.attempts,1);
    assert.equal((await events.deliver()).delivered,0);
    assert.equal(calls,1);
  }
});

test('monitor drains more than 20 transport failures, including legacy receipts, once across concurrent ticks', async () => {
  const {nova} = await fixture(), db = nova.db.db;
  const job = db.prepare("INSERT INTO peer_outbox(id,handoff_id,kind,channel_id,payload,state,last_error) VALUES(?,?,'task','201','{}','failed','403')");
  for (let i=0;i<25;i++) job.run('job'+i,'handoff'+i);
  const legacy = 'alert:'+await sha((await principal(nova.env))+':transport:job0');
  db.prepare("INSERT INTO collaboration_alerts VALUES(?,NULL,'引き継ぎ転送の停止',1)").run(legacy);
  db.prepare("INSERT INTO peer_outbox(id,handoff_id,kind,channel_id,payload,state) VALUES(?,?,'alert','201','{}','sent')").run(legacy,legacy);
  await updateCollaborationMonitor(nova);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM collaboration_alerts').get().n,20);
  await Promise.all([updateCollaborationMonitor(nova),updateCollaborationMonitor(nova)]);
  await updateCollaborationMonitor(nova);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM collaboration_alerts').get().n,25);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM peer_outbox WHERE kind='alert'").get().n,25);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM peer_outbox WHERE failure_alerted=1").get().n,25);
  assert.equal(db.prepare("SELECT state FROM peer_outbox WHERE id=?").get(legacy).state,'sent');
});
