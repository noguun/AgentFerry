import { textFor, alertText } from './language.js';
import { statusFooter, isStatusFooter } from './discord-footers.js';
import { principal } from './events.js';
import { allowedUsers, scopeId } from './scope.js';
import { sha } from './files.js';
import { collaborationProfile } from './routing.js';

const japanesePhases={pending:'受付待ち',claimed:'作業中',waiting_peer:'相手の結果待ち',done:'完了',sending:'送信確認待ち'};
const link=(bridge,row)=>{
  const channel=`https://discord.com/channels/${bridge.env.DISCORD_GUILD_ID}/${row.origin_channel||row.channel_id}`;
  return row.source==='interaction' || row.parent_id?.startsWith('interaction:') ? channel : channel+'/'+(row.origin_message||row.message_id);
};
async function currentWork(bridge){
  const users=allowedUsers(bridge.env),owner=await principal(bridge.env),stamp=Date.now();
  if(!users.length)return[];
  const work=(await bridge.sql(`SELECT r.id,r.source,r.channel_id,r.message_id,r.status,r.created_at,r.first_claimed_at,r.completed_at,r.cancelled_at,r.lease_until,
    json_extract(r.payload,'$.handoff.parent') AS parent_id,json_extract(r.payload,'$.handoff.origin_channel') AS origin_channel,json_extract(r.payload,'$.handoff.origin_message') AS origin_message,
    h.id AS handoff_id,COALESCE(h.round_no,json_extract(r.payload,'$.handoff.round')) AS round_no,COALESCE(h.max_rounds,json_extract(r.payload,'$.handoff.max_rounds')) AS max_rounds,h.state AS handoff_state,h.created_at AS handoff_started_at,h.returned_at,
    EXISTS(SELECT 1 FROM request_actions a WHERE a.request_id=r.id AND (a.state='failed' OR (a.state='sending' AND a.created_at<?))) AS blocked,
    EXISTS(SELECT 1 FROM outbox o WHERE o.id=r.id AND o.failed_reason IS NOT NULL AND o.failed_reason!='cancelled' AND o.delivered_at IS NULL) AS event_failed
    FROM (
      SELECT * FROM requests WHERE status!='done'
      UNION ALL SELECT * FROM requests WHERE status='done' AND completed_at>?
    ) r LEFT JOIN handoffs h ON h.id=(SELECT id FROM handoffs WHERE parent_id=r.id ORDER BY round_no DESC,(state='waiting') DESC,position LIMIT 1)
    WHERE r.source!='conversation' AND r.principal_id=? AND r.scope_channel_id=? AND r.user_id IN (${users.map(()=>'?')})
    AND r.cancelled_at IS NULL
    ORDER BY (r.status='done'),r.created_at DESC LIMIT 30`,stamp-180000,stamp-3600000,owner,scopeId(bridge.env),...users).all()).results;
  return work;
}
export async function collaborationOverview(bridge){
  return{work:await currentWork(bridge),alerts:(await bridge.sql('SELECT id,request_id,reason,created_at FROM collaboration_alerts ORDER BY created_at DESC LIMIT 20').all()).results.map(a=>({...a,reason:alertText(bridge.env,a.reason)})),
    panel:await bridge.sql('SELECT message_id,state,last_error FROM collaboration_panel WHERE id=1').first()};
}
async function queueAlerts(bridge,channel,candidates,failures){
  if(!candidates.length)return;
  const owner=await principal(bridge.env),stamp=Date.now();
  const alerts=await Promise.all(candidates.map(async alert=>({...alert,id:'alert:'+await sha(`${owner}:${alert.key}`)})));
  // One bounded lookup excludes already recorded states, including pre-upgrade IDs.
  const known=new Set((await bridge.sql(`SELECT id FROM collaboration_alerts WHERE id IN (${alerts.map(()=>'?').join(',')})`,...alerts.map(a=>a.id)).all()).results.map(a=>a.id));
  const fresh=alerts.filter(a=>!known.has(a.id));
  const changes=[];
  for(const alert of fresh){
    const payload={content:'',allowed_mentions:{parse:[]},embeds:[{title:`${bridge.env.COLLAB_SELF} · ${textFor(bridge.env)('Needs review','要確認')}`,description:alert.text,color:0xe0a020,footer:{text:alert.id}}]};
    // Keep each receipt/outbox pair atomic and race-safe after the read filter.
    changes.push(
      bridge.sql('INSERT OR IGNORE INTO collaboration_alerts VALUES(?,?,?,?)',alert.id,alert.requestId,alert.reason,stamp),
      bridge.sql("INSERT OR IGNORE INTO peer_outbox(id,handoff_id,kind,channel_id,payload) SELECT ?,?,'alert',?,? WHERE changes()=1",alert.id,alert.id,channel,JSON.stringify(payload))
    );
  }
  if(failures.length){
    const ids=failures.map(job=>job.id);
    changes.push(bridge.sql(`UPDATE peer_outbox SET failure_alerted=1 WHERE failure_alerted=0 AND id IN (${ids.map(()=>'?')})`,...ids));
  }
  if(changes.length)await bridge.db.batch(changes);
}
export async function updateCollaborationMonitor(bridge,{throttle=false}={}){
  const profile=collaborationProfile(bridge.env);
  if(!profile)return;
  // Coalesce rapid MCP mutations. Scheduled monitoring always catches the latest state.
  if(throttle){
    const stamp=Date.now();
    const slot=await bridge.sql("INSERT INTO locks VALUES ('collaboration-monitor',?,?) ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,expires=excluded.expires WHERE locks.expires<=?",crypto.randomUUID(),stamp+5000,stamp).run();
    if(!slot.meta.changes)return;
  }
  const channel=bridge.conversationChannel !== undefined ? bridge.conversationChannel :
    (await bridge.sql("SELECT channel_id FROM agent_channels WHERE name='bridge' AND state='ready'").first())?.channel_id;
  if(!channel)return;
  const t=textFor(bridge.env);
  const phases=t({pending:'Waiting',claimed:'Working',waiting_peer:'Waiting on peer',done:'Complete',sending:'Verifying delivery'},japanesePhases);
  const stamp=Date.now(),rows=await currentWork(bridge),alerts=[];
  for(const row of rows){
    if(row.status==='done')continue;
    let reason;
    if(row.blocked||row.status==='sending')reason='送信・操作結果の確認が必要';
    else if(row.event_failed)reason='エージェントへの通知に失敗';
    else if(row.handoff_state==='expired')reason='引き継ぎの期限切れ';
    else if(row.status==='pending'&&stamp-(row.returned_at||row.created_at)>180000)reason='3分以上受付待ち';
    else if(row.status==='claimed'&&row.lease_until<stamp-120000)reason='担当エージェントの処理権が期限切れ';
    else if(row.status==='waiting_peer'&&stamp-row.handoff_started_at>600000)reason='10分以上相手の結果待ち';
    if(reason)alerts.push({key:`${row.id}:${row.handoff_id||'initial'}:${reason}`,requestId:row.id,reason,text:`${alertText(bridge.env,reason)}\n[${t('Original task','元の依頼')}](${link(bridge,row)})\n${t('Check status before retrying a send or handoff.','自動で再送・再委任はしません。処理状況を確認してください。')}`});
  }
  const failures=(await bridge.sql("SELECT id,handoff_id,last_error FROM peer_outbox WHERE failure_alerted=0 AND kind!='alert' AND state IN ('failed','cancelled') AND last_error IS NOT NULL ORDER BY rowid LIMIT 20").all()).results;
  for(const job of failures)alerts.push({key:`transport:${job.id}`,requestId:null,reason:'引き継ぎ転送の停止',text:t(`Handoff ${job.handoff_id}\nTransfer stopped (${job.last_error}). Check the task and delivery record.`,`引き継ぎID: ${job.handoff_id}\n転送が停止しました（${job.last_error}）。元の依頼と転送記録を確認してください。`)});
  await queueAlerts(bridge,channel,alerts,failures);
  const active=rows.filter(r=>r.status!=='done'),recent=rows.filter(r=>r.status==='done').slice(0,3);
  const format=row=>{
    const phase=row.blocked||row.event_failed?t('Needs review','要確認'):phases[row.status]||row.status,round=row.round_no?` · ${t('Review ','レビュー ')}${row.round_no}/${row.max_rounds}`:'';
    const duration=row.completed_at?` · ${Math.round((row.completed_at-row.created_at)/1000)}${t('s','秒')}`:'';
    return `• [${row.source==='handoff'?t('Handoff','受託'):t('Task','依頼')}](${link(bridge,row)}) ${phase}${round}${duration}`;
  };
  const description=[`${t('Active ','進行中 ')}${active.length}${active.length===30?t('+','件以上'):t('','件')} · ${t('Waiting ','待機 ')}${active.filter(r=>r.status==='pending'||r.status==='waiting_peer').length} · ${t('Review ','要確認 ')}${active.filter(r=>r.blocked||r.event_failed||r.status==='sending').length}`, ...active.slice(0,15).map(format), ...(recent.length?[t('Recently completed','最近の完了'),...recent.map(format)]:[]), ...(active.length>15?[t('Use inspect_bridge with status for the remaining tasks.','ほかの依頼は inspect_bridge の status で確認できます。')]:[])].join('\n');
  const footer=statusFooter(profile.self);
  const payload={content:'',allowed_mentions:{parse:[]},embeds:[{title:`${profile.self} · ${t('Work status','処理状況')}`,description:description.slice(0,3900),footer:{text:footer}}]};
  const fingerprint=await sha(JSON.stringify(payload));
  let panel=await bridge.sql('SELECT * FROM collaboration_panel WHERE id=1').first();
  if(panel.fingerprint===fingerprint&&panel.state==='ready')return;
  if(panel.lease_until>stamp)return;
  const lease=stamp+60000;
  const reserved=await bridge.sql("UPDATE collaboration_panel SET lease_until=? WHERE id=1 AND lease_until<=?",lease,stamp).run();
  if(!reserved.meta.changes)return;
  try{
    if(!panel.message_id&&['sending','unknown'].includes(panel.state)){
      const messages=await bridge.discord(`/channels/${channel}/messages?limit=100`);
      const found=messages.find(m=>m.author?.id===profile.selfBot&&isStatusFooter(m.embeds?.[0]?.footer?.text, profile.self));
      if(!found){await bridge.sql("UPDATE collaboration_panel SET state='unknown',last_error='creation_needs_reconciliation' WHERE id=1").run();return;}
      panel={...panel,message_id:found.id};await bridge.sql("UPDATE collaboration_panel SET message_id=?,state='ready' WHERE id=1",found.id).run();
    }
    let response;
    if(panel.message_id){
      try{response=await bridge.discord(`/channels/${channel}/messages/${panel.message_id}`,{method:'PATCH',body:JSON.stringify(payload)});}
      catch(error){if(error.discordStatus!==404)throw error;await bridge.sql("UPDATE collaboration_panel SET message_id=NULL,state='new',fingerprint=NULL WHERE id=1").run();panel.message_id=null;}
    }
    if(!panel.message_id){
      await bridge.sql("UPDATE collaboration_panel SET state='sending' WHERE id=1").run();
      response=await bridge.discord(`/channels/${channel}/messages`,{method:'POST',body:JSON.stringify({...payload,nonce:(await sha(`${await principal(bridge.env)}:${footer}`)).slice(0,24),enforce_nonce:true})});
    }
    if(!/^[1-9][0-9]{0,19}$/.test(response?.id||''))throw new Error('invalid_message_id');
    await bridge.sql("UPDATE collaboration_panel SET message_id=?,fingerprint=?,state='ready',last_error=NULL WHERE id=1",response.id,fingerprint).run();
  }catch(error){
    const definite=[400,401,403,404,405,429].includes(error.discordStatus);
    await bridge.sql("UPDATE collaboration_panel SET state=CASE WHEN message_id IS NOT NULL THEN 'ready' ELSE ? END,last_error=? WHERE id=1",definite?'new':'unknown',String(error.discordStatus||'network_error')).run();
  }finally{await bridge.sql('UPDATE collaboration_panel SET lease_until=0 WHERE id=1 AND lease_until=?',lease).run();}
}
