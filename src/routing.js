// Both Workers use the same rules. No raw Bot message becomes an ordinary task.
import { principal } from './events.js';
export function collaborationProfile(env) {
  const self = env.COLLAB_SELF;
  const agents = env.BRIDGE_AGENTS || {};
  const bots = Object.values(agents), others = Object.keys(agents).filter(id=>id!==self);
  if (!self || agents[self]!==env.DISCORD_APPLICATION_ID || !bots.every(id=>/^[1-9][0-9]{0,19}$/.test(id || '')) ||
      new Set(bots).size!==bots.length || !bots.length) return null;
  const preferred = env.DEFAULT_RECIPIENT;
  const peer = others.includes(preferred) ? preferred : others.length===1 ? others[0] : null;
  return {self,peer,selfBot:agents[self],peerBot:agents[peer] || null,agents,bots};
}
export function trustedParticipant(local, remote) {
  const profile = collaborationProfile(local);
  return !!profile && remote.COLLAB_SELF !== profile.self && profile.agents[remote.COLLAB_SELF] === remote.DISCORD_APPLICATION_ID &&
    local.DISCORD_GUILD_ID === remote.DISCORD_GUILD_ID && local.DISCORD_USER_ID === remote.DISCORD_USER_ID;
}

export async function collaborationEnabled(bridge) {
  return !!collaborationProfile(bridge.env) && (await bridge.sql('SELECT enabled FROM collaboration_config WHERE id=1').first())?.enabled === 1;
}
export function mentions(message, profile) {
  return profile.bots.filter(id =>
    message.mentions?.some(user => user.id === id) && new RegExp(`<@!?${id}>`).test(message.content || ''));
}
export async function acceptsRoutedMessage(bridge, message, channel, parent, taskTarget) {
  const control = bridge.pollingMetadata && bridge.conversationChannel !== undefined ? bridge.conversationChannel :
    (await bridge.sql("SELECT channel_id FROM agent_channels WHERE name='bridge' AND state='ready'").first())?.channel_id;
  if (!taskTarget && control && [channel.id, channel.parent_id, parent?.id].includes(control)) return false;
  if (!await collaborationEnabled(bridge)) return !taskTarget || taskTarget===bridge.env.DISCORD_APPLICATION_ID;
  const profile = collaborationProfile(bridge.env), owner = await principal(bridge.env);
  const bots = [...profile.bots].sort(), key = JSON.stringify(bots);
  const cached = async id => {
    const row = await bridge.sql('SELECT recipients FROM message_routes WHERE principal_id=? AND profile_key=? AND channel_id=? AND message_id=?', owner, key, channel.id, id).first();
    return row ? JSON.parse(row.recipients) : null;
  };
  const previous = await cached(message.id);
  if (previous) return previous.includes(profile.selfBot);
  const remember = async recipients => {
    // Includes rejected posts: both Workers must remember who owns a reply chain.
    await bridge.sql('INSERT OR IGNORE INTO message_routes VALUES(?,?,?,?,?)', owner, key, channel.id, message.id, JSON.stringify(recipients)).run();
    return recipients.includes(profile.selfBot);
  };
  if (taskTarget) return remember([taskTarget]);
  const explicit = mentions(message, profile);
  if (explicit.length) return remember(explicit);
  // Usually the immediate parent is cached. Resolve older, pre-migration conversations
  // through a bounded chain as well; never follow forwarded/cross-channel references.
  let current = message;
  const visited = new Set([message.id]);
  for (let depth = 0; depth < 20; depth++) {
    const ref = current.message_reference;
    if (!ref?.message_id || ref.type === 1 || (ref.channel_id && ref.channel_id !== channel.id) || visited.has(ref.message_id)) break;
    visited.add(ref.message_id);
    const inherited = await cached(ref.message_id);
    if (inherited) return remember(inherited);
    let reference = current.referenced_message;
    // Discord sets this field to null for a deleted parent and omits it for an unresolved one.
    if (reference === null) break;
    if (!reference) {
      try { reference = await bridge.discord(`/channels/${channel.id}/messages/${ref.message_id}`); }
      catch (error) { if (error.discordStatus !== 404) throw error; break; }
    }
    if (profile.bots.includes(reference?.author?.id)) return remember([reference.author.id]);
    const original = mentions(reference || {}, profile);
    if (original.length) return remember(original);
    current = reference || {};
  }
  if (channel.name === undefined) channel = { ...await bridge.discord(`/channels/${channel.id}`), ...channel };
  if ([10, 11, 12].includes(channel.type) && !parent && channel.parent_id) parent = await bridge.discord(`/channels/${channel.parent_id}`);
  if ([10, 11, 12].includes(channel.type) && bots.includes(channel.owner_id)) return remember([channel.owner_id]);
  const registered = await bridge.sql("SELECT name FROM agent_channels WHERE channel_id=? AND state='ready'", [10, 11, 12].includes(channel.type) ? parent?.id || channel.parent_id || '' : channel.id).first();
  const name = registered?.name || ([10, 11, 12].includes(channel.type) ? parent?.name : channel.name);
  if (Object.hasOwn(profile.agents,name)) return remember([profile.agents[name]]);
  // Shared channels, including unspecified ones, intentionally go to BOTH agents.
  return remember(bots);
}
export function controlText(bridge, message) {
  const profile = collaborationProfile(bridge.env);
  if (!profile) return message.content;
  // Strip only leading actual Bot mentions; quoted/body mentions remain content.
  let text = message.content || '';
  for (;;) {
    const match = text.match(/^\s*<@!?(\d+)>\s*/);
    if (!match || !profile.bots.includes(match[1]) || !message.mentions?.some(u => u.id === match[1])) return text;
    text = text.slice(match[0].length);
  }
}
