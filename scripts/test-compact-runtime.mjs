import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { Miniflare } from 'miniflare';

import { runtimeModules } from './runtime-modules.mjs';
const modules=runtimeModules();
modules['runtime.js'] = {type:'esm',contents:String.raw`
import { Bridge, toolDefinitions } from './src/worker.js';
const check=(ok,message)=>{if(!ok)throw new Error(message);};
export default {async fetch(request,env,ctx){
 let posts=0,history=0,receipts=0,receiptFinished=false,releaseReceipt;
 const receiptGate=new Promise(resolve=>{releaseReceipt=resolve;});
 const bridge=new Bridge({...env,DISCORD_CHANNEL_MODE:'guild',DISCORD_GUILD_ID:'100',DISCORD_USER_ID:'10',DISCORD_APPLICATION_ID:'20',DISCORD_BOT_TOKEN:'fixture',MCP_TOKEN:'fixture'},async(url,options={})=>{
  if(options.method==='PUT'&&String(url).includes('/reactions/')){receipts++;await receiptGate;receiptFinished=true;return new Response(null,{status:204});}
  if(options.method==='POST'){posts++;return Response.json({id:'500'});}
  if(String(url).includes('/messages?')){history++;return Response.json([]);}
  return Response.json({id:'200',guild_id:'100',type:0});
 },ctx);
 await bridge.save('message:300','message','200','300','10',{message:{content:'Question',attachments:[]}});
 // Real D1 atomic UPDATE must allow exactly one combined read/claim to succeed.
 const claims=await Promise.all(Array.from({length:8},()=>bridge.tool('read_request',{id:'message:300',claim:true,detail:'compact'})));
 const winners=claims.filter(c=>c.claimed);check(winners.length===1,'Duplicate claim');check(history===1,'Losing claims fetched Discord history');
 check(receipts===1&&!receiptFinished,'Receipt duplicated or held up combined claim/read');
 const send={id:'message:300',claim_token:winners[0].claim_token,text:'Answer',delivery_id:'runtime-answer',complete:true};
 const first=await bridge.tool('send_message',send),again=await bridge.tool('send_message',send);
 check(first.completed&&again.already_sent&&again.completed&&posts===1,'Combined completion/retry duplicated or lost delivery');
 check(!receiptFinished,'Fixture did not hold the receipt until after send/complete');releaseReceipt();
 await bridge.save('message:301','message','200','301','10',{message:{content:'Unread changes',attachments:[]}});
 const read=await bridge.tool('read_request',{id:'message:301',claim:true,detail:'compact'});
 const original=bridge.fetch;
 bridge.fetch=async(url,options)=>{const response=await original(url,options);if(options?.method==='POST')await bridge.sql('UPDATE requests SET revision=revision+1 WHERE id=?','message:301').run();return response;};
 const updated=await bridge.tool('send_message',{id:'message:301',claim_token:read.claim_token,text:'Delivered',delivery_id:'runtime-updated',complete:true});
 check(updated.message_id==='500'&&updated.completed===false,'Known send lost when completion blocked');
 check((await bridge.get('message:301')).status==='claimed','Unread additions completed');
 const owned={id:'message:301',claim_token:read.claim_token};
 await bridge.tool('read_request',owned);
 await bridge.tool('administer',{action:'policy',...owned,policy:{bot_hourly:1}});
 const attempts=await Promise.allSettled(Array.from({length:6},()=>bridge.tool('inspect_bridge',{action:'sends'})));
 check(attempts.filter(a=>a.status==='fulfilled').length===1 && attempts.filter(a=>a.reason?.status===429).length===5,'Concurrent real D1 calls overspent a single policy slot');
 await bridge.tool('administer',{action:'restore_policy',...owned,version:0});
 await bridge.tool('inspect_bridge',{action:'sends'});
 return Response.json({tools:toolDefinitions.length,competing_claims:8,winners:winners.length,receipts,known_delivery_preserved:true,atomic_quota:true,posts,discord_mocked:true});
}};`};
const mf=new Miniflare({workers:[{config:{name:'compact-runtime',compatibilityDate:'2026-11-01',manifest:{mainModule:'runtime.js',modules},env:{DB:{type:'d1',id:'compact-runtime'}}}}]});
try {
  const db=await mf.getD1Database('DB'),dir=new URL('../migrations/',import.meta.url);
  for(const file of readdirSync(dir).filter(f=>f.endsWith('.sql')).sort()) await db.exec(readFileSync(new URL(file,dir),'utf8').replace(/^--.*$/gm,'').replace(/\n/g,' '));
  const response=await mf.dispatchFetch('https://runtime.example/');
  assert.equal(response.status,200,await response.clone().text());
  assert.deepEqual(await response.json(),{tools:13,competing_claims:8,winners:1,receipts:2,known_delivery_preserved:true,atomic_quota:true,posts:2,discord_mocked:true});
  console.log('workerd + local D1: compact tools, 8 competing combined claims with one background receipt, send/complete before the receipt response, retry, additions after delivery, and atomic hourly quota passed. Discord mocked; no live agent latency measured.');
} finally {await mf.dispose();}
