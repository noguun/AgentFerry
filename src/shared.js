import { configuredProfiles, agentForPath } from './agent-profiles.js';
import eventsAgent, { eventsEnv } from './events-agent.js';
import hookAgent, { hookEnv } from './hook-agent.js';
import { Bridge, scheduledTick } from './worker.js';
import { ingestPeer } from './collaboration.js';
import { ingestConversation } from './conversation.js';
import { conversationPolicy, recordedSpeech, writeTopicLead } from './social-routing.js';
import { readHandoffOrigin } from './handoff-origin.js';
import { renderOriginProgress } from './origin-progress.js';
import { verifyPublication } from './delegated-delivery.js';

const configKeys = ['DISCORD_APPLICATION_ID', 'DISCORD_PUBLIC_KEY', 'DISCORD_USER_ID', 'DISCORD_USER_IDS',
  'DISCORD_GUILD_ID', 'DISCORD_CHANNEL_MODE', 'DISCORD_CHANNEL_ID', 'EVENTS_ENABLED', 'EVENTS_ALLOWED_ORIGINS',
  'BRIDGE_COMMAND_REVISION','MCP_AUTH','OAUTH_CLIENTS'];
const adapters = { events: { entry:eventsAgent, environment:eventsEnv }, hook: { entry:hookAgent, environment:hookEnv } };

function sharedOrigin(bindings) {
  const origin = bindings.SHARED_ORIGIN;
  let url;
  try { url = new URL(origin); } catch { throw new Error('Shared public origin is not configured'); }
  if (url.protocol !== 'https:' || url.origin !== origin) throw new Error('Shared origin must be an HTTPS origin');
  return origin;
}

function scopeMatches(bindings, id, other) {
  const a = bindings.AGENTS[id], b = bindings.AGENTS[other];
  return !!a && !!b && a.DISCORD_GUILD_ID === b.DISCORD_GUILD_ID && a.DISCORD_USER_ID === b.DISCORD_USER_ID;
}

// Build the registry once per incoming operation. Credentials are confined to their agent.
function runtime(bindings) {
  const profiles = configuredProfiles(bindings);
  const environments = new Map(), seen = new Map(), collisions = new Set();
  const origin = sharedOrigin(bindings);
  function unique(id, value) {
    if (!value) return;
    if (seen.has(value)) { collisions.add(seen.get(value)); collisions.add(id); }
    else seen.set(value,id);
  }
  for (const p of profiles.values()) {
    unique(p.id, bindings[p.db]);
    unique(p.id, bindings.AGENTS[p.id].DISCORD_APPLICATION_ID);
    for (const key of [p.token,p.poll,p.key]) unique(p.id,bindings[key]);
  }
  function environment(id) {
    const p = profiles.get(id);
    if (!p) throw new Error('Unknown agent');
    if (collisions.has(id)) throw new Error('Agent credentials, Bots and databases must be distinct');
    if (environments.has(id)) return environments.get(id);
    const config = bindings.AGENTS[id];
    const env = Object.fromEntries(configKeys.filter(key => config[key] !== undefined).map(key => [key,config[key]]));
    const agents = Object.fromEntries([...profiles.keys()].filter(other => scopeMatches(bindings,id,other))
      .map(other => [other,bindings.AGENTS[other].DISCORD_APPLICATION_ID]));
    const others = Object.keys(agents).filter(other => other !== id);
    const defaultRecipient = others.includes(p.defaultRecipient) ? p.defaultRecipient : others.length === 1 ? others[0] : undefined;
    Object.assign(env,{
      BRIDGE_LANGUAGE:bindings.BRIDGE_LANGUAGE ?? 'en',
      SOCIAL_CHANNELS:bindings.SOCIAL_CHANNELS, SOCIAL_PUBLIC_GUILD_ID:bindings.SOCIAL_PUBLIC_GUILD_ID,
      SOCIAL_RETENTION_HOURS:bindings.SOCIAL_RETENTION_HOURS, DB:bindings[p.db], DISCORD_BOT_TOKEN:bindings[p.token],
      POLL_TOKEN:bindings[p.poll], COLLAB_SELF:id, BRIDGE_AGENT:id, BRIDGE_AGENTS:agents,
      TASK_DEFAULT_BOT:agents[bindings.BRIDGE_CONTROL_AGENT] ?? Object.values(agents)[0], BRIDGE_AGENT_LABEL:p.label,
      CHANNEL_SETUP_AGENT:bindings.BRIDGE_ROOM_AGENT,
      BRIDGE_COMMAND_OWNER:id === (bindings.BRIDGE_CONTROL_AGENT), DEFAULT_RECIPIENT:defaultRecipient,
      COLLAB_PEER_APPLICATION_ID:agents[defaultRecipient], BRIDGE_TRANSPORT:p.transport, BRIDGE_PATH:p.path, PUBLIC_BASE_URL:origin+p.path,
    });
    if (!env.DB || !env.DISCORD_BOT_TOKEN || !env.POLL_TOKEN || !bindings[p.key]) throw new Error('Agent bindings are incomplete');
    if (p.auth!=='bearer') env.OAUTH_ISSUER=env.PUBLIC_BASE_URL;
    if (p.transport === 'events') env.MCP_TOKEN=bindings[p.key];
    else env.HOOK_API_KEY=bindings[p.key];
    const result=adapters[p.transport].environment(env);
    environments.set(id,result);
    return result;
  }
  return {profiles,environment,origin};
}
export function agentEnvironment(bindings, agent) { return runtime(bindings).environment(agent); }

