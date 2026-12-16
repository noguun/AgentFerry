import { conversationCutoff } from './conversation-retention.js';

// Both receipt queues store their original timestamp plus this fixed offset
// in expires_at. Decode existing rows and apply the current retention policy.
export const receiptTimeOffset = 30 * 60000;

// Append immediately after the UPDATE confirming conversation_sends, in the same
// D1 batch. Only a newly confirmed message creates recipient work.
export function speechDeliveryStatements(bridge,channelId,messageId) {
  if (!bridge.ctx?.forwardPeer) return [];
  const env=bridge.env, author={id:env.DISCORD_APPLICATION_ID,bot:true};
  const recipients=bridge.ctx.speechRecipients?.({id:messageId,channel_id:channelId,author}) ??
    Object.keys(env.BRIDGE_AGENTS || {}).filter(id=>id!==env.COLLAB_SELF);
  if (!recipients.length) return [];
  const now=Date.now();
  return [bridge.sql(`INSERT OR IGNORE INTO speech_deliveries(message_id,recipient,channel_id,sender_bot,guild_id,owner_id,expires_at,next_at)
    SELECT ?,value,?,?,?,?,?,? FROM json_each(?) WHERE changes()=1`,messageId,channelId,author.id,env.DISCORD_GUILD_ID,
    env.DISCORD_USER_ID,now+receiptTimeOffset,now,JSON.stringify(recipients))];
}

export async function deliverConfirmedSpeech(bridge,messageId) {
  if (!bridge.ctx?.forwardPeer) return;
  const now=Date.now(), env=bridge.env;
  const rows=(await bridge.sql(`SELECT d.*,(SELECT s.created_at FROM conversation_sends s
    JOIN conversation_state c ON c.scope_key=s.scope_key WHERE s.message_id=d.message_id AND c.channel_id=d.channel_id AND s.text!='') AS speech_created_at
    FROM speech_deliveries d WHERE next_at<=?
    ${messageId ? 'AND message_id=?' : ''} ORDER BY next_at,message_id LIMIT 32`,now,...(messageId ? [messageId] : [])).all()).results;
  const messages=new Map();
  for (const row of rows) {
    const key=[row.message_id,row.recipient];
    const lease=await bridge.sql(`UPDATE speech_deliveries SET attempts=attempts+1,next_at=?
      WHERE message_id=? AND recipient=? AND next_at<=? AND attempts=?`,Date.now()+60000,...key,now,row.attempts).run();
    if (!lease.meta.changes) continue;
    try {
      if (row.speech_created_at>conversationCutoff(env,row.channel_id) &&
          row.sender_bot===env.DISCORD_APPLICATION_ID && row.guild_id===env.DISCORD_GUILD_ID && row.owner_id===env.DISCORD_USER_ID) {
        if (!messages.has(row.message_id)) messages.set(row.message_id,bridge.confirmedMessages?.get(row.message_id) ||
          bridge.discord(`/channels/${row.channel_id}/messages/${row.message_id}`).catch(error=>{
            if (error.discordStatus===404) return null;
            throw error;
          }));
        const msg=await messages.get(row.message_id);
        if (msg?.id===row.message_id && msg.channel_id===row.channel_id && msg.author?.id===row.sender_bot && msg.author.bot && !msg.webhook_id) {
          await bridge.ctx.forwardPeer(row.channel_id,msg,true,row.recipient);
        }
      }
    } catch {
      const delay=Math.min(300000,15000*2**Math.min(row.attempts,5));
      await bridge.sql('UPDATE speech_deliveries SET next_at=? WHERE message_id=? AND recipient=? AND attempts=?',
        Date.now()+delay,...key,row.attempts+1).run();
      continue;
    }
    await bridge.sql('DELETE FROM speech_deliveries WHERE message_id=? AND recipient=? AND attempts=?',...key,row.attempts+1).run();
  }
}
