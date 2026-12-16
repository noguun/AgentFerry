import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { Bridge, toolDefinitions, operationSchemas } from '../src/worker.js';
import { toolGroups, resolveTool } from '../src/tool-catalog.js';
import { D1 } from './helpers/d1.js';
import { updateCollaborationMonitor } from '../src/collaboration-monitor.js';

async function fixture() {
  const calls = [], env = { DB: new D1(), DISCORD_CHANNEL_MODE:'guild', DISCORD_GUILD_ID:'100', DISCORD_USER_ID:'10', DISCORD_USER_IDS:'11', DISCORD_APPLICATION_ID:'20', DISCORD_BOT_TOKEN:'fixture', MCP_TOKEN:'fixture', BRIDGE_AGENTS:{nova:'20',atlas:'30'},CHANNEL_SETUP_AGENT:'atlas',COLLAB_SELF:'nova', COLLAB_PEER_APPLICATION_ID:'30' };
  const bridge = new Bridge(env, async (url, options={}) => {
    calls.push({ url:String(url), method:options.method || 'GET' });
    if (options.method) return options.method === 'PUT' ? new Response(null,{status:204}) : Response.json({id:'500'});
    if (String(url).includes('/messages?')) return Response.json([{id:'299',author:{id:'10'},content:'history'}]);
    return Response.json({id:'200',guild_id:'100',type:0});
  });
  const save = async (id='message:300', source='message', user='10', payload={}) => {
    await bridge.save(id,source,'200',id.split(':')[1],user,{message:{id:id.split(':')[1],content:'Question',attachments:[]},...payload}); return id;
  };
  return {bridge, env, calls, save};
}

test('13-tool manifest is under 11 KiB; all capabilities map to explicit operation handlers', () => {
  assert.equal(toolDefinitions.length,13);
  assert.ok(Buffer.byteLength(JSON.stringify(toolDefinitions)) < 11*1024);
  const available = new Set(operationSchemas.map(t=>t.name));
  for (const [name, actions] of Object.entries(toolGroups)) for (const [action, expected] of Object.entries(actions)) {
    assert.ok(available.has(expected)); assert.deepEqual(resolveTool(name,{action,id:'x'}),{name:expected,args:{id:'x'}});
  }
  assert.throws(()=>resolveTool('administer',{action:'__proto__'}),/Invalid/);
  assert.throws(()=>resolveTool('inspect_bridge',{action:'delete_message'}),/Invalid/);
  const recovery=toolDefinitions.find(t=>t.name==='recover');
  assert.deepEqual(new Set(recovery.inputSchema.properties.resolution.enum),new Set(['sent','retry','done','cancel']));
  assert.equal(toolDefinitions.find(t=>t.name==='read_request').annotations.readOnlyHint,false);
});

test('claim/read and send/complete finish a normal request in two calls, with an idempotent retry',async()=>{
  const {bridge,save,calls}=await fixture(),id=await save();
  const read=await bridge.tool('read_request',{id,claim:true,detail:'compact'});
  assert.equal(read.claimed,true); assert.equal(read.message.content,'Question'); assert.equal(read.messages,undefined);
  const args={id,claim_token:read.claim_token,text:'Answer',delivery_id:'compact-answer',complete:true};
  const sent=await bridge.tool('send_message',args);
  assert.equal(sent.completed,true); assert.equal((await bridge.get(id)).status,'done');
  const retry=await bridge.tool('send_message',args);
  assert.equal(retry.message_id,sent.message_id); assert.equal(retry.already_sent,true);
  assert.equal(calls.filter(c=>c.method==='POST').length,1);
});

test('failed claim does no history work; read failure releases only the new matching claim',async()=>{
  const {bridge,save,calls}=await fixture(),id=await save();
  const read=await bridge.tool('read_request',{id,claim:true});
  const before=calls.length;
  assert.equal((await bridge.tool('read_request',{id,claim:true})).claimed,false); assert.equal(calls.length,before);
  const second=await save('message:301'); bridge.fetch=async()=>{throw new Error('context offline');};
  await assert.rejects(bridge.tool('read_request',{id:second,claim:true}),/offline/);
  assert.equal((await bridge.get(second)).status,'pending'); assert.equal((await bridge.get(id)).claim_token,read.claim_token);
  bridge.fetch=async()=>{await bridge.sql("UPDATE requests SET claim_token='replacement' WHERE id=?",second).run();throw new Error('read lost');};
  await assert.rejects(bridge.tool('read_request',{id:second,claim:true}),/lost/);
  assert.equal((await bridge.get(second)).claim_token,'replacement');
});

