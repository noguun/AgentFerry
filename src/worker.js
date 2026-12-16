import { language, textFor, controlNotice } from './language.js';
import { verifiedInteraction, rememberOriginals, interactionDueSql } from './interactions.js';
import { knowledgeDefinitions, knowledgeNames, knowledgeTool } from './knowledge.js';
import { policyDefinitions, policyNames, policyTool, enforceToolPolicy } from './tool-policy.js';
import { diagnosticsDefinitions, retryNotification, recordDiscordFailure, bridgeDiagnostics as inspectRequestEvidence } from './diagnostics.js';
import { checkChannel, messagingDefinitions, messagingTool, runSchedules } from './messaging.js';
import { workflowDefinitions, workflowTool, pollReception, ingest, taskMarker, channelReception, applyControl, receiveTaskControl } from './workflow.js';
import { uploadRoute } from './files.js';
import { OAuth, OAUTH_SCOPE } from './oauth.js';
import { Events, principal } from './events.js';
import { allowedUsers, guildMode, publicGuild, scopeId, scopeValue } from './scope.js';
import { registerGuildCommands, isCommandOwner, ensureBridgeCommand, registrationHealth } from './commands.js';
import { controlInteraction, intakePaused } from './bridge-controls.js';
import { operationDefinitions, operationNames, performOperation } from './operations.js';
import { collaborationDefinitions, collaborationTool, ingestPeer, runCollaboration, flushPeerOutbox } from './collaboration.js';
import { runOriginProgress } from './origin-progress.js';
import { updateCollaborationMonitor } from './collaboration-monitor.js';
import { compactToolDefinitions, resolveTool } from './tool-catalog.js';
import { readRequest, claimRequest } from './requests.js';
import { reserveTaskWork } from './team-work.js';
import { readAttachment } from './attachments.js';
import { readyRequests } from './inbox.js';
import { PollBackoff, historyPage, knownTaskThreads, pollScanLimit } from './polling.js';
import { deliverConfirmedSpeech } from './speech-delivery.js';
import { accessibleTurns, inboxPriority } from './conversation-access.js';
import { retainedTurn } from './conversation-retention.js';
import { conversationPolicy, ordinarySpeech } from './social-routing.js';
import { refreshPublicChannels } from './public-conversations.js';
import { conversationDefinitions, ingestConversation, rememberPendingSpeech, retryPendingSpeech, talkToPeer } from './conversation.js';
const API = 'https://discord.com/api/v10';
const BRIDGE_VERSION = '1.0.0';
const json = (value, status = 200) => Response.json(value, { status });
const now = () => Date.now();
function check(ok, message, status = 400) { if (!ok) throw Object.assign(new Error(message), { status }); }
function auth(request, token) {
  return token && request.headers.get('authorization') === `Bearer ${token}`;
}
async function mcpJson(request) {
  // 8 MiB image + base64 overhead + ordinary JSON fields. Authenticate before reading.
  const limit = 12 * 1024 * 1024;
  check(Number(request.headers.get('content-length') || 0) <= limit, 'MCP request exceeds 12 MiB', 413);
  check(request.body, 'JSON body required');
  const reader = request.body.getReader(), decoder = new TextDecoder();
  let size = 0, body = '';
  while (true) {
    const { value, done } = await reader.read(); if (done) break;
    size += value.length;
    if (size > limit) { await reader.cancel(); throw Object.assign(new Error('MCP request exceeds 12 MiB'), { status: 413 }); }
    body += decoder.decode(value, { stream: true });
  }
  body += decoder.decode();
  try { return JSON.parse(body); } catch { throw Object.assign(new Error('Invalid JSON body'), { status: 400 }); }
}
function discordConfigured(env) {
  return allowedUsers(env).length > 0 && [env.DISCORD_BOT_TOKEN, scopeValue(env), env.DISCORD_APPLICATION_ID, env.MCP_TOKEN].every(value => typeof value === 'string' && value.trim() !== '' && value !== 'REPLACE_ME');
}
export class Bridge {
  constructor(env, fetcher = fetch, ctx) { this.env = env; this.db = env.DB; this.fetch = (...args) => fetcher(...args); this.ctx = ctx; this.channelCache = new Map(); }
  sql(query, ...args) { return this.db.prepare(query).bind(...args); }
  forwardPeer(channelId, messageId, speech = false) {
    if (!this.ctx?.forwardPeer) return;
    if (speech) {
      this.ctx.waitUntil(deliverConfirmedSpeech(this,messageId).catch(()=>console.warn('speech_delivery_deferred')));
      return;
    }
    // Collaboration envelopes have their own durable peer_outbox and intake.
    const forwarding = (async () => {
      const message = this.confirmedMessages?.get(messageId) || await this.discord(`/channels/${channelId}/messages/${messageId}`);
      if (message?.id !== messageId || message.channel_id !== channelId || message.author?.id !== this.env.DISCORD_APPLICATION_ID || message.author.bot !== true || message.webhook_id) return;
      await this.ctx.forwardPeer(channelId, message, speech);
    })().catch(() => { console.warn('direct_peer_intake_deferred', this.env.BRIDGE_AGENT || 'unknown'); });
    this.ctx.waitUntil(forwarding);
  }
  async discord(path, options = {}) {
    const cacheable = this.pollingMetadata && (!options.method || options.method === 'GET') && /^\/channels\/\d+$/.test(path);
    if (cacheable && this.channelCache.has(path)) return this.channelCache.get(path);
    let response;
    try {
      response = await this.fetch(API + path, {
        ...options, headers: { Authorization: `Bot ${this.env.DISCORD_BOT_TOKEN}`, ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), ...options.headers },
        signal: options.signal || AbortSignal.timeout(options.body instanceof ReadableStream ? 120000 : 12000)
      });
    } catch (cause) {
      await recordDiscordFailure(this, path, 0, null);
      throw cause;
    }
    if (!response.ok) {
      let seconds = response.headers.get('retry-after') ?? response.headers.get('x-ratelimit-reset-after');
      if (response.status === 429 && seconds == null) {
        try { seconds = (await response.json()).retry_after; } catch { /* use the caller's fallback */ }
      }
      const retryAfterMs = seconds != null && Number.isFinite(+seconds) && +seconds >= 0 ? Math.ceil(+seconds * 1000) : null;
      await recordDiscordFailure(this, path, response.status, retryAfterMs);
      throw Object.assign(new Error(`Discord HTTP ${response.status}`), { status: 502, discordStatus: response.status, retryAfterMs });
    }
    const result = response.status === 204 ? null : await response.json();
    if (this.ctx?.forwardPeer && options.method === 'POST' && /^\/channels\/\d+\/messages$/.test(path) && result?.id) {
      this.confirmedMessages ||= new Map();
      this.confirmedMessages.set(result.id, result);
    }
    if (cacheable) this.channelCache.set(path, result);
    return result;
  }
  allowed(message) {
    return allowedUsers(this.env).includes(message.author?.id) && !message.author.bot && !message.author.system && !message.webhook_id &&
      !message.interaction && !message.interaction_metadata && [0,19].includes(message.type ?? 0);
  }
  async setupDiscord(options = {}) {
    check(options && typeof options === 'object' && Object.keys(options).every(key => key === 'register_task') && (options.register_task === undefined || typeof options.register_task === 'boolean'), 'Invalid setup options');
    check(discordConfigured(this.env) && this.env.DISCORD_GUILD_ID && this.env.DISCORD_GUILD_ID !== 'REPLACE_ME', 'Discord configuration incomplete', 503);
    const bot = await this.discord('/users/@me');
    check(bot.bot === true && bot.id === this.env.DISCORD_APPLICATION_ID, 'Bot token does not match the configured application', 409);
    const guild = await this.discord(`/guilds/${this.env.DISCORD_GUILD_ID}`);
    check(guild.id === this.env.DISCORD_GUILD_ID, 'Configured guild is unavailable', 409);
    // Check migrations without exporting requests, attachments, or signing secrets.
    await this.sql('SELECT id FROM requests LIMIT 1').first();
    await this.sql('SELECT id FROM subscriptions LIMIT 1').first();
    const result = { bot_id: bot.id, guild_id: guild.id, database_ready: true, task_registered: false };
    if (options.register_task === true) {
      Object.assign(result,await registerGuildCommands(this.env,this.discord.bind(this)));
    }
    return result;
  }
  async save(id, source, channel, message, user, payload) {
    const result = await this.db.batch([
      this.sql('INSERT OR IGNORE INTO requests(id, source, channel_id, message_id, user_id, payload, created_at, scope_channel_id, principal_id, intake_received_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?7)', id, source, channel, message, user, JSON.stringify(payload), now(), scopeId(this.env), await principal(this.env))
    ]);
    return result[0].meta.changes > 0;
  }
  async poll() {
    if (!discordConfigured(this.env)) return { disabled: true, reason: 'discord_not_configured' };
    await principal(this.env);
    this.channelCache.clear(); this.conversationChannel = undefined; this.publicConversationChannels = undefined;
    const owner = crypto.randomUUID();
    let leaseUntil = now() + 120000;
    const rotation = await this.sql(`INSERT INTO locks VALUES ('poll',?1,?2)
      ON CONFLICT(name) DO UPDATE SET owner=excluded.owner,expires=excluded.expires WHERE locks.expires < ?3
      RETURNING (SELECT last_thread_id FROM poll_rotation WHERE id=1) AS last_thread_id,
        ${interactionDueSql} AS interaction_due,
        EXISTS(SELECT 1 FROM speech_deliveries WHERE next_at<=?3) AS speech_due,
        EXISTS(SELECT 1 FROM pending_conversation_receipts WHERE next_at<=?3) AS receipts_due`, owner, leaseUntil, now()).first();
    if (!rotation) return { busy: true };
    this.pollingMetadata = true;
    let inserted = 0;
    const errors = [];
    let backoff;
    const refreshLease = async () => {
      if (now() < leaseUntil - 90000) return true;
      const next = now() + 120000;
      const renewed = await this.sql("UPDATE locks SET expires=? WHERE name='poll' AND owner=? AND expires>?", next, owner, now()).run();
      if (renewed.meta.changes) leaseUntil = next;
      return renewed.meta.changes > 0;
    };
    try {
      if (rotation.interaction_due) {
        const recovery = rememberOriginals(this).catch(() => console.warn('interaction_target_deferred'));
        if (this.ctx?.waitUntil) this.ctx.waitUntil(recovery);
        else await recovery;
      }
      if (rotation.speech_due && this.ctx?.forwardPeer) this.ctx.waitUntil(deliverConfirmedSpeech(this).catch(()=>console.warn('speech_delivery_deferred')));
      const history = await historyPage(this,rotation.last_thread_id);
      const parentsByChannel = new Map(history.map(r=>[r.thread_id,r.channel_id]));
      const channelDetails = new Map();
      const candidates = new Set(history.map(r=>r.thread_id));
      let dedicated = [], activeCatalogLoaded = false;
      if (guildMode(this.env)) {
        const catalog = await this.discord(`/guilds/${this.env.DISCORD_GUILD_ID}/channels`);
        let active = [];
        try {
          const discovered = await this.discord(`/guilds/${this.env.DISCORD_GUILD_ID}/threads/active`);
          check(Array.isArray(discovered?.threads), 'Invalid active-thread catalog', 502);
          active = discovered.threads; activeCatalogLoaded = true;
        }
        catch (error) { errors.push({ channel_id: 'active_threads', status: error.discordStatus || 'network_error' }); }
        for (const c of [...catalog, ...active]) { parentsByChannel.set(c.id, c.parent_id); channelDetails.set(c.id, c); this.channelCache.set(`/channels/${c.id}`, { ...c, guild_id: c.guild_id || this.env.DISCORD_GUILD_ID }); }
        const parents = new Set(catalog.filter(c => !c.guild_id || c.guild_id === this.env.DISCORD_GUILD_ID).map(c => c.id));
        for (const channel of catalog) if (parents.has(channel.id) && [0,2,5,13].includes(channel.type)) candidates.add(channel.id);
        for (const thread of active) if ((!thread.guild_id || thread.guild_id===this.env.DISCORD_GUILD_ID) && parents.has(thread.parent_id)) candidates.add(thread.id);
        const registered=(await this.sql("SELECT name,channel_id FROM agent_channels WHERE state='ready' ORDER BY CASE name WHEN 'bridge' THEN 0 ELSE 1 END,name").all()).results;
        this.conversationChannel=registered.find(c=>c.name==='bridge')?.channel_id || null;
        dedicated=registered.map(c=>c.channel_id).filter(id=>candidates.has(id)).slice(0,3);
        if (publicGuild(this.env)) {
          const taskIds=new Set(registered.filter(c=>c.name!=='bridge').map(c=>c.channel_id));
          for (const id of await knownTaskThreads(this,active.map(c=>c.id))) taskIds.add(id);
          await refreshPublicChannels(this,catalog,active,taskIds);
        }
      } else {
        dedicated=[this.env.DISCORD_CHANNEL_ID];
      }
      const ordered=[...candidates].filter(id=>!dedicated.includes(id)).sort();
      const scan=[...ordered.filter(id=>id>rotation.last_thread_id),...ordered.filter(id=>id<=rotation.last_thread_id)].slice(0,pollScanLimit);
      backoff=await PollBackoff.load(this,[...dedicated,...scan]);
      const channels=dedicated.filter(id=>!guildMode(this.env) || backoff.eligible(id,channelDetails.get(id)));
      let lastThread=rotation.last_thread_id;
      for (const id of scan) {
        lastThread=id; // Also advance across entries in cooldown.
        if (backoff.eligible(id,channelDetails.get(id))) channels.push(id);
        if (channels.length===20) break;
      }
      // Always poll the main channel; rotate a bounded batch of threads to avoid starvation.
      for (const channel of channels) {
        if (!await refreshLease()) return { inserted, errors, lease_lost: true };
        const state = backoff.states.get(channel);
        const cursor = state?.cursor;
        const latest = channelDetails.get(channel)?.last_message_id;
        if (cursor && /^[1-9][0-9]{0,19}$/.test(latest || '') && BigInt(latest) <= BigInt(cursor)) {
          backoff.markRecovered(channel);
          continue;
        }
        let messages;
        try {
          messages = await this.discord(`/channels/${channel}/messages?limit=100${cursor ? `&after=${cursor}` : ''}`);
        } catch (error) {
          // A deleted/inaccessible thread must not stop other channels. Keep its cursor unchanged.
          errors.push({ channel_id: channel, status: error.discordStatus || 'network_error' });
          if ([403,404].includes(error.discordStatus) && (guildMode(this.env) || channel !== this.env.DISCORD_CHANNEL_ID)) {
            await backoff.defer(channel, 'unavailable', channelDetails.get(channel), cursor);
          }
          continue;
        }
        if (cursor) messages=messages.filter(message=>BigInt(message.id)>BigInt(cursor));
        messages.sort((a, b) => BigInt(a.id) < BigInt(b.id) ? -1 : 1);
        const settings = messages.length ? await pollReception(this, channel, parentsByChannel.get(channel), messages) : null;
        const reception = settings?.mode;
        const social = messages.length && await conversationPolicy(this, channel, channelDetails.get(channel), settings.chatMode);
        const context=[];
        let processed = null;
        try { for (const message of messages) {
          if (!await refreshLease()) return { inserted, errors, lease_lost: true };
          if (await ingestPeer(this, channel, message)) inserted++;
          const ordering = settings.pauses.length && message.id.padStart(20,'0');
          const paused = ordering && settings.pauses.some(([start,end])=>start<=ordering && (!end || ordering<=end));
          const marker = taskMarker(this,message);
          if (marker) {
            if (!paused && await ingest(this,channel,message,context,reception,channelDetails.get(channel),channelDetails.get(parentsByChannel.get(channel)))) inserted++;
          } else if (paused) {
            if (this.allowed(message)) await receiveTaskControl(this, channel, message, !!social);
          } else if (social) {
            const speech = ordinarySpeech(this, message, social);
            if (speech && !await receiveTaskControl(this,channel,message,true)) {
              try {
                if (await ingestConversation(this,channel,message,social)) inserted++;
              } catch (error) {
                if (!error.pendingSpeechReceipt) throw error;
                await rememberPendingSpeech(this,channel,message,error);
              }
            }
          } else if (this.allowed(message)) {
            await ingest(this,channel,message,context,reception,channelDetails.get(channel),channelDetails.get(parentsByChannel.get(channel)));
          }
          if (!social && !paused && (this.allowed(message) || message.author?.id===this.env.DISCORD_APPLICATION_ID)) {
            context.push(message);
            if (context.length>10) context.shift();
          }
          processed = message.id;
        } } finally {
          // One cursor write per channel, including the durable prefix on an error.
          if (processed) await this.sql('INSERT INTO cursors VALUES (?, ?) ON CONFLICT(channel_id) DO UPDATE SET message_id=excluded.message_id WHERE length(excluded.message_id)>length(cursors.message_id) OR (length(excluded.message_id)=length(cursors.message_id) AND excluded.message_id>cursors.message_id)', channel, processed).run();
        }
        if (!state?.has_work && !messages.length && (latest === null || (activeCatalogLoaded && !channelDetails.has(channel)))) {
          await backoff.defer(channel,'inactive',channelDetails.get(channel),cursor);
        } else backoff.markRecovered(channel);
      }
      if (lastThread !== rotation.last_thread_id) await this.sql('UPDATE poll_rotation SET last_thread_id=? WHERE id=1', lastThread).run();
      // New input and its cursor are durable before retrying slow or unavailable posts.
      if(rotation.receipts_due && await refreshLease()) inserted+=(await retryPendingSpeech(this,{completeCatalog:!guildMode(this.env) || activeCatalogLoaded})).inserted;
      return errors.length ? { inserted, errors } : { inserted };
    } finally {
      this.pollingMetadata = false;
      const release=this.sql("DELETE FROM locks WHERE name='poll' AND owner=?",owner);
      const clear=backoff?.clearBeforeRelease(owner);
      if (clear) {
        try { await this.db.batch([clear,release]); }
        catch (error) {
          // A rolled-back cleanup must still relinquish this poller's lock.
          await release.run();
          throw error;
        }
      } else await release.run();
    }
  }
  async events() { return new Events(this.env, this.fetch).deliver(); }
  async interaction(request) {
    const data = await verifiedInteraction(request, this.env.DISCORD_PUBLIC_KEY);
    if (data.type === 1) return json({ type: 1 });
    const locale=language(data.locale || data.guild_locale,this.env.BRIDGE_LANGUAGE);
    const t=textFor(this.env,locale);
    const user = data.member?.user || data.user;
    const inScope = guildMode(this.env) ? data.guild_id === this.env.DISCORD_GUILD_ID : data.channel_id === this.env.DISCORD_CHANNEL_ID;
    if (data.application_id !== this.env.DISCORD_APPLICATION_ID || !inScope || !allowedUsers(this.env).includes(user?.id) || user?.bot) return json({ type: 4, data: { content: t('This account or channel cannot use this command.','この場所・ユーザーでは利用できません。'), flags: 64 } });
    await principal(this.env);
    if (data.type === 3 || (data.type === 2 && data.data?.name === 'bridge' && isCommandOwner(this.env))) {
      return json(await controlInteraction(this,data,user));
    }
    if (data.type !== 2 || data.data?.name !== 'task') return json({type:4,data:{content:t('Unknown command.','不明なコマンドです。'),flags:64}});
    const options = data.data.options || [];
    const content = options.find(o => o.name === 'text')?.value || '';
    const attachmentId = options.find(o => o.name === 'file')?.value;
    const attachment = data.data.resolved?.attachments?.[attachmentId];
    const control = await applyControl(this, data.channel_id, { id: data.id, author: user, content, attachments: attachment ? [attachment] : [] }, 'interaction');
    if (control) return json({ type: 4, data: { content: controlNotice({BRIDGE_LANGUAGE:locale},control), flags: 64 } });
    if (typeof content!=='string' || !content.trim()) return json({type:4,data:{content:t('Enter your request in the text field.','依頼内容を本文に書いてください。'),flags:64}});
    const parent=data.channel?.parent_id || ([10,11,12].includes(data.channel?.type)
      ? (await checkChannel(this,data.channel_id,false)).parent_id : undefined);
    const settings=await channelReception(this,data.channel_id,parent);
    if (settings.mode!=='explicit' || await intakePaused(this,data.channel_id,data.id)) return json({type:4,data:{content:t('New tasks are paused in this channel.','このチャンネルの新規受付は一時停止中です。'),flags:64}});
    this.wakeAfterInteraction = await this.save(`interaction:${data.id}`, 'interaction', data.channel_id, null, user.id, { message: { content, attachments: attachment ? [attachment] : [] }, context: [], ...(guildMode(this.env) && this.env.SOCIAL_CHANNELS?.[data.channel_id]?.guild_id === data.guild_id ? {context_cached:1} : {}), locale, interaction_token: data.token, application_id: data.application_id });
    if (this.wakeAfterInteraction && this.ctx?.waitUntil) {
      this.ctx.waitUntil(rememberOriginals(this, 'interaction:'+data.id).catch(() => console.warn('interaction_target_deferred')));
    }
    return json({ type: 5 });
  }
  async get(id) {
    const row = await this.sql('SELECT * FROM requests WHERE id=?', id).first();
    check(row, 'Request not found', 404);
    check(allowedUsers(this.env).includes(row.user_id) && row.scope_channel_id === scopeId(this.env), 'Request not found', 404);
    return row;
  }
  async tool(name, args = {}) {
    await principal(this.env);
    ({ name, args } = resolveTool(name, args));
    const gateName = name === 'read_request' && args.claim === true ? 'claim_request' : name;
    let scopedRow;
    if (args.id) {
      const lookupId = name === 'bridge_trace' && /^[1-9]\d{0,19}$/.test(args.id) ? 'message:' + args.id : args.id;
      const delegated = scopedRow = await this.sql("SELECT r.*,j.expires_at AS delegated_expires, EXISTS(SELECT 1 FROM bridge_tool_policies p WHERE p.principal_id=r.principal_id) AS has_tool_policy FROM requests r LEFT JOIN peer_jobs j ON j.request_id=r.id WHERE r.id=?", lookupId).first();
      if (delegated) check(allowedUsers(this.env).includes(delegated.user_id) && delegated.scope_channel_id === scopeId(this.env), 'Request not found', 404);
      // Trace is an owner-connection diagnostic. It also covers finished and expired turns.
      if (name === 'bridge_trace') {
        await enforceToolPolicy(this, name, args, scopedRow);
        return inspectRequestEvidence(this, lookupId, false, args.channel_id);
      }
      if (delegated?.deadline_at != null && delegated.deadline_at <= now() && delegated.status !== 'done') {
        check(['read_request','read_attachment','server_info','recover_request'].includes(gateName), 'Task deadline expired', 409);
      }
      if (delegated?.source === 'conversation') {
        check(delegated.principal_id === await principal(this.env), 'Request not found', 404);
        check(knowledgeNames.has(gateName) || ['read_request','read_attachment','claim_request','renew_claim','talk_to_peer','complete_request','retry_notification'].includes(gateName), 'Conversation action unavailable. Start a new task with /task, task: or 依頼:', 409);
        if (!['read_request','talk_to_peer'].includes(gateName)) {
          check(!delegated.cancelled_at && retainedTurn(this.env,delegated,JSON.parse(delegated.payload)), 'Conversation stopped, superseded or content expired', 409);
          const access = accessibleTurns(this.env,delegated.principal_id,now());
          check(await this.sql(`SELECT 1 FROM requests r WHERE r.id=? AND ${access.sql}`,delegated.id,...access.params).first(), 'Conversation access disabled', 403);
        }
      } else if (delegated && delegated.delegated_expires !== null) {
        check(knowledgeNames.has(gateName) || ['read_request','read_attachment','claim_request','renew_claim','finish_handoff','server_info','send_message','task_checkpoint'].includes(gateName), 'Delegated work permits only authorized publication or result return; no Discord actions or nested handoffs', 409);
        if (gateName !== 'read_request') check(!delegated.cancelled_at && delegated.delegated_expires > now(), 'Delegation cancelled or expired', 409);
      }
    }
    if (knowledgeNames.has(name)) return knowledgeTool(this, name, args, scopedRow);
    await enforceToolPolicy(this, name, args, scopedRow);
    await reserveTaskWork(this, name, args, scopedRow);
    if (policyNames.has(name)) return policyTool(this, name, args, scopedRow);
    if (name === 'retry_notification') return retryNotification(this, args);
    if (diagnosticNames.has(name)) {
      check(name !== 'bridge_trace', 'Trace requires a request ID');
      return inspectRequestEvidence(this, undefined, name === 'bridge_doctor');
    }
    if (name === 'talk_to_peer') return talkToPeer(this, args, scopedRow);
    if (collaborationNames.has(name)) return collaborationTool(this, name, args, scopedRow);
    if (messagingNames.has(name)) return messagingTool(this, name, args);
    if (workflowNames.has(name)) return workflowTool(this, name, args);
    if (name === 'inbox') {
      check(args.ready_only === undefined || typeof args.ready_only === 'boolean', 'ready_only must be boolean');
      if (args.ready_only) return readyRequests(this);
      const users = allowedUsers(this.env);
      if (!users.length) return [];
      const access = accessibleTurns(this.env,await principal(this.env),now());
      return (await this.sql(`SELECT r.id, r.source, r.channel_id, r.created_at, r.status FROM requests r WHERE status NOT IN ('done','waiting_peer') AND cancelled_at IS NULL AND ready_at<=${now()} AND user_id IN (${users.map(() => '?').join(',')}) AND scope_channel_id=? AND ${access.sql} ORDER BY ${inboxPriority},r.created_at,r.id LIMIT 50`, ...users, scopeId(this.env), ...access.params).all()).results;
    }
    const row = scopedRow || await this.get(args.id);
    if (name === 'read_request') return readRequest(this, row, args);
    if (name === 'claim_request') return claimRequest(this, row);
    if (name === 'read_attachment') return readAttachment(this, row, args);
    check(!row.cancelled_at, 'Request was cancelled; stop work', 409);
    if (name !== 'renew_claim') check(row.revision === row.read_revision, 'New request additions must be read first with the current claim_token', 409);
    if (operationNames.has(name)) return performOperation(this, name, args, row);
    check(row.status === 'claimed' && row.claim_token === args.claim_token && row.lease_until > now(), 'Valid claim required', 409);
    if (name === 'renew_claim') {
      const result = await this.sql("UPDATE requests SET lease_until=MIN(?,COALESCE(deadline_at,?)) WHERE id=? AND status='claimed' AND cancelled_at IS NULL AND claim_token=? AND lease_until>?", now() + 300000, now() + 300000, row.id, args.claim_token, now()).run();
      check(result.meta.changes, 'Claim expired', 409); const current = await this.get(row.id); return { renewed: true, revision: current.revision, additions_unread: current.revision !== current.read_revision };
    }
    if (name === 'start_thread') {
      if (row.thread_id) return { thread_id: row.thread_id };
      check(row.source === 'message', 'Thread creation currently requires a normal message');
      check(!row.progress_id || row.progress_channel_id === row.channel_id, 'Progress belongs to another destination');
      const lease = await this.sql("UPDATE requests SET thread_state='creating' WHERE id=? AND thread_state IS NULL AND (progress_id IS NULL OR progress_channel_id=channel_id) AND status='claimed' AND cancelled_at IS NULL AND revision=read_revision AND claim_token=? AND lease_until>? AND NOT EXISTS (SELECT 1 FROM request_actions WHERE request_id=? AND state='sending')", row.id, args.claim_token, now(), row.id).run();
      check(lease.meta.changes, 'Thread creation needs reconciliation', 409);
      // A message has at most one attached thread. A timeout remains visible for manual reconciliation.
      const thread = await this.discord(`/channels/${row.channel_id}/messages/${row.message_id}/threads`, { method: 'POST', body: JSON.stringify({ name: String(args.name || ((this.env.BRIDGE_AGENT_LABEL || this.env.BRIDGE_AGENT || 'Bridge') + ' task')).slice(0, 100), auto_archive_duration: 1440 }) });
      await this.sql("UPDATE requests SET thread_id=?, thread_state='created' WHERE id=?", thread.id, row.id).run();
      return { thread_id: thread.id };
    }
    throw new Error('Unknown tool');
  }
}
const definitions = [
  ['inbox', 'List requests that have not completed.', {}],
  ['read_request', 'Read messages, additions, attachments and cancellation state. The claimant acknowledges a revision with its current claim_token or a combined claim/read.', { id: 'string' }],
  ['renew_claim', 'Renew a current claim during long work and check additions_unread. Read additions before continuing; a cancelled request returns an error requiring work to stop.', { id: 'string', claim_token: 'string' }],
  ['read_attachment', 'Read attachment bytes as an embedded MCP resource (8 MiB max).', { id: 'string', attachment_id: 'string' }],
  ['start_thread', 'Create dedicated thread for a long normal-message request.', { id: 'string', claim_token: 'string', name: 'string' }],
  ...knowledgeDefinitions, ...policyDefinitions, ...diagnosticsDefinitions,
  ...operationDefinitions, ...messagingDefinitions, ...workflowDefinitions, ...collaborationDefinitions, ...conversationDefinitions
];
// Operation schemas are private implementation details, composed into the 13 public tools.
export const operationSchemas = definitions.map(([name, description, properties, optional = []]) => ({
  name, description, inputSchema: { type: 'object',
    properties: Object.fromEntries(Object.entries(properties).map(([key, type]) => [key, typeof type === 'object' ? type : { type }])),
    required: Object.keys(properties).filter(key => !optional.includes(key)), additionalProperties: false }
}));
export const toolDefinitions = compactToolDefinitions(operationSchemas).map(tool => ({ ...tool, securitySchemes: [{ type: 'oauth2', scopes: [OAUTH_SCOPE] }] }));
const bearerTools = toolDefinitions.map(tool => ({ ...tool, securitySchemes: [{ type: 'http', scheme: 'bearer' }] }));
const dualTools = toolDefinitions.map((tool,i)=>({...tool,securitySchemes:[...tool.securitySchemes,...bearerTools[i].securitySchemes]}));
export function toolsFor(env) { return env.MCP_AUTH==='both' ? dualTools : env.OAUTH_ISSUER ? toolDefinitions : bearerTools; }
const callableNames = new Set(toolDefinitions.map(t => t.name));
const diagnosticNames = new Set(diagnosticsDefinitions.map(d => d[0]));
const collaborationNames = new Set(collaborationDefinitions.map(d => d[0]));
const messagingNames = new Set(messagingDefinitions.map(d => d[0]));
const workflowNames = new Set(workflowDefinitions.map(d => d[0]));
const rpcError = (id,code,message) => ({jsonrpc:'2.0',id,error:{code,message}});
async function mcpResponse(input, context) {
  const batch = Array.isArray(input);
  if (batch && !input.length) return json(rpcError(null,-32600,'Invalid Request'));
  check(!batch || input.length<=32,'MCP batch exceeds 32 messages',413);
  const replies = [];
  let bytes = 0;
  // Run sequentially so one batch cannot fan out simultaneous writes. Keep
  // notifications silent and preserve each request's own ID and error.
  for (const rpc of batch ? input : [input]) {
    const validId = typeof rpc?.id==='string' || Number.isSafeInteger(rpc?.id);
    const envelope = rpc?.jsonrpc==='2.0' && (rpc.id===undefined || validId);
    const response = envelope && validId && rpc.method===undefined && (('result' in rpc)!==('error' in rpc));
    if (response) continue;
    let reply;
    if (!envelope || typeof rpc.method!=='string') reply=rpcError(null,-32600,'Invalid Request');
    else if (rpc.id===undefined) continue;
    else if (rpc.params!==undefined && (!rpc.params || typeof rpc.params!=='object' || Array.isArray(rpc.params))) {
      reply=rpcError(rpc.id,-32602,'Invalid params');
    } else if (bytes>=12*1024*1024) {
      reply=rpcError(rpc.id,-32000,'Batch response budget reached. Request was not run.');
    } else {
      try { reply=await mcpCall(rpc,context); }
      catch { reply=rpcError(rpc.id,-32603,'Internal error'); }
    }
    if (!batch) return json(reply);
    const encoded=JSON.stringify(reply);
    bytes+=new TextEncoder().encode(encoded).byteLength;
    replies.push(encoded);
  }
  if (!replies.length) return new Response(null,{status:202});
  return new Response('['+replies.join(',')+']',{headers:{'content-type':'application/json'}});
}

