import { conversationCutoff, retentionMs } from './conversation-retention.js';

// Each speaker has an independent send ledger. Reserve one shared slot for the
// logical utterance immediately before its first POST, including uncertain sends.
export async function reserveSpeech(bridge,state,deliveryKey,observed,limit) {
  const db=bridge.ctx?.coordinationDb;
  if (!db) return true; // Isolated adapters still use their local message history.
  const epoch=[bridge.env.DISCORD_GUILD_ID,state.channel_id,state.group_id || state.channel_id,state.human_order];
  const where='guild_id=? AND channel_id=? AND topic=? AND human_order=?';
  const key=[...epoch,deliveryKey];
  const exists=db.prepare('SELECT 1 FROM speech_budget WHERE '+where+' AND delivery_key=?').bind(...key);
  const now=Date.now(), forgotten=Math.max(conversationCutoff(bridge.env,state.channel_id,now),state.forgotten_before || 0);
  // A future forget date follows the clock until it is reached. It cannot start
  // a fresh speech budget for every concurrent message.
  const cutoff=forgotten<now ? forgotten : now-retentionMs(bridge.env);
  const reserve=db.prepare(`INSERT OR IGNORE INTO speech_budget(guild_id,channel_id,topic,human_order,delivery_key,reserved_at,baseline)
    SELECT ?,?,?,?,?,?,COALESCE(MAX(baseline),?) FROM speech_budget WHERE ${where}
    HAVING (COUNT(*)=0 OR ?>0 OR MAX(reserved_at)>?) AND COUNT(*)+COALESCE(MAX(baseline),?)<?`)
    .bind(...key,now,observed,...epoch,observed,cutoff,observed,limit);
  if ((await reserve.run()).meta.changes) return true;
  if (!observed) {
    // Another speaker may start this topic between the initial check and reset.
    // Only discard a wholly idle window, then compete for an ordinary shared slot.
    const reset=db.prepare(`DELETE FROM speech_budget WHERE ${where}
      AND NOT EXISTS(SELECT 1 FROM speech_budget WHERE ${where} AND reserved_at>?)`).bind(...epoch,...epoch,cutoff);
    const [,retried]=await db.batch([reset,reserve]);
    if (retried.meta.changes) return true;
  }
  return !!await exists.first();
}

export async function releaseUnsentSpeech(bridge,key) {
  const db=bridge.ctx?.coordinationDb;
  if(!db)return;
  const delivery=await bridge.sql('SELECT state FROM message_sends WHERE id=?',key).first();
  if(!delivery || ['failed','retryable','cancelled'].includes(delivery.state)) {
    await db.prepare('DELETE FROM speech_budget WHERE delivery_key=?').bind(key).run();
  }
}
