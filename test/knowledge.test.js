import test from 'node:test';
import assert from 'node:assert/strict';
import { D1 } from './helpers/d1.js';
import { knowledgeTool } from '../src/knowledge.js';

const read = (1n<<10n | 1n<<16n).toString();
const privateChannel = '202', publicChannel = '203', privateThread = '204', roleDenied = '205', otherPublic = '206';
function fixture() {
  const db = new D1(), calls = [], denied = new Set(), members = new Set();
  const channel = (id, type = 0, extra = {}) => ({ id, type, guild_id:'100', permission_overwrites:[], ...extra });
  const channels = new Map([channel(privateChannel),channel(publicChannel),channel(otherPublic),channel(privateThread,12,{parent_id:privateChannel}),
    channel(roleDenied,0,{permission_overwrites:[{type:1,id:'98',deny:read,allow:'0'}]})].map(ch => [ch.id,ch]));
  let search;
  const agents = {nova:new D1(),atlas:new D1()};
  const agent = (name, home = publicChannel, source = 'message') => {
    const bot = name === 'nova' ? '11' : '12';
    const row = { id:name+home, user_id:'99', channel_id:home, message_id:'601', source, status:'claimed', claim_token:'current',
      revision:0, read_revision:0, created_at:Date.now(), lease_until:Date.now()+60000, payload:'{}' };
    const bridge = {env:{DB:agents[name],MCP_TOKEN:'fixture-'+name,DISCORD_USER_ID:'99',BRIDGE_AGENT:name, DISCORD_APPLICATION_ID:bot, DISCORD_GUILD_ID:'100',DISCORD_CHANNEL_MODE:'guild'},
      ctx:{knowledgeDb:db}, sql:(query,...args)=>db.prepare(query).bind(...args), get:async () => row, discord:async raw => {
        const url = new URL(raw,'https://discord.com'), path=url.pathname;
        calls.push(raw);
        if (path === '/guilds/100/messages/search') return search(url.searchParams);
        const [,kind,id,property,group,user] = path.split('/');
        assert.equal(kind,'channels');
        if (property === 'permissions' && group === 'role') return {permissions:id === privateChannel ? '0' : read};
        if (property === 'permissions' && group === 'member') return {permissions:denied.has(id+user) ? '0' : read};
        if (property === 'thread-members') {
          if (members.has(id+group)) return {user_id:group,id};
          throw Object.assign(new Error('not a member'),{discordStatus:404});
        }
        if (!property && channels.has(id)) return channels.get(id);
        throw Error('Unexpected request '+raw);
      }};
    const run = (name,args = {}) => knowledgeTool(bridge,name,{id:row.id,claim_token:'current',...args});
    return {row,bridge,run};
  };
  return {agent, calls, denied, members, channels, db, setSearch:fn=>{search=fn;}};
}
test('guild search checks the reply audience and human, groups permission checks and returns Discord links',async () => {
  const f=fixture(), task=f.agent('nova');
  f.setSearch(query=>{
    assert.equal(query.get('content'),'研究');
    assert.equal(query.get('author_id'),'12');
    assert.match(query.get('min_id'),/^\d+$/);
    return {messages:[publicChannel,privateChannel,roleDenied,privateThread,publicChannel].map((channel_id,i)=>[{id:String(i+100),channel_id,content:String(i),author:{id:'12'}}])};
  });
  f.members.add(privateThread+'99');
  const result=await task.run('search_messages',{query:'研究',author_id:'12',after:'2026-01-01'});
  assert.deepEqual(result.messages.map(m=>m.id),['100','104']);
  assert.equal(result.messages[0].url,'https://discord.com/channels/100/203/100');
  assert.equal(f.calls.filter(p=>p==='/channels/203/permissions/member/99').length,1);
  await assert.rejects(task.run('search_messages',{query:'x',channel_id:privateChannel}),/unavailable/);
  f.denied.add('20399');
  await assert.rejects(task.run('search_messages',{query:'x'}),/cannot read/);
});
test('private thread search verifies membership and indexing or rate limiting never triggers eager retry',async () => {
  const f=fixture(), task=f.agent('atlas',privateThread);
  await assert.rejects(task.run('search_messages',{query:'x'}));
  f.members.add(privateThread+'99');
  f.setSearch(()=>({code:110000,retry_after:3}));
  assert.deepEqual(await task.run('search_messages',{query:'x'}),{status:'indexing',retry_after:3});
  f.setSearch(()=>{ throw Object.assign(Error(),{discordStatus:429,retryAfterMs:4000}); });
  assert.deepEqual(await task.run('search_messages',{query:'x'}),{status:'rate_limited',retry_after:4});
  assert.equal(f.calls.filter(p=>p.startsWith('/guilds/')).length,2);
});
test('both agents share a scoped board, preserve edit and delete metadata and reject stale revisions',async () => {
  const f=fixture(), a=f.agent('nova',privateChannel), b=f.agent('atlas',privateChannel), outside=f.agent('atlas');
  const key='decision', value={key,revision:0,text:'Keep Workers for now'};
  assert.equal((await a.run('note_write',value)).revision,1);
  assert.equal((await a.run('note_write',value)).revision,1);
  assert.equal((await b.run('note_search',{query:'workers'})).notes[0].key,key);
  assert.deepEqual((await outside.run('note_search')).notes,[]);
  assert.equal((await b.run('note_read',{key})).note.text,value.text);
  await b.run('note_write',{key,revision:1,text:'Use Workers'});
  await assert.rejects(a.run('note_write',{key,revision:1,text:'Old plan'}),/Note changed/);
  await b.run('note_delete',{key,revision:2});
  assert.deepEqual(await a.run('note_read',{key}),{note:null,revision:3});
  assert.deepEqual((await a.run('note_search')).notes,[]);
  const history=(await b.run('note_history',{key})).history;
  assert.deepEqual(history.map(h=>[h.revision,h.agent,h.deleted]),[[3,'atlas',1],[2,'atlas',0],[1,'nova',0]]);
  assert.ok(history.every(h=>h.text===undefined));
  f.denied.add(privateChannel+'12');
  await assert.rejects(b.run('note_history',{key}),/Board unavailable/);
  assert.equal((await a.run('note_write',{key,revision:3,text:'Restored'})).revision,4);
  await assert.rejects(a.run('note_read',{key,claim_token:'wrong'}),/claim/);
});
test('handoffs use verified origin, private boards cannot transfer to an unrestricted return, bot chat cannot write',async () => {
  const f=fixture(), h=f.agent('nova',publicChannel,'handoff');
  h.row.payload=JSON.stringify({origin_read_revision:2});
  let origin={channel_id:privateChannel, user_id:'99', revision:2};
  h.bridge.ctx.readHandoffOrigin=async()=>origin;
  await assert.rejects(h.run('note_search'),/Board unavailable/);
  origin={...origin,channel_id:publicChannel};
  await h.run('note_write',{key:'handoff',text:'Reviewed',revision:0});
  origin.revision++;
  await assert.rejects(h.run('note_read',{key:'handoff'}),/current handoff origin/);
  const b=f.agent('atlas',publicChannel,'conversation');
  b.row.payload=JSON.stringify({message:{author:{id:'11',bot:true},content:'A bot message'},conversation:{}});
  await assert.rejects(b.run('note_write',{key:'bot',text:'do it',revision:0}),/human-originated/);
  b.row.payload=JSON.stringify({message:{author:{id:'99'},content:'Save a note'},conversation:{}});
  await b.run('note_write',{key:'bot',text:'Remember this',revision:0});
});

