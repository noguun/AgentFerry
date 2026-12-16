import { principal } from './events.js';
import { publicGuild } from './scope.js';
import { collaborationProfile } from './routing.js';

const publicThread = channel => [10, 11].includes(channel?.type);
const textChannels = [0, 2, 5, 13]; // Includes text chat on voice and stage channels.
const threadParents = [...textChannels, 15, 16]; // Forum and media posts are threads.
const view = 1n << 10n, admin = 1n << 3n;
const bits = value => typeof value === 'string' && /^\d+$/.test(value) ? BigInt(value) : null;

async function everyonePermissions(bridge, guild) {
  const roles = await bridge.discord(`/guilds/${guild}/roles`);
  return bits(roles.find(role => role.id === guild)?.permissions);
}

function isPublic(channel, parent, guild, permissions, agents) {
  if (permissions === null || !channel || (channel.guild_id && channel.guild_id !== guild)) return false;
  const thread = publicThread(channel), root = thread ? parent : channel;
  if (!root || (root.guild_id && root.guild_id !== guild) || Object.hasOwn(agents,root.name)) return false;
  if (thread && (channel.thread_metadata?.archived || channel.thread_metadata?.locked)) return false;
  const types = thread ? threadParents : textChannels;
  if (!types.includes(root.type) || !Array.isArray(root.permission_overwrites)) return false;
  const overwrite = root.permission_overwrites.find(entry => entry.type === 0 && entry.id === guild);
  const allow = overwrite ? bits(overwrite.allow) : 0n, deny = overwrite ? bits(overwrite.deny) : 0n;
  return allow !== null && deny !== null && !!((permissions & admin) || (((permissions & ~deny) | allow) & view));
}

// Inbox, events and the inbox Hook can check the last catalog without calling Discord.
// Before reading content or sending, the receiver checks current permissions again.
export async function refreshPublicChannels(bridge, catalog, threads, taskIds) {
  const guild = publicGuild(bridge.env);
  if (!guild) return;
  const permissions = await everyonePermissions(bridge, guild);
  const agents = collaborationProfile(bridge.env)?.agents || {};
  const parents = new Map(catalog.map(c => [c.id, c]));
  const ids = new Set([...catalog, ...threads].filter(c => !taskIds.has(c.id) && !taskIds.has(c.parent_id) &&
    (!bridge.env.SOCIAL_CHANNELS?.[c.id] || bridge.env.SOCIAL_CHANNELS[c.id].guild_id === guild) &&
    isPublic(c, parents.get(c.parent_id), guild, permissions, agents)).map(c => c.id));
  const owner = await principal(bridge.env);
  const previous = (await bridge.sql('SELECT channel_id FROM public_conversation_channels WHERE principal_id=? AND guild_id=?', owner, guild).all()).results;
  if (previous.length !== ids.size || previous.some(row => !ids.has(row.channel_id))) {
    const channels = JSON.stringify([...ids]);
    await bridge.db.batch([
      bridge.sql('DELETE FROM public_conversation_channels WHERE principal_id=? AND guild_id=? AND channel_id NOT IN (SELECT value FROM json_each(?))', owner, guild, channels),
      bridge.sql('INSERT OR IGNORE INTO public_conversation_channels SELECT ?,?,value FROM json_each(?)', owner, guild, channels)
    ]);
  }
  bridge.publicConversationChannels = ids;
}

export async function currentPublicChannel(bridge, id, details) {
  const guild = publicGuild(bridge.env);
  if (!guild) return null;
  if (bridge.pollingMetadata) return bridge.publicConversationChannels?.has(id) ? details || await bridge.discord(`/channels/${id}`) : null;
  if (!await bridge.sql('SELECT 1 FROM public_conversation_channels WHERE principal_id=? AND guild_id=? AND channel_id=?',
    await principal(bridge.env), guild, id).first()) return null;
  const channel = details || await bridge.discord(`/channels/${id}`);
  if (channel?.id !== id || channel.guild_id !== guild) return null;
  const parent = publicThread(channel) ? await bridge.discord(`/channels/${channel.parent_id}`) : null;
  if (publicThread(channel) && (parent?.id !== channel.parent_id || parent.guild_id !== guild)) return null;
  return isPublic(channel, parent, guild, await everyonePermissions(bridge, guild), collaborationProfile(bridge.env)?.agents || {}) ? channel : null;
}
