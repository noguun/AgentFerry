import { textFor, progressTitle, isProgressTitle } from './language.js';
import { interactionWebhook } from './interactions.js';
import { trustedParticipant, collaborationProfile } from './routing.js';
import { principal } from './events.js';
import { allowedUsers, scopeId } from './scope.js';
import { sha } from './files.js';
import { checkChannel, messagesAroundAttempt, progressDeliveries } from './messaging.js';
import { acceptedPublicationJob } from './delegated-delivery.js';

const minute = 60000;
const snowflake = id => typeof id === 'string' && /^[1-9][0-9]{0,19}$/.test(id);
const link = (guild, channel, message) => `https://discord.com/channels/${guild}/${channel}/${message}`;
const displayName = id => id ? id[0].toUpperCase() + id.slice(1) : 'Agent';
const agentName = bridge => displayName(bridge.env.COLLAB_SELF || bridge.env.BRIDGE_AGENT);

async function origin(bridge, id, messageOnly = false) {
  const row = await bridge.sql(`SELECT r.id,r.source,r.channel_id,r.thread_id,r.message_id,r.user_id,r.principal_id,r.status,
    r.first_claimed_at,r.created_at,r.cancelled_at,r.completed_at,r.thread_state,r.progress_id,r.progress_channel_id,
    json_extract(r.payload,'$.locale') AS locale,json_extract(r.payload,'$.progress_note') AS note,
    json_extract(r.payload,'$.interaction_response_id') AS interaction_response_id,
    json_extract(r.payload,'$.application_id') AS application_id,json_extract(r.payload,'$.interaction_token') AS interaction_token,
    h.id AS handoff_id,h.state AS handoff_state,h.recipient,h.series,h.round_no,h.channel_id AS transport_channel,o.state AS dispatch_state,o.last_error AS dispatch_error
    FROM requests r LEFT JOIN handoffs h ON h.id=(SELECT id FROM handoffs WHERE parent_id=r.id ORDER BY round_no DESC,position LIMIT 1)
    LEFT JOIN peer_outbox o ON o.id=h.id||':task'
    WHERE r.id=? AND r.source IN ('message','interaction') AND (?=0 OR r.source='message') AND r.principal_id=? AND r.scope_channel_id=?`,
    id, messageOnly ? 1 : 0, await principal(bridge.env), scopeId(bridge.env)).first();
  if (row && allowedUsers(bridge.env).includes(row.user_id) && snowflake(row.channel_id) &&
      (row.source === 'interaction' || snowflake(row.message_id))) return row;
  return null;
}
function eligible(row) {
  if (row.handoff_id || row.progress_id) return true;
  const start = row.first_claimed_at ?? (row.status === 'claimed' ? row.created_at : null);
  const end = row.cancelled_at ?? row.completed_at ?? (row.status === 'done' ? 0 : Date.now());
  return start !== null && end - start >= minute;
}