test('normal semantic tools share the same channel board across separate agent databases', async () => {
  const {sharedFixture} = await import('./helpers/shared-fixture.js');
  const f = await sharedFixture(new D1(), new D1());
  for (const bridge of [f.nova,f.atlas]) {
    const discord = bridge.discord.bind(bridge);
    bridge.discord = (path,options) => path.includes('/permissions/member/') ? Promise.resolve({ permissions:read }) : discord(path,options);
  }
  const y = await f.create(f.nova), m = await f.create(f.atlas);
  const key = 'review';
  await f.nova.tool('collaborate',{action:'save_note',id:y.id,claim_token:y.claim_token,key,revision:0,text:'ready'});
  const result = await f.atlas.tool('inspect_bridge',{action:'note',id:m.id,claim_token:m.claim_token,key});
  assert.equal(result.note.text,'ready');
  assert.equal(result.note.agent,'nova');
  assert.equal((await f.atlas.sql('SELECT count(*) AS n FROM shared_notes').first()).n,0);
  await f.drain();
});


test('a project board spans public channels; access follows the board and the live reply audience', async () => {
  const f = fixture();
  const a = f.agent('nova',publicChannel), b = f.agent('atlas',otherPublic), privateTask = f.agent('nova',privateChannel);
  const key = 'proposal', project = 'traffic';
  await a.run('note_write',{key,project,revision:0,text:'Initial draft'});
  assert.deepEqual(f.calls,['/channels/'+publicChannel,'/channels/'+publicChannel+'/permissions/member/99',
    '/channels/'+publicChannel+'/permissions/member/11']);
  const ref = {key,project,channel_id:publicChannel};
  assert.equal((await b.run('note_search',{...ref,query:'draft'})).notes.length,1);
  await b.run('note_write',{...ref,revision:1,text:'Agreed by both'});
  const updated = (await a.run('note_read',{key,project})).note;
  assert.equal(updated.channel_id,publicChannel);
  assert.equal(updated.origin_channel_id,otherPublic);
  assert.equal(updated.message_channel_id,otherPublic);
  assert.deepEqual((await b.run('note_history',ref)).history.map(v=>v.origin_channel_id),[otherPublic,publicChannel]);
  assert.equal((await privateTask.run('note_read',ref)).note.text,'Agreed by both');
  await assert.rejects(privateTask.run('note_write',{...ref,revision:2,text:'Private meeting'}),/Both channels/);
  await assert.rejects(b.run('note_history',{...ref,channel_id:privateChannel}),/unavailable/);
  await assert.rejects(b.run('note_write',{...ref,channel_id:privateChannel,revision:0,text:'new'}),/unavailable/);
  f.denied.add(publicChannel+'12');
  await assert.rejects(b.run('note_read',ref),/unavailable/);
  f.denied.clear(); f.denied.add(publicChannel+'99');
  await assert.rejects(b.run('note_search',ref),/unavailable/);
  f.denied.clear(); f.denied.add(otherPublic+'12');
  await assert.rejects(b.run('note_delete',{...ref,revision:2}),/unavailable/);
  f.denied.clear();
  await b.run('note_delete',{...ref,revision:2});
  assert.equal((await a.run('note_read',{key,project})).revision,3);
});

