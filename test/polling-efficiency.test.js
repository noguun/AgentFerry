import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Bridge, toolDefinitions } from '../src/worker.js';
import { D1 } from './helpers/d1.js';
import { principal } from '../src/events.js';
import { readyRequests } from '../src/inbox.js';
import { updateCollaborationMonitor } from '../src/collaboration-monitor.js';
import { ingestConversation } from '../src/conversation.js';
import { historyPage, knownTaskThreads, pollScanLimit } from '../src/polling.js';

async function fixture() {
  const env={DB:new D1(),DISCORD_CHANNEL_MODE:'guild',DISCORD_GUILD_ID:'100',DISCORD_USER_ID:'10',DISCORD_APPLICATION_ID:'20',DISCORD_BOT_TOKEN:'fixture',MCP_TOKEN:'fixture',BRIDGE_AGENTS:{nova:'20',atlas:'30'},CHANNEL_SETUP_AGENT:'atlas',COLLAB_SELF:'nova',COLLAB_PEER_APPLICATION_ID:'30'};
  const catalog=[{id:'200',name:'general',guild_id:'100',type:0,last_message_id:'900'},{id:'201',name:'bridge',guild_id:'100',type:0,last_message_id:'900'}];
  const active=[],calls=[],failures=new Map(),messages=new Map();let activeFailure=false;
  const fetcher=async(url,options={})=>{
    const u=new URL(url),path=u.pathname.replace('/api/v10','');calls.push({path,method:options.method||'GET'});
    if(options.method==='PUT')return new Response(null,{status:204});
    if(options.method)return Response.json({id:'9999'});
    if(path==='/guilds/100/channels')return Response.json(catalog);
    if(path==='/guilds/100/threads/active')return activeFailure==='malformed'?Response.json({}):activeFailure?new Response(null,{status:503}):Response.json({threads:active});
    if(/^\/channels\/\d+$/.test(path))return Response.json(catalog.find(c=>c.id===path.split('/')[2])||{id:path.split('/')[2],guild_id:'100',type:11,parent_id:'200',owner_id:'20',name:'thread'});
    if(/\/messages\/\d+$/.test(path)){
      const [, ,channel, ,id]=path.split('/'), msg=messages.get(channel)?.find(m=>m.id===id);
      return msg?Response.json({...msg,channel_id:channel}):new Response(null,{status:404});
    }
    if(path.endsWith('/messages')){
      const channel=path.split('/')[2];if(failures.has(channel))return new Response(null,{status:failures.get(channel)});
      return Response.json((messages.get(channel)||[]).filter(m=>!u.searchParams.has('after')||BigInt(m.id)>BigInt(u.searchParams.get('after'))));
    }
    return new Response(null,{status:404});
  };
  const bridge=new Bridge(env,fetcher);
  await bridge.sql("INSERT INTO agent_channels VALUES('bridge','ready','201')").run();
  await bridge.sql('UPDATE collaboration_config SET enabled=1 WHERE id=1').run();
  for(const id of ['200','201'])await bridge.sql('INSERT INTO cursors VALUES(?,?)',id,'900').run();
  const history=async(count=1)=>{
    for(let i=0;i<count;i++){
      await bridge.save('message:'+String(1000+i),'message','200',String(1000+i),'10',{message:{content:'closed',attachments:[]}});
      await bridge.sql("UPDATE requests SET status='done',thread_id=? WHERE id=?",String(2000+i),'message:'+String(1000+i)).run();
    }
  };
  return{env,bridge,catalog,active,calls,failures,messages,history,restart:()=>new Bridge(env,fetcher),failActive:(value=true)=>{activeFailure=value;}};
}
const speech=(id,content='依頼: new request',author={id:'10'})=>({id,content,author,attachments:[],timestamp:new Date().toISOString()});