// Only a matching accepted peer job can contribute live publication state. Once
// returned, the origin already has verified receipts, including earlier rounds.
async function snapshot(bridge, row, peers, textLimit) {
  const t=textFor(bridge.env,row.locale);
  const own = await progressDeliveries(bridge, row.id);
  const delegated = [];
  let accepted = false, returnFailed = false, checkingReturn = false;
  const members = row.series && row.series!=='single' ? (await bridge.sql(`SELECT h.id AS handoff_id,h.recipient,h.state AS handoff_state,h.channel_id AS transport_channel,
    o.state AS dispatch_state,o.last_error AS dispatch_error FROM handoffs h LEFT JOIN peer_outbox o ON o.id=h.id||':task'
    WHERE h.parent_id=? AND h.round_no=? ORDER BY h.position`,row.id,row.round_no).all()).results : row.handoff_id ? [row] : [];
  const labels = {scheduled:t('Queued','順番待ち'),waiting:t('Awaiting claim','受付待ち'),returned:t('Result available','結果あり'),failed:t('Delivery failed','配信失敗'),unknown:t('Verifying delivery','配達結果を確認中'),cancelled:t('Stopped','停止'),expired:t('Expired','期限切れ'),skipped:t('Skipped','見送り')};
  const statuses = [];
  for (const member of members) {
    const name = member.recipient || collaborationProfile(bridge.env)?.peer;
    const peer = peers.find(candidate => candidate.env.COLLAB_SELF===name);
    let label = labels[member.handoff_state] || member.handoff_state;
    if (peer && member.handoff_state==='waiting') {
      const job = await acceptedPublicationJob(bridge, peer, {id:member.handoff_id,parent:row.id,channel:member.transport_channel,owner:row.user_id});
      if (job) {
        accepted = true; label=t('Working','作業中');
        delegated.push(...await progressDeliveries(peer,job.id));
        const result = await peer.sql("SELECT state,last_error FROM peer_outbox WHERE id=? AND kind='result'",member.handoff_id+':result').first();
        returnFailed ||= ['failed','cancelled'].includes(result?.state);
        checkingReturn ||= result?.last_error==='result_needs_reconciliation';
      }
    }
    statuses.push(displayName(name)+' · '+label);
  }
  const returned = (await bridge.sql(`SELECT json_extract(m.payload,'$._bridge_publication') AS receipts
    FROM handoffs h JOIN request_messages m ON m.message_id='handoff-result:'||h.id AND m.request_id=h.parent_id
    WHERE h.parent_id=? AND h.state='returned' AND json_type(m.payload,'$._bridge_publication')='array' ORDER BY h.round_no`, row.id).all()).results;
  const sends = [...own, ...delegated];
  const receipts = [...returned.flatMap(r => JSON.parse(r.receipts)), ...sends.filter(s => s.state === 'sent')];
  const links = [...new Set(receipts.filter(r => snowflake(r.channel_id) && snowflake(r.message_id))
    .map(r => link(bridge.env.DISCORD_GUILD_ID, r.channel_id, r.message_id)))];
  const unknown = checkingReturn || sends.some(s => s.state === 'sending');
  const action = await bridge.sql(`SELECT name,state FROM request_actions WHERE request_id=? AND name!='update_progress'
    AND state IN ('sending','failed') ORDER BY (state='sending') DESC LIMIT 1`, row.id).first();
  let phase;
  if (unknown || row.status === 'sending' || (action?.name === 'send_message' && action.state === 'sending'))
    phase = row.cancelled_at ? t('⏹️ Stopped · 🔎 Verifying delivery','⏹️ 停止 · 🔎 送信結果を確認中') : t('🔎 Verifying delivery','🔎 送信結果を確認中');
  else if (row.cancelled_at) phase = t('⏹️ Stopped','⏹️ 停止');
  else if (sends.some(s => s.state === 'failed')) phase = t('⚠️ Post failed','⚠️ 失敗（投稿）');
  else if (action?.state === 'sending' || row.thread_state === 'creating') phase = t('🔎 Checking action result','🔎 操作結果を確認中');
  else if (action?.state === 'failed') phase = t('⚠️ Action failed','⚠️ 失敗（操作）');
  else if (row.handoff_state === 'waiting' && !accepted &&
      (row.dispatch_error === 'network_error' || Number(row.dispatch_error) >= 500)) phase = t('🔎 Verifying handoff delivery','🔎 送信結果を確認中（引き継ぎ）');
  else if (['failed','expired','unknown'].includes(row.handoff_state) || (!accepted && ['failed','cancelled'].includes(row.dispatch_state)) || returnFailed) phase = t('⚠️ Handoff failed','⚠️ 失敗（引き継ぎ）');
  else if (row.handoff_state === 'waiting' && !delegated.some(s => s.state === 'sent')) {
    const name = displayName(row.recipient || collaborationProfile(bridge.env)?.peer);
    if (accepted) phase = t(`🤝 Handed off to ${name}`,`🤝 ${name}に引き継ぎ済み`);
    else if (row.dispatch_state === 'sent') phase = t(`📨 Awaiting ${name}`,`📨 ${name}の受付待ち`);
    else phase = t(`⏳ Handing off to ${name}`,`⏳ ${name}に引き継ぎ中`);
  } else if (links.length) phase = t('✅ Posted','✅ 投稿済み');
  else if (row.status === 'done') phase = t('✅ Complete','✅ 完了');
  else phase = t('⏳ Working','⏳ 作業中');
  if (members.length>1 && !row.cancelled_at && !unknown && members.some(m=>m.handoff_state==='waiting')) phase=t('🤝 Team working','🤝 チーム作業中');
  const lines = [phase];
  if (members.length>1) {
    for (const [i,status] of statuses.entries()) {
      if (lines.join('\n').length + status.length + 24 > textLimit) { lines.push(t(`${statuses.length-i} more`,`ほか${statuses.length-i}名`)); break; }
      lines.push(status);
    }
  }
  if (row.note && phase === t('⏳ Working','⏳ 作業中')) lines.push(row.note);
  const visible = [];
  let length = lines.join('\n').length;
  for (let i = links.length - 1; i >= 0; i--) {
    const label = phase === t('✅ Posted','✅ 投稿済み') ? t('View post','投稿を見る') : t('Posted','投稿済み');
    const entry = `[${label}${links.length > 1 ? ' ' + (i + 1) : ''}](${links[i]})`;
    const count = t(`Latest ${visible.length + 1} of ${links.length}`,`直近${visible.length + 1}件／全${links.length}件`);
    if (length + entry.length + 1 + (i ? count.length + 1 : 0) > textLimit) break;
    visible.push(entry); length += entry.length + 1;
  }
  lines.push(...visible.reverse());
  if (visible.length !== links.length) lines.push(t(`Latest ${visible.length} of ${links.length}`,`直近${visible.length}件／全${links.length}件`));
  return { description: lines.join('\n'), own,
    settled: (!!row.cancelled_at || row.status === 'done') && !unknown };
}