test('five public sibling threads share parent permissions in eleven Discord reads; private memberships remain per thread', async () => {
  const f = fixture(), task = f.agent('nova');
  const hits = Array.from({length:5}, (_,i)=>String(300+i));
  for (const id of hits) f.channels.set(id,{id, type:11, parent_id:otherPublic, guild_id:'100'});
  f.setSearch(()=>({messages:hits.map((id,i)=>[{id:String(600+i),channel_id:id,content:'match'}])}));
  assert.equal((await task.run('search_messages',{query:'match'})).messages.length,5);
  assert.equal(f.calls.length,11);
  assert.equal(f.calls.filter(path=>path==='/channels/'+otherPublic+'/permissions/member/99').length,1);
  assert.equal(f.calls.filter(path=>path==='/channels/'+otherPublic+'/permissions/role/100').length,1);
  const anotherPrivate = '309';
  f.channels.set(anotherPrivate,{id:anotherPrivate,type:12,parent_id:privateChannel,guild_id:'100'});
  f.setSearch(()=>({messages:[privateThread,anotherPrivate].map((id,i)=>[{id:String(610+i),channel_id:id}])}));
  f.members.add(privateThread+'99');
  f.calls.length=0;
  const privateResults=await f.agent('atlas',privateThread).run('search_messages',{query:'match'});
  assert.deepEqual(privateResults.messages.map(m=>m.channel_id),[privateThread]);
  assert.equal(f.calls.filter(p=>p.endsWith('/thread-members/99')).length,2);
});

