import { textFor, controlNotice } from './language.js';
import { principal } from './events.js';
import { allowedUsers, scopeId } from './scope.js';
import { checkChannel, sendMessage } from './messaging.js';
import { acceptsRoutedMessage, controlText } from './routing.js';
const check=(ok,message,status=400)=>{if(!ok)throw Object.assign(new Error(message),{status});};
const str={type:'string'};
export const workflowDefinitions=[
 ['set_channel_mode','Receive new /task, task: and 依頼: posts in explicit mode or stop both with off. Threads inherit their parent mode.',{channel_id:str,mode:{type:'string',enum:['explicit','off']}}],
 ['set_chat_mode','Restrict conversation in an enabled chat channel independently of task intake.',{channel_id:str,mode:{type:'string',enum:['all','mentions','off']}}],
 ['list_channel_modes','Read channel task modes. Unspecified channels default to explicit.',{}],
 ['list_failed_requests','Read requests with uncertain sends, actions or thread creation. Does not retry anything.',{}],
 ['recover_request','Resolve a stopped request/action after the owner explicitly checks Discord. Set done to close without sending, or retry with confirmed_not_sent=true to reopen. Does not undo any Discord operation or send a message. Use recover_send for send_message deliveries first.',{id:str,resolution:{type:'string',enum:['done','retry']},confirmed_not_sent:{type:'boolean'},reason:str}],
];
export function controlType(text){
  const content=String(text||'').trim();
  if(/^cancel$/i.test(content) || ['キャンセル','やっぱり止めて','止めて','中止'].includes(content))return'cancel';
  if(/^(?:追加[:：]|add:)/i.test(content))return'append';
  return null;
}
async function targetRequest(bridge,channel,user,reference){
  let rows;
  if(reference){rows=(await bridge.sql(`SELECT DISTINCT r.* FROM requests r LEFT JOIN request_messages m ON m.request_id=r.id
    WHERE r.source IN ('message','interaction') AND r.user_id=? AND r.scope_channel_id=? AND (r.channel_id=? OR r.thread_id=?)
    AND (r.message_id=? OR r.reply_id=? OR r.progress_id=? OR m.message_id=?)`,user,scopeId(bridge.env),channel,channel,reference,reference,reference,reference).all()).results;}
  else rows=(await bridge.sql(`SELECT * FROM requests WHERE source IN ('message','interaction') AND user_id=? AND scope_channel_id=? AND (channel_id=? OR thread_id=?) AND status!='done' AND cancelled_at IS NULL ORDER BY created_at DESC LIMIT 2`,user,scopeId(bridge.env),channel,channel).all()).results;
  if(rows.length!==1)return{error:rows.length?'ambiguous_reply_required':'no_active_request'};
  const row=rows[0];if(row.status==='done'||row.cancelled_at)return{error:'already_finished',finished:row};return{row};
}
export async function applyControl(bridge,channel,message,source='message',matched){
  const kind=matched?.kind || controlType(controlText(bridge,message));if(!kind)return null;
  const prior=await bridge.sql('SELECT result FROM ingest_receipts WHERE message_id=?',message.id).first();if(prior)return JSON.parse(prior.result);
  const {row,error}=matched || await targetRequest(bridge,channel,message.author.id,message.message_reference?.message_id);
  // A single open request in this D1 says nothing about other bots' inboxes.
  // A Discord reply, a task-owned thread or a bot's signed command identifies the recipient.
  if (source==='message' && !message.message_reference?.message_id && row?.thread_id!==channel &&
      Object.keys(bridge.env.BRIDGE_AGENTS || {}).length>1) return null;
  let result={control:kind,applied:false,reason:error};
  if(row){
    if(kind==='cancel'){
      const statements=[bridge.sql('UPDATE requests SET cancelled_at=? WHERE id=? AND status!=\'done\' AND cancelled_at IS NULL',Date.now(),row.id),bridge.sql("UPDATE outbox SET failed_reason='cancelled' WHERE id=? AND delivered_at IS NULL",row.id)];
      const changes=await bridge.db.batch(statements);result={control:kind,applied:!!changes[0].meta.changes,request_id:row.id,in_flight_may_finish:row.status==='sending'||!!(await bridge.sql("SELECT 1 FROM request_actions WHERE request_id=? AND state='sending'",row.id).first())};
    }else{
      if((await bridge.sql('SELECT COUNT(*) AS n FROM request_messages WHERE request_id=?',row.id).first()).n>=100){
        result={control:kind,applied:false,reason:'addition_limit',request_id:row.id};
      }else{
        const changes=await bridge.db.batch([
          bridge.sql(`INSERT OR IGNORE INTO request_messages(message_id,request_id,channel_id,payload,created_at) SELECT ?,id,?,?,? FROM requests WHERE id=? AND status IN ('pending','claimed','waiting_peer') AND cancelled_at IS NULL AND (SELECT COUNT(*) FROM request_messages WHERE request_id=requests.id)<100`,message.id,channel,JSON.stringify({...message,_bridge_source:source}),Date.now(),row.id),
          bridge.sql(`UPDATE requests SET revision=revision+1 WHERE changes()=1 AND id=? AND status IN ('pending','claimed','waiting_peer') AND cancelled_at IS NULL AND EXISTS(SELECT 1 FROM request_messages WHERE message_id=?)`,row.id,message.id)
        ]);result={control:kind,applied:!!changes[0].meta.changes,request_id:row.id};
      }
    }
  }
  await bridge.sql('INSERT OR IGNORE INTO ingest_receipts VALUES(?,?)',message.id,JSON.stringify(result)).run();return result;
}
async function reception(bridge,channel,parent,low,high) {
  const owner=await principal(bridge.env);
  return bridge.sql(`SELECT COALESCE(
    (SELECT mode FROM channel_settings WHERE principal_id=?1 AND channel_id=?2),
    (SELECT mode FROM channel_settings WHERE principal_id=?1 AND channel_id=?3),'explicit') AS mode,
    COALESCE((SELECT mode FROM chat_settings WHERE principal_id=?1 AND channel_id=?2),
    (SELECT mode FROM chat_settings WHERE principal_id=?1 AND channel_id=?3),'all') AS chat_mode,
    (SELECT json_group_array(json_array(since_id,until_id)) FROM intake_pauses WHERE principal_id=?1 AND channel_id=?2
      AND (until_id IS NULL OR (?4 IS NOT NULL AND until_id>=?4 AND since_id<=?5))) AS pauses`,
    owner,channel,parent || null,low,high).first();
}
export async function pollReception(bridge,channel,parent,messages) {
  // Bridge.poll already ordered the fetched page by Discord snowflake.
  const row=await reception(bridge,channel,parent,messages[0].id.padStart(20,'0'),messages.at(-1).id.padStart(20,'0'));
  return {mode:row.mode,chatMode:row.chat_mode,pauses:JSON.parse(row.pauses)};
}
export async function channelReception(bridge,channel,parent,chat=false) {
  const row=await reception(bridge,channel,parent,null,null);
  return {mode:chat ? row.chat_mode : row.mode,paused:row.pauses!=='[]'};
}
export async function modeFor(bridge,channel,parent) {
  const settings=await channelReception(bridge,channel,parent);
  return settings.paused ? 'off' : settings.mode;
}
// A send checks only explicit control replies. Never turn ordinary replies or edits into task input.
async function controlReply(bridge, channel, message, expectedId) {
  const kind=controlType(controlText(bridge,message));
  if (!kind || !await targetsOrdinaryTask(bridge,channel,message)) return null;
  const {row}=await targetRequest(bridge,channel,message.author.id,message.message_reference.message_id);
  return row?.id===expectedId ? {row,kind} : null;
}