function paired(bridge, peer, row) {
  return peer && trustedParticipant(bridge.env,peer.env) && trustedParticipant(peer.env,bridge.env) &&
    scopeId(bridge.env)===scopeId(peer.env) && allowedUsers(peer.env).includes(row.user_id);
}

async function writeDisplay(registry, slot, writer, embeds, originalUrl, own) {
  const fingerprint = await sha(JSON.stringify(embeds));
  const { bridge: bot, row: source } = writer;
  const key = slot.origin_key, lease = slot.lease_until;
  let messageId = slot.message_id;
  if (!messageId && source.source === 'interaction' && snowflake(source.interaction_response_id)) {
    messageId = source.interaction_response_id;
  }
  // If a normal answer won the race with the first tick, its own reply can
  // carry the status as an embed. Never adopt a delegated deliverable.
  if (!messageId && !slot.create_started_at) messageId = own.find(s => s.state === 'sent' && s.channel_id === slot.channel_id)?.message_id;
  const nonce = 'p' + (await sha(source.id)).slice(0, 24);
  const path = `/channels/${slot.channel_id}/messages`;
  if (!messageId && source.source === 'message') {
    if (slot.create_started_at) {
      await checkChannel(bot, slot.channel_id);
      const recent = await messagesAroundAttempt(bot, slot.channel_id, slot.create_started_at);
      messageId = recent.find(m => m.author?.id === slot.bot_id && !m.webhook_id &&
        (m.nonce === nonce || (m.message_reference?.message_id === source.message_id &&
          m.embeds?.some(e => e.url === originalUrl && isProgressTitle(e.title)))))?.id;
      if (!messageId) return null;
    }
  }
  if (slot.fingerprint !== fingerprint || !slot.message_id) {
    await checkChannel(bot, slot.channel_id);
    const body = { embeds, allowed_mentions: { parse: [], replied_user: false } };
    if (Date.now() + 12000 >= lease) return null; // leave time for the bounded Discord call
    let target = path, method = 'PATCH';
    const webhook = source.source === 'interaction' && interactionWebhook(source.created_at, source);
    if (webhook) {
      target = webhook;
    } else if (messageId) target += '/' + messageId;
    else if (source.source === 'interaction') return null;
    else {
      // Persist BEFORE POST: a restart/timeout can only look for this message.
      const reserved = await registry.sql('UPDATE origin_progress SET create_started_at=? WHERE origin_key=? AND lease_until=? AND create_started_at=0', Date.now(), key, lease).run();
      if (!reserved.meta.changes) return null;
      method = 'POST'; body.nonce = nonce; body.enforce_nonce = true;
      body.message_reference = { message_id: source.message_id, fail_if_not_exists: true };
    }
    let response;
    try { response = await bot.discord(target, { method, body: JSON.stringify(body) }); }
    catch (error) {
      if (method === 'POST' && [400,401,403,404,405,413,429].includes(error.discordStatus)) {
        await registry.sql('UPDATE origin_progress SET create_started_at=0 WHERE origin_key=? AND lease_until=?', key, lease).run();
      }
      throw error;
    }
    if (!snowflake(response?.id) || (messageId && messageId !== response.id)) throw new Error('Invalid Discord progress message ID');
    messageId = response.id;
    await registry.sql('UPDATE origin_progress SET message_id=?,fingerprint=? WHERE origin_key=? AND lease_until=?', messageId, fingerprint, key, lease).run();
  }
  // Only this Bot may reuse its own progress_id for a final answer. An answer
  // in a different thread keeps its original destination.
  if (source.progress_id !== messageId || source.progress_channel_id !== slot.channel_id) {
    await bot.sql('UPDATE requests SET progress_id=?,progress_channel_id=? WHERE id=? AND principal_id=?',
      messageId, slot.channel_id, source.id, source.principal_id).run();
  }
  return messageId;
}

