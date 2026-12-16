import { claimableRequestSql } from './inbox.js';
import { Events, principal } from './events.js';
import { allowedUsers, scopeId } from './scope.js';

const hour = 3600000;
const snowflake = value => /^[1-9]\d{0,19}$/.test(value || '');
const error = (message, status) => Object.assign(new Error(message), { status });
const requestId = id => snowflake(id) ? 'message:' + id : id;
const list = async statement => (await statement.all()).results;
const lag = (start, end) => Number.isFinite(start) && Number.isFinite(end) && end >= start ? end - start : null;
const string = { type: 'string' };
export const diagnosticsDefinitions = [
  ['bridge_doctor','Check this agent’s Discord identity, guild access, database and wake connection on demand.',{}],
  ['bridge_metrics','Inspect this agent’s active work and recent counts of failures and operations.',{}],
  ['bridge_trace','Read timing and delivery evidence for one request. channel_id can bind the lookup to an origin.',{id:string, channel_id:string},['channel_id']],
  ['retry_notification','Retry a terminal callback notification for the original request and active subscription, preserving its event ID.',{id:string}]
];

export async function recordDiscordFailure(bridge, path, status, retryAfterMs) {
  const stamp = Date.now(), bucket = Math.floor(stamp / hour);
  const family = /^\/(channels|guilds|users|applications|webhooks|interactions)(?:\/|$)/.exec(path)?.[1] || 'other';
  try {
    const occurrence = await bridge.sql(`INSERT INTO discord_http_failures(principal_id,slot,family,status,hour,count,last_at,retry_after_ms)
      VALUES(?,?,?,?,?,1,?,?) ON CONFLICT(principal_id,slot,family,status) DO UPDATE SET
      count=CASE WHEN hour=excluded.hour THEN count+1 ELSE 1 END, hour=excluded.hour,
      last_at=excluded.last_at, retry_after_ms=excluded.retry_after_ms RETURNING count`,
      await principal(bridge.env), bucket % 168, family, status, bucket, stamp, retryAfterMs).first();
    const guildRoot='/guilds/'+bridge.env.DISCORD_GUILD_ID;
    if (occurrence?.count===1 && (status===401 || (status===403 && [guildRoot,guildRoot+'/channels'].includes(path)))) {
      const issue = status===401 ? 'Discord Bot の認証が拒否されました' : 'Discordサーバーへのアクセスが拒否されました';
      await new Events(bridge.env).connectionIssue(issue,'discord',stamp,Math.floor(bucket/24));
    }
  } catch { console.warn('bridge_http_diagnostic_unavailable'); }
}

