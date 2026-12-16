import { Bridge } from '../../src/worker.js';
import { agentEnvironment, agentContext } from '../../src/shared.js';

// Used by Node and real workerd/D1 tests. All Discord and callback traffic stays in memory.
export async function sharedFixture(novaDB, atlasDB, extraDatabases = {}) {
  const bindings = { BRIDGE_LANGUAGE:'ja', BRIDGE_CONTROL_AGENT:'nova', BRIDGE_ROOM_AGENT:'atlas', BRIDGE_SHARED_DB:'NOVA_DB',
    NOVA_DB: novaDB, ATLAS_DB: atlasDB, INTAKE_AGENTS: [], SHARED_ORIGIN: 'https://shared.example',
    NOVA_DISCORD_BOT_TOKEN: 'fixture-nova-bot', ATLAS_DISCORD_BOT_TOKEN: 'fixture-atlas-bot',
    NOVA_MCP_TOKEN: 'fixture-nova-key', ATLAS_API_KEY: 'fixture-atlas-key',
    NOVA_POLL_TOKEN: 'fixture-nova-poll', ATLAS_POLL_TOKEN: 'fixture-atlas-poll', AGENTS: {} };
  for (const agent of ['nova', 'atlas']) bindings.AGENTS[agent] = {
    ...(agent==='nova' ? {MCP_AUTH:'both',OAUTH_CLIENTS:[{metadata_url:'https://client.example/metadata.json'}]} : {MCP_AUTH:'bearer'}),
    TRANSPORT: agent === 'nova' ? 'events' : 'hook', PATH: agent === 'nova' ? '' : '/atlas',
    DEFAULT_RECIPIENT: agent === 'nova' ? 'atlas' : 'nova',
    DISCORD_APPLICATION_ID: agent === 'nova' ? '20' : '30', DISCORD_USER_ID: '10',
    DISCORD_GUILD_ID: '100', DISCORD_CHANNEL_MODE: 'guild',
    EVENTS_ENABLED: agent === 'nova' ? 'true' : 'false', EVENTS_ALLOWED_ORIGINS: 'https://chatgpt.com'
  };
  const names = ['nova','atlas',...Object.keys(extraDatabases)];
  for (const [i,[agent,db]] of Object.entries(extraDatabases).entries()) {
    const prefix=agent.toUpperCase(), events=i%2===0;
    bindings.AGENTS[agent]={...bindings.AGENTS.nova,DISCORD_APPLICATION_ID:String(40+i*10),
      DEFAULT_RECIPIENT:undefined, TRANSPORT:events?'events':'hook', PATH:'/'+agent, EVENTS_ENABLED:String(events)};
    bindings[prefix+'_DB']=db;
    bindings[prefix+'_DISCORD_BOT_TOKEN']='fixture-'+agent+'-bot';
    bindings[prefix+'_POLL_TOKEN']='fixture-'+agent+'-poll';
    bindings[prefix+(events?'_MCP_TOKEN':'_API_KEY')]='fixture-'+agent+'-key';
  }
  const posts = [], calls = [], binary = new Map(), pending = [];
  const channels = ['general', 'bridge', ...names].map((name, i) => ({ id: String(200 + i), name, type: 0, guild_id: '100', permission_overwrites: [] }));
  const roles = [{id:'100', permissions:'1024'}];
  let sequence = 1000;
  const post = (content, author = { id: '10' }, extra = {}) => {
    const message = { id: String(++sequence), channel_id: '201', content, author, attachments: [], timestamp: new Date().toISOString(), ...extra };
    posts.push(message); return message;
  };
  const fetcher = async (url, options = {}) => {
    const u = new URL(url), path = u.pathname.replace('/api/v10', ''), method = options.method || 'GET';
    const token = new Headers(options.headers).get('authorization');
    const agent = names.find(name => token === 'Bot fixture-'+name+'-bot') || null;
    calls.push({ agent, host: u.hostname, path, method });
    if (u.hostname === 'chatgpt.com') {
      const body = JSON.parse(options.body);
      return body.type === 'verification' ? Response.json({ challenge: body.challenge }) : new Response(null, { status: 204 });
    }
    if (u.hostname === 'cdn.discordapp.com') return binary.has(url) ? new Response(binary.get(url)) : new Response(null, { status: 404 });
    if (u.hostname !== 'discord.com' || !agent) throw new Error('Unexpected mock destination or credential');
    if (method === 'GET') {
      if (path === '/guilds/100/channels') return Response.json(channels.filter(c => ![10,11,12].includes(c.type)));
      if (path === '/guilds/100/threads/active') return Response.json({ threads: channels.filter(c => [10,11,12].includes(c.type)) });
      if (path === '/guilds/100/roles') return Response.json(roles);
      if (/^\/channels\/\d+$/.test(path)) return Response.json(channels.find(c => c.id === path.split('/')[2]));
      if (/\/messages\/\d+$/.test(path)) {
        const message = posts.find(m => m.id === path.split('/').at(-1) && m.channel_id === path.split('/')[2]);
        return message ? Response.json(message) : new Response(null, { status: 404 });
      }
      if (path.endsWith('/messages')) {
        const after=u.searchParams.get('after'), before=u.searchParams.get('before');
        const limit=Number(u.searchParams.get('limit') ?? 50);
        const matches=posts.filter(m => m.channel_id===path.split('/')[2] &&
          (!after || BigInt(m.id)>BigInt(after)) && (!before || BigInt(m.id)<BigInt(before)));
        return Response.json((after ? matches.slice(0,limit) : matches.slice(-limit)).reverse());
      }
    }
    if (method === 'PUT') return new Response(null, { status: 204 });
    let body, files = [];
    if (typeof options.body === 'string') body = JSON.parse(options.body);
    else {
      const form = options.body instanceof FormData ? options.body : await new Response(options.body, { headers: options.headers }).formData();
      body = JSON.parse(form.get('payload_json'));
      for (const [key, value] of form.entries()) if (key.startsWith('files[')) files.push({ name: value.name, type: value.type, bytes: new Uint8Array(await value.arrayBuffer()) });
    }
    const channel_id = path.split('/')[2];
    const attachments = files.map(file => {
      const id = String(++sequence), url = `https://cdn.discordapp.com/attachments/${channel_id}/${id}/${file.name}`;
      binary.set(url, file.bytes); return { id, filename: file.name, size: file.bytes.length, content_type: file.type, url };
    });
    if (method === 'PATCH') {
      const message = posts.find(m => m.id === path.split('/').at(-1));
      if (!message) return new Response(null, { status: 404 });
      Object.assign(message, body, files.length ? { attachments } : {}); return Response.json(message);
    }
    if (method !== 'POST' || !/^\/channels\/\d+\/messages$/.test(path)) throw new Error('Unexpected mock write');
    return Response.json(post(body.content || '', { id: bindings.AGENTS[agent].DISCORD_APPLICATION_ID, bot: true }, { ...body, channel_id, attachments }));
  };
  const ctx = { waitUntil(promise) { pending.push(promise); } };
  const drain = async () => { while (pending.length) await Promise.all(pending.splice(0)); };
  const make = agent => new Bridge(agentEnvironment(bindings, agent), fetcher, agentContext(bindings, agent, ctx, fetcher));
  const agents = Object.fromEntries(names.map(name=>[name,make(name)]));
  const {nova,atlas}=agents;
  for (const bridge of Object.values(agents)) {
    for (const channel of channels.filter(c => c.name !== 'general')) await bridge.sql("INSERT INTO agent_channels VALUES(?,'ready',?)", channel.name, channel.id).run();
    await bridge.tool('configure_collaboration', { enabled: true, create_channels: false });
  }
  const claim = async (bridge, id) => {
    const read = await bridge.tool('read_request', { id, claim: true, detail: 'compact' });
    if (!read.claimed) throw new Error('Fixture claim failed');
    return { id, claim_token: read.claim_token, read };
  };
  const create = async (bridge = nova) => {
    const message = post('Review this', { id: '10' }, { channel_id: '200' });
    await bridge.save('message:' + message.id, 'message', '200', message.id, '10', { message, context: [] });
    return claim(bridge, 'message:' + message.id);
  };
  return { bindings, agents, nova, atlas, make, fetcher, ctx, drain, posts, post, calls, channels, roles, binary, create, claim };
}
