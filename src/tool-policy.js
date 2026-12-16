import { principal } from './events.js';
import { checkChannel } from './messaging.js';
import { allowedUsers, scopeId } from './scope.js';
import { collaborationProfile } from './routing.js';
import { setTopicLead } from './social-routing.js';
import { toolGroups } from './tool-catalog.js';

const text = { type: 'string' };
const integer = { type: 'integer', minimum: 0 };
const kind = { type: 'string', enum: ['tools', 'mode', 'collaboration', 'topic'] };
const configSchema = { type: 'object', properties: {
  denied_tools: { type: 'array', items: text }, bot_hourly: integer,
  user_hourly: { type: 'object', additionalProperties: integer }
}, additionalProperties: false };
const common = { id: text, claim_token: text, channel_id: text, expected_version: integer };
export const policyDefinitions = [
  ['set_tool_policy', 'Replace this Bot’s optional policy. Omit channel_id for all channels. denied_tools takes public tool names or tool.action; bot_hourly and user_hourly (user ID or *) count tool calls per UTC hour. Supply {} to remove limits.', {...common, policy: configSchema}, ['channel_id','expected_version']],
  ['restore_tool_policy', 'Restore a tool policy, reception mode, collaboration switch or topic lead by historical version. Version 0 restores the original default.', {...common, kind, topic:text, version: integer}, ['channel_id','expected_version','kind','topic']],
  ['inspect_tool_policy', 'Show current settings, version history, and recent configured permission decisions for this Bot. Omit channel_id for the global tool policy.', {id:text, channel_id:text, kind, topic:text}, ['channel_id','kind','topic']]
];
export const policyNames = new Set(policyDefinitions.map(([name]) => name));
const free = new Set(['inbox','claim_request','read_request','renew_claim','complete_request', ...policyNames]);
const direct = ['send_message','read_attachment','create_upload'];
// The inbox/lease lifecycle and policy editor remain available to the owner for recovery.
function toolLabels() {
  const labels = new Map(direct.map(name => [name,name]));
  labels.set('acknowledge_request','administer.reaction');
  for (const [group, actions] of Object.entries(toolGroups)) {
    for (const [action, name] of Object.entries(actions)) {
      if (!free.has(name)) labels.set(name, group + '.' + action);
    }
  }
  return labels;
}
const allLabels = toolLabels();
const assert = (valid, message, status=400) => { if (!valid) throw Object.assign(new Error(message), {status}); };
const isRecord = value => value && typeof value === 'object' && !Array.isArray(value);
const snowflake = id => typeof id === 'string' && /^[1-9]\d{0,19}$/.test(id);

function normalize(policy, env) {
  assert(isRecord(policy) && Object.keys(policy).every(k=>Object.hasOwn(configSchema.properties,k)), 'Invalid policy');
  const known = new Set([...allLabels.values(), ...Object.keys(toolGroups)]);
  const denied = policy.denied_tools ?? [];
  assert(Array.isArray(denied) && denied.every(label => known.has(label)), 'Unknown or essential tool in denied_tools');
  const limit = n => Number.isSafeInteger(n) && n >= 0;
  assert(policy.bot_hourly === undefined || limit(policy.bot_hourly), 'bot_hourly must be a non-negative integer');
  const users = policy.user_hourly ?? {};
  assert(isRecord(users), 'user_hourly must be an object keyed by Discord user ID or *');
  const allowed = new Set(['*',...allowedUsers(env)]);
  for (const [key,value] of Object.entries(users)) assert(allowed.has(key) && limit(value), 'Invalid user ID or hourly limit');
  const sorted = Object.entries(users).filter(([,value])=>value>0).sort(([a],[b])=>a.localeCompare(b));
  const out = {};
  if (denied.length) out.denied_tools = [...new Set(denied)].sort();
  if (policy.bot_hourly) out.bot_hourly = policy.bot_hourly;
  if (sorted.length) out.user_hourly = Object.fromEntries(sorted);
  return out;
}

const versionFilter = 'principal_id=? AND channel_id=? AND kind=?';
const currentVersion = 'COALESCE((SELECT MAX(version) FROM bridge_setting_versions WHERE '+versionFilter+'),0)';
const liveEdit = `EXISTS(SELECT 1 FROM requests WHERE id=? AND principal_id=? AND user_id=? AND scope_channel_id=?
  AND source IN ('message','interaction') AND status='claimed' AND claim_token=? AND lease_until>? AND cancelled_at IS NULL AND revision=read_revision)`;

