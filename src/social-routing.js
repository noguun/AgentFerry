import { isProgressTitle } from './language.js';
import { isSystemFooter } from './discord-footers.js';
import { principal } from './events.js';
import { sha } from './files.js';
import { checkChannel } from './messaging.js';
import { collaborationProfile, mentions } from './routing.js';
import { guildMode } from './scope.js';
import { channelReception } from './workflow.js';
import { currentPublicChannel } from './public-conversations.js';
import { speechPart } from './message-parts.js';
import { conversationCutoff } from './conversation-retention.js';

export const snowflake = value => typeof value === 'string' && /^[1-9][0-9]{0,19}$/.test(value);
// Compare reservation and POST timestamps when a Discord ID has not yet been recorded.
const receiptMatchWindow = 30 * 60000;
export const order = id => id.padStart(20, '0');
const thread = details => [10, 11, 12].includes(details?.type);

export async function conversationPolicy(bridge, channel, details, mode) {
  const profile = collaborationProfile(bridge.env);
  if (!profile || !snowflake(channel)) return null;
  let control = bridge.pollingMetadata ? bridge.conversationChannel : undefined;
  if (control === undefined) {
    control = (await bridge.sql("SELECT channel_id FROM agent_channels WHERE name='bridge' AND state='ready'").first())?.channel_id || null;
    if (bridge.pollingMetadata) bridge.conversationChannel = control;
  }
  const guild = bridge.env.DISCORD_GUILD_ID, configured = bridge.env.SOCIAL_CHANNELS?.[channel];
  const enabled = guildMode(bridge.env) && configured?.guild_id === guild && snowflake(guild);
  const discovered = control !== channel && (!configured || enabled) ? await currentPublicChannel(bridge, channel, details) : null;
  if (control !== channel && !enabled && !discovered) return null;
  details ??= discovered;
  // An entry authorizes only this Discord ID. Threads and their parents are separate destinations.
  if (enabled && !details) details = await checkChannel(bridge, channel);
  if (details && (details.id !== channel || (details.guild_id && details.guild_id !== guild))) return null;
  const config = enabled ? configured : {};
  return { channel, guild, bridgeChannel: channel === control, thread: thread(details), parent: details?.parent_id, owner: details?.owner_id,
    ...(mode===undefined ? await channelReception(bridge,channel,details?.parent_id,true) : {mode}),
    primary: Object.hasOwn(profile.agents,config.primary) || config.primary === 'quiet' ? config.primary : channel === control || discovered ? 'topic' : 'quiet',
    typing: config.typing === true, spontaneous: config.spontaneous === true || ((channel === control || !!discovered) && config.spontaneous !== false) };
}

export async function roomFor(bridge, policy) {
  const profile = collaborationProfile(bridge.env), owner = await principal(bridge.env);
  const key = await sha(JSON.stringify([owner, policy.channel, profile.selfBot]));
  const byKey = bridge.sql('SELECT * FROM conversation_state WHERE scope_key=?', key);
  const room = await byKey.first();
  if (room) return room;
  const created = await bridge.sql(`INSERT OR IGNORE INTO conversation_state(scope_key,channel_id,principal_id,cursor_id,baseline_order)
    SELECT ?,?,?,cursor,substr('00000000000000000000'||cursor,-20)
    FROM (SELECT COALESCE(NULLIF((SELECT message_id FROM cursors WHERE channel_id=?),''),'0') AS cursor)
    RETURNING *`, key, policy.channel, owner, policy.channel).first();
  return created || byKey.first();
}

export function replyId(message, policy) {
  const ref = message.message_reference;
  if (!ref || (ref.type !== undefined && ref.type !== 0) || (ref.channel_id && ref.channel_id !== policy.channel) ||
      (ref.guild_id && ref.guild_id !== policy.guild) || !snowflake(ref.message_id) || order(ref.message_id) >= order(message.id)) return null;
  return ref.message_id;
}

function allowedSource(bridge, message, policy) {
  const profile = collaborationProfile(bridge.env);
  if (!snowflake(message?.id) || !snowflake(message.author?.id) || message.webhook_id || message.author.system || message.interaction || message.interaction_metadata ||
      (message.type !== undefined && ![0,19].includes(message.type)) || (message.channel_id && message.channel_id !== policy.channel) ||
      (message.guild_id && message.guild_id !== policy.guild)) return false;
  if (message.embeds?.some(e => isSystemFooter(e.footer?.text) || isProgressTitle(e.title))) return false;
  return bridge.allowed(message) || (message.author?.bot === true && profile.bots.includes(message.author.id));
}