// All callers use the same reservation, including manual progress, concurrent
// ticks, and both agents independently receiving the same shared-channel post.
export async function renderOriginProgress(bridge, id, peer = null) {
  const row = await origin(bridge, id);
  if (!row || !eligible(row)) return { settled: !row || !!row.cancelled_at || row.status === 'done' };
  const candidates = [bridge,...(Array.isArray(peer) ? peer : peer ? [peer] : []).filter(p=>paired(bridge,p,row))];
  const coordinationDb = bridge.ctx?.coordinationDb;
  const registry = coordinationDb ? {sql:(query,...args)=>coordinationDb.prepare(query).bind(...args)} :
    bridge;
  const key = [bridge.env.DISCORD_GUILD_ID, row.channel_id, row.source === 'message' ? row.message_id : id].join('/');
  const lease = Date.now() + 120000;
  const slot = await registry.sql(`INSERT INTO origin_progress(origin_key,lease_until) VALUES(?,?)
    ON CONFLICT(origin_key) DO UPDATE SET lease_until=excluded.lease_until WHERE lease_until<=? RETURNING *`,
    key, lease, Date.now()).first();
  if (!slot) return { pending: true };
  try {
    // Reread after acquiring the shared slot so a delayed tick cannot restore
    // a stale phase after another writer settled the original.
    const participants = [];
    let roots = row.source==='interaction' ? [bridge] : candidates;
    if (row.source==='message' && coordinationDb && candidates.length>1) {
      const lead=await coordinationDb.prepare('SELECT agent FROM team_origins WHERE guild_id=? AND channel_id=? AND message_id=? AND owner_id=?')
        .bind(bridge.env.DISCORD_GUILD_ID,row.channel_id,row.message_id,row.user_id).first();
      if (lead) roots=candidates.filter(c=>c.env.COLLAB_SELF===lead.agent || c.env.DISCORD_APPLICATION_ID===slot.bot_id);
    }
    for (const candidate of roots) {
      const current = await origin(candidate, id, candidate !== bridge);
      if (current?.source === row.source && current.user_id === row.user_id && current.channel_id === row.channel_id &&
          current.message_id === row.message_id && eligible(current)) participants.push({ bridge: candidate, row: current });
    }
    const writer = slot.bot_id ? participants.find(p => p.bridge.env.DISCORD_APPLICATION_ID === slot.bot_id) :
      participants.find(p => p.row.progress_id) || participants[0];
    if (!writer) return { pending: true };
    if (!slot.bot_id) {
      const previous = writer.row;
      slot.bot_id = writer.bridge.env.DISCORD_APPLICATION_ID;
      slot.channel_id = previous.progress_channel_id || (previous.progress_id && previous.thread_id) || row.channel_id;
      slot.message_id = previous.progress_id;
      await registry.sql('UPDATE origin_progress SET bot_id=?,channel_id=?,message_id=? WHERE origin_key=? AND lease_until=?',
        slot.bot_id, slot.channel_id, slot.message_id, key, lease).run();
    }
    const originalUrl = row.source === 'message' && link(bridge.env.DISCORD_GUILD_ID, row.channel_id, row.message_id);
    const embeds = [];
    let own, settled = true;
    for (const p of participants.sort((a,b) => agentName(a.bridge).localeCompare(agentName(b.bridge)))) {
      const title = (participants.length===1?'':agentName(p.bridge)+' · ')+progressTitle(p.bridge.env,p.row.locale);
      const textLimit = Math.min(4096, Math.floor(6000 / participants.length) - title.length - 3);
      const state = await snapshot(p.bridge, p.row, candidates.filter(c=>c!==p.bridge), textLimit);
      if (p === writer) own = state.own;
      settled &&= state.settled;
      if (embeds.length<10) embeds.push({ title, ...(originalUrl ? { url: originalUrl } : {}), description: state.description });
      else if (embeds[9].description.length<4096) embeds[9].description = (embeds[9].description+'\n'+title+'\n'+state.description).slice(0,4096);
    }
    const messageId = await writeDisplay(registry, slot, writer, embeds, originalUrl, own);
    return messageId ? { progress_id: messageId, settled } : { pending: true };
  } finally {
    await registry.sql('UPDATE origin_progress SET lease_until=0 WHERE origin_key=? AND lease_until=?', key, lease).run();
  }
}