export async function policyTool(bridge, name, args, row) {
  const owner = await principal(bridge.env);
  assert(row?.id === args.id && row?.principal_id === owner && row.user_id === bridge.env.DISCORD_USER_ID &&
    row.scope_channel_id === scopeId(bridge.env) && ['message','interaction'].includes(row.source), 'An original owner request is required', 403);
  const channel = args.channel_id || '*', settingKind = args.kind ?? 'tools';
  assert(kind.enum.includes(settingKind), 'Unknown settings kind');
  if (['mode','topic'].includes(settingKind)) assert(snowflake(channel), 'Select the channel for this setting');
  if (settingKind === 'collaboration') assert(channel === '*', 'The collaboration switch applies to the whole Bot');
  if (settingKind === 'topic') assert(snowflake(args.topic), 'Provide the topic root or thread ID');
  else assert(args.topic === undefined, 'topic is only used for topic settings');
  if (channel !== '*') await checkChannel(bridge,channel,false);
  const key = [settingKind === 'collaboration' ? 'installation' : owner,channel,
    settingKind === 'topic' ? 'topic:' + args.topic : settingKind];
  const latest = await bridge.sql('SELECT version,value FROM bridge_setting_versions WHERE '+versionFilter+' ORDER BY version DESC LIMIT 1',...key).first();
  const revision = latest?.version ?? 0;
  const empty = settingKind === 'tools' ? {} : settingKind === 'collaboration' ? false : null;
  const current = latest ? JSON.parse(latest.value) : empty;
  const profile = settingKind === 'topic' ? collaborationProfile(bridge.env) : null;
  function display(value) {
    if (settingKind !== 'topic') return value;
    if (value === null) return 'auto';
    return Object.entries(profile?.agents || {}).find(([, botId]) => botId === value)?.[0] ?? value;
  }
  const scope = {channel_id:channel,kind:settingKind,...(settingKind === 'topic' ? {topic:args.topic} : {})};
  if (name === 'inspect_tool_policy') {
    const history = (await bridge.sql('SELECT version,value,created_at FROM bridge_setting_versions WHERE '+versionFilter+' ORDER BY version DESC LIMIT 30',...key).all()).results;
    const audit = settingKind === 'tools' ? (await bridge.sql(`SELECT created_at,request_id,user_id,tool,decision FROM bridge_policy_audit
      WHERE principal_id=? AND (EXISTS(SELECT 1 FROM json_each(scopes) WHERE value=?))
      ORDER BY created_at DESC,id DESC LIMIT 30`,owner,channel).all()).results : [];
    return {...scope,version:revision,value:display(current),
      history:history.map(entry=>({...entry,value:display(JSON.parse(entry.value))})),audit};
  }
  assert(row.status === 'claimed' && row.claim_token === args.claim_token && row.lease_until > Date.now() && !row.cancelled_at && row.revision === row.read_revision, 'Live owner claim required', 409);
  const expected = args.expected_version ?? revision;
  assert(expected === revision, 'Settings changed; re-read the current version',409);
  let value;
  if (name === 'set_tool_policy') {
    assert(settingKind === 'tools','Invalid settings kind');
    value = normalize(args.policy, bridge.env);
  } else {
    assert(name === 'restore_tool_policy' && Number.isSafeInteger(args.version) && args.version >= 0,'Invalid settings version');
    const source = args.version ? await bridge.sql('SELECT value FROM bridge_setting_versions WHERE '+versionFilter+' AND version=?',...key,args.version).first() : null;
    assert(!args.version || source,'Settings version not found',404);
    value = source ? JSON.parse(source.value) : empty;
  }
  const serialized = JSON.stringify(value);
  const identical = serialized === JSON.stringify(current);
  // An exact topic restore can repair a failed mirror; allow it to reach both agents.
  if (identical && settingKind !== 'topic') return {...scope,version:revision,value};
  // Check both the supplied version and the live request in the statement that performs the change.
  const guard = currentVersion+'=? AND '+liveEdit;
  const params = [...key,expected,row.id,owner,row.user_id,row.scope_channel_id,args.claim_token,Date.now()];
  let query;
  if (settingKind === 'tools') {
    query = bridge.sql(`INSERT INTO bridge_setting_versions(principal_id,channel_id,kind,version,value,created_at)
      SELECT ?,?,?,?,?,? WHERE ${guard}`,...key,revision+1,serialized,Date.now(),...params);
  } else if (settingKind === 'topic') {
    await setTopicLead(bridge,channel,args.topic,display(value),{sql:guard,params:()=>[...params.slice(0,-1),Date.now()]});
    return {...scope,version:identical ? revision : revision+1,value:display(value)};
  } else if (settingKind === 'collaboration') {
    query = bridge.sql('UPDATE collaboration_config SET enabled=? WHERE id=1 AND '+guard,+value,...params);
  } else if (value === null) {
    query = bridge.sql('DELETE FROM channel_settings WHERE principal_id=? AND channel_id=? AND '+guard,owner,channel,...params);
  } else {
    query = bridge.sql(`INSERT INTO channel_settings(principal_id,channel_id,mode) SELECT ?,?,? WHERE ${guard}
      ON CONFLICT(principal_id,channel_id) DO UPDATE SET mode=excluded.mode`,owner,channel,value,...params);
  }
  assert((await query.run()).meta.changes > 0, 'Claim or settings changed; read them again',409);
  return {...scope,version:revision+1,value};
}