async function seedDueCooldowns(f) {
  const owner=await principal(f.env);
  await f.bridge.sql(`INSERT INTO channel_poll_backoff(principal_id,channel_id,next_poll_at,reason)
    VALUES(?1,'200',0,'inactive'),(?1,'201',0,'inactive')`,owner).run();
}

test('a later channel failure clears recovered rooms and retains the inaccessible room cooldown',async()=>{
  const f=await fixture();
  await seedDueCooldowns(f);
  await f.bridge.sql("INSERT INTO channel_poll_backoff(principal_id,channel_id,next_poll_at,reason) VALUES('other','200',0,'inactive')").run();
  f.catalog.push(...['204','205'].map(id=>({id,guild_id:'100',name:'new-room',type:0})));
  f.failures.set('204',403);
  f.messages.set('205',[speech('5001')]);
  f.env.DB.db.exec(`CREATE TRIGGER fail_cursor BEFORE INSERT ON cursors WHEN NEW.channel_id='205'
    BEGIN SELECT RAISE(ABORT,'cursor write failed'); END`);
  await assert.rejects(f.bridge.poll(),/cursor write failed/);
  const {results}=await f.bridge.sql('SELECT principal_id,channel_id,reason FROM channel_poll_backoff ORDER BY channel_id').all();
  assert.deepEqual(results.map(r=>[r.principal_id,r.channel_id,r.reason]),[['other','200','inactive'],[await principal(f.env),'204','unavailable']]);
  assert.equal(await f.bridge.sql("SELECT 1 FROM locks WHERE name='poll'").first(),null);
});

test('a poller that loses the lease cannot clear its successor’s cooldown or release its lock',async()=>{
  const f=await fixture();
  await seedDueCooldowns(f);
  f.catalog.push({id:'205',name:'new-room',type:0,guild_id:'100'});
  const fetcher=f.bridge.fetch, retryAt=Date.now()+300000;
  f.bridge.fetch=async(url,options)=>{
    if(new URL(url).pathname.endsWith('/channels/205/messages')){
      await f.bridge.sql("UPDATE locks SET owner='successor',expires=? WHERE name='poll'",retryAt).run();
      await f.bridge.sql("UPDATE channel_poll_backoff SET next_poll_at=?,reason='unavailable' WHERE channel_id='200'",retryAt).run();
    }
    return fetcher(url,options);
  };
  await f.bridge.poll();
  assert.equal((await f.bridge.sql("SELECT next_poll_at FROM channel_poll_backoff WHERE channel_id='200'").first()).next_poll_at,retryAt);
  assert.equal((await f.bridge.sql("SELECT owner FROM locks WHERE name='poll'").first()).owner,'successor');
});

test('a failed cooldown cleanup releases the lease and is retried by the next poll',async()=>{
  const f=await fixture();
  await seedDueCooldowns(f);
  f.env.DB.db.exec(`CREATE TRIGGER fail_clear BEFORE DELETE ON channel_poll_backoff
    BEGIN SELECT RAISE(ABORT,'cooldown cleanup failed'); END`);
  await assert.rejects(f.bridge.poll(),/cooldown cleanup failed/);
  assert.equal(await f.bridge.sql("SELECT 1 FROM locks WHERE name='poll'").first(),null);
  assert.equal((await f.bridge.sql('SELECT COUNT(*) n FROM channel_poll_backoff').first()).n,2);
  f.env.DB.db.exec('DROP TRIGGER fail_clear');
  await f.restart().poll();
  assert.equal((await f.bridge.sql('SELECT COUNT(*) n FROM channel_poll_backoff').first()).n,0);
});