export function ordinarySpeech(bridge, message, policy) {
  return allowedSource(bridge,message,policy) && typeof message.content==='string' && (message.content.trim() || message.attachments?.some(a=>snowflake(a.id))) && message.content.length<=4000;
}

async function speechReceipt(bridge, policy, room, message, plain, part) {
  const postedAt = Date.parse(message.timestamp);
  const unlinked = plain && message.content && !message.attachments?.length && postedAt > Math.max(room.forgotten_before,conversationCutoff(bridge.env,policy.channel))
    ? {text:message.content,postedAt} : undefined;
  const receipt = message.author.id === bridge.env.DISCORD_APPLICATION_ID
    ? await recordedSpeech(bridge,policy.channel,message.id,false,unlinked,part)
    : await bridge.ctx?.confirmedPeerSpeech?.(policy.channel,message.id,message.author.id,unlinked,part);
  if (receipt?.pending) {
    const link = receipt.unique && await linkedParent(bridge,policy,room,message,receipt);
    throw Object.assign(new Error('Waiting for the Discord speech receipt'), {pendingSpeechReceipt:true,...(link ? {groupId:link.group_id} : {})});
  }
  return receipt;
}

function knownParent(bridge, room, id) {
  return bridge.sql(`SELECT s.group_id,m.author_id,m.is_bot,m.primary_bot FROM conversation_messages m
    JOIN conversation_state s ON s.scope_key=m.scope_key WHERE m.message_id=? AND (s.scope_key=? OR s.room_key=?)`,id,room.scope_key,room.scope_key).first();
}

async function linkedParent(bridge, policy, room, message, receipt) {
  if (!snowflake(receipt?.reply_to) || order(receipt.reply_to)>=order(message.id)) return null;
  const bots = collaborationProfile(bridge.env).bots;
  const canReadAuthor = (id,isBot) => isBot ? bots.includes(id) : bridge.allowed({author:{id}});
  if (!canReadAuthor(receipt.author_id,receipt.is_bot)) return null;
  const group = receipt.group_id;
  if (group && group!==policy.channel && group!==receipt.reply_to) {
    const root = receipt.root_author ? {author_id:receipt.root_author,is_bot:receipt.root_is_bot} : await knownParent(bridge,room,group);
    if (!root || !canReadAuthor(root.author_id,root.is_bot)) return {...receipt,group_id:receipt.reply_to};
  }
  return receipt;
}

async function parentOf(bridge, room, message, policy) {
  let id = replyId(message, policy), parent = message.referenced_message;
  if (!id) return null;
  const profile = collaborationProfile(bridge.env), result = {group_id:id};
  // A delayed reply or a direct peer notification can arrive before its parent was polled.
  // Resolve only decreasing same-channel IDs, with a fixed read budget and no history copying.
  for (let depth=0; id && depth<20; depth++) {
    const known = await knownParent(bridge,room,id);
    if (known) {
      if (!depth) return known;
      return {...result,group_id:known.group_id,primary_bot:result.primary_bot || (known.is_bot ? known.author_id : known.primary_bot)};
    }
    result.group_id = id;
    if (parent === null) break; // Discord already reported this parent deleted.
    if (!parent) {
      try { parent = await bridge.discord(`/channels/${policy.channel}/messages/${id}`); }
      catch (error) { if (error.discordStatus !== 404) throw error; break; }
    }
    if (parent?.id !== id || !allowedSource(bridge, parent, policy)) break;
    if (!depth) Object.assign(result,{author_id:parent.author.id,is_bot:parent.author.bot === true});
    result.primary_bot ||= (parent.author.bot ? parent.author.id : mentions(parent,profile).sort()[0]) || null;
    id = replyId(parent,policy);
    if (!id && parent.author.bot) {
      const receipt = await speechReceipt(bridge,policy,room,parent,true,speechPart(parent));
      const link = await linkedParent(bridge,policy,room,parent,receipt);
      if (link) result.group_id=link.group_id;
      else if (receipt?.standalone) {
        // Spontaneous posts in #bridge share its room. Other channels use the
        // confirmed logical message ID, including replies to a physical part.
        if (policy.bridgeChannel) result.group_id='';
        else if (receipt.logical_id) result.group_id=receipt.logical_id;
        else if (!receipt.interrupted && Date.parse(parent.timestamp)>Math.max(room.forgotten_before,conversationCutoff(bridge.env,policy.channel)))
          throw Object.assign(new Error('Waiting for the final Discord speech receipt'),{pendingSpeechReceipt:true});
      }
    }
    parent = parent.referenced_message;
  }
  return result;
}