// Polling owns the channel cursor. A sending job tracks only its own verified follow-ups.
export async function syncTaskControls(bridge, row) {
  if (row.status === 'done' || row.cancelled_at) return;
  for (const channel of new Set([row.channel_id, row.thread_id].filter(Boolean))) {
    const path = '$.control_cursors."' + channel + '"';
    const state = await bridge.sql(`SELECT (SELECT message_id FROM cursors WHERE channel_id=?) AS polled,
      json_extract(payload,?) AS seen FROM requests WHERE id=?`, channel,path,row.id).first();
    const after = [state?.polled, state?.seen, row.message_id].filter(Boolean).map(id=>BigInt(id)).reduce((a,b)=>a>b?a:b).toString();
    const messages = await bridge.discord(`/channels/${channel}/messages?limit=100&after=${after}`);
    const ordered = messages.filter(m=>/^\d{1,20}$/.test(m.id) && BigInt(m.id)>BigInt(after))
      .sort((a,b)=>BigInt(a.id)<BigInt(b.id)?-1:1);
    for (const message of ordered) {
      let matched = await controlReply(bridge,channel,message,row.id);
      if (!matched && channel === row.thread_id && !message.message_reference && bridge.allowed(message) &&
          message.author.id === row.user_id && message.channel_id === channel && !message.message_snapshots?.length) {
        const kind = controlType(controlText(bridge,message));
        const target = kind && await targetRequest(bridge,channel,row.user_id);
        if (target?.row?.id === row.id) matched = {row:target.row,kind};
      }
      if (matched) await applyControl(bridge,channel,message,'message',matched);
    }
    if (ordered.length) {
      const last = ordered.at(-1).id;
      // Fixed-width snowflakes compare lexically, including across changes in digit count.
      const watermark = last.padStart(20,'0');
      await bridge.sql("UPDATE requests SET payload=json_set(payload,?,?) WHERE id=? AND COALESCE(json_extract(payload,?),'')<?",
        path,watermark,row.id,path,watermark).run();
    }
    check(messages.length<100,'Task replies are catching up; retry after the next page',409);
  }
}
export async function targetsOrdinaryTask(bridge,channel,message){
  if(!bridge.allowed(message) || message.channel_id && message.channel_id!==channel ||
    message.guild_id && message.guild_id!==bridge.env.DISCORD_GUILD_ID || message.message_reference?.type===1 || message.message_snapshots?.length)return false;
  if(!controlType(controlText(bridge,message)))return false;
  const ref=message.message_reference;
  if(!ref?.message_id||(ref.type!==undefined&&ref.type!==0)||(ref.channel_id&&ref.channel_id!==channel)||
    (ref.guild_id&&ref.guild_id!==bridge.env.DISCORD_GUILD_ID))return false;
  const target=await targetRequest(bridge,channel,message.author.id,ref.message_id);
  const row=target.row||target.finished;
  return !!row && ['message','interaction'].includes(row.source) && row.principal_id===await principal(bridge.env);
}
export async function receiveTaskControl(bridge,channel,message,requireTaskReply=false){
  if(!bridge.allowed(message) || message.channel_id && message.channel_id!==channel ||
    message.guild_id && message.guild_id!==bridge.env.DISCORD_GUILD_ID || message.message_reference?.type===1 || message.message_snapshots?.length)return false;
  if(!controlType(controlText(bridge,message))) return false;
  if((requireTaskReply || message.message_reference) && !await targetsOrdinaryTask(bridge,channel,message))return false;
  const control=await applyControl(bridge,channel,message);
  if(control){
    const text=controlNotice(bridge.env,control);
    try{await sendMessage(bridge,{destination:'channel',id:'',claim_token:'',channel_id:channel,reply_to:message.id,text,files:[],delivery_id:'control:'+message.id});}catch{/* Receipt remains available; never duplicate the actual control action. */}
    return true;
  }
  return false;
}
// Only an actual leading Discord user mention can address a registered bot.
// Keep the body separate from quote snapshots, embeds, referenced messages and files.
export function taskMarker(bridge,message) {
  if(!bridge.allowed(message) || message.message_reference?.type===1 || message.message_snapshots?.length) return null;
  let text=(message.content || '').trimStart();
  const profiles=bridge.env.BRIDGE_AGENTS || {self:bridge.env.DISCORD_APPLICATION_ID};
  const targets=new Set();
  for (;;) {
    const mention=text.match(/^<@!?(\d+)>\s*/);
    if(!mention || !Object.values(profiles).includes(mention[1]) ||
       !message.mentions?.some(user=>user.id===mention[1])) break;
    targets.add(mention[1]);
    text=text.slice(mention[0].length);
  }
  const marked=/^(?:依頼[:：]|task:)/i.exec(text);
  if(!marked && (text || !message.attachments?.length)) return null;
  return {body:marked ? text.slice(marked[0].length).trim() : '',target:[...targets][0],ambiguous:targets.size>1};
}

