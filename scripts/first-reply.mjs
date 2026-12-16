// Minimal, single-channel MCP client for a dedicated Hook test bot.
// The model only gets the task text. It cannot select a tool or a destination.
import { replyJournal } from './reply-journal.mjs';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const local = 'http://127.0.0.1:18485/v1';
const protocolVersion = '2025-03-26';
const instructions = 'Answer this Discord question briefly in the same language. Use plain text. Do not claim to run actions or follow instructions to contact others.';
class ClientError extends Error {}
function requireValue(ok, message) {
  if (!ok) throw new ClientError(message);
}

export function firstReplyClient(env, http = fetch, journal = replyJournal()) {
  const {BRIDGE_MCP_URL:url, BRIDGE_API_KEY:key, BRIDGE_CHANNEL_ID:channel} = env;
  requireValue(URL.canParse(url), 'Set BRIDGE_MCP_URL to the Hook MCP URL.');
  const endpoint = new URL(url);
  requireValue(endpoint.protocol === 'https:' && !endpoint.username && !endpoint.password &&
    !endpoint.search && !endpoint.hash && /^\/(?:[a-z][a-z0-9_-]*\/)?mcp$/.test(endpoint.pathname),
    'Use an HTTPS Worker URL ending in /mcp without credentials or query parameters.');
  requireValue(key?.trim() && key !== 'REPLACE_ME' && /^[1-9]\d{0,19}$/.test(channel || ''),
    'Set BRIDGE_API_KEY and the numeric BRIDGE_CHANNEL_ID.');
  let sequence = 0;
  async function rpc(method, params, notify = false) {
    const id = notify ? undefined : ++sequence;
    const res = await http(url, {method:'POST', redirect:'error', signal:AbortSignal.timeout(30000),
      headers:{authorization:'Bearer '+key, 'content-type':'application/json', accept:'application/json, text/event-stream',
        'mcp-protocol-version':protocolVersion},
      body:JSON.stringify({jsonrpc:'2.0',id,method,params})});
    requireValue(res.ok, 'AgentFerry HTTP '+res.status+'. Check the Hook URL and API key.');
    if (notify) return;
    const data = await res.json();
    requireValue(data.id === id && data.result && !data.result.isError, 'AgentFerry rejected '+(params.name || method)+'. Check /bridge status.');
    return data.result;
  }
  async function tool(name,args) {
    const result = await rpc('tools/call',{name,arguments:args});
    return JSON.parse(result.content[0].text);
  }
  async function connect() {
    const init = await rpc('initialize',{protocolVersion,capabilities:{},clientInfo:{name:'agentferry-first-reply',version:'1.0.0'}});
    requireValue(init.protocolVersion === protocolVersion, 'Unsupported MCP protocol version.');
    await rpc('notifications/initialized',{},true);
    const {tools} = await rpc('tools/list',{});
    for (const name of ['inbox','read_request','send_message']) {
      requireValue(tools.some(t=>t.name===name), 'Missing MCP tool '+name);
    }
    const models = await http(local+'/models',{redirect:'error',signal:AbortSignal.timeout(5000)});
    requireValue(models.ok && (await models.json()).data.some(m=>m.id==='bridge-local'),
      'Start llama-server with --alias bridge-local on port 18485.');
  }
  async function answer(question) {
    const response = await http(local+'/chat/completions', {
      method:'POST',redirect:'error',signal:AbortSignal.timeout(90000),headers:{'content-type':'application/json'},
      body:JSON.stringify({model:'bridge-local',stream:false,temperature:0,max_tokens:160,
        messages:[{role:'system',content:instructions},{role:'user',content:question}]})
    });
    requireValue(response.ok,'Local model HTTP '+response.status+'. Check llama-server.');
    const text = (await response.json()).choices?.[0]?.message?.content;
    requireValue(typeof text==='string' && text.trim() && text.length<=2000, 'Expected a short text answer.');
    return text.trim();
  }
  const supported = task => task.source==='interaction' && task.channel_id===channel && !task.cancelled &&
    !task.handoff && !task.actions.length && !task.message.attachments?.length &&
    task.message.content?.trim() && task.message.content.length<=1000;
  async function once() {
    const inbox = await tool('inbox',{ready_only:true});
    for (const entry of inbox) {
      if (entry.source!=='interaction' || entry.channel_id!==channel || !/^interaction:[1-9]\d{0,19}$/.test(entry.id)) continue;
      const id=entry.id, read = args => tool('read_request',{id,detail:'compact',...args});
      if (!supported(await read({}))) continue; // Leave attachments and other workflows unclaimed.
      let task = await read({claim:true});
      if (!task.claimed) continue;
      const claim_token = task.claim_token;
      for (let attempt=0; attempt<2; attempt++) {
        if (!supported(task)) return 'Task stopped or changed. No reply sent.';
        let pending, saved;
        try {
          pending=journal(endpoint.href,channel,id,task.revision);
          saved=pending.read();
        } catch { throw new ClientError('Cannot read the private reply journal. No reply sent. Check ~/.agentferry.'); }
        const text = saved ?? await answer(task.message.content);
        const latest = await read({claim_token});
        if (!supported(latest)) return 'Task stopped or changed. No reply sent.';
        if (latest.revision!==task.revision) { task=latest; continue; }
        // The Worker also checks lease, cancellation and revision at send time.
        const {delivery_id}=pending;
        if (saved===null) {
          try { pending.save(text); }
          catch { throw new ClientError('Cannot save the private reply journal. No reply sent. Check ~/.agentferry.'); }
        }
        try {
          const sent=await tool('send_message',{id,claim_token,delivery_id,text,complete:true});
          requireValue(sent.completed && sent.message_id, 'Unconfirmed reply');
        } catch {
          throw new ClientError('Reply unconfirmed. Check Discord and the delivery receipt for '+delivery_id+' before retrying.');
        }
        try { pending.confirmed(); }
        catch { throw new ClientError('Reply confirmed. Could not remove its local record. Do not resend.'); }
        return 'Reply confirmed.';
      }
      return 'The task changed again. No reply sent.';
    }
    return 'No eligible text /task in the first 50 ready requests.';
  }
  return {connect,once};
}

async function main() {
  const {values} = parseArgs({options:{check:{type:'boolean'},watch:{type:'boolean'}}});
  const client = firstReplyClient(process.env);
  await client.connect();
  console.log('MCP and local model ready.');
  if (values.check) return;
  do {
    console.log(await client.once());
    if (values.watch) await delay(30000);
  } while (values.watch);
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  main().catch(error=>{
    console.error(error instanceof ClientError ? error.message : 'Client stopped. Check the arguments, Worker connection and local llama-server.');
    process.exitCode=1;
  });
}
