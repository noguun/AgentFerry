import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Miniflare } from 'miniflare';

import { runtimeModules } from './runtime-modules.mjs';
const modules=runtimeModules();
modules['runtime.js']={type:'esm',contents:String.raw`
import { Bridge } from './src/worker.js';
import { principal } from './src/identity.js';
import { readyRequests } from './src/inbox.js';
import { updateCollaborationMonitor } from './src/collaboration-monitor.js';
const check=(ok,message)=>{if(!ok)throw new Error(message);};
export default {async fetch(request,env){
 let missed=0,empty=0;
 const bridge=new Bridge({...env,DISCORD_CHANNEL_MODE:'guild',DISCORD_GUILD_ID:'100',DISCORD_USER_ID:'10',DISCORD_APPLICATION_ID:'20',DISCORD_BOT_TOKEN:'fixture',MCP_TOKEN:'fixture',BRIDGE_AGENTS:{nova:'20',atlas:'30'},CHANNEL_SETUP_AGENT:'atlas',COLLAB_SELF:'nova',COLLAB_PEER_APPLICATION_ID:'30'},async(url,options={})=>{
  if(options.method)return Response.json({id:'9999'});
  const path=new URL(url).pathname;
  if(path.endsWith('/guilds/100/channels'))return Response.json([{id:'200',guild_id:'100',type:0,last_message_id:'900'},{id:'201',guild_id:'100',type:0,last_message_id:'900'},{id:'9999',guild_id:'100',type:0,last_message_id:null}]);
  if(path.endsWith('/threads/active'))return Response.json({threads:[]});
  if(path.endsWith('/channels/9999/messages')){empty++;return Response.json([]);}
  missed++;return new Response(null,{status:404});
 });
 await bridge.sql("WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<3000) INSERT INTO requests(id,source,channel_id,user_id,payload,created_at,status,scope_channel_id,principal_id) SELECT 'history:'||i,'message','200','10','{}',i,'done','guild:100',? FROM n",await principal(bridge.env)).run();
 check((await bridge.sql("SELECT COUNT(*) n FROM requests WHERE status='done'").first()).n===3000,'Failed to seed completed history');
 let query,args;const sql=bridge.sql.bind(bridge);
 bridge.sql=(q,...a)=>{query=q;args=a;return sql(q,...a);};
 check((await readyRequests(bridge,1)).length===0,'Completed work appeared ready');
 const plan=(await env.DB.prepare('EXPLAIN QUERY PLAN '+query).bind(...args).all()).results;
 check(plan.some(r=>r.detail.includes('requests_ready_scope')),'Ready index not used in workerd/D1');
 bridge.sql=sql;
 await bridge.sql("INSERT INTO agent_channels VALUES('bridge','ready','201')").run();
 for(const id of ['200','201'])await bridge.sql('INSERT INTO cursors VALUES(?,?)',id,'900').run();
 for(let i=0;i<18;i++){
  await bridge.save('message:'+i,'message','200',String(1000+i),'10',{message:{content:'closed'}});
  await bridge.sql("UPDATE requests SET status='done',thread_id=? WHERE id=?",String(2000+i),'message:'+i).run();
 }
 await bridge.poll();check(missed===18,'Expected first unavailable-thread pass');
 missed=0;await bridge.poll();check(missed===0,'Deferred threads still consumed HTTP calls');
 // With twenty slots and the added empty channel, its first GET can fall in the second pass.
 check(empty===1,'Empty channel was not discovered exactly once');
 await bridge.poll();check(missed===0&&empty===1,'Deferred threads or empty channels still consumed HTTP calls');
 await updateCollaborationMonitor(bridge); // prepare panel before racing alerts
 for(const id of ['alert-one','alert-two']){
  await bridge.save(id,'message','200','900','10',{message:{content:'waiting'}});
  await bridge.sql('UPDATE requests SET created_at=? WHERE id=?',Date.now()-600000,id).run();
 }
 // Force both readers to see an empty receipt set before their atomic batches.
 let readers=0,release;const gate=new Promise(resolve=>{release=resolve;});
 bridge.sql=(q,...a)=>{
  const statement=sql(q,...a);
  if(!q.startsWith('SELECT id FROM collaboration_alerts WHERE id IN'))return statement;
  return{...statement,async all(){const result=await statement.all();if(++readers===2)release();await gate;return result;}};
 };
 await Promise.all([updateCollaborationMonitor(bridge),updateCollaborationMonitor(bridge)]);
 bridge.sql=sql;
 check((await bridge.sql('SELECT COUNT(*) n FROM collaboration_alerts').first()).n===2,'Concurrent monitor duplicated receipts');
 check((await bridge.sql("SELECT COUNT(*) n FROM peer_outbox WHERE kind='alert'").first()).n===2,'Concurrent monitor lost or duplicated alert outbox');
 return Response.json({completed_rows:3000,ready_index:true,warm_failed_http:missed,concurrent_alerts:2,discord_mocked:true});
}};`};
const mf=new Miniflare({workers:[{config:{name:'polling-efficiency',compatibilityDate:'2026-11-01',manifest:{mainModule:'runtime.js',modules},env:{DB:{type:'d1',id:'polling-efficiency'}}}}]});
try{
  const db=await mf.getD1Database('DB'),dir=new URL('../migrations/',import.meta.url);
  const migrations=readdirSync(dir).filter(f=>f.endsWith('.sql')).sort();
  for(const file of migrations){
    await db.exec(readFileSync(new URL(file,dir),'utf8').replace(/^--.*$/gm,'').replace(/\n/g,' '));
  }
  const response=await mf.dispatchFetch('https://runtime.example/');
  assert.equal(response.status,200,await response.clone().text());
  assert.deepEqual(await response.json(),{completed_rows:3000,ready_index:true,warm_failed_http:0,concurrent_alerts:2,discord_mocked:true});
  console.log('workerd + local D1: completed work stays out of the ready set, ready index is used, idle failed-thread HTTP is zero, concurrent alert receipt/outbox pairs are unique. Discord mocked.');
}finally{await mf.dispose();}