async function continuationTopic(bridge, room, message) {
  const stamp = Date.parse(message.timestamp);
  if (!Number.isFinite(stamp)) return null;
  const {results} = await bridge.sql(`SELECT s.scope_key hint_scope, s.group_id, m.primary_bot, MAX(m.sort_id) newest
    FROM conversation_state s JOIN conversation_messages m ON m.scope_key=s.scope_key AND m.sort_id=s.human_order
    WHERE s.room_key=? AND s.paused_reason IS NULL AND m.processed=1 AND m.is_bot=0 AND m.author_id=?
      AND m.sort_id<? AND m.created_at BETWEEN ? AND ?
    GROUP BY s.scope_key LIMIT 2`,
    room.scope_key,message.author.id,order(message.id),stamp-5*60000,stamp).all();
  return results.length === 1 ? results[0] : null;
}

export async function routeSpeech(bridge, policy, room, message, stop, receipt) {
  const profile = collaborationProfile(bridge.env), bots = profile.bots;
  const isBot = message.author.bot === true;
  const ref = replyId(message,policy);
  if (isBot && !receipt && (!policy.bridgeChannel || !ref)) {
    // Outside #bridge a task result can look like chat. Inside it, a plain
    // Discord post may be a confirmed reply whose parent is only in Bridge.
    receipt = await speechReceipt(bridge,policy,room,message,!ref);
  }
  if (isBot && !policy.bridgeChannel && !receipt) return null;
  const explicit = mentions(message, profile);
  let parent = (!ref && isBot && await linkedParent(bridge,policy,room,message,receipt)) || await parentOf(bridge, room, message, policy);
  const question = /[?？]\s*$/u.test(message.content);
  let hint;
  if (!policy.thread && !message.message_reference && !isBot && !stop && !explicit.length) {
    const recent = await continuationTopic(bridge,room,message);
    if (/^(?:さっきの話|先ほどの話|back to the previous topic)(?:[、,。:：\s]|$)/u.test(message.content.trimStart())) parent = recent;
    else hint = recent?.hint_scope;
  }
  let group = policy.thread ? policy.channel : parent?.group_id ?? ((isBot && policy.bridgeChannel) || stop ? '' : message.id);
  if (policy.thread && parent?.group_id === '') group = ''; // An existing pre-upgrade turn.
  let state = room;
  if (group) {
    const key = await sha(JSON.stringify([room.scope_key, group]));
    const byKey = bridge.sql('SELECT * FROM conversation_state WHERE scope_key=?', key);
    state = await byKey.first();
    if (!state) {
      const created = await bridge.sql(`INSERT OR IGNORE INTO conversation_state(scope_key,channel_id,principal_id,cursor_id,baseline_order,room_key,group_id,hint_scope,hint_author)
        VALUES(?,?,?,?,?,?,?,?,?) RETURNING *`, key, room.channel_id, room.principal_id, room.cursor_id, room.baseline_order, room.scope_key, group,hint||null,hint?message.author.id:null).first();
      state = created || await byKey.first();
    }
  }
  let candidates = explicit, reason = 'mention';
  const directReply = parent?.is_bot && bots.includes(parent.author_id) && parent.author_id !== message.author.id;
  if (!explicit.length) {
    candidates = directReply ? [parent.author_id] : bots;
    reason = directReply ? 'reply' : isBot ? 'peer' : 'ambient';
  }
  const lead = state.primary_override || (Object.hasOwn(profile.agents,policy.primary) ? profile.agents[policy.primary] : null) ||
    (bots.includes(parent?.primary_bot) ? parent.primary_bot : bots.includes(policy.owner) ? policy.owner : null);
  // Each credential can observe an authorized human message; eligibility is a separate decision.
  return { state, ref, primary: candidates.length===1 ? candidates[0] : lead, lead, reason, addressed: explicit.length > 0 || reason === 'reply' || question,
    eligible: message.author.id !== profile.selfBot && candidates.includes(profile.selfBot) &&
      (policy.mode === 'all' || (policy.mode === 'mentions' && explicit.includes(profile.selfBot))) };
}