async function traceOne(bridge, row) {
  const subscriber = new Events(bridge.env), stamp = Date.now();
  const [events, sends, actions, handoffs, duplicateReceipts, notificationGaps, replyReceipt] = await Promise.all([
    list(bridge.sql(`SELECT generation,attempts,next_at,first_delivered_at,delivered_at,failed_reason
      FROM outbox WHERE id=? ORDER BY generation DESC LIMIT 30`, row.id)),
    list(bridge.sql(`SELECT state,created_at,sent_at,message_id,error_status FROM message_sends
      WHERE request_id=? AND principal_id=? ORDER BY created_at,id LIMIT 100`, row.id,row.principal_id)),
    list(bridge.sql(`SELECT name,state,created_at FROM request_actions WHERE request_id=?
      ORDER BY created_at,action_key LIMIT 100`,row.id)),
    list(bridge.sql(`SELECT id,round_no,state,created_at,returned_at,expires_at FROM handoffs
      WHERE parent_id=? ORDER BY round_no`,row.id)),
    // A retry on one delivery key, a different bot, or several parts with different IDs are all normal.
    list(bridge.sql(`SELECT s.message_id, count(DISTINCT s.id) AS distinct_delivery_ids
      FROM message_sends s WHERE s.principal_id=? AND s.state='sent' AND s.message_id IS NOT NULL
      AND (s.channel_id,s.message_id) IN (SELECT channel_id,message_id FROM message_sends
        WHERE request_id=? AND principal_id=? AND state='sent' AND message_id IS NOT NULL)
      GROUP BY s.channel_id,s.message_id HAVING count(DISTINCT s.id)>1 LIMIT 30`,row.principal_id,row.id,row.principal_id)),
    bridge.env.EVENTS_ENABLED==='true' ? bridge.sql(`SELECT count(*) AS expected, count(*) FILTER (WHERE o.id IS NULL) AS missing
      FROM requests r JOIN subscriptions s ON s.principal_id=r.principal_id AND s.user_id=r.user_id AND s.channel_id=r.scope_channel_id
      JOIN diagnostic_subscription_windows w ON w.subscription_id=s.id AND w.since_ms<=r.intake_received_at
      LEFT JOIN outbox o ON o.subscription_id=s.id AND o.id=r.id
      WHERE r.id=? AND s.active=1 AND s.expires_at>? AND ${subscriber.subscriptionScope()}`,
      row.id,stamp,bridge.env.OAUTH_ISSUER+'/mcp',stamp).first() : {expected:0,missing:0},
    row.reply_id==null ? null : bridge.sql(`SELECT 1 AS present FROM message_sends
      WHERE request_id=? AND principal_id=? AND state='sent' AND message_id=? LIMIT 1`,row.id,row.principal_id,row.reply_id).first()
  ]);
  const earliest = values => values.reduce((best, value) => value != null && (best == null || value < best) ? value : best, null);
  const notified = earliest(events.map(e => e.first_delivered_at ?? (e.generation===0 ? e.delivered_at : null)));
  const replied = earliest(sends.filter(s => s.state==='sent').map(s => s.sent_at));
  const sourceTime = Date.parse(row.discord_timestamp || '');
  const {principal_id, discord_timestamp, user_id, stored_author_id, author_bot_type, ...request} = row;
  let originAuthorIsBot = null;
  if (['conversation','message'].includes(row.source) && typeof stored_author_id === 'string' && snowflake(stored_author_id)) {
    if (author_bot_type === 'true') originAuthorIsBot = true;
    else if (stored_author_id === user_id && (author_bot_type === 'false' || (row.source === 'message' && author_bot_type === null))) {
      originAuthorIsBot = false;
    }
  }
  return { request:{...request,origin_author_is_bot:originAuthorIsBot}, milestones: {discord_created_at:Number.isFinite(sourceTime) ? sourceTime : null,
    received_at:row.intake_received_at, first_notification_at:notified, first_claim_at:row.first_claimed_at,
    reply_confirmed_at:replied, completed_at:row.completed_at, model_started_at:null},
    latency_ms:{discord_to_intake:lag(sourceTime,row.intake_received_at), intake_to_notify:lag(row.intake_received_at,notified),
      notify_to_claim:lag(notified,row.first_claimed_at), intake_to_claim:lag(row.intake_received_at,row.first_claimed_at),
      claim_to_confirmed_reply:lag(row.first_claimed_at,replied), intake_to_complete:lag(row.intake_received_at,row.completed_at)},
    notifications:events, sends, actions, handoffs,
    observations: {
      repeated_notification_attempts:events.filter(e=>e.attempts>1).length,
      terminal_notifications:events.filter(e=>e.failed_reason && e.failed_reason!=='cancelled').length,
      unresolved_deliveries:sends.filter(s=>s.state==='sending').length,
      claim_without_recorded_notification:bridge.env.EVENTS_ENABLED==='true' && row.first_claimed_at!=null && notified==null,
      no_reply_receipt:row.reply_id!=null && !replyReceipt,
      duplicate_confirmed_messages:duplicateReceipts,
      covered_subscriptions:notificationGaps.expected, missing_notification_receipts:notificationGaps.missing
    } };
}