test('explicitly empty channels sleep after one GET and immediately wake on a new catalog message',async()=>{
  const f=await fixture();
  f.catalog.push(...['300','301','302'].map(id=>({id,name:'empty',guild_id:'100',type:0,last_message_id:null})),
    {id:'303',name:'unknown',guild_id:'100',type:0});
  const poll=async()=>{f.calls.length=0;await f.restart().poll();return f.calls.filter(c=>c.path.endsWith('/messages')).map(c=>c.path);};
  assert.deepEqual(await poll(),['300','301','302','303'].map(id=>'/channels/'+id+'/messages'));
  assert.deepEqual(await poll(),['/channels/303/messages']);
  f.catalog.find(c=>c.id==='301').last_message_id='4001';
  f.messages.set('301',[speech('4001')]);
  assert.deepEqual(await poll(),['/channels/301/messages','/channels/303/messages']);
  assert.equal((await f.bridge.get('message:4001')).channel_id,'301');
});

test('history seeks through large completed queues and sleeping threads do not starve later candidates',async()=>{
  const f=await fixture(),db=f.bridge.db.db,owner=await principal(f.env);
  const insert=db.prepare("INSERT INTO requests(id,source,channel_id,user_id,payload,created_at,status,scope_channel_id,principal_id,thread_id) VALUES(?,'message','200','10','{}',0,'done','guild:100',?,?)");
  const sleep=db.prepare("INSERT INTO channel_poll_backoff(principal_id,channel_id,next_poll_at,reason) VALUES(?,?,?,'inactive')");
  const expiry=Date.now()+600000;
  db.exec('BEGIN');
  for(let i=10000;i<30000;i++) {insert.run('old:'+i,owner,String(i));sleep.run(owner,String(i),expiry);}
  db.exec('COMMIT');
  const page=await historyPage(f.bridge,'29995');
  assert.equal(page.length,pollScanLimit);
  assert.deepEqual(page.slice(0,6).map(r=>r.thread_id),['29996','29997','29998','29999','10000','10001']);
  assert.deepEqual(await knownTaskThreads(f.bridge,['29999','not-a-task']),['29999']);
  for(let i=0;i<2;i++) {
    await f.restart().poll();
    assert.equal((await f.bridge.sql('SELECT last_thread_id FROM poll_rotation').first()).last_thread_id,['10039','10079'][i]);
  }
  await f.bridge.sql("UPDATE channel_poll_backoff SET next_poll_at=0 WHERE channel_id='10088'").run();
  f.calls.length=0;await f.restart().poll();
  assert.deepEqual(f.calls.filter(c=>c.path.endsWith('/messages')).map(c=>c.path),['/channels/10088/messages']);
});

test('unavailable history is deferred across Worker restarts before it consumes the 20-channel budget',async()=>{
  const f=await fixture();await f.history(18);
  for(let i=0;i<18;i++)f.failures.set(String(2000+i),i%2?403:404);
  assert.equal((await f.bridge.poll()).errors.length,18);
  assert.equal((await f.bridge.sql('SELECT COUNT(*) n FROM channel_poll_backoff').first()).n,18);
  f.calls.length=0;await f.restart().poll();
  assert.equal(f.calls.length,2,'Idle tick should only discover channels and active threads');
  f.catalog.push({id:'3000',name:'new',guild_id:'100',type:0,last_message_id:'3001'});
  f.messages.set('3000',[speech('3001')]);f.calls.length=0;
  assert.equal((await f.restart().poll()).inserted,1);
  assert.ok(f.calls.some(c=>c.path==='/channels/3000/messages'));
  assert.ok(!f.calls.some(c=>/^\/channels\/20\d\d\/messages$/.test(c.path)));
  assert.equal(await f.bridge.sql("SELECT message_id FROM cursors WHERE channel_id='2000'").first(),null);
});

test('403/404 retry delay is bounded and a successful due retry clears it',async()=>{
  const f=await fixture();await f.history();f.failures.set('2000',403);
  for(const minutes of [5,10,15,15]){
    const start=Date.now();await f.bridge.poll();
    const state=await f.bridge.sql("SELECT * FROM channel_poll_backoff WHERE channel_id='2000'").first();
    assert.ok(state.next_poll_at>=start+minutes*60000&&state.next_poll_at<=Date.now()+minutes*60000);
    assert.ok(state.failures<=3);
    await f.bridge.sql("UPDATE channel_poll_backoff SET next_poll_at=0 WHERE channel_id='2000'").run();
  }
  f.failures.delete('2000');f.active.push({id:'2000',guild_id:'100',parent_id:'200',type:11});
  await f.restart().poll();
  assert.equal(await f.bridge.sql("SELECT * FROM channel_poll_backoff WHERE channel_id='2000'").first(),null);
});