export function agentContext(bindings, agent, ctx, fetcher = fetch, registry = runtime(bindings)) {
  const ids = () => [...registry.profiles.keys()].filter(id => scopeMatches(bindings,agent,id));
  const peers = () => ids().filter(id => id !== agent);
  function bridge(id) {
    if (!registry.profiles.has(id) || !scopeMatches(bindings,agent,id)) return null;
    return new Bridge(registry.environment(id),fetcher,agentContext(bindings,id,ctx,fetcher,registry));
  }
  function byAuthor(author) {
    const list = peers();
    const id = author ? list.find(id => bindings.AGENTS[id].DISCORD_APPLICATION_ID === author) : list.length === 1 ? list[0] : null;
    return id ? bridge(id) : null;
  }
  const sharedDb = bindings[bindings.BRIDGE_SHARED_DB];
  return {
    knowledgeDb:sharedDb, coordinationDb:sharedDb,
    controlAgentIds(channel,parent) {
      return ids().filter(id=>{
        const config=bindings.AGENTS[id];
        return config.DISCORD_CHANNEL_MODE==='guild' || config.DISCORD_CHANNEL_ID===channel || (parent && config.DISCORD_CHANNEL_ID===parent);
      });
    },
    controlBridges(target) {
      const selected = target && !['both','all'].includes(target) ? [target] : ids();
      return selected.flatMap(id => {
        try { const b=bridge(id); return b ? [b] : []; } catch { return []; }
      });
    },
    waitUntil(promise) { ctx.waitUntil(promise); },
    renderOriginProgress(origin,requestId) {
      return renderOriginProgress(origin,requestId,this.controlBridges().filter(b => b.env.COLLAB_SELF !== agent));
    },
    async readHandoffOrigin(requestId,options) {
      const recipient = bridge(agent);
      const source = await recipient.sql("SELECT json_extract(metadata,'$.from') AS sender FROM peer_jobs WHERE request_id=?",requestId).first();
      const sender = source && bridge(source.sender);
      return sender ? readHandoffOrigin(recipient,sender,requestId,options) : null;
    },
    verifyPublication(meta) {
      const publisher=bridge(meta.from);
      return publisher ? verifyPublication(bridge(agent),publisher,meta) : null;
    },
    setPeerTopicLead(channelId,topic,lead,change,parentId) {
      return Promise.all(this.controlAgentIds(channelId,parentId).filter(id => id !== agent).map(async id => {
        try { await writeTopicLead(bridge(id),channelId,topic,lead,change,undefined,true); }
        catch (error) {
          if (![403,404].includes(error.discordStatus ?? error.status)) throw error;
        }
      }));
    },
    async readPeerSpeechText(channelId,messageId,author) {
      const sender=byAuthor(author);
      return sender ? recordedSpeech(sender,channelId,messageId) : null;
    },
    async confirmedPeerSpeech(channelId,messageId,author,unlinked,part) {
      const sender=byAuthor(author);
      return sender ? recordedSpeech(sender,channelId,messageId,false,unlinked,part) : null;
    },
    speechRecipients:peers,
    async forwardPeer(channelId,message,speech=false,target) {
      const sender=registry.environment(agent);
      if (message?.channel_id !== channelId || message.author?.id !== sender.DISCORD_APPLICATION_ID || message.author.bot !== true || message.webhook_id) return;
      const field = message.embeds?.[0]?.fields?.find(f=>f.name==='bridge');
      if (!target && !speech && field) {
        try { target=JSON.parse(field.value).to; } catch { return; }
        if (!target) return;
      }
      const recipients = target ? peers().filter(id=>id===target) : peers();
      await Promise.all(recipients.map(async id => {
        const peer=bridge(id);
        const channel = (await peer.sql("SELECT channel_id FROM agent_channels WHERE name='bridge' AND state='ready'").first())?.channel_id;
        let wake=false;
        if (channel === channelId) {
          if (!speech) wake=!!await ingestPeer(peer,channelId,message,()=>{wake=true;}) || wake;
          if (speech || message.content?.trim()) wake=await ingestConversation(peer,channelId,message) || wake;
        } else {
          if (!speech) return;
          const policy=await conversationPolicy(peer,channelId);
          if (!policy || policy.mode==='off') return;
          let visible;
          try { visible=await peer.discord('/channels/'+channelId+'/messages/'+message.id); }
          catch (error) { if ([403,404].includes(error.discordStatus)) return; throw error; }
          if (visible?.id===message.id && visible.channel_id===channelId && visible.author?.id===sender.DISCORD_APPLICATION_ID && visible.author.bot===true) {
            wake=await ingestConversation(peer,channelId,visible,policy);
          }
        }
        if (wake && peer.env.EVENTS_ENABLED==='true') await peer.events();
      }));
    }
  };
}