async function channelsFor(bridge, args, row, candidates, name, loadChannel) {
  const channels = new Set([row?.channel_id,row?.thread_id,args.channel_id,args.delivery_channel_id,args.parent_id].filter(snowflake));
  if (name === 'talk_to_peer' && !channels.size) {
    const room = await bridge.sql("SELECT channel_id FROM agent_channels WHERE name='bridge' AND state='ready'").first();
    if (room) channels.add(room.channel_id);
  }
  const payload = row?.source === 'handoff' ? JSON.parse(row.payload).handoff : null;
  if (payload?.origin_channel) channels.add(payload.origin_channel);
  if (payload?.delivery?.channel_id) channels.add(payload.delivery.channel_id);
  if (name === 'edit_reply' && args.target_id) {
    const target = await bridge.get(args.target_id);
    channels.add(target.thread_id || target.channel_id);
  }
  if (args.schedule_id && !args.channel_id) {
    const entry = await bridge.sql('SELECT channel_id FROM scheduled_messages WHERE id=? AND principal_id=?',args.schedule_id,await principal(bridge.env)).first();
    if (entry) channels.add(entry.channel_id);
  }
  if (name === 'recover_send' && args.delivery_id) {
    const entry = await bridge.sql('SELECT channel_id FROM message_sends WHERE client_key=? AND principal_id=?',args.delivery_id,await principal(bridge.env)).first();
    if (entry) channels.add(entry.channel_id);
  }
  // Only a configured parent policy can require extra Discord metadata for a thread.
  if (candidates.some(c=>c.channel_id !== '*' && !channels.has(c.channel_id))) {
    for (const id of [...channels]) {
      const details = await loadChannel(id);
      if ([10,11,12].includes(details.type) && details.parent_id) channels.add(details.parent_id);
    }
  }
  return channels;
}

export async function enforceToolPolicy(bridge, name, args, row, loadChannel = id => checkChannel(bridge,id,false)) {
  const label = allLabels.get(name);
  if (!label) return;
  const owner = await principal(bridge.env);
  if (row?.has_tool_policy === 0 && row.principal_id === owner) return;
  const active = (await bridge.sql('SELECT channel_id,value FROM bridge_tool_policies WHERE principal_id=?',owner).all()).results;
  if (!active.length) return;
  const user = row?.user_id || bridge.env.DISCORD_USER_ID;
  const group = label.split('.')[0];
  const candidates = active.map(({channel_id,value}) => {
    const policy = JSON.parse(value);
    return {channel_id,denied:policy.denied_tools?.some(rule=>rule===label || rule===group) || false,
      bot:policy.bot_hourly || 0,user:policy.user_hourly?.[user] ?? policy.user_hourly?.['*'] ?? 0};
  }).filter(rule=>rule.denied || rule.bot || rule.user);
  if (!candidates.length) return;
  // A guild search discovers its content channels only after Discord replies.
  // Reuse this snapshot to filter those hits without repeating quota accounting.
  const deniedSearchChannels = name === 'search_messages' && !args.channel_id
    ? new Set(candidates.filter(rule => rule.denied && rule.channel_id !== '*').map(rule => rule.channel_id))
    : undefined;
  const channels = await channelsFor(bridge,args,row,candidates,name,loadChannel);
  const matched = candidates.filter(rule=>rule.channel_id === '*' || channels.has(rule.channel_id));
  if (!matched.length) return deniedSearchChannels;
  const now = Date.now(), since = now - now % 3600000;
  const approval = bridge.executingApproval;
  const recheck = approval?.requestId === row?.id && approval?.name === name && approval?.revision === row?.revision;
  // The decision and its quota slot are a single SQLite write. Overlapping channel and global
  // quotas see identical attempts; a denied request consumes no slot. No accounting on idle Cron.
  const record = await bridge.sql(`WITH limits AS (
     SELECT json_extract(value,'$.channel_id') AS scope,json_extract(value,'$.bot') AS bot,json_extract(value,'$.user') AS usr FROM json_each(?)
   ), counts AS (
     SELECT scope.value AS scope,count(*) AS n,sum(a.user_id=?) AS user_count
     FROM bridge_policy_audit a,json_each(a.scopes) scope
     WHERE a.principal_id=? AND a.created_at>=? AND a.decision='allowed' GROUP BY scope.value
   )
   INSERT INTO bridge_policy_audit(principal_id,request_id,user_id,tool,scopes,created_at,decision)
   SELECT ?,?,?,?,?,?,CASE WHEN ? THEN 'denied'
      WHEN ? THEN 'approval_recheck'
      WHEN EXISTS(SELECT 1 FROM limits l JOIN counts c ON c.scope=l.scope WHERE (l.bot>0 AND c.n>=l.bot) OR (l.usr>0 AND c.user_count>=l.usr)) THEN 'quota'
      ELSE 'allowed' END RETURNING decision`,
    JSON.stringify(matched),user,owner,since,owner,row?.id ?? null,user,label,JSON.stringify(matched.map(r=>r.channel_id)),now,+matched.some(r=>r.denied),+recheck).first();
  assert(record.decision !== 'denied', 'This tool is disabled for this Bot in the channel',403);
  assert(record.decision !== 'quota', 'Configured hourly tool limit reached for this Bot or user',429);
  return deniedSearchChannels;
}
