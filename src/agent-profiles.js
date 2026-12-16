import { validateAuth } from '../public/setup/oauth-config.js';
const reserved = new Set(['mcp','api','internal','oauth','files','interactions','health','register','poll','both','all','auto']);
export function configuredProfiles(vars) {
  if (!['en','ja'].includes(vars.BRIDGE_LANGUAGE ?? 'en')) throw new Error('Invalid BRIDGE_LANGUAGE');
  const profiles = new Map();
  const paths = new Set();
  for (const [id, config] of Object.entries(vars.AGENTS || {})) {
    const { TRANSPORT:transport, PATH:path } = config;
    if (!/^[a-z][a-z0-9_-]*$/.test(id) || reserved.has(id) || id === 'bridge' || !['events','hook'].includes(transport) ||
        (path !== '' && (!/^\/[a-z][a-z0-9_-]*$/.test(path) || reserved.has(path.slice(1)))) || paths.has(path)) {
      throw new Error('Invalid or duplicate agent profile: ' + id);
    }
    validateAuth(config);
    paths.add(path);
    const prefix = id.toUpperCase().replaceAll('-','_');
    const bindings = config.BINDINGS || {};
    const profile = {
      id, path, transport, auth:config.MCP_AUTH, label: config.LABEL || id[0].toUpperCase() + id.slice(1),
      db: bindings.db ?? prefix + '_DB', token: bindings.token ?? prefix + '_DISCORD_BOT_TOKEN',
      poll: bindings.poll ?? prefix + '_POLL_TOKEN', key: bindings.key ?? prefix + (transport === 'events' ? '_MCP_TOKEN' : '_API_KEY'),
      defaultRecipient: config.DEFAULT_RECIPIENT,
    };
    if ([profile.db,profile.token,profile.poll,profile.key].some(name => typeof name !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(name))) throw new Error('Invalid agent binding: ' + id);
    profiles.set(id,profile);
  }
  if ([...profiles.values()].filter(p=>p.path==='').length!==1) throw new Error('Configure one root agent');
  if (!profiles.has(vars.BRIDGE_CONTROL_AGENT) || !profiles.has(vars.BRIDGE_ROOM_AGENT))
    throw new Error('Unknown command or room registrar');
  if (![...profiles.values()].some(p=>p.db===vars.BRIDGE_SHARED_DB))
    throw new Error('Choose a registered shared coordination database');
  return profiles;
}

export function agentForPath(path, profiles) {
  let root;
  for (const [agent, profile] of profiles) {
    if (!profile.path) { root = agent; continue; }
    if (path === profile.path || path.startsWith(profile.path + '/')) return agent;
    if (profile.auth !== 'bearer' && (path === '/.well-known/oauth-authorization-server' + profile.path ||
        path === '/.well-known/oauth-protected-resource' + profile.path + '/mcp')) return agent;
  }
  return root;
}