export async function runSharedTick(event,bindings,ctx) {
  const registry=runtime(bindings);
  const intake=bindings.INTAKE_AGENTS ?? [...registry.profiles.keys()].filter(id=>bindings.AGENTS[id].INTAKE!==false);
  if (!Array.isArray(intake) || new Set(intake).size!==intake.length) throw new Error('Invalid intake agents');
  return Promise.all(intake.map(async agent=>{
    let failedStage='configuration';
    // Later stages run in finally blocks. Only a failure should replace the stage.
    async function stage(name,run) {
      try { return await run(); }
      catch (error) { failedStage=name; throw error; }
    }
    try {
      await scheduledTick(event,registry.environment(agent),agentContext(bindings,agent,ctx,fetch,registry),stage);
      if (bindings.BRIDGE_TICK_LOGS==='true') console.info('agent_tick_completed',{agent,completed_at:Date.now()});
      return {agent,ok:true};
    } catch (error) {
      const category=failedStage==='configuration' ? 'configuration' :
        error?.discordStatus===429 ? 'rate_limit' : Number.isInteger(error?.discordStatus) ? 'discord_http' :
        /^D1_/.test(error?.message) ? 'database' : error?.name==='TimeoutError' ? 'timeout' : 'unexpected';
      console.error('agent_tick_failed',{agent,stage:failedStage,category});
      return {agent,ok:false};
    }
  }));
}

export default {
  async fetch(request,bindings,ctx) {
    try {
      const requested=new URL(request.url), registry=runtime(bindings);
      if (requested.origin!==registry.origin) return new Response('Not found',{status:404});
      const agent=agentForPath(requested.pathname,registry.profiles), profile=registry.profiles.get(agent);
      if (!profile) return new Response('Not found',{status:404});
      if (profile.path && (requested.pathname===profile.path || requested.pathname.startsWith(profile.path+'/'))) {
        requested.pathname=requested.pathname.slice(profile.path.length) || '/';
        request=new Request(requested,request);
      }
      return await adapters[profile.transport].entry.fetch(request,registry.environment(agent),agentContext(bindings,agent,ctx,fetch,registry));
    } catch { return Response.json({error:'Agent service unavailable'},{status:503,headers:{'cache-control':'no-store'}}); }
  },
  scheduled(event,bindings,ctx) { ctx.waitUntil(runSharedTick(event,bindings,ctx)); }
};