test('context is fetched once; refresh is explicit and request revisions still remain current',async()=>{
  const {bridge,save,calls}=await fixture(),id=await save();
  const first=await bridge.tool('read_request',{id,claim:true});
  await bridge.sql("UPDATE requests SET revision=revision+1,payload=json_set(payload,'$.message.content','Updated') WHERE id=?",id).run();
  const read=await bridge.tool('read_request',{id,claim_token:first.claim_token,detail:'compact'});
  assert.equal(read.message.content,'Updated'); assert.equal(read.revision,(await bridge.get(id)).read_revision);
  assert.equal(calls.filter(c=>c.method==='GET').length,1); assert.equal(read.context[0].content,'history');
  assert.ok((await bridge.tool('read_request',{id,refresh_context:true})).messages);
  assert.equal(calls.filter(c=>c.method==='GET').length,2);
});

test('known send survives unread additions, cancellation or lease loss during completion without duplicate posts',async()=>{
  for (const update of ["revision=revision+1", "cancelled_at=1", "lease_until=0"]) {
    const {bridge,save,calls}=await fixture(),id=await save();
    const read=await bridge.tool('read_request',{id,claim:true});
    const original=bridge.fetch;
    bridge.fetch=async(url,options)=>{
      const response=await original(url,options);
      if(options?.method==='POST')await bridge.sql(`UPDATE requests SET ${update} WHERE id=?`,id).run();
      return response;
    };
    const args={id,claim_token:read.claim_token,text:'Delivered',delivery_id:'known-delivery',complete:true};
    const sent=await bridge.tool('send_message',args);
    assert.equal(sent.message_id,'500'); assert.equal(sent.completed,false); assert.match(sent.next_action,/Do not resend/);
    assert.equal(calls.filter(c=>c.method==='POST').length,1);
    if(update==='revision=revision+1'){
      await bridge.tool('read_request',{id,claim_token:read.claim_token});
      const retry=await bridge.tool('send_message',args);
      assert.equal(retry.already_sent,true); assert.equal(retry.completed,true);
      assert.equal(calls.filter(c=>c.method==='POST').length,1);
    }
  }
});

test('lost Discord response remains unresolved and a combined send never marks it completed',async()=>{
  const {bridge,save}=await fixture(),id=await save(),read=await bridge.tool('read_request',{id,claim:true});
  const original=bridge.fetch;let posts=0;
  bridge.fetch=async(url,options)=>{if(options?.method==='POST'){posts++;throw new Error('response lost');}return original(url,options);};
  const args={id,claim_token:read.claim_token,text:'Answer',delivery_id:'unknown-send',complete:true};
  await assert.rejects(bridge.tool('send_message',args),/lost/);
  await assert.rejects(bridge.tool('send_message',args),/unresolved/);
  await assert.rejects(bridge.tool('complete_request',args),/unresolved/);
  assert.equal((await bridge.get(id)).status,'claimed'); assert.equal(posts,1);
});

test('aliases enforce conversation/delegated/owner gates before actions and cannot claim expired turns',async()=>{
  const {bridge,save,calls}=await fixture();
  const chat=await save('message:301','conversation','10',{conversation:{}});
  const peer=await save('message:302','handoff');
  await bridge.sql('INSERT INTO peer_jobs(id,request_id,parent_id,channel_id,expires_at,fingerprint) VALUES(?,?,?,?,?,?)','peer',peer,'parent','200',Date.now()+300000,'fixture').run();
  for(const id of [chat,peer]) for(const [name,args] of [
    ['administer',{action:'ban',user_id:'99',banned:true}],['schedule',{action:'create'}],
    ['recover',{action:'request',resolution:'done'}],['progress',{action:'update',text:'bad'}],
    ['complete_request',{emoji:'👍'}],['collaborate',{action:'delegate',task:'nested'}]
  ]) await assert.rejects(bridge.tool(name,{id,claim_token:'invalid',...args}),/Conversation|Delegated/);
  await bridge.sql("UPDATE requests SET created_at=0 WHERE id=?",chat).run();
  await assert.rejects(bridge.tool('read_request',{id:chat,claim:true}),/expired/);
  const outside=await save('message:303','message','99');
  await assert.rejects(bridge.tool('read_request',{id:outside,claim:true}),/not found/);
  assert.equal(calls.filter(c=>c.method!=='GET').length,0);
  const guest=await save('message:304','message','11'),read=await bridge.tool('read_request',{id:guest,claim:true});
  await assert.rejects(bridge.tool('administer',{action:'ban',id:guest,claim_token:read.claim_token,user_id:'99',banned:true,reason:'x'}),/owner/i);
  assert.deepEqual(calls.filter(c=>c.method!=='GET'), [{method:'PUT',url:`https://discord.com/api/v10/channels/200/messages/304/reactions/${encodeURIComponent('👀')}/@me`}]);
});