async function requestTrace(bridge, id, channelId, owner, users) {
  if (typeof id !== 'string' || !id || id.length>120 || (channelId!==undefined && !snowflake(channelId))) throw error('Invalid trace origin',400);
  if (!users.length) throw error('Request not found',404);
  const columns = `r.id,r.principal_id,r.source,r.channel_id,r.message_id,r.status,r.created_at,r.first_claimed_at,
    r.completed_at,r.cancelled_at,r.revision,r.reply_id,r.intake_received_at,json_extract(r.payload,'$.message.timestamp') AS discord_timestamp,
    r.user_id,json_extract(r.payload,'$.message.author.id') AS stored_author_id,json_type(r.payload,'$.message.author.bot') AS author_bot_type`;
  const scope = `r.principal_id=? AND r.scope_channel_id=? AND r.user_id IN (${users.map(()=>'?').join(',')})`;
  const args = [owner,scopeId(bridge.env),...users];
  const normalized = requestId(id);
  const original = await bridge.sql(`SELECT ${columns} FROM requests r WHERE r.id=? AND ${scope}
    AND (? IS NULL OR r.channel_id=?)`,normalized,...args,channelId??null,channelId??null).first();
  // The other agent may have only a peer job for this origin. Require its stored origin channel.
  const peers = channelId ? await list(bridge.sql(`SELECT ${columns} FROM peer_jobs j JOIN requests r ON r.id=j.request_id
    WHERE j.parent_id=? AND json_extract(j.metadata,'$.origin_channel')=? AND r.source='handoff' AND ${scope}
    ORDER BY r.created_at LIMIT 16`,normalized,channelId,...args)) : [];
  if (!original && !peers.length) throw error('Request not found',404);
  const records = await Promise.all([...(original ? [original] : []),...peers].map(row => traceOne(bridge,row)));
  return {agent:bridge.env.BRIDGE_AGENT, origin:normalized, traces:records};
}

