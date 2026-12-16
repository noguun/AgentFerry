// This module is served as a static asset. Keep its defaults in sync with wrangler.example.jsonc.
import { validateAuth } from './oauth-config.js';
const reservedAgentIds = new Set(['mcp', 'api', 'internal', 'oauth', 'files', 'interactions', 'health', 'register', 'poll', 'both', 'all', 'auto', 'bridge']);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

function invalid(field, message, agentIndex) {
  throw Object.assign(new Error(message), {field, agentIndex});
}

function field(name, value, pattern, message, index) {
  if (typeof value !== 'string' || !pattern.test(value.trim())) invalid(name, message, index);
  return value.trim();
}

function discordId(name, value, label, index, t) {
  const message = t('Enter a numeric Discord ID for '+label+'.',label+'にはDiscordのIDを数字で入力してください。');
  const id = field(name, value, /^[1-9]\d{0,19}$/, message, index);
  if (id.length === 20 && id > '18446744073709551615') invalid(name, message, index);
  return id;
}

function publicOrigin(value,t) {
  let url;
  try { url = new URL(value); } catch {}
  if (url?.protocol !== 'https:' || url.href !== url.origin + '/') {
    invalid('origin', t('Enter an HTTPS origin without a path.','公開URLにはパスを含まないHTTPSのオリジンを入力してください。'));
  }
  return url.origin;
}

export function makeConfig({workerName, origin, ownerId, guildId, agents, language} = {}, ui='en') {
  const t=(en,ja)=>ui==='ja'?ja:en;
  if (language!==undefined && !['ja','en'].includes(language)) invalid('language',t('Choose English or Japanese.','英語または日本語を選択してください。'));
  const name = field('workerName', workerName, /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/,
    t('Use up to 63 lowercase letters, digits and hyphens. Start and end with a letter or digit.','Worker名は63文字以内の英小文字・数字・ハイフンで入力してください。先頭と末尾には英数字が必要です。'));
  const sharedOrigin = publicOrigin(origin,t);
  const owner = discordId('ownerId', ownerId, t('owner','利用者ID'),undefined,t);
  const guild = discordId('guildId', guildId, t('server','サーバーID'),undefined,t);
  if (!Array.isArray(agents) || !agents.length) invalid('agents', t('Add at least one bot.','担当Botを1体以上追加してください。'));

  const profiles = {};
  const databases = [];
  const appIds = new Set(), databaseIds = new Set(), bindings = new Set();
  for (const [index, agent] of agents.entries()) {
    const label = 'Bot ' + (index + 1) + t(' ', ' の');
    const id = field('id', agent?.id, /^[a-z][a-z0-9_-]*$/, label + t('Use lowercase letters, digits, hyphens or underscores for the bot ID. Start with a letter.','担当IDは英小文字で始め、英小文字・数字・ハイフン・アンダースコアで入力してください。'), index);
    if (reservedAgentIds.has(id)) invalid('id', label + t('This bot ID is reserved.','担当IDは予約されています。'), index);
    if (Object.hasOwn(profiles, id)) invalid('id', label + t('Duplicate bot ID.','担当IDが重複しています。'), index);
    const transport = agent.transport;
    if (transport !== 'hook' && transport !== 'events') invalid('transport', label + t('Choose a transport.','接続方式を選択してください。'), index);
    const app = discordId('applicationId', agent.applicationId, label + 'Application ID', index,t);
    const key = field('publicKey', agent.publicKey, /^[0-9a-f]{64}$/i, label + t('Enter a 64-digit hexadecimal public key.','公開鍵は64桁の16進数で入力してください。'), index);
    const dbId = field('databaseId', agent.databaseId, uuid, label + t('Use a hyphenated UUID for the D1 ID.','D1 IDはハイフン区切りのUUIDで入力してください。'), index).toLowerCase();
    const binding = id.toUpperCase().replaceAll('-', '_') + '_DB';
    if (appIds.has(app)) invalid('applicationId', label + t('Duplicate application ID.','Application IDが重複しています。'), index);
    if (databaseIds.has(dbId)) invalid('databaseId', label + t('Duplicate D1 ID.','D1 IDが重複しています。'), index);
    if (bindings.has(binding)) invalid('id', label + t('These bot IDs generate the same D1 binding.','担当IDが同じD1バインディング名に変換されます。'), index);
    appIds.add(app);
    databaseIds.add(dbId);
    bindings.add(binding);
    const auth={MCP_AUTH:agent.auth ?? 'bearer'};
    try {
      if (auth.MCP_AUTH!=='bearer') {
        auth.OAUTH_CLIENTS=typeof agent.clients==='string' ? JSON.parse(agent.clients) : agent.clients;
      }
      validateAuth(auth);
    } catch (error) {
      invalid('clients',label+t('Check OAuth clients. ','OAuth クライアントを確認してください。')+(error instanceof SyntaxError ? t('Enter a JSON array.','JSON 配列を入力してください。') : error.ja ? t(error.message,error.ja) : ''),index);
    }
    profiles[id] = {
      TRANSPORT: transport,
      ...auth,
      PATH: index === 0 ? '' : '/' + id,
      DISCORD_CHANNEL_MODE: 'guild',
      DISCORD_APPLICATION_ID: app,
      DISCORD_PUBLIC_KEY: key,
      DISCORD_USER_ID: owner,
      DISCORD_GUILD_ID: guild,
      ...(transport === 'events' && {
        EVENTS_ENABLED: 'true',
        EVENTS_ALLOWED_ORIGINS: 'https://chatgpt.com,https://connectors.api.openai.com'
      })
    };
    databases.push({binding, database_name: id + '-bridge', database_id: dbId, migrations_dir: 'migrations'});
  }
  const first = Object.keys(profiles)[0];
  return {
    name, main: 'src/shared.js', assets: {directory: './public'}, compatibility_date: '2026-11-01',
    workers_dev: true, preview_urls: false,
    vars: {...(language && {BRIDGE_LANGUAGE: language}), SHARED_ORIGIN: sharedOrigin, BRIDGE_CONTROL_AGENT: first, BRIDGE_ROOM_AGENT: first,
      BRIDGE_SHARED_DB: databases[0].binding, AGENTS: profiles},
    d1_databases: databases, triggers: {crons: ['* * * * *']}
  };
}

