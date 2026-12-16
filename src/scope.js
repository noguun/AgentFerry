export function allowedUsers(env) {
  return [...new Set([env.DISCORD_USER_ID, ...(env.DISCORD_USER_IDS || '').split(',')].map(x => x?.trim()).filter(x => x && x !== 'REPLACE_ME'))].sort();
}
export const guildMode = env => env.DISCORD_CHANNEL_MODE === 'guild';
export function publicGuild(env) {
  const id = env.SOCIAL_PUBLIC_GUILD_ID;
  return guildMode(env) && typeof id === 'string' && id === env.DISCORD_GUILD_ID && /^[1-9]\d{0,19}$/.test(id) ? id : null;
}
export const scopeId = env => guildMode(env) ? `guild:${env.DISCORD_GUILD_ID}` : env.DISCORD_CHANNEL_ID;
export const scopeField = env => guildMode(env) ? 'guild_id' : 'channel_id';
export const scopeValue = env => guildMode(env) ? env.DISCORD_GUILD_ID : env.DISCORD_CHANNEL_ID;