// A lead is scoped to one Discord thread/root. Each Bot already selects this
// row during routing so an unset override costs no extra read at intake.
export async function writeTopicLead(bridge, channel, topic, agent, change = Date.now()+":"+crypto.randomUUID(), guard, mirror=false) {
  const profile = collaborationProfile(bridge.env);
  if (!profile || !(agent==='auto' || Object.hasOwn(profile.agents,agent))) throw new Error('Unknown topic lead');
  const details = await checkChannel(bridge,channel,false);
  const policy = await conversationPolicy(bridge,channel,details);
  if (!policy && mirror) return null;
  if (!policy) throw new Error('This channel is not enabled for conversation');
  const candidates = bridge.ctx?.controlAgentIds?.(channel,details.parent_id);
  if (agent !== 'auto' && candidates && !candidates.includes(agent)) throw new Error('Topic lead is outside this channel');
  if (thread(details)) {
    if(topic && topic !== channel) throw new Error('Use this thread as the topic');
    topic = channel;
  } else {
    if(!snowflake(topic)) throw new Error('A topic root message ID is required');
    const root = await bridge.discord('/channels/'+channel+'/messages/'+topic);
    if(root?.id !== topic || root.channel_id !== channel) throw new Error('Topic is unavailable in this channel');
  }
  const room = await roomFor(bridge,policy);
  const key = await sha(JSON.stringify([room.scope_key,topic]));
  const lead = agent === 'auto' ? null : profile.agents[agent];
  const saved = await bridge.sql(`INSERT INTO conversation_state(scope_key,channel_id,principal_id,cursor_id,baseline_order,room_key,group_id,primary_override,primary_override_order)
    SELECT ?,?,?,?,?,?,?,?,? WHERE ${guard?.sql || '1'} ON CONFLICT(scope_key) DO UPDATE SET primary_override=excluded.primary_override,primary_override_order=excluded.primary_override_order
    WHERE excluded.primary_override_order>COALESCE(conversation_state.primary_override_order,'')`,
    key,channel,room.principal_id,room.cursor_id,room.baseline_order,room.scope_key,topic,lead,change,...(guard?.params() || [])).run();
  if (guard && !saved.meta.changes) throw Object.assign(new Error('Claim or topic lead changed; read settings again'),{status:409});
  return {channel_id:channel,topic,agent,...(details.parent_id ? {parent_id:details.parent_id} : {})};
}

export async function setTopicLead(bridge, channel, topic, agent, guard, change=Date.now()+":"+crypto.randomUUID()) {
  const result = await writeTopicLead(bridge,channel,topic,agent,change,guard);
  if (bridge.ctx?.setPeerTopicLead) {
    try { await bridge.ctx.setPeerTopicLead(channel,result.topic,agent,change,result.parent_id); }
    catch { throw new Error('Local topic lead saved; peer update failed. Repeat the same command to synchronize.'); }
  }
  return result;
}

async function partReceiptKey(physical,owner,index,count) {
  if (index===1 || index===count) return physical.id;
  // Later parts of a split send share the same base and content digest. Its
  // final delivery key was reserved before any of the parts were posted.
  const suffix=/:part:[a-f0-9]{32}:(\d+)$/.exec(physical.client_key);
  if (!suffix || suffix[1]!==String(index-1)) return null;
  const finalId=physical.client_key.slice(0,-suffix[1].length)+(count-1);
  return sha(owner+':'+finalId);
}