// Re-open only documents that the form can reproduce without dropping settings.
function sameJSON(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key =>
    Object.hasOwn(b, key) && sameJSON(a[key], b[key]));
}

export function formFromConfig(config) {
  const { AGENTS, SHARED_ORIGIN } = config.vars;
  const agents = Object.entries(AGENTS).map(([id, a], i) => ({
    id, transport: a.TRANSPORT, auth:a.MCP_AUTH, clients:JSON.stringify(a.OAUTH_CLIENTS ?? [],null,2), applicationId: a.DISCORD_APPLICATION_ID,
    publicKey: a.DISCORD_PUBLIC_KEY, databaseId: config.d1_databases[i].database_id
  }));
  const first = AGENTS[agents[0].id];
  const data = {language:config.vars.BRIDGE_LANGUAGE, workerName: config.name, origin: SHARED_ORIGIN,
    ownerId: first.DISCORD_USER_ID, guildId: first.DISCORD_GUILD_ID, agents};
  if (!sameJSON(config, makeConfig(data))) throw new Error('Unsupported custom settings');
  return data;
}

export function connections(config) {
  return Object.entries(config.vars.AGENTS).map(([id, agent]) => {
    const prefix = id.toUpperCase().replaceAll('-', '_');
    const base = config.vars.SHARED_ORIGIN + agent.PATH;
    const events = agent.TRANSPORT === 'events';
    return {
      id, transport: agent.TRANSPORT, auth:agent.MCP_AUTH,
      urls: { MCP: base + '/mcp', 'Discord Interactions': base + '/interactions',
        ...(agent.MCP_AUTH!=='bearer' && {'OAuth issuer':base}),
        ...(!events && {'Hook Status': base + '/api/inbox-status'}) },
      secrets: [prefix+'_DISCORD_BOT_TOKEN', prefix+(events ? '_MCP_TOKEN' : '_API_KEY'), prefix+'_POLL_TOKEN']
    };
  });
}