export async function bridgeDiagnostics(bridge,id,doctor=false,channelId) {
  const users = allowedUsers(bridge.env), owner = await principal(bridge.env);
  if (id !== undefined && id !== null) return requestTrace(bridge,id,channelId,owner,users);
  if (!users.length) throw error('No configured users',403);
  const scope = `r.scope_channel_id=? AND r.principal_id=? AND r.user_id IN (${users.map(()=>'?').join(',')})`;
  const args = [scopeId(bridge.env),owner,...users];
  const since = Date.now()-24*hour;
  const [work, usage, outcomes, failures, waiting, anomalies, alerts] = await Promise.all([
    list(bridge.sql(`SELECT r.status,count(*) AS count,min(r.created_at) AS oldest FROM requests r WHERE ${scope} AND r.cancelled_at IS NULL
      AND (r.status!='done' OR r.completed_at>=?) GROUP BY r.status`,...args,since)),
    list(bridge.sql(`SELECT r.source,count(*) AS received, sum(r.completed_at IS NOT NULL) AS completed,
      sum(r.cancelled_at IS NOT NULL) AS cancelled,avg(r.first_claimed_at-r.intake_received_at) AS mean_intake_to_claim_ms
      FROM requests r WHERE ${scope} AND r.created_at>=? GROUP BY r.source`,...args,since)),
    bridge.sql(`SELECT count(*) AS operations, count(*) FILTER(WHERE a.state='failed') AS failed,
      count(*) FILTER(WHERE a.state='sending') AS unresolved, round(1.0*sum(a.state='failed')/NULLIF(sum(a.state IN ('failed','done')),0),4) AS failure_rate
      FROM request_actions a JOIN requests r ON r.id=a.request_id WHERE ${scope} AND a.created_at>=?`,...args,since).first(),
    list(bridge.sql(`SELECT family,status,sum(count) AS count,max(last_at) AS last_at,max(retry_after_ms) AS max_retry_after_ms
      FROM discord_http_failures WHERE principal_id=? AND hour>=? GROUP BY family,status ORDER BY count DESC`,owner,Math.floor(Date.now()/hour)-23)),
    list(bridge.sql(`SELECT id AS delivery_id,request_id,state,error_status,count(*) OVER() AS total FROM message_sends WHERE principal_id=?
      AND state IN ('failed','sending','retryable') ORDER BY created_at DESC LIMIT 20`,owner)),
    list(bridge.sql(`SELECT r.id,
      CASE WHEN EXISTS(SELECT 1 FROM outbox o WHERE o.id=r.id AND o.failed_reason IS NOT NULL AND o.failed_reason!='cancelled') THEN 'notification_failed'
        WHEN EXISTS(SELECT 1 FROM outbox o WHERE o.id=r.id AND o.delivered_at IS NOT NULL) THEN 'notification_without_claim'
        ELSE 'no_claim_observed' END AS reason
      FROM requests r WHERE ${scope} AND r.status='pending' AND r.cancelled_at IS NULL AND r.first_claimed_at IS NULL AND r.ready_at<=? AND r.created_at<=?
      ORDER BY r.created_at LIMIT 20`,...args,Date.now()-180000,Date.now()-180000)),
    list(bridge.sql(`SELECT a.reason,a.created_at,a.request_id FROM collaboration_alerts a
      LEFT JOIN requests r ON r.id=a.request_id WHERE (a.request_id IS NULL OR (${scope})) ORDER BY a.created_at DESC LIMIT 10`,...args))
  ]);
  const pending=work.find(row=>row.status==='pending');
  const result={agent:bridge.env.BRIDGE_AGENT, since, work:work.map(({status,count})=>({status,count})),usage,operation_outcomes:outcomes,discord_failures:failures,
    oldest_pending_age_ms:pending ? Math.max(0,Date.now()-pending.oldest) : null,
    unresolved_send_count:waiting[0]?.total ?? 0,
    unresolved_sends:waiting.map(({total,...send})=>send),unclaimed:anomalies,alerts};
  if (doctor) {
    try {result.discord=await bridge.setupDiscord({});}
    catch(e){result.discord={ok:false,http_status:e.discordStatus??null,reason:e.discordStatus?'discord_http_error':'connection_or_configuration'};}
    result.database_ready=true;
  }
  const wake = await new Events(bridge.env).status();
  const eventAgent = bridge.env.BRIDGE_TRANSPORT ? bridge.env.BRIDGE_TRANSPORT === 'events' : !!bridge.env.OAUTH_ISSUER;
  result.wake = {type: eventAgent ? 'mcp_events' : 'hook', events_enabled:wake.enabled, active_subscriptions:wake.active_subscriptions,
    deliveries:wake.deliveries, ...(doctor ? {callback_attempts:wake.diagnostics} : {}), model_started_at:null, hook_last_run:null};
  return result;
}

export async function retryNotification(bridge, args) {
  if (bridge.env.EVENTS_ENABLED!=='true') throw error('Events are disabled for this agent',409);
  const owner=await principal(bridge.env), users=allowedUsers(bridge.env), time=Date.now();
  if (!users.length) throw error('No configured users',403);
  const events=new Events(bridge.env);
  // A reset uses the original subscription, request and generation. Never revive cancellation or revocation.
  const result=await bridge.sql(`UPDATE outbox SET attempts=0,next_at=?,lease_until=0,failed_reason=NULL
    WHERE id=? AND delivered_at IS NULL AND (failed_reason='attempts_exhausted' OR failed_reason='callback_configuration' OR failed_reason GLOB 'http_4[0-9][0-9]')
    AND failed_reason!='http_410' AND EXISTS(SELECT 1 FROM requests r JOIN subscriptions s ON s.id=outbox.subscription_id
    WHERE r.id=outbox.id AND r.principal_id=? AND r.user_id=? AND r.scope_channel_id=? AND ${claimableRequestSql("unixepoch('subsec')*1000")}
    AND s.active=1 AND s.expires_at>? AND s.principal_id=r.principal_id AND s.user_id=r.user_id AND s.channel_id=r.scope_channel_id AND ${events.subscriptionScope()})`,
    time,requestId(args.id),owner,bridge.env.DISCORD_USER_ID,scopeId(bridge.env),time,bridge.env.OAUTH_ISSUER+'/mcp',time).run();
  return {requeued:result.meta.changes};
}