export function refreshOriginProgress(bridge, id) {
  return bridge.ctx?.renderOriginProgress ? bridge.ctx.renderOriginProgress(bridge, id) : renderOriginProgress(bridge, id);
}

export async function runOriginProgress(bridge, id = null) {
  const users = allowedUsers(bridge.env);
  if (!users.length) return;
  const { results } = await bridge.sql(`SELECT id,progress_due_at FROM requests WHERE progress_due_at<=?
    AND principal_id=? AND scope_channel_id=? AND user_id IN (${users.map(() => '?')}) ${id ? 'AND id=?' : ''}
    ORDER BY progress_due_at,id LIMIT 8`, Date.now(), await principal(bridge.env), scopeId(bridge.env), ...users, ...(id ? [id] : [])).all();
  for (const item of results) {
    const next = (Math.floor(Date.now() / minute) + 1) * minute;
    const taken = await bridge.sql('UPDATE requests SET progress_due_at=? WHERE id=? AND progress_due_at=?', next, item.id, item.progress_due_at).run();
    if (!taken.meta.changes) continue;
    try {
      const result = await refreshOriginProgress(bridge, item.id);
      if (result.settled) await bridge.sql('UPDATE requests SET progress_due_at=NULL WHERE id=? AND progress_due_at=?', item.id, next).run();
    } catch { console.warn('origin_progress_deferred', bridge.env.BRIDGE_AGENT || 'unknown'); }
  }
}