test('active discovery and a changed last-message ID bypass old cooldowns',async()=>{
  const f=await fixture();await f.history();f.failures.set('2000',404);await f.bridge.poll();
  f.failures.delete('2000');f.active.push({id:'2000',guild_id:'100',parent_id:'200',owner_id:'20',name:'reopened',type:11,last_message_id:'4001'});
  f.messages.set('2000',[speech('4001')]);
  assert.equal((await f.restart().poll()).inserted,1);
  assert.equal(await f.bridge.sql("SELECT * FROM channel_poll_backoff WHERE channel_id='2000'").first(),null);
  // A listed channel with unchanged inaccessible content is not retried each minute.
  f.catalog.push({id:'3000',name:'restricted',guild_id:'100',type:0,last_message_id:'5000'});f.failures.set('3000',403);
  await f.bridge.poll();f.calls.length=0;await f.restart().poll();
  assert.ok(!f.calls.some(c=>c.path==='/channels/3000/messages'));
  f.catalog.at(-1).last_message_id='5001';f.failures.delete('3000');f.messages.set('3000',[speech('5001')]);
  assert.equal((await f.restart().poll()).inserted,1);
});

test('inactive empty threads sleep for five minutes but pending work still receives cancellation',async()=>{
  const f=await fixture();await f.history();await f.bridge.poll();
  const state=await f.bridge.sql("SELECT * FROM channel_poll_backoff WHERE channel_id='2000'").first();
  assert.equal(state.reason,'inactive');assert.equal(state.failures,0);
  f.calls.length=0;await f.restart().poll();assert.ok(!f.calls.some(c=>c.path==='/channels/2000/messages'));
  await f.bridge.sql("UPDATE requests SET status='claimed' WHERE id='message:1000'").run();
  f.messages.set('2000',[speech('4002','キャンセル')]);
  await f.restart().poll();assert.ok((await f.bridge.get('message:1000')).cancelled_at);
});

test('active-list failures do not classify all history as inactive; backoff survives key rotation',async()=>{
  for(const failure of [true,'malformed']){
    const f=await fixture();await f.history();f.failActive(failure);await f.bridge.poll();
    assert.equal((await f.bridge.sql('SELECT COUNT(*) n FROM channel_poll_backoff').first()).n,0);
    f.failures.set('2000',404);await f.bridge.poll();f.calls.length=0;
    f.env.MCP_TOKEN='rotated-fixture';await f.restart().poll();
    assert.ok(!f.calls.some(c=>c.path==='/channels/2000/messages'));
  }
});

