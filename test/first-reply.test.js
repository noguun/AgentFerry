import assert from 'node:assert/strict';
import { test, after } from 'node:test';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { replyJournal } from '../scripts/reply-journal.mjs';

const temp=mkdtempSync(join(tmpdir(),'first-reply-'));
after(()=>rmSync(temp,{recursive:true,force:true}));
let counter=0;
import { firstReplyClient } from '../scripts/first-reply.mjs';

const env = {BRIDGE_MCP_URL:'https://bridge.example/atlas/mcp',BRIDGE_API_KEY:'sample',BRIDGE_CHANNEL_ID:'200'};
const task = {source:'interaction',channel_id:'200',id:'interaction:300',revision:0,
  message:{content:'Hello',attachments:[]},context:[{content:'Private history'}],actions:[]};
function fixture(change=()=>{}, fail=false, folder=join(temp,String(++counter))) {
  const current=structuredClone(task), sends=[], prompts=[], reads=[];
  const client=firstReplyClient(env,async(url,options)=>{
    assert.equal(options.redirect,'error');
    const body=JSON.parse(options.body);
    if (url==='http://127.0.0.1:18485/v1/chat/completions') {
      assert.ok(!new Headers(options.headers).has('authorization'));
      assert.ok(!options.body.includes('Private history') && !options.body.includes('claim-secret'));
      prompts.push(body.messages[1].content);
      change(current,prompts.length);
      return Response.json({choices:[{message:{content:'Answer '+prompts.length}}]});
    }
    assert.equal(url,env.BRIDGE_MCP_URL);
    const {name,arguments:args}=body.params;
    const result=value=>Response.json({id:body.id,result:{content:[{type:'text',text:JSON.stringify(value)}]}});
    if (name==='inbox') return result([{...task,channel_id:'201',id:'interaction:301'},
      {...task,source:'message',id:'message:302'},current]);
    assert.equal(args.id,task.id);
    if (name==='read_request') {
      reads.push(args);
      return result({...current,...(args.claim ? {claimed:true,claim_token:'claim-secret'} : {})});
    }
    assert.equal(name,'send_message');
    sends.push(args);
    if (fail) throw new Error('network');
    return result({completed:true,message_id:'500'});
  },replyJournal(folder));
  return {client,current,sends,prompts,reads};
}

test('example client restricts the endpoint and skips other channels, chat and files before claiming',async()=>{
  for (const url of ['http://bridge.example/mcp','https://a:b@bridge.example/mcp','https://bridge.example/mcp?key=test']) {
    assert.throws(()=>firstReplyClient({...env,BRIDGE_MCP_URL:url}),/HTTPS Worker URL/);
  }
  const f=fixture();
  f.current.message.attachments.push({filename:'test.txt'});
  assert.match(await f.client.once(),/No eligible/);
  assert.deepEqual(f.reads,[{id:task.id,detail:'compact'}]);
  assert.equal(f.prompts.length,0);
});

test('example client sends only task text to the local model and discards a stale answer',async()=>{
  const f=fixture((t,n)=>{if (n===1) { t.revision++; t.message.content+=' again'; }});
  assert.equal(await f.client.once(),'Reply confirmed.');
  assert.deepEqual(f.prompts,['Hello','Hello again']);
  assert.deepEqual(f.sends,[{id:task.id,claim_token:'claim-secret',delivery_id:'first-reply:interaction:300:1',
    text:'Answer 2',complete:true}]);
});

test('example client stops on cancellation, continued revisions or an uncertain send',async()=>{
  for (const change of [t=>{t.cancelled=true;},t=>{t.revision++;}]) {
    const f=fixture(change);
    assert.match(await f.client.once(),/No reply sent/);
    assert.equal(f.sends.length,0);
  }
  const f=fixture(undefined,true);
  await assert.rejects(f.client.once(),/unconfirmed.*first-reply:interaction:300:0/);
  assert.equal(f.sends.length,1);
});

test('a restarted client reuses the private reply without storing the claim or asking the model again',async()=>{
  const folder=join(temp,'retry');
  const first=fixture(undefined,true,folder);
  await assert.rejects(first.client.once(),/unconfirmed/);
  const [name]=readdirSync(folder);
  const file=join(folder,name);
  if (process.platform!=='win32') {
    assert.equal(statSync(folder).mode&0o777,0o700);
    assert.equal(statSync(file).mode&0o777,0o600);
  }
  const contents=readFileSync(file,'utf8');
  assert.doesNotMatch(contents,/sample|claim-secret|Private history|Hello/);
  assert.equal(JSON.parse(contents).text,'Answer 1');
  const other=replyJournal(folder);
  assert.equal(other(env.BRIDGE_MCP_URL,'201',task.id,0).read(),null);
  assert.equal(other(env.BRIDGE_MCP_URL,'200',task.id,1).read(),null);
  const restarted=fixture(undefined,false,folder);
  assert.equal(await restarted.client.once(),'Reply confirmed.');
  assert.equal(restarted.prompts.length,0);
  assert.deepEqual(restarted.sends,first.sends);
  assert.deepEqual(readdirSync(folder),[]);
});
