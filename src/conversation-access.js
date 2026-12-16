import { publicGuild } from './scope.js';
import { forgetBefore, retentionMs } from './conversation-retention.js';

// All callers alias the request as r. These predicates filter before LIMIT and before a wake.
export const inboxPriority = "CASE WHEN r.source!='conversation' THEN 0 WHEN json_extract(r.payload,'$.conversation.addressed')=1 THEN 1 ELSE 2 END";
export function retainedTurnSql(env, now) {
  const cutoffs = {};
  for (const [id, config] of Object.entries(env.SOCIAL_CHANNELS || {})) {
    if (config?.forget_before) cutoffs[id] = forgetBefore(env,id);
  }
  const forget = Object.keys(cutoffs).length;
  return {
    sql:"r.created_at>? AND json_type(r.payload,'$.message.content')='text'" +
      (forget ? ' AND r.created_at>COALESCE((SELECT value FROM json_each(?) WHERE key=r.channel_id),0)' : ''),
    params:[now-retentionMs(env),...(forget ? [JSON.stringify(cutoffs)] : [])]
  };
}

export function accessibleTurns(env, owner, now) {
  const channels = Object.entries(env.SOCIAL_CHANNELS || {}).filter(([id,c]) =>
    env.DISCORD_CHANNEL_MODE === 'guild' && /^[1-9][0-9]{0,19}$/.test(id) && c?.guild_id === env.DISCORD_GUILD_ID).map(([id])=>id);
  const mode = `COALESCE((SELECT mode FROM chat_settings WHERE principal_id=r.principal_id AND channel_id=r.channel_id),
    (SELECT mode FROM chat_settings WHERE principal_id=r.principal_id AND channel_id=json_extract(r.payload,'$.conversation.parent_id')),'all')`;
  const guild = publicGuild(env);
  const discovered = guild ? ' OR r.channel_id IN (SELECT channel_id FROM public_conversation_channels WHERE principal_id=r.principal_id AND guild_id=?)' : '';
  const retained = retainedTurnSql(env, now);
  return { sql:`(r.source!='conversation' OR (r.principal_id=? AND (SELECT enabled FROM collaboration_config WHERE id=1)=1
    AND ${retained.sql} AND (r.channel_id IN (SELECT channel_id FROM agent_channels WHERE name='bridge' AND state='ready')
    OR r.channel_id IN (SELECT value FROM json_each(?))${discovered}) AND ${mode} IN ('all',CASE WHEN json_extract(r.payload,'$.conversation.route')='mention' THEN 'mentions' END)))`,
    params:[owner,...retained.params,JSON.stringify(channels),...(guild ? [guild] : [])] };
}