test('ready inbox uses the partial ordered index with large completed history and retains readiness rules',async()=>{
  const f=await fixture(),owner=await principal(f.env),db=f.env.DB.db;
  const insert=db.prepare("INSERT INTO requests(id,source,channel_id,user_id,payload,created_at,status,scope_channel_id,principal_id) VALUES(?,'message','200','10','{}',?,'done','guild:100',?)");
  db.exec('BEGIN');for(let i=0;i<30000;i++)insert.run('old:'+i,i,owner);db.exec('COMMIT');
  let query,params;const sql=f.bridge.sql.bind(f.bridge);
  f.bridge.sql=(q,...args)=>{query=q;params=args;return sql(q,...args);};
  assert.deepEqual(await readyRequests(f.bridge,1),[]);
  const plan=db.prepare('EXPLAIN QUERY PLAN '+query).all(...params).map(r=>r.detail);
  assert.ok(plan.some(s=>s.includes('requests_ready_scope')),plan.join('\n'));
  assert.ok(!plan.some(s=>s.includes('TEMP B-TREE')),plan.join('\n'));
  for(const id of ['ready','active','blocked','cancelled','expired','waiting'])await f.bridge.save(id,'message','200','900','10',{message:{content:id}});
  await f.bridge.sql("UPDATE requests SET status='claimed',lease_until=? WHERE id='active'",Date.now()+60000).run();
  await f.bridge.sql("UPDATE requests SET cancelled_at=1 WHERE id='cancelled'").run();
  await f.bridge.sql("UPDATE requests SET status='claimed',lease_until=1 WHERE id='expired'").run();
  await f.bridge.sql("UPDATE requests SET ready_at=? WHERE id='waiting'",Date.now()+60000).run();
  await f.bridge.sql("INSERT INTO request_actions(request_id,action_key,name,target,state,created_at) VALUES('blocked','send','send_message','200','sending',0)").run();
  assert.deepEqual(new Set((await readyRequests(f.bridge)).map(r=>r.id)),new Set(['ready','expired']));
});

test('unchanged request and transport alerts do not reattempt inserts; new states still queue exactly once',async()=>{
  const f=await fixture();await f.bridge.save('message:1000','message','200','1000','10',{message:{content:'work'}});
  await f.bridge.sql('UPDATE requests SET created_at=?',Date.now()-600000).run();
  await f.bridge.sql("INSERT INTO peer_outbox(id,handoff_id,kind,channel_id,payload,state,last_error) VALUES('failed-job','job','task','201','{}','failed','403')").run();
  await updateCollaborationMonitor(f.bridge);
  const before=(await f.bridge.sql('SELECT COUNT(*) n FROM collaboration_alerts').first()).n;assert.equal(before,2);
  const writes=[],sql=f.bridge.sql.bind(f.bridge);
  f.bridge.sql=(query,...args)=>{const statement=sql(query,...args);return{...statement,async run(){writes.push(query);return statement.run();}};};
  await updateCollaborationMonitor(f.bridge);
  assert.equal(writes.filter(q=>/INSERT.*(collaboration_alerts|peer_outbox)/.test(q)).length,0);
  await f.bridge.sql("UPDATE requests SET status='claimed',lease_until=1 WHERE id='message:1000'").run();
  await updateCollaborationMonitor(f.bridge);
  assert.equal((await f.bridge.sql('SELECT COUNT(*) n FROM collaboration_alerts').first()).n,3);
  assert.equal((await f.bridge.sql("SELECT COUNT(*) n FROM peer_outbox WHERE kind='alert'").first()).n,3);
});

test('documented reaction example executes and conversation advice names tools in the compact manifest',async()=>{
  const f=await fixture(),guide=readFileSync(new URL('../TOOL_GUIDE.md',import.meta.url),'utf8');
  await f.bridge.save('message:1000','message','200','1000','10',{message:{content:'react',attachments:[]}});
  const claim=await f.bridge.tool('read_request',{id:'message:1000',claim:true});
  await f.bridge.tool('administer',{action:'reaction',id:claim.id,claim_token:claim.claim_token,target:guide.match(/target=(\w+)\/reply/)[1],emoji:'👍',added:true});
  assert.deepEqual(f.calls.filter(c=>c.method==='PUT').map(c=>decodeURIComponent(c.path)), [
    '/channels/200/messages/1000/reactions/👀/@me', '/channels/200/messages/1000/reactions/👍/@me'
  ]);
  const hello=speech('6000','hello',{id:'30',bot:true});
  f.messages.set('201',[hello]);
  await ingestConversation(f.bridge,'201',hello);
  const read=await f.bridge.tool('read_request',{id:'message:6000',claim:true});
  assert.match(read.conversation.instructions,/collaborate\(action=talk\)/);
  assert.doesNotMatch(read.conversation.instructions,/talk_to_peer|finish_handoff/);
  assert.ok(toolDefinitions.find(t=>t.name==='collaborate').inputSchema.properties.action.enum.includes('talk'));
});