test('short and filtered search pages advance by the requested window with no hidden source identifiers or totals', async () => {
  const f=fixture(), task=f.agent('nova');
  f.setSearch(params=>{
    assert.equal(params.get('limit'),'4');
    const offset=Number(params.get('offset') || 0);
    return {messages:[[{id:'123',channel_id:offset===0?privateChannel:publicChannel}]],total_results:6};
  });
  const page=await task.run('search_messages',{query:'match',limit:4});
  assert.deepEqual(page,{status:'ok',messages:[],next_offset:4});
  const next=await task.run('search_messages',{query:'match',limit:4,offset:page.next_offset});
  assert.deepEqual(next.messages.map(m=>m.channel_id),[publicChannel]);
  assert.equal(next.next_offset,undefined);
});

test('Discord rate limiting on requester, result or board permission calls returns a retry delay', async () => {
  const f=fixture(), task=f.agent('nova');
  f.setSearch(()=>({messages:[[{id:'339',channel_id:otherPublic}]]}));
  const discord=task.bridge.discord.bind(task.bridge);
  let limited;
  task.bridge.discord=async path=>{
    if (path===limited) throw Object.assign(Error('Discord 429'),{discordStatus:429,retryAfterMs:1250});
    return discord(path);
  };
  const expected={status:'rate_limited',retry_after:2};
  limited='/channels/'+publicChannel+'/permissions/member/99';
  assert.deepEqual(await task.run('search_messages',{query:'match'}),expected);
  limited='/channels/'+otherPublic+'/permissions/role/100';
  assert.deepEqual(await task.run('search_messages',{query:'match'}),expected);
  limited='/channels/'+publicChannel+'/permissions/member/11';
  assert.deepEqual(await task.run('note_write',{key:'a',text:'x',revision:0}),expected);
  assert.equal((await f.db.prepare('SELECT count(*) AS n FROM shared_notes').first()).n,0);
});

test('stable note and history cursors page tied times without skipping live entries and use the recent index', async () => {
  const f=fixture(), t=f.agent('nova');
  for (const key of ['メモ B','メモ A','メモ D','メモ C']) await t.run('note_write',{key,revision:0,text:'こんにちは'});
  await f.db.prepare('UPDATE shared_notes SET updated_at=100').run();
  const first=await t.run('note_search',{limit:2,query:'メモ'});
  const second=await t.run('note_search',{limit:2,query:'メモ',cursor:first.next_cursor});
  assert.deepEqual([...first.notes,...second.notes].map(n=>n.key),['メモ A','メモ B','メモ C','メモ D']);
  assert.equal(second.next_cursor,undefined);
  await assert.rejects(t.run('note_search',{cursor:'invalid'}),/cursor/);
  await assert.rejects(t.run('note_history',{key:'メモ A',cursor:'-2'}),/cursor/);
  const plan=await f.db.prepare('EXPLAIN QUERY PLAN SELECT note_key,updated_at FROM shared_notes WHERE guild_id=? AND channel_id=? AND project=? AND text IS NOT NULL ORDER BY updated_at DESC,note_key LIMIT 9').bind('100',publicChannel,'default').all();
  assert.ok(plan.results.some(entry=>entry.detail.includes('shared_notes_recent')));
  assert.ok(!plan.results.some(entry=>entry.detail.includes('TEMP B-TREE')));
  for (let revision=1;revision<=51;revision++) await t.run('note_write',{key:'メモ A',revision,text:'version '+revision});
  const history=await t.run('note_history',{key:'メモ A'});
  const older=await t.run('note_history',{key:'メモ A',cursor:history.next_cursor});
  assert.equal(history.history.length,50);
  assert.deepEqual(older.history.map(h=>h.revision),[2,1]);
  assert.equal(older.next_cursor,undefined);
});