test('compact ready inbox excludes active and unresolved work without changing diagnostic inbox',async()=>{
  const {bridge,save}=await fixture();
  await save();const active=await save('message:301'),failed=await save('message:302');
  await bridge.tool('claim_request',{id:active});
  await bridge.sql("INSERT INTO request_actions(request_id,action_key,name,target,state,created_at) VALUES(?,'f','send_message','200','failed',0)",failed).run();
  assert.equal((await bridge.tool('inbox')).length,3);
  assert.deepEqual((await bridge.tool('inbox',{ready_only:true})).map(r=>r.id),['message:300']);
});

test('attachment auto/link preserves scope and rejects credential-bearing URLs and truncated downloads',async()=>{
  const {bridge,save}=await fixture();
  const attachment={id:'600',filename:'test.pdf',url:'https://cdn.discordapp.com/attachments/200/600/test.pdf',size:9*1024*1024};
  const id=await save('interaction:300','interaction','10',{message:{content:'file',attachments:[attachment]}});
  const linked=await bridge.tool('read_attachment',{id,attachment_id:'600',mode:'auto'});assert.equal(linked.size,attachment.size);
  await assert.rejects(bridge.tool('read_attachment',{id,attachment_id:'601',mode:'link'}),/not found/);
  await assert.rejects(bridge.tool('read_attachment',{id,attachment_id:'600'}),/8 MiB/);
  await bridge.sql("UPDATE requests SET payload=json_set(payload,'$.message.attachments[0].url',?) WHERE id=?",'https://user:password@cdn.discordapp.com/attachments/200/600/x',id).run();
  await assert.rejects(bridge.tool('read_attachment',{mode:'link',id,attachment_id:'600'}),/Invalid attachment URL/);
  await bridge.sql("UPDATE requests SET payload=json_set(payload,'$.message.attachments[0].url',?,'$.message.attachments[0].size',3) WHERE id=?",attachment.url,id).run();
  bridge.fetch=async()=>new Response('xx');
  await assert.rejects(bridge.tool('read_attachment',{id,attachment_id:'600'}),/truncated/);
});

test('MCP exposes only 13 tools and rejects removed aliases',async()=>{
  const {env}=await fixture();
  const rpc=async(method,params)=> (await (await worker.fetch(new Request('https://example/mcp',{method:'POST',headers:{authorization:'Bearer fixture'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}),env,{waitUntil(){}})).json()).result;
  assert.equal((await rpc('tools/list')).tools.length,13);
  assert.equal((await rpc('tools/list',{_meta:{'bridge/toolset':'legacy'}})).tools.length,13);
  assert.equal((await rpc('tools/call',{name:'list_schedules',arguments:{}})).isError,true);
  assert.equal((await rpc('tools/call',{name:'schedule',arguments:{action:'list'}})).isError,undefined);
  assert.equal((await rpc('tools/call',{name:'execute_tool',arguments:{name:'delete_message'}})).isError,true);
});

test('rapid MCP monitoring is coalesced; scheduled monitoring is not throttled',async()=>{
  const {bridge}=await fixture();let channelReads=0;
  const sql=bridge.sql.bind(bridge);
  bridge.sql=(query,...args)=>{if(query.includes("SELECT channel_id FROM agent_channels"))channelReads++;return sql(query,...args);};
  await updateCollaborationMonitor(bridge,{throttle:true});
  await updateCollaborationMonitor(bridge,{throttle:true}); assert.equal(channelReads,1);
  await updateCollaborationMonitor(bridge); assert.equal(channelReads,2);
});