export async function recordedSpeech(sender, channel, id, includeText=true, unlinked, part) {
  // Conversation request IDs use message:<snowflake>. Its input row already
  // exists when the send is confirmed, including before the outbound intake.
  const parent = 's.group_id,c.request_id IS NULL AS standalone,c.message_id AS logical_id,c.interrupted,m.message_id AS reply_to,m.author_id,m.is_bot,m.primary_bot,root.author_id AS root_author,root.is_bot AS root_is_bot';
  const source = `FROM conversation_sends c JOIN conversation_state s ON s.scope_key=c.scope_key
    LEFT JOIN conversation_messages m ON m.scope_key=c.scope_key AND m.message_id=substr(c.request_id,9)
    LEFT JOIN conversation_messages root ON root.scope_key=c.scope_key AND root.message_id=s.group_id AND root.message_id!=m.message_id`;
  const owner = await principal(sender.env);
  const logical=()=>sender.sql(`SELECT ${includeText ? 'c.text,' : ''}${parent} ${source}
    WHERE c.message_id=? AND s.channel_id=? AND s.principal_id=?${includeText ? " AND c.text!='' AND c.created_at>?" : ''}`,
    id,channel,owner,...(includeText ? [conversationCutoff(sender.env,channel)] : [])).first();
  if (!includeText && part) {
    const index=Number(part[1]),count=Number(part[2]);
    if (Number.isSafeInteger(count) && count>1 && Number.isSafeInteger(index) && index>0 && index<=count) {
      if (index===count) {
        const confirmed=await logical();
        if (confirmed) return confirmed;
      }
      const partScope='(logical_revision IS NOT NULL OR request_id IS NULL) AND verification_hash IS NOT NULL AND principal_id=? AND channel_id=?';
      const sent=`SELECT id,client_key,0 AS pending FROM message_sends WHERE ${partScope} AND state='sent' AND message_id=?`;
      const parameters=[owner,channel,id];
      let candidates=sent;
      if (unlinked) {
        // Read both states in one snapshot: Discord may have returned the ID
        // between the peer observing the part and the sender finishing the POST.
        const digest=await sha(JSON.stringify([unlinked.text,[]]));
        candidates+=` UNION ALL SELECT id,client_key,1 AS pending FROM message_sends WHERE ${partScope}
          AND state='sending' AND message_id IS NULL AND verification_hash=? AND created_at BETWEEN ? AND ?`;
        parameters.push(owner,channel,digest,unlinked.postedAt-receiptMatchWindow,unlinked.postedAt+1000);
      }
      const {results:attempts}=await sender.sql(candidates,...parameters).all();
      if (!attempts.length) return null;
      const physical=attempts.find(attempt=>!attempt.pending);
      const keyColumn=index===1 ? 'c.delivery_key' : 'c.last_delivery_key';
      const lookup=`SELECT ${parent} ${source} WHERE c.last_delivery_key IS NOT NULL AND s.channel_id=? AND s.principal_id=?`;
      if (physical) {
        const key=await partReceiptKey(physical,owner,index,count);
        if (!key) return null;
        const receipt=await sender.sql(lookup+` AND ${keyColumn}=?`,channel,owner,key).first();
        // Its physical Discord ID already identifies the logical final post while finishSpeech runs.
        if (receipt && index===count) receipt.logical_id=id;
        return receipt;
      }
      // A matching in-flight part can postpone the read, never establish a link.
      const keys=await Promise.all(attempts.map(attempt=>partReceiptKey(attempt,owner,index,count)));
      const {results}=await sender.sql(lookup+` AND c.interrupted=0
        AND ${keyColumn} IN (SELECT value FROM json_each(?)) LIMIT 2`,channel,owner,JSON.stringify(keys)).all();
      return results.length ? {...results[0],pending:true,unique:results.length===1} : null;
    }
  }
  const confirmed = await logical();
  if (confirmed || !unlinked) return confirmed;

  // A poll of #bridge can see a short plain post while its sender is still in
  // the POST call. Only a recorded Discord ID establishes the link. A matching
  // unresolved send postpones this post while its source text is retained.
  const {results} = await sender.sql(`SELECT ${parent}, c.request_id,c.input_hash,d.state!='sent' AS pending ${source}
    JOIN message_sends d ON d.id=c.delivery_key
    WHERE s.channel_id=? AND s.principal_id=? AND c.message_id IS NULL AND c.request_id IS NOT NULL
      AND c.last_delivery_key IS NULL AND c.interrupted=0 AND c.text!='' AND c.created_at>?
      AND ((d.state='sent' AND d.message_id=?) OR (d.state='sending' AND d.created_at<=? AND c.text=?))
    ORDER BY pending`, channel,owner,unlinked.postedAt-receiptMatchWindow,id,unlinked.postedAt+1000,unlinked.text).all();
  if (!results.length || !results[0].pending) return results[0] || null;
  let candidate;
  for (const row of results) {
    // A native reply cannot be the observed plain post. The persisted fingerprint
    // distinguishes styles for in-flight sends created by earlier releases too.
    if(row.input_hash!==await sha(JSON.stringify([row.request_id,unlinked.text,'plain']))) continue;
    if(candidate) return {pending:true};
    candidate=row;
  }
  return candidate ? {...candidate,unique:true} : null;
}