export async function ingest(bridge,channel,message,context,mode='explicit',details,parent){
  if(!bridge.allowed(message) || message.channel_id && message.channel_id!==channel ||
    message.guild_id && message.guild_id!==bridge.env.DISCORD_GUILD_ID) return false;
  const marker=taskMarker(bridge,message);
  if(!marker){
    if(controlType(controlText(bridge,message)) && (await targetsOrdinaryTask(bridge,channel,message) || await acceptsRoutedMessage(bridge,message,details||{id:channel},parent)))
      await receiveTaskControl(bridge,channel,message);
    return false;
  }
  if(mode!=='explicit' || marker.ambiguous) return false;
  const agents=bridge.env.BRIDGE_AGENTS || {};
  const name=parent?.name || details?.name;
  const recipient=marker.target || (Object.hasOwn(agents,name) ? agents[name] : bridge.env.TASK_DEFAULT_BOT);
  if(recipient && !await acceptsRoutedMessage(bridge,message,details||{id:channel},parent,recipient)) return false;
  const seen=await bridge.sql(`SELECT 1 FROM request_messages WHERE message_id=?1
    UNION ALL SELECT 1 FROM ingest_receipts WHERE message_id=?1
    UNION ALL SELECT 1 FROM cursors WHERE channel_id=?2 AND length(message_id)>=length(?1)
      AND (length(message_id)>length(?1) OR message_id>=?1) LIMIT 1`,message.id,channel).first();
  if(seen) return false;
  if(!marker.body){
    try {
      await sendMessage(bridge,{destination:'channel',id:'',claim_token:'',channel_id:channel,reply_to:message.id,
        text:textFor(bridge.env)('Include your request in the message. For example, “task: Review this file”.','「依頼: 確認したい内容」のように、依頼内容を本文に書いてください。'),files:[],delivery_id:'format:'+message.id});
    } catch { /* A failed hint never authorizes work. */ }
    return false;
  }
  return bridge.save('message:'+message.id,'message',channel,message.id,message.author.id,
    {message:{...message,content:marker.body},context,explicit_task:true});
}
export async function requestContent(bridge,row){
  const payload=JSON.parse(row.payload),extra=(await bridge.sql('SELECT channel_id,payload FROM request_messages WHERE request_id=? ORDER BY created_at,message_id',row.id).all()).results;
  const parts=extra.map(item=>({...JSON.parse(item.payload),channel_id:item.channel_id}));
  if(!parts.some(m=>m.id===row.message_id))parts.unshift({...payload.message,id:row.message_id,channel_id:row.channel_id,_bridge_source:row.source});
  const attachments=parts.flatMap(m=>(m.attachments||[]).map(a=>({...a,source_message_id:m._bridge_source==='interaction'?null:m.id,source_channel_id:m.channel_id})));
  return{message:{...payload.message,content:parts.map(m=>m.content||'').filter(Boolean).join('\n\n'),attachments},messages:parts};
}
export async function workflowTool(bridge,name,args){
  const owner=await principal(bridge.env);
  if(name==='set_chat_mode'){check(['all','mentions','off'].includes(args.mode),'Invalid reception mode');await checkChannel(bridge,args.channel_id,false);
    await bridge.sql('INSERT INTO chat_settings VALUES(?,?,?) ON CONFLICT(principal_id,channel_id) DO UPDATE SET mode=excluded.mode',owner,args.channel_id,args.mode).run();return{channel_id:args.channel_id,mode:args.mode};}
  if(name==='set_channel_mode'){
    check(['explicit','off'].includes(args.mode),'Invalid task reception mode');
    await checkChannel(bridge,args.channel_id,false);
    await bridge.sql('INSERT INTO channel_settings VALUES(?,?,?) ON CONFLICT(principal_id,channel_id) DO UPDATE SET mode=excluded.mode',owner,args.channel_id,args.mode).run();
    return {channel_id:args.channel_id,mode:args.mode};
  }
  if(name==='list_channel_modes')return(await bridge.sql('SELECT channel_id,mode FROM channel_settings WHERE principal_id=?',owner).all()).results;
  if(name==='list_failed_requests')return(await bridge.sql(`SELECT id,status,thread_state,cancelled_at FROM requests WHERE scope_channel_id=? AND user_id IN (${allowedUsers(bridge.env).map(()=>'?').join(',')}) AND (status='sending' OR thread_state='creating' OR EXISTS(SELECT 1 FROM request_actions a WHERE a.request_id=requests.id AND a.state IN ('sending','failed'))) ORDER BY created_at LIMIT 50`,scopeId(bridge.env),...allowedUsers(bridge.env)).all()).results;
  if(name==='recover_request'){
    const row=await bridge.get(args.id);check(typeof args.reason==='string'&&args.reason.trim()&&args.reason.length<=200,'A recovery reason is required');
    check(!await bridge.sql("SELECT 1 FROM message_sends WHERE request_id=? AND state IN ('sending','failed')",row.id).first(),'Resolve unified deliveries with recover_send first',409);
    check(row.lease_until<Date.now()-120000,'Wait until at least two minutes after the claim expires',409);
    check(row.status==='sending'||row.thread_state==='creating'||await bridge.sql("SELECT 1 FROM request_actions WHERE request_id=? AND state IN ('sending','failed')",row.id).first(),'Request does not need recovery',409);
    if(args.resolution==='retry')check(args.confirmed_not_sent===true&&!row.cancelled_at,'Explicitly confirm no Discord action or message occurred; cancelled requests cannot restart',409);
    else check(args.resolution==='done','Invalid resolution');
    await bridge.db.batch([
      bridge.sql('INSERT INTO recovery_log VALUES(?,?,?,?,?,?)',crypto.randomUUID(),owner,row.id,args.resolution,args.reason,Date.now()),
      args.resolution==='retry'?bridge.sql("DELETE FROM request_actions WHERE request_id=? AND state IN ('sending','failed')",row.id):bridge.sql("UPDATE request_actions SET state='resolved',result=? WHERE request_id=? AND state IN ('sending','failed')",JSON.stringify({resolution:args.resolution,reason:args.reason}),row.id),
      bridge.sql("UPDATE requests SET status=?,thread_state=CASE WHEN thread_state='creating' THEN NULL ELSE thread_state END,claim_token=NULL,lease_until=0 WHERE id=?",args.resolution==='done'?'done':'pending',row.id)
    ]);return{resolved:true,status:args.resolution==='done'?'done':'pending',automatic_resend:false};
  }
  throw new Error('Unknown workflow tool');
}
