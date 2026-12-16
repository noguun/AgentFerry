import { guildMode } from './scope.js';
import { checkChannel } from './messaging.js';
import { enforceToolPolicy } from './tool-policy.js';
import { retainedTurn } from './conversation-retention.js';

const str = { type: 'string' };
const common = { id: str, claim_token: str };
const count = { type: 'integer', minimum: 1, maximum: 10 };
const project = { type: 'string', maxLength: 80 };
const board = { ...common, project, channel_id: str };
const boardOptions = ['project', 'channel_id'];
const item = { ...board, key: { type: 'string', maxLength: 100 } };
const revision = { type: 'integer', minimum: 0 };
export const knowledgeDefinitions = [
  ['search_messages', 'Search Discord on demand within current user and reply audience visibility. Filters include channel, author and ISO dates. Returns short excerpts and original links.', { ...common, query: str, channel_id: str, author_id: str, after: str, before: str, limit: count, offset: {type:'integer', minimum:0, maximum:9975} }, ['query','channel_id','author_id','after','before','limit','offset']],
  ['note_search', 'List or keyword-search current shared notes for a channel and project. channel_id defaults to the request destination.', { ...board, query: str, limit: count, cursor: str }, [...boardOptions,'query','limit','cursor']],
  ['note_read', 'Read the current shared note and its revision.', item, boardOptions],
  ['note_history', 'Read recent revision metadata, including deletes, for a shared note.', { ...item, cursor: str }, [...boardOptions,'cursor']],
  ['note_write', 'Save a decision, checkpoint, summary or common document. Set revision to its last known revision, or 0 on first creation.', { ...item, text: {type:'string', maxLength:8000}, revision }, boardOptions],
  ['note_delete', 'Delete the note text, retaining its source and revision metadata.', { ...item, revision }, boardOptions]
];
export const knowledgeNames = new Set(knowledgeDefinitions.map(([name]) => name));
const snowflake = value => typeof value === 'string' && /^[1-9]\d{0,19}$/.test(value);
const read = (1n << 10n) | (1n << 16n), manageThreads = 1n << 34n, connect = 1n << 20n;
const bits = value => typeof value === 'string' && /^\d+$/.test(value) ? BigInt(value) : 0n;
const thread = channel => [10, 11, 12].includes(channel.type);
function requireValue(condition, message, status = 400) {
  if (!condition) throw Object.assign(new Error(message), { status });
}
function textField(value, max, name) {
  requireValue(typeof value === 'string' && value.trim() && value.length <= max, 'Invalid ' + name);
  return value.trim();
}
function limit(value) {
  requireValue(Number.isInteger(value) && value >= 1 && value <= 10, 'limit must be 1–10');
  return value;
}
function memo(load) {
  const cached = new Map();
  return key => {
    if (!cached.has(key)) cached.set(key, load(key));
    return cached.get(key);
  };
}
function allowedRead(perms, channel) {
  const needed = [2,13].includes(channel.type) ? read | connect : read;
  return (perms & needed) === needed;
}
async function liveAccess(bridge, row, channel, deniedChannels) {
  const guild = bridge.env.DISCORD_GUILD_ID;
  requireValue(snowflake(guild) && snowflake(row.user_id), 'Discord user and guild required', 403);
  let destination = row.thread_id || row.channel_id;
  let mayReadPrivate = true;
  let messageId = row.message_id;
  let messageChannel = row.channel_id;
  if (row.source === 'handoff') {
    const origin = await bridge.ctx?.readHandoffOrigin?.(row.id, { stateOnly: true });
    requireValue(origin && !origin.handoff_stopped && origin.user_id === row.user_id &&
      JSON.parse(row.payload).origin_read_revision === origin.revision, 'Read the current handoff origin first', 409);
    destination = origin.channel_id;
    messageId = origin.message_id;
    messageChannel = origin.channel_id;
    // Accepted handoffs can choose their eventual publication channel.
    mayReadPrivate = false;
  } else if (row.source === 'conversation') {
    const payload = JSON.parse(row.payload);
    requireValue(retainedTurn(bridge.env,row,payload), 'Conversation content has expired', 409);
    mayReadPrivate = payload.message?.author?.id === row.user_id && !payload.message.author.bot;
  }
  const home = await channel(destination);
  // Discord computes public/private thread role overwrites on the parent.
  // Private membership still belongs to the individual thread.
  const permissionsFor = user => memo(async id => bits((await bridge.discord(`/channels/${id}/permissions/member/${user}`))?.permissions));
  function readsFor(user) {
    const memberBits = permissionsFor(user);
    return memo(async id => {
      const ch = await channel(id);
      const permissionChannel = thread(ch) ? ch.parent_id : id;
      if (!snowflake(permissionChannel)) return false;
      const perms = await memberBits(permissionChannel);
      if (!allowedRead(perms, ch)) return false;
      if (ch.type !== 12 || (perms & manageThreads)) return true;
      const member = await bridge.discord(`/channels/${id}/thread-members/${user}`);
      return member?.user_id === user && member.id === id;
    });
  }
  const userReads = readsFor(row.user_id);
  const botReads = readsFor(bridge.env.DISCORD_APPLICATION_ID);
  const publicHistory = memo(async id => {
    const root = await channel(id);
    // Role/member-specific denies and age/voice gates may narrow the audience.
    if (![0,5,15,16].includes(root.type) || root.nsfw || !Array.isArray(root.permission_overwrites)) return false;
    if (root.permission_overwrites.some(over => !snowflake(over?.id) || !/^\d+$/.test(over.deny) ||
      (over.id !== guild && (bits(over.deny) & read)))) return false;
    const role = await bridge.discord(`/channels/${id}/permissions/role/${guild}`);
    return allowedRead(bits(role?.permissions), root);
  });
  const everyoneReads = memo(async id => {
    const ch = await channel(id);
    if (ch.type === 12 || ch.nsfw) return false;
    const root = thread(ch) ? ch.parent_id : ch.id;
    return snowflake(root) && await publicHistory(root);
  });
  const readable = memo(async id => {
    try {
      if (deniedChannels?.size) {
        if (deniedChannels.has(id)) return false;
        const ch = await channel(id);
        if (thread(ch) && deniedChannels.has(ch.parent_id)) return false;
      }
      if (!await userReads(id)) return false;
      // A thread's audience can read its parent. Otherwise only publish a
      // cross-channel excerpt if all guild members can read its history.
      if (mayReadPrivate && (id === destination || (thread(home) && home.parent_id === id))) return true;
      return await everyoneReads(id);
    } catch (error) {
      if ([403,404].includes(error.discordStatus) || error.status === 403) return false;
      throw error;
    }
  });
  requireValue(await userReads(destination), 'Requester cannot read this channel', 403);
  return { guild, destination, readable, mayReadPrivate, everyoneReads, botReads, messageId, messageChannel };
}
function boundary(date, name) {
  const ms = Date.parse(date);
  requireValue(typeof date === 'string' && /^\d{4}-\d\d-\d\d(?:$|T.*(?:Z|[+-]\d\d:\d\d)$)/.test(date) &&
    Number.isFinite(ms) && ms >= 1420070400000, 'Invalid ' + name + ' date');
  return (BigInt(ms - 1420070400000) << 22n).toString();
}
async function searchMessages(bridge, access, args) {
  const query = new URLSearchParams({ limit: String(limit(args.limit ?? 8)) });
  if (args.query !== undefined) query.set('content', textField(args.query, 1024, 'query'));
  if (args.author_id !== undefined) {
    requireValue(snowflake(args.author_id), 'Invalid author ID');
    query.set('author_id', args.author_id);
  }
  if (args.after !== undefined) query.set('min_id', boundary(args.after, 'after'));
  if (args.before !== undefined) query.set('max_id', boundary(args.before, 'before'));
  requireValue(args.query || args.author_id || args.after || args.before, 'Provide a keyword, author or date filter');
  requireValue(!args.after || !args.before || Date.parse(args.after) < Date.parse(args.before), 'Invalid date range');
  if (args.offset !== undefined) {
    requireValue(Number.isInteger(args.offset) && args.offset >= 0 && args.offset <= 9975, 'Invalid offset');
    query.set('offset', String(args.offset));
  }
  const channelId = args.channel_id ?? (guildMode(bridge.env) ? null : access.destination);
  if (channelId !== null) {
    requireValue(snowflake(channelId) && await access.readable(channelId), 'Search channel unavailable', 403);
    query.set('channel_id', channelId);
  }
  let response;
  try { response = await bridge.discord(`/guilds/${access.guild}/messages/search?${query}`); }
  catch (error) {
    if (error.discordStatus === 403) return { status: 'unavailable', detail: 'Check read history permission and MESSAGE_CONTENT intent.' };
    throw error;
  }
  if (response?.code === 110000) return { status: 'indexing', retry_after: Number(response.retry_after) || 1 };
  requireValue(Array.isArray(response?.messages), 'Invalid Discord search response', 502);
  const messages = response.messages.flat().slice(0, Number(query.get('limit')));
  const results = await Promise.all(messages.map(async msg => {
    if (!snowflake(msg?.id) || !snowflake(msg.channel_id) || (channelId && msg.channel_id !== channelId) || !await access.readable(msg.channel_id)) return null;
    return { id:msg.id, channel_id:msg.channel_id, author_id:msg.author?.id, timestamp:msg.timestamp,
      excerpt:String(msg.content || '').slice(0,400), url:`https://discord.com/channels/${access.guild}/${msg.channel_id}/${msg.id}` };
  }));
  // Discord can underfill a page while older matches still exist. Advance by the
  // requested offset window, never by the number of visible local results.
  const pageSize = Number(query.get('limit')), next = (args.offset ?? 0) + pageSize;
  const more = Number.isSafeInteger(response.total_results) ? next < response.total_results : messages.length > 0;
  return { status:'ok', messages:results.filter(Boolean), ...(more && next <= 9975 ? {next_offset:next} : {}) };
}
function validClaim(row, token) {
  return row && row.status === 'claimed' && typeof token === 'string' && token === row.claim_token &&
    row.lease_until > Date.now() && !row.cancelled_at && row.revision === row.read_revision;
}
const where = 'guild_id=? AND channel_id=? AND project=?';
const noteWhere = where + ' AND note_key=?';
const fields = 'note_key AS key,channel_id,origin_channel_id,revision,agent,request_id,message_channel_id,message_id,updated_at';
async function notes(bridge, name, args, row, access) {
  const db = bridge.ctx?.knowledgeDb;
  requireValue(db, 'Shared board unavailable', 503);
  const channelId = args.channel_id ?? access.destination;
  requireValue(snowflake(channelId), 'Invalid board channel');
  const sameBoard = channelId === access.destination;
  requireValue(await access.readable(channelId) && await access.botReads(channelId) &&
    (sameBoard || await access.botReads(access.destination)), 'Board unavailable for this reply audience', 403);
  if (!sameBoard && (name === 'note_write' || name === 'note_delete')) {
    requireValue(await access.everyoneReads(access.destination) && await access.everyoneReads(channelId),
      'Both channels must have public history to edit a different board', 403);
  }
  const scope = [access.guild, channelId, textField(args.project ?? 'default', 80, 'project')];
  if (name === 'note_search') {
    const clauses = [], parameters = [...scope];
    if (args.query !== undefined) {
      const query = textField(args.query, 256, 'query');
      clauses.push('AND (instr(lower(note_key),lower(?)) OR instr(lower(text),lower(?)))');
      parameters.push(query,query);
    }
    if (args.cursor !== undefined) {
      let last;
      try { last = JSON.parse(textField(args.cursor, 1024, 'cursor')); } catch { /* rejected below */ }
      requireValue(Array.isArray(last) && last.length === 2 && Number.isSafeInteger(last[0]) && last[0] >= 0 &&
        typeof last[1] === 'string' && last[1].length > 0 && last[1].length <= 100, 'Invalid notes cursor');
      clauses.push('AND updated_at<=? AND (updated_at<? OR note_key>?)');
      parameters.push(last[0],last[0],last[1]);
    }
    const size = limit(args.limit ?? 8);
    const { results } = await db.prepare(`SELECT ${fields},substr(text,1,240) AS excerpt FROM shared_notes
      WHERE ${where} AND text IS NOT NULL ${clauses.join(' ')}
      ORDER BY updated_at DESC,note_key LIMIT ?`).bind(...parameters,size+1).all();
    const notes = results.slice(0,size), last = notes.at(-1);
    return { notes, ...(results.length > size ? {next_cursor:JSON.stringify([last.updated_at,last.key])} : {}) };
  }
  scope.push(textField(args.key, 100, 'key'));
  if (name === 'note_history') {
    const earlier = args.cursor !== undefined;
    if (earlier) {
      requireValue(typeof args.cursor === 'string' && /^[1-9]\d{0,15}$/.test(args.cursor) &&
        Number.isSafeInteger(Number(args.cursor)), 'Invalid history cursor');
      scope.push(Number(args.cursor));
    }
    const { results } = await db.prepare(`SELECT ${fields},deleted FROM shared_note_history WHERE ${noteWhere}
      ${earlier ? 'AND revision<?' : ''} ORDER BY revision DESC LIMIT 51`).bind(...scope).all();
    const history = results.slice(0,50);
    return { history, ...(results.length > 50 ? {next_cursor:String(history.at(-1).revision)} : {}) };
  }
  if (name === 'note_read') {
    const note = await db.prepare(`SELECT ${fields},text FROM shared_notes WHERE ${noteWhere}`).bind(...scope).first();
    return { note: note?.text != null ? note : null, revision:note?.revision ?? 0 };
  }
  requireValue(['note_write','note_delete'].includes(name), 'Unknown board action');
  requireValue(row.source !== 'conversation' || access.mayReadPrivate, 'Only a human-originated conversation can change shared notes', 403);
  const remove = name === 'note_delete';
  requireValue(Number.isSafeInteger(args.revision) && args.revision >= (remove ? 1 : 0) && args.revision < Number.MAX_SAFE_INTEGER, 'Provide the current revision');
  if (!remove) requireValue(typeof args.text === 'string' && args.text.trim() && args.text.length <= 8000, 'Note must be 1–8000 characters');
  const value = remove ? null : args.text;
  const rev = args.revision + 1, agent = bridge.env.BRIDGE_AGENT, stamp = Date.now();
  requireValue(agent, 'Agent configuration unavailable', 503);
  // Permission lookups may have taken time. Recheck the local claim directly before writing.
  requireValue(validClaim(await bridge.get(row.id), args.claim_token), 'Current claim required', 409);
  const change = args.revision === 0
    ? db.prepare('INSERT OR IGNORE INTO shared_notes (guild_id,channel_id,project,note_key,revision,text,agent,request_id,origin_channel_id,message_channel_id,message_id,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)')
      .bind(...scope,rev,value,agent,row.id,access.destination,access.messageChannel,access.messageId ?? null,stamp)
    : db.prepare(`UPDATE shared_notes SET revision=?,text=?,agent=?,request_id=?,origin_channel_id=?,message_channel_id=?,message_id=?,updated_at=?
        WHERE ${noteWhere} AND revision=? ${remove ? 'AND text IS NOT NULL' : ''}`)
      .bind(rev,value,agent,row.id,access.destination,access.messageChannel,access.messageId ?? null,stamp,...scope,args.revision);
  const [changed] = await db.batch([change, db.prepare(`INSERT INTO shared_note_history(guild_id,channel_id,project,note_key,revision,agent,request_id,origin_channel_id,message_channel_id,message_id,updated_at,deleted)
    SELECT guild_id,channel_id,project,note_key,revision,agent,request_id,origin_channel_id,message_channel_id,message_id,updated_at,text IS NULL FROM shared_notes
    WHERE ${noteWhere} AND changes()=1`).bind(...scope)]);
  if (!changed.meta.changes) {
    const existing = await db.prepare(`SELECT revision,text,agent,request_id FROM shared_notes WHERE ${noteWhere}`).bind(...scope).first();
    requireValue(existing && existing.revision === rev && existing.text === value && existing.agent === agent && existing.request_id === row.id,
      'Note changed; read its current revision before writing', 409);
  }
  return { key:args.key, revision:rev, deleted:remove };
}

export async function knowledgeTool(bridge, name, args, row) {
  try {
    row ??= await bridge.get(args.id);
    requireValue(validClaim(row, args.claim_token), 'Current claim and acknowledged revision required', 409);
    const channel = memo(id => checkChannel(bridge, id, false));
    const deniedChannels = await enforceToolPolicy(bridge, name, args, row, channel);
    const access = await liveAccess(bridge, row, channel, deniedChannels);
    return await (name === 'search_messages' ? searchMessages(bridge, access, args) : notes(bridge, name, args, row, access));
  } catch (error) {
    if (error.discordStatus !== 429) throw error;
    return { status:'rate_limited', ...(Number.isFinite(error.retryAfterMs) ? {retry_after:Math.ceil(error.retryAfterMs / 1000)} : {}) };
  }
}
