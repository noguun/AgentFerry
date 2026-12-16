import { principal } from './events.js';

// Keep this predicate identical to the partial index in migration 0032.
const retainedPayload = "(json_type(payload,'$.message.content') IS NOT NULL OR reply_text IS NOT NULL)";
const unpinnedTopic = 'room_key IS NOT NULL AND has_sends=0';

export function retentionMs(env) {
  const hours = Number(env.SOCIAL_RETENTION_HOURS ?? 24);
  return (Number.isFinite(hours) ? Math.min(168, Math.max(1, hours)) : 24) * 3600000;
}

export function forgetBefore(env, channel) {
  const config = env.SOCIAL_CHANNELS?.[channel];
  if (config?.guild_id !== env.DISCORD_GUILD_ID || typeof config?.forget_before !== 'string') return 0;
  const cutoff = Date.parse(config.forget_before);
  return Number.isFinite(cutoff) ? Math.min(Date.now(), cutoff) : 0;
}

export function conversationCutoff(env, channel, now = Date.now()) {
  return Math.max(now - retentionMs(env), forgetBefore(env, channel));
}

export function retainedTurn(env, row, payload, now = Date.now()) {
  return typeof payload.message?.content === 'string' && row.created_at > conversationCutoff(env, row.channel_id, now);
}

// Keep delivery hashes and receipts for recovery. Only elapsed, closed turns lose their text.
// An explicit operator cutoff also cancels any still-live turn in that channel.
async function eraseBefore(bridge, cutoff, channel, owner, { messages=true, sends=true, additions=true, payloads=true }={}) {
  const where = channel ? ' AND channel_id=? AND principal_id=?' : '';
  const params = channel ? [channel, owner] : [];
  const scopeFilter = channel ? ' AND scope_key IN (SELECT scope_key FROM conversation_state WHERE channel_id=? AND principal_id=?)' : '';
  const requestFilter = `source='conversation' AND created_at<=?${where}`;
  const statements = [];
  if (channel) statements.push(
    bridge.sql(`UPDATE conversation_state SET forgotten_before=? WHERE room_key IS NULL${where} AND forgotten_before<?`,cutoff,...params,cutoff),
    bridge.sql(`UPDATE requests SET cancelled_at=?,claim_token=NULL,lease_until=0
      WHERE ${requestFilter} AND status IN ('pending','claimed') AND cancelled_at IS NULL`,Date.now(),cutoff,...params)
  );
  if (messages && !channel) statements.push(bridge.sql('DELETE FROM conversation_messages WHERE created_at<=?',cutoff));
  if (messages && channel) {
    // A sparse fixed cutoff is cheapest by timestamp. With many old messages across rooms,
    // use this channel's topics. Both paths apply the same cutoff inside the cleanup batch.
    const needsSweep = 'NOT EXISTS(SELECT 1 FROM conversation_message_sweeps WHERE channel_id=?2 AND principal_id=?3 AND swept_before>=?1)';
    const byTopic = await bridge.sql(`SELECT 1 FROM conversation_messages WHERE created_at<=?1 LIMIT (${needsSweep}) OFFSET 16`,cutoff,...params).first();
    const messageFilter = byTopic ? scopeFilter
      : ' AND EXISTS(SELECT 1 FROM conversation_state s WHERE s.scope_key=conversation_messages.scope_key AND s.channel_id=?2 AND s.principal_id=?3)';
    // Recheck in the transaction. A backdated insert can invalidate the sweep after the probe.
    statements.push(
      bridge.sql(`DELETE FROM conversation_messages WHERE rowid IN (
        SELECT rowid FROM conversation_messages WHERE created_at<=?1${messageFilter} LIMIT CASE WHEN ${needsSweep} THEN -1 ELSE 0 END)`,cutoff,...params),
      bridge.sql(`INSERT INTO conversation_message_sweeps(channel_id,principal_id,swept_before) VALUES(?,?,?)
        ON CONFLICT(channel_id,principal_id) DO UPDATE SET swept_before=excluded.swept_before WHERE swept_before<excluded.swept_before`,...params,cutoff)
    );
  }
  if (sends) statements.push(bridge.sql(`UPDATE conversation_sends SET text='' WHERE created_at<=? AND text!=''${scopeFilter}`,cutoff,...params));
  if (additions) {
    const withAdditions = `${requestFilter} AND has_chat_additions=1`;
    statements.push(
      bridge.sql(`DELETE FROM request_messages WHERE request_id IN (SELECT id FROM requests WHERE ${withAdditions})`,cutoff,...params),
      bridge.sql(`UPDATE requests SET has_chat_additions=0 WHERE ${withAdditions}`,cutoff,...params)
    );
  }
  if (payloads) statements.push(bridge.sql(`UPDATE requests SET payload=json_remove(payload,'$.message.content','$.message.attachments','$.message.reactions','$.context'),reply_text=NULL
    WHERE ${requestFilter} AND ${retainedPayload}`,cutoff,...params));
  if (statements.length) await bridge.db.batch(statements);
}

export async function expireConversationContent(bridge) {
  const cutoff = Date.now()-retentionMs(bridge.env);
  // A scrubbed request may still have additions. Check those independently of its payload.
  const due = await bridge.sql(`SELECT
    EXISTS(SELECT 1 FROM conversation_messages WHERE created_at<=?) AS messages,
    EXISTS(SELECT 1 FROM conversation_sends WHERE text!='' AND created_at<=?) AS sends,
    EXISTS(SELECT 1 FROM requests WHERE source='conversation' AND created_at<=? AND ${retainedPayload}) AS payloads,
    EXISTS(SELECT 1 FROM requests WHERE source='conversation' AND has_chat_additions=1 AND created_at<=?) AS additions,
    EXISTS(SELECT 1 FROM conversation_state WHERE ${unpinnedTopic}) AS groups`,cutoff,cutoff,cutoff,cutoff).first();
  await eraseBefore(bridge,cutoff,null,null,due);
  for (const channel of Object.keys(bridge.env.SOCIAL_CHANNELS || {})) {
    const forget = forgetBefore(bridge.env,channel);
    // Apply the operator's watermark, cancellation and content removal in the same transaction.
    if (forget && /^[1-9][0-9]{0,19}$/.test(channel)) await eraseBefore(bridge,forget,channel,await principal(bridge.env));
  }
  // Keep rooms (with their watermarks) and any group needed for delivery recovery.
  if (due.groups) await bridge.sql(`DELETE FROM conversation_state WHERE ${unpinnedTopic} AND send_until<? AND paused_reason IS NULL AND primary_override IS NULL
    AND NOT EXISTS(SELECT 1 FROM conversation_messages WHERE scope_key=conversation_state.scope_key)
    AND NOT EXISTS(SELECT 1 FROM conversation_sends WHERE scope_key=conversation_state.scope_key)`,Date.now()).run();
}