test('a claimed public reply validates its source from the live tail and sends in four Discord calls', async () => {
  const { sharedFixture } = await import('./helpers/shared-fixture.js');
  const f = await sharedFixture(new D1(),new D1());
  f.bindings.SOCIAL_PUBLIC_GUILD_ID='100';
  const bot=f.make('nova');
  const original=f.post('<@20> 話せる？',{id:'10'},{channel_id:'200',mentions:[{id:'20'}]});
  await bot.poll();
  const turn=await f.claim(bot,'message:'+original.id);
  await f.drain();
  f.calls.length=0;
  const reply=await bot.tool('collaborate',{action:'talk',id:turn.id,claim_token:turn.claim_token,text:'話せるよ',delivery_id:'count-public-reply'});
  await f.drain();
  assert.equal(reply.completed,true);
  assert.deepEqual(f.calls.filter(c=>c.agent==='nova').map(c=>[c.method,c.path]),[
    ['GET','/channels/200'],['GET','/guilds/100/roles'],['GET','/channels/200/messages'],
    ['POST','/channels/200/messages']
  ]);
  // A separate turn never reuses that live public-channel authorization.
  const later=f.post('<@20> 続き？',{id:'10'},{channel_id:'200',mentions:[{id:'20'}]});
  await bot.poll();
  const claimed=await f.claim(bot,'message:'+later.id);
  f.roles[0].permissions='0';
  f.calls.length=0;
  await assert.rejects(bot.tool('collaborate',{action:'talk',id:claimed.id,claim_token:claimed.claim_token,text:'続き',delivery_id:'count-revoked-talk'}),/enable/);
  assert.ok(f.calls.some(c=>c.path==='/guilds/100/roles'));
  assert.ok(!f.calls.some(c=>c.method==='POST'));
});

for (const scenario of ['older', 'deleted', 'edited']) {
  test('public reply revalidates a source that was '+scenario+' after claim', async () => {
    const { sharedFixture } = await import('./helpers/shared-fixture.js');
    const f = await sharedFixture(new D1(),new D1());
    f.bindings.SOCIAL_PUBLIC_GUILD_ID='100';
    const bot=f.make('nova');
    const original=f.post('<@20> 明日の予定は？',{id:'10'},{channel_id:'200',mentions:[{id:'20'}]});
    await bot.poll();
    const turn=await f.claim(bot,'message:'+original.id);
    if (scenario==='older') {
      // A newer unrelated message advances the intake cursor past the source.
      const other=f.post('お知らせ',{id:'98'},{channel_id:'200'});
      await bot.poll();
      assert.equal((await bot.sql('SELECT message_id FROM cursors WHERE channel_id=?','200').first()).message_id,other.id);
    } else if (scenario==='deleted') {
      f.posts.splice(f.posts.indexOf(original),1);
    } else {
      original.content='<@20> 次の火曜日の予定は？';
      original.edited_timestamp=new Date().toISOString();
    }
    await f.drain();
    f.calls.length=0;
    const talk=bot.tool('collaborate',{action:'talk',id:turn.id,claim_token:turn.claim_token,text:'午後です',delivery_id:'source-check-'+scenario});
    if(scenario==='older') assert.equal((await talk).completed,true);
    else await assert.rejects(talk,scenario==='deleted' ? /deleted/ : /edited/);
    await f.drain();
    const calls=f.calls.filter(c=>c.agent==='nova');
    const sourceReads=calls.filter(c=>c.method==='GET' && c.path==='/channels/200/messages/'+original.id);
    assert.equal(sourceReads.length,scenario==='edited'?0:1);
    assert.equal(calls.filter(c=>c.method==='POST').length,scenario==='older'?1:0);
    if (scenario==='deleted') assert.ok((await bot.get(turn.id)).cancelled_at);
  });
}