async function mcpCall(rpc,{bridge,env,ctx,oauthGrant}) {
  let result;
  if (rpc.method === 'initialize') result = { protocolVersion: '2025-03-26', capabilities: { tools: {}, ...(env.EVENTS_ENABLED === 'true' ? { events: {} } : {}) }, serverInfo: { name: (env.BRIDGE_AGENT || 'bridge') + '-bridge', version: BRIDGE_VERSION } };
  else if (rpc.method === 'ping') result = {};
  else if (['events/list', 'events/subscribe', 'events/unsubscribe'].includes(rpc.method)) {
    try { result = await new Events(env, fetch, oauthGrant).handle(rpc.method, rpc.params); }
    catch (error) { return { jsonrpc: '2.0', id: rpc.id, error: { code: error.rpcCode || -32603, message: error.rpcCode ? error.message : 'Internal error', ...(error.rpcData ? { data: error.rpcData } : {}) } }; }
  }
  else if (rpc.method === 'tools/list') result = { tools: toolsFor(env) };
  else if (rpc.method === 'tools/call') {
    let operation = 'unknown', status = 200;
    const started = now();
    try {
      check(callableNames.has(rpc.params?.name), 'Unknown tool');
      const canonical = resolveTool(rpc.params.name, rpc.params.arguments);
      operation = canonical.name;
      const output = await bridge.tool(rpc.params.name, rpc.params.arguments);
      if (output.handoff_id && ['handoff_request','team_request','finish_handoff','send_message'].includes(canonical.name)) {
        ctx.waitUntil(flushPeerOutbox(bridge, output.handoffs?.map(h => h.handoff_id) || output.handoff_id).finally(() =>
          ['handoff_request','team_request'].includes(canonical.name) && runOriginProgress(bridge, canonical.args.id)).catch(() => {}));
      } else if (!output.outcome && canonical.args.id && ['send_message','complete_request','acknowledge_request'].includes(canonical.name)) {
        ctx.waitUntil(runOriginProgress(bridge, canonical.args.id).catch(() => {}));
      }
      if (!output.outcome && output.source !== 'conversation' && (['configure_collaboration','claim_request','complete_request','finish_handoff','handoff_request','team_request','acknowledge_request'].includes(canonical.name) || (canonical.name === 'read_request' && output.claimed) || (canonical.name === 'send_message' && canonical.args.complete))) ctx.waitUntil(updateCollaborationMonitor(bridge, { throttle: true }).catch(() => {}));
      result = output?.content ? output : { content: [{ type: 'text', text: JSON.stringify(output) }] };
    } catch (error) {
      status = error.status || 500;
      result = { isError: true, content: [{ type: 'text', text: error.message }] };
    } finally {
      // Worker logs carry no tool arguments, credentials, request text or user-supplied labels.
      const id = rpc.params?.arguments?.id;
      console.info('bridge_tool', { agent: env.BRIDGE_AGENT, operation, status,
        request_id: /^(message|interaction):[1-9]\d{0,19}$/.test(id) ? id : null, duration_ms: now()-started });
    }
  } else return { jsonrpc: '2.0', id: rpc.id, error: { code: -32601, message: 'Method not found' } };
  return { jsonrpc: '2.0', id: rpc.id, result };
}

