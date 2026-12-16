import { textFor } from './language.js';
import { channelReception } from './workflow.js';
import { channelQueue } from './channel-queue.js';
import { sha } from './files.js';
import { principal } from './events.js';
import { allowedUsers, scopeId } from './scope.js';
import { decideApproval } from './approval.js';
import { bridgeDiagnostics } from './diagnostics.js';
import { setTopicLead, conversationPolicy, roomFor } from './social-routing.js';
const result = content => ({type:4,data:{content,flags:64,allowed_mentions:{parse:[]}}});
const help=t=>t('Use /bridge stop to stop your own request. Owners can stop other requests, pause or resume intake, set the lead, list the queue, view status and run doctor. Omit target to include every bot.',helpJa);
const helpJa = '自分の依頼は /bridge stop で停止できます。所有者は他の依頼の停止、pause・resume でこのチャンネルの新規受付、lead で話題の担当を変更できます。queue でこのチャンネルの未完了の依頼、status で対象IDと進捗を表示し、doctor で接続を確認できます。target を省略するとすべてのBotが対象です。';
const order = id => String(id).padStart(20,'0');
async function recordReception(bridge,channel,id,paused) {
  const owner=await principal(bridge.env);
  // Rebuild only on a manual change. Ordinary intake reads the compact intervals.
  await bridge.db.batch([
    bridge.sql('INSERT OR IGNORE INTO intake_transitions VALUES(?,?,?,?)',owner,channel,order(id),+paused),
    bridge.sql('DELETE FROM intake_pauses WHERE principal_id=? AND channel_id=?',owner,channel),
    bridge.sql(`INSERT INTO intake_pauses(principal_id,channel_id,since_id,until_id)
      WITH ordered AS (SELECT order_id,paused,LAG(paused,1,0) OVER (ORDER BY order_id) AS previous
        FROM intake_transitions WHERE principal_id=? AND channel_id=?),
      intervals AS (SELECT order_id,paused,LEAD(order_id) OVER (ORDER BY order_id) AS until_id FROM ordered WHERE paused!=previous)
      SELECT ?,?,order_id,until_id FROM intervals WHERE paused=1`,owner,channel,owner,channel)
  ]);
}
export const pauseIntake=(bridge,channel,id)=>recordReception(bridge,channel,id,true);
export const resumeIntake=(bridge,channel,id)=>recordReception(bridge,channel,id,false);
export async function intakePaused(bridge,channel,id) {
  return !!await bridge.sql(`SELECT 1 FROM intake_pauses WHERE principal_id=? AND channel_id=? AND since_id<=?
    AND (until_id IS NULL OR until_id>=?) LIMIT 1`,await principal(bridge.env),channel,order(id),order(id)).first();
}
async function stop(coordinator,bridges,channel,user,id,orderId,t) {
  let plan=JSON.parse((await coordinator.sql('SELECT stop_plan FROM bridge_command_runs WHERE interaction_id=?',orderId).first()).stop_plan || '{}');
  const key=b=>b.env.BRIDGE_AGENT || '';
  const added=bridges.filter(b=>!Object.hasOwn(plan,key(b)));
  if (added.length) {
    const selected=await Promise.all(added.map(async b => {
      const isOwner=user===b.env.DISCORD_USER_ID;
      const users=isOwner ? allowedUsers(b.env) : [user];
      if (!allowedUsers(b.env).includes(user)) return [key(b),[]];
      const rows=(await b.sql(`SELECT id,user_id,source,json_extract(payload,'$.conversation.group_id') AS topic FROM requests
        WHERE principal_id=? AND scope_channel_id=? AND user_id IN (SELECT value FROM json_each(?)) AND (channel_id=? OR thread_id=?)
        AND ((status!='done' AND cancelled_at IS NULL) OR (?!='' AND source='conversation'))
        AND (source NOT IN ('message','interaction','conversation') OR
          substr('00000000000000000000'||COALESCE(message_id,substr(id,13)),-20)<=?)
        AND ((?='' ${isOwner ? "AND source!='conversation'" : ''}) OR id=? OR message_id=? OR id='interaction:'||?
          OR (source='conversation' AND status!='done' AND cancelled_at IS NULL AND json_extract(payload,'$.conversation.group_id')=? AND ?!='')) ORDER BY id LIMIT 8`,
        await principal(b.env),scopeId(b.env),JSON.stringify(users),channel,channel,id,order(orderId),id,id,id,id,id,id).all()).results;
      return [key(b),rows];
    }));
    // Keep the original choice for each agent. A newly available agent can join an explicit stop retry.
    const saved=await coordinator.sql(`UPDATE bridge_command_runs SET stop_plan=json_patch(?,COALESCE(stop_plan,'{}'))
      WHERE interaction_id=? RETURNING stop_plan`,JSON.stringify(Object.fromEntries(selected)),orderId).first();
    plan=JSON.parse(saved.stop_plan);
  }
  const records=bridges.map(b=>({b,rows:plan[key(b)]}));
  const ids = [...new Set(records.flatMap(record => record.rows.map(row=>row.id)))];
  if (!id && ids.length>1) return t('Specify the task ID to stop.\n','停止する依頼の id を指定してください。\n') + ids.join('\n');
  if ((id || user!==coordinator.env.DISCORD_USER_ID) && !ids.length) return t('No matching open task in this channel.','このチャンネルに該当する進行中の依頼がありません。');
  const topics=[...new Set(records.flatMap(record=>record.rows.filter(r=>r.source==='conversation').map(r=>r.topic || channel)))];
  const stamp = Date.now();
  for (const {b,rows} of records) {
    if (!allowedUsers(b.env).includes(user)) continue;
    for (const row of rows) {
      await b.db.batch([
        b.sql("UPDATE requests SET cancelled_at=? WHERE id=? AND status!='done' AND cancelled_at IS NULL",stamp,row.id),
        b.sql("UPDATE outbox SET failed_reason='cancelled' WHERE id=? AND delivered_at IS NULL",row.id)
      ]);
      // The normal collaboration outbox also sends a durable cancel to a peer
      // that has not ingested its child yet. An existing child can stop now.
      const jobs = (await b.sql("SELECT id FROM handoffs WHERE parent_id=?",row.id).all()).results;
      if (jobs.length) for (const peer of (b.ctx?.controlBridges?.() || [])) {
        if (peer.env.BRIDGE_AGENT === b.env.BRIDGE_AGENT) continue;
        for (const job of jobs) await peer.sql(`UPDATE requests SET cancelled_at=? WHERE status!='done' AND user_id=?
          AND scope_channel_id=? AND id IN (SELECT request_id FROM peer_jobs WHERE id=? AND parent_id=?)`,
          stamp,row.user_id,scopeId(peer.env),job.id,row.id).run();
      }
    }
    if ((!id && !ids.length) || topics.length) {
      const isOwner=user===b.env.DISCORD_USER_ID;
      const all = isOwner && (!topics.length || (!id && topics.includes(channel)));
      const owner = await principal(b.env);
      const policy = await conversationPolicy(b,channel);
      if (policy) {
        const room=await roomFor(b,policy);
        if (!all) for (const topic of topics.filter(t=>t!==channel || policy.thread)) {
          const key=await sha(JSON.stringify([room.scope_key,topic]));
          await b.sql(`INSERT OR IGNORE INTO conversation_state(scope_key,channel_id,principal_id,cursor_id,baseline_order,room_key,group_id)
            VALUES(?,?,?,?,?,?,?)`,key,channel,owner,room.cursor_id,room.baseline_order,room.scope_key,topic).run();
        }
      }
      const groups = topics.map(()=>'?').join(',');
      const currentUserScope = isOwner ? '' : ` AND (SELECT author_id FROM conversation_messages m
        WHERE m.scope_key=conversation_state.scope_key AND m.is_bot=0 ORDER BY m.sort_id DESC LIMIT 1)=?`;
      const selected = 'principal_id=? AND channel_id=? AND human_order<=?' +
        (all ? '' : " AND COALESCE(NULLIF(group_id,''),channel_id) IN ("+groups+")") + currentUserScope;
      const args = [owner,channel,order(orderId),...(all?[]:topics),...(isOwner?[]:[user])];
      await b.db.batch([
        b.sql(`UPDATE conversation_state SET paused_reason='user_stopped',human_order=? WHERE ${selected}`,order(orderId),...args),
        b.sql(`UPDATE requests SET cancelled_at=? WHERE source='conversation' AND principal_id=? AND channel_id=?
          AND status!='done' AND cancelled_at IS NULL AND json_extract(payload,'$.conversation.scope_key')
          IN (SELECT scope_key FROM conversation_state WHERE ${selected} AND paused_reason='user_stopped')`, stamp,owner,channel,...args)
      ]);
    }
  }
  return ids.length ? t('Stopped ','停止しました：') + ids.join(t(', ','、')) + t('. Operations already in flight may finish.','。送信開始済みの操作は完了する場合があります。')
    : t('No active tasks. Conversation stopped in this channel.','進行中の依頼はありません。このチャンネルの会話を停止しました。');
}
async function commandOnce(bridge,data,user) {
  const name=data.data.options?.[0]?.name;
  if (!['pause','resume','lead','stop'].includes(name) || (name!=='stop' && user.id!==bridge.env.DISCORD_USER_ID)) return command(bridge,data,user);
  const prior=await bridge.sql('SELECT result FROM bridge_command_runs WHERE interaction_id=?',data.id).first();
  if (prior?.result) return prior.result;
  if (!prior) await bridge.sql('INSERT OR IGNORE INTO bridge_command_runs(interaction_id) VALUES(?)',data.id).run();
  const outcome=await command(bridge,data,user);
  await bridge.sql('UPDATE bridge_command_runs SET result=? WHERE interaction_id=?',outcome,data.id).run();
  return outcome;
}
async function command(bridge,data,user) {
  const t=textFor(bridge.env,data.locale || data.guild_locale);
  const sub=data.data.options?.[0], opts=Object.fromEntries((sub?.options || []).map(o=>[o.name,o.value]));
  if (sub?.name==='help') return help(t);
  if (user.id!==bridge.env.DISCORD_USER_ID && sub?.name!=='stop') return t('Only the bridge owner can use this command.','このコマンドはAgentFerryの所有者が使えます。');
  const allTargets=!opts.target || ['all','both'].includes(opts.target);
  const known=bridge.ctx?.controlAgentIds?.(data.channel_id,data.channel?.parent_id) ?? (bridge.env.BRIDGE_AGENTS && Object.keys(bridge.env.BRIDGE_AGENTS));
  const wanted=allTargets ? known : [opts.target];
  if (known && !allTargets && !known.includes(opts.target)) return t('No matching bot in this channel.','このチャンネルに該当するBotがありません。');
  const available=bridge.ctx?.controlBridges?.(allTargets?undefined:opts.target) || [bridge];
  const bridges=available.filter(b=>!wanted || wanted.includes(b.env.BRIDGE_AGENT));
  const missing=(wanted || []).filter(id=>!bridges.some(b=>b.env.BRIDGE_AGENT===id));
  const delayed=missing.length ? missing.join(t(', ','、'))+t(' could not connect. Retry after recovery.','：接続できませんでした。復旧後に再試行してください。') : '';
  if (sub?.name==='lead') {
    const topic = opts.topic || ([10,11,12].includes(data.channel?.type) ? data.channel_id : null);
    if (!topic) return t('Specify the first message ID in the topic.','話題の先頭メッセージIDを指定してください。');
    if (opts.agent!=='auto' && !(known || available.map(b=>b.env.BRIDGE_AGENT)).includes(opts.agent)) return t('Check the lead bot ID.','担当BotのIDを確認してください。');
    if (missing.includes(opts.agent)) throw Object.assign(new Error(delayed),{status:503});
    const timestamp=Number(BigInt(data.id)>>22n)+1420070400000;
    await setTopicLead(bridge,data.channel_id,topic,opts.agent,undefined,timestamp+':'+order(data.id));
    return t('Lead set to '+opts.agent+'.','担当設定を '+opts.agent+' にしました。');
  }
  if (delayed && (!bridges.length || (sub?.name==='stop' && !opts.id))) {
    const hint=sub?.name==='stop' && bridges.length ? t(' Specify an available bot with target or a task with id to stop it.',' 利用できるBotのtargetまたは依頼のidを指定すると、その作業を停止できます。') : '';
    throw Object.assign(new Error(delayed+hint),{status:503});
  }
  if (!bridges.length) return t('The selected bot is unavailable.','対象Botは利用できません。');
  const channel = data.channel_id;
  if (sub?.name==='stop') {
    const outcome=await stop(bridge,bridges,channel,user.id,opts.id || '',data.id,t);
    if (delayed) throw Object.assign(new Error(outcome+'\n'+delayed),{status:503});
    return outcome;
  }
  const report = await Promise.allSettled(bridges.map(async b=>{
    const label=b.env.BRIDGE_AGENT || 'bridge';
    if (sub?.name==='pause') { await pauseIntake(b,channel,data.id); return label+t(' · Intake paused.','：新規受付を一時停止しました。'); }
    if (sub?.name==='resume') { await resumeIntake(b,channel,data.id); return label+t(' · Intake resumed.','：新規受付を再開しました。'); }
    if (sub?.name==='queue') {
      const page=opts.page ?? 1;
      if (!Number.isInteger(page) || page<1 || page>10000) return t('Select a page between 1 and 10000.','ページ番号は1〜10000で指定してください。');
      return label+t(' (page '+page+')\n','（'+page+'ページ）\n')+await channelQueue(b,channel,page,t);
    }
    if (sub?.name!=='status' && sub?.name!=='doctor') return help(t);
    const info = await bridgeDiagnostics(b,opts.id || undefined,sub.name==='doctor',opts.id ? channel : undefined);
    if (opts.id) {
      if (!info.traces.length) return label+t(' · No matching task.','：該当する依頼はありません。');
      return info.traces.slice(0,3).map(({request,latency_ms:timing})=>
        `${label} · ${request.id} · ${request.cancelled_at?t('Stopped','停止'):request.status}\n${t('Intake → claim','受付→claim')} ${timing.intake_to_claim ?? t('unobserved','未観測')} ms / ${t('Intake → completion','受付→完了')} ${timing.intake_to_complete ?? t('unobserved','未観測')} ms`).join('\n');
    }
    const reception=(await channelReception(b,channel,data.channel?.parent_id)).mode==='off' || await intakePaused(b,channel,data.id) ? t('paused','受付停止中') : t('open','受付中');
    const lines = [label+t(' (','（')+reception+t(') · ','）：')+(info.work.map(w=>w.status+' '+w.count).join(t(' / ',' ／ ')) || t('no work','作業なし'))];
    lines.push(info.wake?.type==='hook' ? t('Hook launch time unobserved','Hook：実際の起動時刻は未観測') : t('Active Events subscriptions ','有効なEvents購読 ')+(info.wake?.active_subscriptions ?? 0)+t('','件'));
    if (sub.name==='doctor') lines.push('D1 '+(info.database_ready?t('connected','接続済'):t('unverified','未確認'))+' / Discord '+(info.discord?.database_ready?t('connected','接続済'):info.discord?.http_status || info.discord?.reason || t('check required','要確認')));
    const active=(await b.sql(`SELECT id,status FROM requests WHERE principal_id=? AND channel_id=? AND status!='done'
      AND cancelled_at IS NULL ORDER BY created_at DESC LIMIT 5`,await principal(b.env),channel).all()).results;
    lines.push(...active.map(row=>row.id+' '+row.status));
    if (info.oldest_pending_age_ms!==null) lines.push(t('Oldest pending task ','最も古い未着手依頼の受付から ')+Math.floor(info.oldest_pending_age_ms/60000)+t(' min','分'));
    if (info.unresolved_sends.length) lines.push(t('Unresolved sends ','確認待ちの依頼 ')+info.unresolved_send_count+t(' · ','件 · ')+info.unresolved_sends.slice(0,3).map(item=>item.request_id || item.delivery_id).join(t(', ','、')));
    if (info.discord_failures.length) lines.push(t('Discord errors over 24h ','直近24時間のDiscordエラー ')+info.discord_failures.map(f=>f.status+'×'+f.count).join(t(', ','、')));
    return lines.join('\n');
  }));
  if (['pause','resume'].includes(sub?.name)) {
    const failed=report.find(r=>r.status==='rejected');
    if (failed) throw failed.reason;
    if (delayed) throw Object.assign(new Error(t('Applied to connected bots. ','接続済みのBotには反映しました。')+delayed),{status:503});
  }
  const lines=report.map((r,i)=>r.status==='fulfilled' ? r.value : (bridges[i].env.BRIDGE_AGENT || 'bridge')+t(' · ','：')+(r.reason?.status ? r.reason.message : t('Status unavailable.','状態を確認できませんでした。')));
  if (delayed) lines.push(delayed);
  const perBot=Math.max(1,Math.floor((1990-lines.length)/lines.length));
  if (sub?.name==='queue' && lines.some(line=>line.length>perBot)) {
    // Keep IDs intact so a truncated value can never be used with /bridge stop.
    const hint=t('List too long. Select a bot with target.','一覧が長いため、target でBotを指定してください。');
    const budget=Math.floor((1990-hint.length-1)/lines.length)-1;
    if (budget<40) return hint;
    return [...lines.map(line=>line.length<=budget ? line :
      line.slice(0,budget-1).split('\n').slice(0,-1).join('\n')+'…'),hint].join('\n');
  }
  return lines.map(line=>line.slice(0,perBot)).join('\n');
}
// Defer remote checks and mutations immediately so slow Discord/D1 calls cannot
// invalidate the interaction. The webhook token stays in this request only.
export async function controlInteraction(bridge,data,user) {
  const run = async () => {
    try { return (data.type===3 ? await decideApproval(bridge,data,user) : await commandOnce(bridge,data,user)).slice(0,1990); }
    catch(error) { return error.status ? error.message : textFor(bridge.env,data.locale || data.guild_locale)('Result unknown. Check /bridge status before retrying.','処理結果を確認できませんでした。status で状態を確認してください。'); }
  };
  if (!bridge.ctx?.waitUntil || !data.token || data.data?.options?.[0]?.name==='help') return result(await run());
  bridge.ctx.waitUntil((async()=>{
    const content=await run();
    const url=`https://discord.com/api/v10/webhooks/${data.application_id}/${encodeURIComponent(data.token)}/messages/@original`;
    const options={method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify({content,allowed_mentions:{parse:[]}})};
    // A very fast local result can reach Discord before the deferred acknowledgement.
    const first=await bridge.fetch(url,options);
    await first.body?.cancel();
    if (first.status===404) {
      await new Promise(resolve=>setTimeout(resolve,500));
      const retry=await bridge.fetch(url,options); await retry.body?.cancel();
    }
  })().catch(()=>console.warn('bridge_interaction_response_unavailable')));
  return {type:5,data:{flags:64}};
}