export default {
  async fetch(request, env, ctx) {
    // Do not share the per-invocation identity cache across Worker requests.
    env = {...env};
    const bridge = new Bridge(env, fetch, ctx);
    const path = new URL(request.url).pathname;
    try {
      if (path.startsWith('/files/uploads/')) { const response = await uploadRoute(bridge, request); if (response) return response; }
      if (path==='/mcp' && env.MCP_AUTH==='oauth') check(env.OAUTH_ISSUER, 'Missing OAuth issuer', 503);
      const oauth = new OAuth(env);
      const oauthResponse = env.OAUTH_ISSUER ? await oauth.route(request) : null;
      if (oauthResponse) return oauthResponse;
      let oauthGrant = null;
      if (path === '/mcp' && env.OAUTH_ISSUER) {
        if (env.MCP_AUTH!=='both' || !auth(request,env.MCP_TOKEN)) {
          oauthGrant = await oauth.authenticatedGrant(request);
          if (!oauthGrant) return oauth.challenge();
        }
        if (request.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
      }
      if (path === '/health') return json({ ok: true, version: BRIDGE_VERSION, mcp_tool_count: toolsFor(env).length, commands: await registrationHealth(bridge), discord_configured: discordConfigured(env), events_adapter: 'standard-webhooks', events_enabled: env.EVENTS_ENABLED === 'true' });
      if (path === '/interactions' && request.method === 'POST') {
        const response = await bridge.interaction(request);
        if (bridge.wakeAfterInteraction && env.EVENTS_ENABLED === 'true') ctx.waitUntil(bridge.events());
        return response;
      }
      if (path === '/internal/tick' && request.method === 'POST') {
        check(auth(request, env.POLL_TOKEN), 'Unauthorized', 401);
        await principal(env);
        return json(await runTick(bridge));
      }
      if (path === '/internal/trace' && request.method === 'GET') {
        check(auth(request, env.POLL_TOKEN), 'Unauthorized', 401);
        const query = new URL(request.url).searchParams, id=query.get('id'), channel=query.get('channel_id');
        check(id && /^[1-9]\d{0,19}$/.test(channel || ''), 'Both origin request and channel_id are required');
        return Response.json(await inspectRequestEvidence(bridge,id,false,channel), { headers:{'cache-control':'no-store'} });
      }
      if (path === '/internal/events' && request.method === 'GET') {
        check(auth(request, env.POLL_TOKEN), 'Unauthorized', 401);
        return json(await new Events(env).status());
      }
      if (path === '/internal/setup' && request.method === 'POST') {
        check(auth(request, env.POLL_TOKEN), 'Unauthorized', 401);
        await principal(env);
        return json(await bridge.setupDiscord(await request.json()));
      }
      if (path === '/mcp' && request.method === 'POST') {
        if (!env.OAUTH_ISSUER) check(auth(request, env.MCP_TOKEN), 'Unauthorized', 401);
        await principal(env);
        return await mcpResponse(await mcpJson(request), {bridge, env, ctx, oauthGrant});
      }
      return json({ error: 'Not found' }, 404);
    } catch (error) { return json({ error: error.status ? error.message : 'Internal error' }, error.status || 500); }
  },
  scheduled(event, env, ctx) { ctx.waitUntil(scheduledTick(event, {...env}, ctx)); }
};

const directStage = (_name,run)=>run();
export async function scheduledTick(_event, env, ctx, stage=directStage) {
  const bridge = new Bridge(env, fetch, ctx);
  await stage('identity',()=>principal(env));
  if (env.BRIDGE_COMMAND_REVISION && isCommandOwner(env)) ctx.waitUntil(ensureBridgeCommand(bridge));
  if (env.OAUTH_ISSUER && new Date().getUTCMinutes() === 0) {
    await stage('oauth',()=>new OAuth(env).cleanup());
  }
  await runTick(bridge,stage);
}

async function runTick(bridge,stage=directStage) {
  let poll, collaboration, schedules;
  try {
    poll = await stage('poll',()=>bridge.poll());
  } finally {
    try {
      collaboration = await stage('collaboration',()=>runCollaboration(bridge));
    } finally {
      try {
        await stage('events',()=>bridge.events());
      } finally {
        schedules = await stage('schedules',()=>runSchedules(bridge));
      }
    }
  }
  return { poll, schedules, collaboration };
}
