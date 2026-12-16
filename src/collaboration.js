import { textFor, alertText } from './language.js';
import { handoffFooter, isHandoffFooter } from './discord-footers.js';
import { stopHandoffAtOrigin } from './requests.js';
import { allowedUsers, scopeId } from './scope.js';
import { principal } from './events.js';
import { sha, sendPayload } from './files.js';
import { peerFileSchema, stagePeerFiles, discardPeerFiles, readyPeerFiles } from './peer-files.js';
import { conversationStatus, expireConversations } from './conversation.js';
import { collaborationOverview, updateCollaborationMonitor } from './collaboration-monitor.js';
import { checkChannel, messagingTool } from './messaging.js';
import { performOperation } from './operations.js';
import { collaborationProfile, collaborationEnabled } from './routing.js';
import { runOriginProgress } from './origin-progress.js';
import { syncTaskControls } from './workflow.js';
import { acceptedPublicationJob, publicationReceipt } from './delegated-delivery.js';
import { teamLead, yieldDuplicate, taskCheckpoint, taskDeadline, teamWorkDefinitions } from './team-work.js';

const check = (ok, message, status = 400) => { if (!ok) throw Object.assign(new Error(message), { status }); };
const str = { type: 'string' }, claim = { id: str, claim_token: str };
const TTL = 60 * 60 * 1000;
const handoffArgs = { ...claim, role: {type:'string',maxLength:64}, deadline_at: {type:'string'}, task: { type: 'string', minLength: 1, maxLength: 3000 }, files: peerFileSchema, attachment_ids: {type:'array',maxItems:10,items:str}, round_key: {type:'string',maxLength:64}, max_rounds: {type:'integer',minimum:1}, delivery_channel_id: {type:'string',pattern:'^[1-9][0-9]{0,19}$'} };
const optionalHandoffArgs = ['files','attachment_ids','round_key','max_rounds','delivery_channel_id','role','deadline_at'];
const reviewOutcomes = ['approve','changes_requested','blocked'];
export const collaborationDefinitions = [
  ['configure_collaboration', 'Configure routing on this agent. The room setup agent can create dedicated channels and #bridge. Other participants can register the existing channels. Existing handoffs still settle when routing is disabled.', { enabled: { type: 'boolean' }, create_channels: { type: 'boolean' } }],
  ['collaboration_status', 'Read this agent’s work phases, participating agents, review rounds, timings, transport and dashboard health.', {}],
  ...teamWorkDefinitions,
  ['handoff_request', 'Delegate through #bridge and wait. Set recipient to a configured agent. Optional role, deadline_at (ISO with timezone), files, attachment_ids, round_key, max_rounds and delivery_channel_id.', {...handoffArgs,recipient:str}, [...optionalHandoffArgs,'recipient']],
  ['team_request', 'Start a team task with members [{agent,task?,role?}]. With parallel mode (default), work while members handle their assignments. With sequential mode, each member receives the preceding results in order. Save local work through progress(checkpoint).', {...handoffArgs,members:{type:'array',minItems:1,items:{type:'object',properties:{agent:str,task:{type:'string',maxLength:3000},role:{type:'string',maxLength:64}},required:['agent'],additionalProperties:false}}, mode:{type:'string',enum:['parallel','sequential']}}, [...optionalHandoffArgs,'mode','members','task']],
  ['finish_handoff', 'Return a result and optional files to the originating agent through #bridge. Use attachment_ids only for files on this delegated request, or files for real base64/local uploads. No user-facing message is sent. The parent resumes and decides whether to review again within its fixed budget or answer. Reuse identical content on retries.', { ...claim, review:{type:'string',enum:reviewOutcomes}, result: { type: 'string', minLength: 1, maxLength: 3000 }, files: peerFileSchema, attachment_ids: {type:'array',maxItems:10,items:str} }, ['files','attachment_ids','review']],
  ['acknowledge_request', 'For a normal-message request that needs no textual answer, add a reaction to the original user message and complete it without posting a message. Use only when no answer, deliverable, failure explanation or clarification is needed. Cannot finish a slash command, delegated request, or a request with a progress/final message. Requires live claim and read additions.', { ...claim, emoji: { type: 'string', enum: ['✅', '👍', '🙏'] } }]
];

export async function transportChannel(bridge) {
  return (await bridge.sql("SELECT channel_id FROM agent_channels WHERE name='bridge' AND state='ready'").first())?.channel_id || null;
}
function metadata(bridge, row, id, kind, expires, channel, round, maxRounds, recipient) {
  const profile = collaborationProfile(bridge.env);
  return { v: 2, id, kind, from: profile.self, to: recipient || profile.peer, owner: row.user_id,
    channel, parent: row.id, origin_message: row.message_id || row.id.slice('interaction:'.length), expires,
    origin_channel: row.channel_id, round, max_rounds: maxRounds };
}
function envelope(bridge,meta, text) {
  const t=textFor(bridge.env);
  return { content: '', allowed_mentions: { parse: [], replied_user: false }, embeds: [{
    title: `${meta.from} → ${meta.to} · ${meta.kind === 'task' ? t('Handoff','作業の引き継ぎ') : meta.kind === 'result' ? t('Result','作業結果') : t('Stop handoff','引き継ぎの停止')}`,
    description: text, footer: { text: handoffFooter }, fields: [{ name: 'bridge', value: JSON.stringify(meta) }]
  }] };
}
function enqueue(bridge, meta, text) {
  return bridge.sql('INSERT OR IGNORE INTO peer_outbox(id,handoff_id,kind,channel_id,payload) VALUES(?,?,?,?,?)',
    `${meta.id}:${meta.kind}`, meta.id, meta.kind, meta.channel, JSON.stringify(envelope(bridge,meta, text)));
}
async function deferPeerTask(bridge, meta, message) {
  const held = { id: message.id, author: message.author, embeds: message.embeds, attachments: message.attachments || [] };
  await bridge.sql(`INSERT OR IGNORE INTO deferred_peer_tasks
    SELECT ?,?,?,?,?,? WHERE NOT EXISTS(SELECT 1 FROM peer_jobs WHERE id=?) AND NOT EXISTS(SELECT 1 FROM peer_cancellations WHERE id IN (?,?))`,
    meta.id, await principal(bridge.env), scopeId(bridge.env), meta.channel, JSON.stringify(held), meta.expires, meta.id, meta.id,meta.from+':'+meta.id).run();
}
function reawaken(bridge, parentId) {
  // Reset the prior event's delivery state only when the preceding parent UPDATE succeeded.
  return bridge.sql(`INSERT INTO outbox(id,subscription_id,next_at,generation)
    SELECT r.id,s.id,r.ready_at,1 FROM requests r JOIN subscriptions s
    ON s.principal_id=r.principal_id AND s.channel_id=r.scope_channel_id AND s.user_id=r.user_id
    WHERE r.id=? AND changes()=1 AND r.status='pending' AND r.cancelled_at IS NULL AND s.active=1 AND s.expires_at>?
    ON CONFLICT(id,subscription_id) DO UPDATE SET delivered_at=NULL,attempts=0,next_at=excluded.next_at,lease_until=0,failed_reason=NULL,generation=outbox.generation+1`, parentId, Date.now());
}
async function agentChannels(bridge) {
  check(bridge.env.DISCORD_CHANNEL_MODE === 'guild', 'Collaboration requires server-wide mode');
  const catalog = await bridge.discord(`/guilds/${bridge.env.DISCORD_GUILD_ID}/channels`), result = [];
  const profile = collaborationProfile(bridge.env);
  const creator = bridge.env.CHANNEL_SETUP_AGENT;
  for (const name of [...Object.keys(profile.agents),'bridge']) {
    const matches = catalog.filter(c => c.name === name && c.type === 0 && (!c.guild_id || c.guild_id === bridge.env.DISCORD_GUILD_ID));
    check(matches.length <= 1, `Multiple #${name} channels exist; choose one manually before setup`, 409);
    const prior = await bridge.sql('SELECT * FROM agent_channels WHERE name=?', name).first();
    if (matches.length) {
      await bridge.sql("INSERT INTO agent_channels VALUES(?,'ready',?) ON CONFLICT(name) DO UPDATE SET state='ready',channel_id=excluded.channel_id", name, matches[0].id).run();
      result.push({ name, channel_id: matches[0].id, created: false }); continue;
    }
    // Channel creation has no Discord idempotency key. Never blindly retry an uncertain POST.
    check(profile.self === creator, `Create the dedicated channels with ${creator[0].toUpperCase()+creator.slice(1)} first`, 409);
    check(!prior, `Creation of #${name} needs manual reconciliation; no duplicate was created`, 409);
    const reserved = await bridge.sql("INSERT OR IGNORE INTO agent_channels VALUES(?,'creating',NULL)", name).run();
    check(reserved.meta.changes, `Creation of #${name} is in progress`, 409);
    let channel;
    try {
      channel = await bridge.discord(`/guilds/${bridge.env.DISCORD_GUILD_ID}/channels`, {
        method: 'POST', body: JSON.stringify({ name, type: 0, topic: name === 'bridge' ? textFor(bridge.env)('Handoffs, progress and alerts. Send tasks in the original channel.','エージェント間の引き継ぎ、進捗一覧、異常通知。通常の依頼は元のチャンネルへ。') : textFor(bridge.env)(`Tasks for ${name}. Mention a bot to select it.`,`${name} 専用。メンションで担当を指定できます。`) })
      });
    } catch (error) {
      if ([400, 401, 403, 404, 405, 429].includes(error.discordStatus)) await bridge.sql("DELETE FROM agent_channels WHERE name=? AND state='creating' AND channel_id IS NULL", name).run();
      throw error;
    }
    check(/^[1-9][0-9]{0,19}$/.test(channel?.id || ''), 'Discord returned no channel ID', 502);
    await bridge.sql("UPDATE agent_channels SET state='ready',channel_id=? WHERE name=?", channel.id, name).run();
    result.push({ name, channel_id: channel.id, created: true });
  }
  return result;
}
function requestedMembers(profile,args,team) {
  const fallback = profile.peer;
  const input = team && args.members!==undefined ? args.members : [{agent:!team && args.recipient!==undefined ? args.recipient : fallback}];
  check(Array.isArray(input) && input.length>0, 'Select at least one recipient');
  const members=[], seen=new Set();
  for (const item of input) {
    check(item && Object.hasOwn(profile.agents,item.agent) && item.agent!==profile.self,
      'Choose a configured recipient: '+Object.keys(profile.agents).filter(key=>key!==profile.self).join(', '));
    const task=item.task ?? args.task, role=item.role ?? args.role;
    check(typeof task==='string' && task.trim() && task.length<=3000,'Task must contain 1–3000 characters');
    check(role===undefined || (typeof role==='string' && role.trim() && role.length<=64),'Role must be 1–64 characters');
    if (seen.has(item.agent)) {
      const prior=members.find(m=>m.recipient===item.agent);
      check(prior.task===task && prior.role===role,'Conflicting assignments for the same agent');
      continue;
    }
    seen.add(item.agent); members.push({recipient:item.agent,task,role});
  }
  if ((args.mode ?? 'parallel')==='parallel') members.sort((a,b)=>a.recipient.localeCompare(b.recipient));
  return members;
}
function dispatchResult(group,profile,mode,row,replay) {
  const first=group[0], pending=group.some(m=>['scheduled','waiting'].includes(m.state));
  return {handoff_id:first.id, handoffs:group.map(m=>({handoff_id:m.id,agent:m.recipient || profile.peer,state:m.state})),
    peers:group.map(m=>m.recipient || profile.peer),state:pending ? 'waiting' : first.state,peer:first.recipient || profile.peer,round:first.round_no,max_rounds:first.max_rounds,expires_at:first.expires_at,
    mode,...(replay ? {already_queued:true} : {}),stop_current_work:pending && (mode!=='parallel' || row.status==='waiting_peer')};
}
export async function collaborationTool(bridge, name, args, scopedRow) {
  if (name === 'acknowledge_request') {
    const row = scopedRow || await bridge.get(args.id);
    check(!JSON.parse(row.payload).team_active, 'Peer is still working', 409);
    check(['✅', '👍', '🙏'].includes(args.emoji), 'Invalid completion reaction');
    check(row.principal_id === await principal(bridge.env), 'Delegation requires the original request principal', 403);
    check(row.source === 'message' && row.message_id && !row.reply_id && !row.progress_id, 'This request needs normal completion, not a reaction-only acknowledgement', 409);
    check(!row.cancelled_at && row.revision === row.read_revision, 'Request cancelled or additions unread', 409);
    if (row.status === 'done') return { completed: true, already_completed: true };
    check(!await bridge.sql("SELECT 1 FROM request_actions WHERE request_id=? AND state IN ('sending','failed')", row.id).first(), 'An operation is unresolved; do not acknowledge success', 409);
    await performOperation(bridge, 'set_reaction', { ...args, target: 'request', added: true }, row);
    await messagingTool(bridge, 'complete_request', args);
    return { completed: true, reaction: args.emoji, message_sent: false };
  }
  if (name === 'task_checkpoint') {
    const row = scopedRow || await bridge.get(args.id);
    return taskCheckpoint(bridge, row, args);
  }
  const profile = collaborationProfile(bridge.env);
  check(profile, 'Collaboration peer is not configured', 503);
  if (name === 'configure_collaboration') {
    check(typeof args.enabled === 'boolean' && typeof args.create_channels === 'boolean', 'Invalid configuration');
    const channels = args.create_channels ? await agentChannels(bridge) : [];
    await bridge.sql('UPDATE collaboration_config SET enabled=? WHERE id=1', args.enabled ? 1 : 0).run();
    return { enabled: args.enabled, self: profile.self, channels, configure_peer_separately: true };
  }
  if (name === 'collaboration_status') return {
    ...await collaborationOverview(bridge),
    conversation: await conversationStatus(bridge),
    enabled: await collaborationEnabled(bridge), self: profile.self, peer: profile.peer,agents:Object.keys(profile.agents),
    channels: (await bridge.sql('SELECT * FROM agent_channels ORDER BY name').all()).results,
    handoffs: (await bridge.sql(`SELECT h.id,h.parent_id,h.recipient,h.position,h.series,h.state,h.created_at,h.expires_at,h.round_no,h.max_rounds,h.returned_at,(SELECT sent_at FROM peer_outbox WHERE id=h.id||':task') AS task_sent_at FROM handoffs h JOIN requests r ON r.id=h.parent_id
      WHERE r.scope_channel_id=? AND r.principal_id=? ORDER BY h.created_at DESC LIMIT 50`, scopeId(bridge.env), await principal(bridge.env)).all()).results,
    transport: (await bridge.sql("SELECT handoff_id,kind,state,attempts,last_error FROM peer_outbox WHERE state!='sent' ORDER BY rowid DESC LIMIT 50").all()).results,
    deferred_tasks: (await bridge.sql('SELECT COUNT(*) AS n FROM deferred_peer_tasks WHERE principal_id=? AND scope_channel_id=? AND expires_at>?', await principal(bridge.env), scopeId(bridge.env), Date.now()).first()).n
  };
  const row = scopedRow || await bridge.get(args.id);
  if (name === 'handoff_request' || name === 'team_request') {
    const team = name === 'team_request', mode = team ? args.mode ?? 'parallel' : 'sequential';
    check(['parallel','sequential'].includes(mode), 'Invalid team mode');
    check(await collaborationEnabled(bridge), 'Enable collaboration on participating Bridges first', 409);
    check(row.principal_id === await principal(bridge.env), 'Delegation requires the original request principal',403);
    const payload = JSON.parse(row.payload), interaction = row.source==='interaction' && row.user_id===bridge.env.DISCORD_USER_ID &&
      payload.application_id===bridge.env.DISCORD_APPLICATION_ID && /^interaction:[1-9][0-9]{0,19}$/.test(row.id);
    check(interaction || (row.source==='message' && /^[1-9][0-9]{0,19}$/.test(row.message_id || '')),
      'Only original normal-message requests or the owner’s signed /task can delegate; nested handoffs are disabled',409);
    check(!row.cancelled_at, 'Request was cancelled',409);

    const parallel = mode==='parallel', deadline = taskDeadline(args.deadline_at);
    const key = args.round_key ?? 'initial';
    check(typeof key==='string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(key), 'Use a stable round_key of 1–64 ASCII characters');
    const history = (await bridge.sql('SELECT * FROM handoffs WHERE parent_id=? ORDER BY round_no,position', row.id).all()).results;
    const maxRounds = history[0]?.max_rounds ?? args.max_rounds ?? 1;
    check(Number.isSafeInteger(maxRounds) && maxRounds>=1 && (args.max_rounds===undefined || args.max_rounds===maxRounds),'Review budget must be a positive integer fixed by the first call',409);
    check(args.delivery_channel_id===undefined || (typeof args.delivery_channel_id==='string' && /^[1-9][0-9]{0,19}$/.test(args.delivery_channel_id)), 'Invalid delegated destination');
    const prior = history.filter(h=>h.request_key===key);
    const explicit = args.members!==undefined || args.recipient!==undefined;
    // An implicit target is immutable across registry/default changes on a replay.
    const members = prior.length && !explicit ? prior : requestedMembers(profile,args,team);
    // Retain the former digest for replay of pre-upgrade calls without explicit routing.
    const fingerprint = [args.task,args.attachment_ids || [],args.files || [],maxRounds,...(args.delivery_channel_id ? [args.delivery_channel_id] : []),
      ...(team || args.role || deadline!==null ? [{team,mode,role:args.role,deadline}] : []),
      ...(args.members!==undefined || args.recipient!==undefined ? [members] : [])];
    const inputHash = await sha(JSON.stringify(fingerprint));

    if (prior.length) {
      check(prior[0].input_hash===inputHash,'Existing round content is immutable; use a new round_key only after the result returns',409);
      return dispatchResult(prior,profile,mode,row,true);
    }
    const round = (history.at(-1)?.round_no || 0)+1;
    check(round<=maxRounds && history.every(h=>!['waiting','scheduled'].includes(h.state)), 'Review limit reached or preceding round has not returned or settled',409);
    const stamp = Date.now(), expires = history[0]?.expires_at ?? Math.min(deadline ?? stamp+TTL,row.deadline_at ?? Infinity);
    check(deadline===null || deadline===expires,history.length ? 'The first handoff fixes the deadline' : 'A handoff cannot outlast its task deadline',409);
    check(expires>stamp,'Review deadline has expired',409);
    check(row.status==='claimed' && row.claim_token===args.claim_token && row.lease_until>stamp && row.revision===row.read_revision,'Valid claim and read additions required',409);
    if (payload.explicit_task) {
      await syncTaskControls(bridge,row);
      const current = await bridge.get(row.id);
      check(!current.cancelled_at && current.revision===row.revision,'Original request stopped or received additions before delegation',409);
    }
    const channel = await transportChannel(bridge);
    check(channel,'Prepare #bridge on all participating agents before delegating',409);
    await checkChannel(bridge,channel);
    if (args.delivery_channel_id) {
      check(row.user_id===bridge.env.DISCORD_USER_ID,'Only the owner can delegate publication to another channel',403);
      const target = await checkChannel(bridge,args.delivery_channel_id);
      check(target.id!==channel && target.parent_id!==channel,'Use a user-facing destination outside #bridge',409);
    }
    if (team) {
      const source=payload.message;
      check(interaction || (source?.id===row.message_id && source.author?.id===row.user_id && !source.author.bot && !source.webhook_id &&
        !source.author.system && !source.message_snapshots?.length && source.message_reference?.type!==1),'A team task requires the original user’s own Discord message',403);
      const lead=await teamLead(bridge,row);
      if (lead!==profile.self) return yieldDuplicate(bridge,row,args.claim_token,lead);
    }
    const group = members.map((member,position)=>({...member,position,id:crypto.randomUUID(),round_no:round,max_rounds:maxRounds,expires_at:expires,
      state:!parallel && position>0 ? 'scheduled' : 'waiting'}));
    const files = await stagePeerFiles(bridge,row,args,expires);
    try {
      check(expires>Date.now(),'Review deadline expired while staging attachments',409);
      const statements = [];
      const first = group[0].id;
      for (const member of group) {
        const guard = member.position===0 ? `id=? AND status='claimed' AND claim_token=? AND lease_until>? AND cancelled_at IS NULL AND revision=read_revision
          AND (thread_state IS NULL OR thread_state='created') AND (SELECT COALESCE(MAX(round_no),0) FROM handoffs WHERE parent_id=requests.id)=?
          AND NOT EXISTS(SELECT 1 FROM handoffs WHERE parent_id=requests.id AND state IN ('waiting','scheduled'))
          AND NOT EXISTS(SELECT 1 FROM request_actions WHERE request_id=requests.id AND state IN ('sending','failed'))`
          : 'id=? AND EXISTS(SELECT 1 FROM handoffs WHERE id=?)';
        statements.push(bridge.sql(`INSERT OR IGNORE INTO handoffs(id,parent_id,channel_id,task,state,created_at,expires_at,round_no,max_rounds,request_key,input_hash,recipient,position,series)
          SELECT ?,id,?,?,?,?,?,?,?,?,?,?,?,? FROM requests WHERE ${guard}`,
          member.id,channel,member.task,member.state,stamp,expires,round,maxRounds,key,inputHash,member.recipient,member.position,members.length>1 ? mode : 'single',
          row.id,...(member.position===0 ? [args.claim_token,Date.now(),round-1] : [first])));
        const meta = metadata(bridge,row,member.id,'task',expires,channel,round,maxRounds,member.recipient);
        if (args.delivery_channel_id) meta.delivery={channel_id:args.delivery_channel_id};
        if (member.role) meta.role=member.role;
        statements.push(bridge.sql(`INSERT INTO peer_outbox(id,handoff_id,kind,channel_id,payload,files,state)
          SELECT ?,?,'task',?,?,?,? WHERE EXISTS(SELECT 1 FROM handoffs WHERE id=?)`,
          member.id+':task',member.id,channel,JSON.stringify(envelope(bridge,meta,member.task)),JSON.stringify(files),member.state==='scheduled'?'held':'queued',member.id));
      }
      statements.push(bridge.sql(`UPDATE requests SET input_revision=COALESCE(input_revision,revision),
        status=CASE WHEN ? THEN status ELSE 'waiting_peer' END,claim_token=CASE WHEN ? THEN claim_token END,lease_until=CASE WHEN ? THEN lease_until ELSE 0 END,
        payload=CASE WHEN ? THEN json_set(payload,'$.team_task',1,'$.team_active',?) WHEN ? THEN json_set(payload,'$.team_task',1) ELSE payload END
        WHERE id=? AND EXISTS(SELECT 1 FROM handoffs WHERE id=?)`,+parallel,+parallel,+parallel,+parallel,first,+team,row.id,first));
      const [saved] = await bridge.db.batch(statements);
      if (!saved.meta.changes) {
        const concurrent = (await bridge.sql('SELECT * FROM handoffs WHERE parent_id=? AND request_key=? ORDER BY position',row.id,key).all()).results;
        if (concurrent.length && concurrent[0].input_hash===inputHash) {
          await discardPeerFiles(bridge,files);
          return dispatchResult(concurrent,profile,mode,row,true);
        }
        check(false,'Claim expired, additions unread, or another round/action won the race',409);
      }
    } catch (error) { await discardPeerFiles(bridge,files); throw error; }
    return dispatchResult(group,profile,mode,row,false);
  }
  if (name === 'finish_handoff') {
    const job = await bridge.sql('SELECT * FROM peer_jobs WHERE request_id=?', row.id).first();
    check(job && row.source === 'handoff', 'Not a delegated request', 409);
    check(typeof args.result === 'string' && args.result.trim() && args.result.length <= 3000, 'Result must contain 1–3000 characters');
    check(args.review === undefined || reviewOutcomes.includes(args.review), 'Invalid review outcome');
    const inputHash = await sha(JSON.stringify([args.result, args.attachment_ids || [], args.files || [], ...(args.review ? [args.review] : [])]));
    const previous = await bridge.sql('SELECT payload FROM peer_outbox WHERE id=?', `${job.id}:result`).first();
    if (previous) {
      const stored = JSON.parse(previous.payload);
      check(stored._input_hash === inputHash, 'Result is immutable once queued', 409);
      return { completed: true, already_queued: true, handoff_id: job.id };
    }
    check(!row.cancelled_at && job.expires_at > Date.now(), 'Delegation cancelled or expired', 409);
    check(row.status === 'claimed' && row.claim_token === args.claim_token && row.lease_until > Date.now() && row.revision === row.read_revision, 'Valid claim and read additions required', 409);
    const received = JSON.parse(job.metadata);
    const meta = { ...received, kind: 'result', from: profile.self, to: received.from };
    if (args.review) meta.review = args.review;
    const publication = await publicationReceipt(bridge, row);
    if (publication.count) meta.publication = publication;
    check(meta.v === 2 && meta.channel === await transportChannel(bridge), 'Handoff must use the configured #bridge channel', 409);
    const files = await stagePeerFiles(bridge, row, args, job.expires_at);
    const readRevision = JSON.parse(row.payload).origin_read_revision;
    try {
      check(job.expires_at > Date.now(), 'Delegation expired while staging attachments', 409);
      const origin = await bridge.ctx?.readHandoffOrigin?.(row.id, {stateOnly:true});
      check(origin && !origin.handoff_stopped && origin.handoff_state === 'waiting', 'Original request is unavailable or stopped', 409);
      check(origin.revision === readRevision, 'Original request additions must be read with the current claim_token before returning', 409);
      const payload = { ...envelope(bridge,meta, args.result), _input_hash: inputHash, _origin_revision: readRevision };
      const results = await bridge.db.batch([
        bridge.sql(`INSERT INTO peer_outbox(id,handoff_id,kind,channel_id,payload,files)
          SELECT ?,?,'result',?,?,? FROM requests WHERE id=? AND status='claimed' AND claim_token=? AND lease_until>?
          AND cancelled_at IS NULL AND revision=read_revision AND revision=? AND json_extract(payload,'$.origin_read_revision')=?
          AND NOT EXISTS(SELECT 1 FROM request_actions WHERE request_id=requests.id AND state IN ('sending','failed'))
          AND (SELECT COUNT(*) FROM message_sends WHERE request_id=requests.id AND principal_id=requests.principal_id)=?
          AND NOT EXISTS(SELECT 1 FROM message_sends WHERE request_id=requests.id AND principal_id=requests.principal_id AND state!='sent')`,
          `${job.id}:result`, job.id, row.channel_id, JSON.stringify(payload), JSON.stringify(files), row.id, args.claim_token, Date.now(),
          row.revision, readRevision, publication.count),
        bridge.sql("UPDATE requests SET status='done',completed_at=?,claim_token=NULL,lease_until=0 WHERE id=? AND EXISTS(SELECT 1 FROM peer_outbox WHERE id=?)", Date.now(), row.id, `${job.id}:result`)
      ]);
      check(results[0].meta.changes, 'Claim expired, additions unread, or publication changed while returning', 409);
    } catch (error) { await discardPeerFiles(bridge, files); throw error; }
    return { completed: true, result_queued: true, handoff_id: job.id };
  }
  throw new Error('Unknown collaboration tool');
}

async function parseEnvelope(bridge, channel, message) {
  const profile = collaborationProfile(bridge.env);
  if (!profile || !profile.bots.includes(message.author?.id) || message.author.id===profile.selfBot || !message.author.bot || message.webhook_id || message.embeds?.length !== 1) return null;
  const embed = message.embeds[0];
  if (!isHandoffFooter(embed?.footer?.text) || embed.fields?.length !== 1 || embed.fields[0]?.name !== 'bridge' || typeof embed.fields[0].value !== 'string' || embed.fields[0].value.length > 1024) return null;
  let meta; try { meta = JSON.parse(embed.fields[0].value); } catch { return null; }
  const fields = 'channel,expires,from,id,kind,max_rounds,origin_channel,origin_message,owner,parent,round,to,v';
  if (!meta || Object.keys(meta).filter(k => !['delivery','publication','role','review'].includes(k)).sort().join(',') !== fields || meta.v !== 2 ||
      !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(meta.id) || !['task', 'result', 'cancel'].includes(meta.kind) ||
      !Object.hasOwn(profile.agents,meta.from) || profile.agents[meta.from]!==message.author.id || meta.to !== profile.self || meta.channel !== channel || !allowedUsers(bridge.env).includes(meta.owner) ||
      typeof meta.parent !== 'string' || meta.parent.length > 100 || !Number.isSafeInteger(meta.expires) || !Number.isFinite(new Date(meta.expires).valueOf()) ||
      !/^[1-9][0-9]{0,19}$/.test(meta.origin_message || '') ||
      typeof embed.description !== 'string' || !embed.description.trim() || embed.description.length > 3000 ||
      !/^[1-9][0-9]{0,19}$/.test(message.id || '')) return null;
  if (meta.review !== undefined && (meta.kind !== 'result' || !reviewOutcomes.includes(meta.review))) return null;
  if (meta.role !== undefined && (typeof meta.role !== 'string' || !meta.role.trim() || meta.role.length > 64)) return null;
  if (meta.delivery !== undefined && (!meta.delivery || Object.keys(meta.delivery).join(',') !== 'channel_id' || !/^[1-9][0-9]{0,19}$/.test(meta.delivery.channel_id) || meta.owner !== bridge.env.DISCORD_USER_ID)) return null;
  if (meta.publication !== undefined && (meta.kind !== 'result' || !meta.publication ||
      Object.keys(meta.publication).sort().join(',') !== 'count,digest' || !Number.isSafeInteger(meta.publication.count) || meta.publication.count < 1 ||
      typeof meta.publication.digest !== 'string' || !/^[a-f0-9]{64}$/.test(meta.publication.digest))) return null;
  if (channel !== await transportChannel(bridge) || !/^[1-9][0-9]{0,19}$/.test(meta.origin_channel || '') || !Number.isSafeInteger(meta.round) || !Number.isSafeInteger(meta.max_rounds) || meta.round < 1 || meta.round > meta.max_rounds) return null;
  const attachments = message.attachments || [];
  if (!Array.isArray(attachments) || attachments.length > 10 || attachments.some(a => !/^[1-9][0-9]{0,19}$/.test(a.id || '') || !Number.isSafeInteger(a.size) || a.size < 1) || attachments.reduce((n,a)=>n+a.size,0)>25*1024*1024) return null;
  return { meta, text: embed.description, attachments };
}
export async function ingestPeer(bridge, channel, message, onReady) {
  const parsed = await parseEnvelope(bridge, channel, message);
  if (!parsed) return false;
  const { meta, text, attachments } = parsed, stamp = Date.now();
  if (meta.kind === 'task') {
    if (meta.expires <= stamp) return false;
    if (await bridge.sql('SELECT id FROM peer_cancellations WHERE id IN (?,?)', meta.id,meta.from+':'+meta.id).first()) return false;
    const prior = await bridge.sql('SELECT id FROM peer_jobs WHERE id=?', meta.id).first();
    if (prior) return false;
    // Save before advancing the Discord cursor; do not block unrelated messages/channels.
    if (!await collaborationEnabled(bridge)) {
      await deferPeerTask(bridge, meta, message);
      return false;
    }
    const id = `message:${message.id}`, owner = await principal(bridge.env);
    const payload = { message: { ...message, content: text, attachments, embeds: [] }, context: [],
      handoff: { ...meta, expires_at: meta.expires } };
    const results = await bridge.db.batch([
      bridge.sql(`INSERT OR IGNORE INTO requests(id,source,channel_id,message_id,user_id,payload,created_at,scope_channel_id,principal_id,intake_received_at)
        SELECT ?,'handoff',?,?,?,?,?,?,?,? WHERE (SELECT enabled FROM collaboration_config WHERE id=1)=1 AND NOT EXISTS(SELECT 1 FROM peer_jobs WHERE id=?) AND NOT EXISTS(SELECT 1 FROM peer_cancellations WHERE id IN (?,?))`, id, channel, message.id, meta.owner, JSON.stringify(payload), stamp, scopeId(bridge.env), owner, stamp, meta.id, meta.id,meta.from+':'+meta.id),
      bridge.sql('INSERT OR IGNORE INTO peer_jobs(id,request_id,parent_id,channel_id,expires_at,fingerprint,metadata) SELECT ?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM requests WHERE id=?)', meta.id, id, meta.parent, channel, meta.expires, await sha(JSON.stringify(parsed)), JSON.stringify(meta), id)
    ]);
    if (!results[0].meta.changes) { await deferPeerTask(bridge,meta,message); return false; }
    if (bridge.ctx?.readHandoffOrigin) {
      const origin=await bridge.ctx.readHandoffOrigin(id,{stateOnly:true,refreshControls:true});
      if (await stopHandoffAtOrigin(bridge,{id},origin)) return false;
    }
    return true;
  }
  if (meta.kind === 'cancel') {
    await bridge.db.batch([
      bridge.sql('INSERT OR IGNORE INTO peer_cancellations VALUES(?,?,?,?)', meta.from+':'+meta.id, meta.parent, channel, meta.owner),
      bridge.sql("DELETE FROM deferred_peer_tasks WHERE id=? AND json_extract(message,'$.author.id')=?",meta.id,message.author.id),
      bridge.sql(`UPDATE requests SET cancelled_at=?,claim_token=NULL,lease_until=0 WHERE status!='done' AND user_id=? AND scope_channel_id=?
        AND id IN (SELECT request_id FROM peer_jobs WHERE id=? AND parent_id=? AND channel_id=? AND json_extract(metadata,'$.from')=?)`, stamp, meta.owner, scopeId(bridge.env), meta.id, meta.parent, channel,meta.from)
    ]);
    return false;
  }
  const parent = await bridge.sql(`SELECT r.* FROM requests r JOIN handoffs h ON h.parent_id=r.id
    WHERE h.id=? AND h.state='waiting' AND h.expires_at>? AND r.id=? AND h.channel_id=? AND r.user_id=? AND r.scope_channel_id=?`,
    meta.id, stamp, meta.parent, channel, meta.owner, scopeId(bridge.env)).first();
  if (!parent) return false;
  const dispatched = await bridge.sql('SELECT payload FROM peer_outbox WHERE id=?', `${meta.id}:task`).first();
  const assignment = dispatched && JSON.parse(JSON.parse(dispatched.payload).embeds[0].fields[0].value);
  if (assignment?.to!==meta.from || assignment.from!==meta.to || meta.role!==assignment.role ||
      assignment.parent!==meta.parent || assignment.origin_message!==meta.origin_message || assignment.origin_channel!==meta.origin_channel ||
      assignment.expires!==meta.expires || assignment.round!==meta.round || assignment.max_rounds!==meta.max_rounds) return false;
  const delivery = assignment?.delivery;
  if (JSON.stringify(meta.delivery || null) !== JSON.stringify(delivery || null)) return false;
  const verified = meta.publication ? await bridge.ctx?.verifyPublication?.(meta) : [];
  if (!verified) return false;
  const publications = verified.map(receipt => ({ ...receipt, agent: meta.from,
    url: `https://discord.com/channels/${bridge.env.DISCORD_GUILD_ID}/${receipt.channel_id}/${receipt.message_id}` }));
  const marker = `handoff-result:${meta.id}`, addition = JSON.stringify({ id: message.id, author: message.author,
    content: `[${textFor(bridge.env)('Result from '+meta.from,meta.from+'からの引き継ぎ結果')}]\n${text}${publications.map(p => `\n[${textFor(bridge.env)('Posted. Do not post again.','投稿済み・再投稿不要')}] ${p.url}`).join('')}`,
    attachments, _bridge_source: 'handoff_result', ...(meta.review ? {_bridge_review:meta.review} : {}), ...(publications.length ? { _bridge_publication: publications } : {}) });
  const applied=await bridge.db.batch([
    bridge.sql("UPDATE handoffs SET state='returned',result=?,review=?,returned_at=? WHERE id=? AND state='waiting' AND expires_at>?", text, meta.review ?? null, stamp, meta.id, stamp),
    ...addPeerOutcome(bridge, parent.id, meta.id, 'returned', marker, channel, addition, stamp),
    reawaken(bridge, parent.id)
  ]);
  if (applied[1].meta.changes && meta.review!=='blocked' && bridge.ctx?.waitUntil) {
    const next=await bridge.sql("SELECT id FROM handoffs WHERE parent_id=? AND round_no=? AND series='sequential' AND state='waiting' ORDER BY position LIMIT 1",parent.id,meta.round).first();
    if (next) bridge.ctx.waitUntil(flushPeerOutbox(bridge,next.id));
  }
  if (applied.at(-2).meta.changes && onReady && (await bridge.get(parent.id)).status==='pending') await onReady();
  return false;
}

// Wake a waiting parent; a parallel lead keeps its live claim and acknowledges the new revision.
function addPeerOutcome(bridge, parentId, handoffId, state, marker, channel, addition, stamp) {
  const current = 'SELECT * FROM handoffs WHERE id=? AND state=?';
  return [
    // Only the next sequential member becomes dispatchable. A blocked or expired dependency ends the remainder.
    bridge.sql(`UPDATE handoffs AS n SET state=CASE WHEN p.state='returned' AND COALESCE(p.review,'')!='blocked' THEN 'waiting' ELSE 'skipped' END
      FROM (${current}) p WHERE n.parent_id=p.parent_id AND n.round_no=p.round_no AND n.series='sequential' AND n.state='scheduled'
      AND (n.position=p.position+1 OR p.state!='returned' OR p.review='blocked')`,handoffId,state),
    bridge.sql(`UPDATE peer_outbox SET state=CASE WHEN h.state='waiting' THEN 'queued' ELSE 'cancelled' END FROM handoffs h
      WHERE peer_outbox.handoff_id=h.id AND h.parent_id=? AND h.state IN ('waiting','skipped') AND peer_outbox.state='held'`,parentId),
    bridge.sql(`INSERT OR IGNORE INTO request_messages SELECT ?,id,?,?,? FROM requests WHERE id=? AND cancelled_at IS NULL
      AND (status='waiting_peer' OR json_type(payload,'$.team_active') IS NOT NULL)
      AND EXISTS(SELECT 1 FROM handoffs WHERE id=? AND state=?)`, marker,channel,addition,stamp,parentId,handoffId,state),
    bridge.sql(`UPDATE requests SET status=CASE WHEN status='waiting_peer' THEN 'pending' ELSE status END,
      payload=json_remove(payload,'$.team_active'),revision=revision+1,ready_at=? WHERE id=? AND changes()=1 AND cancelled_at IS NULL
      AND NOT EXISTS(SELECT 1 FROM handoffs WHERE parent_id=requests.id AND state IN ('waiting','scheduled'))`,stamp,parentId)
  ];
}

// A lost response may already have posted. Check the recipient ledger only when the branch expires.
async function expiredBranchState(bridge,row) {
  if (row.dispatch_state!=='sent' || !row.recipient || !bridge.ctx?.controlBridges) return 'expired';
  const [peer]=bridge.ctx.controlBridges(row.recipient);
  if (!peer || !await acceptedPublicationJob(bridge,peer,{id:row.handoff_id,parent:row.id,channel:row.transport_channel,owner:row.user_id})) return 'expired';
  const result=await peer.sql("SELECT state,last_error FROM peer_outbox WHERE id=? AND kind='result'",row.handoff_id+':result').first();
  if (!result) return 'expired';
  if (result.state==='sending' || result.state==='sent' || result.last_error==='result_needs_reconciliation') return 'unknown';
  return result.state==='failed' ? 'failed' : 'expired';
}
export async function runCollaboration(bridge) {
  await expireConversations(bridge);
  if (!collaborationProfile(bridge.env)) {
    await bridge.sql("UPDATE requests SET cancelled_at=?,claim_token=NULL,lease_until=0 WHERE cancelled_at IS NULL AND status!='done' AND deadline_at<=?", Date.now(), Date.now()).run();
    await runOriginProgress(bridge); return { disabled: true };
  }
  const stamp = Date.now();
  // Without peer receipts there is no reason to visit unfinished ordinary requests.
  const expiredRequests = `SELECT id FROM requests WHERE deadline_at<=? AND cancelled_at IS NULL AND status!='done'
    UNION ALL SELECT r.id FROM (SELECT 1 FROM peer_jobs LIMIT 1) CROSS JOIN requests r
    WHERE r.cancelled_at IS NULL AND r.status!='done'
      AND EXISTS(SELECT 1 FROM peer_jobs j WHERE j.request_id=r.id AND j.expires_at<=?)`;
  // Probe each queue once. Terminal handoff history does not require settlement work.
  const queues = await bridge.sql(`SELECT
    EXISTS(SELECT 1 FROM deferred_peer_tasks) AS deferred,
    EXISTS(SELECT 1 FROM handoffs WHERE state IN ('waiting','scheduled')) AS unsettled,
    EXISTS(${expiredRequests}) AS check_expiry`, stamp, stamp).first();
  if (queues.deferred) {
    await bridge.sql('DELETE FROM deferred_peer_tasks WHERE expires_at<=?', stamp).run();
    const held = (await bridge.sql(`SELECT * FROM deferred_peer_tasks WHERE principal_id=? AND scope_channel_id=?
      AND (SELECT enabled FROM collaboration_config WHERE id=1)=1 ORDER BY expires_at,id LIMIT 50`,
      await principal(bridge.env), scopeId(bridge.env)).all()).results;
    for (const task of held) {
      const message = JSON.parse(task.message);
      if (!await parseEnvelope(bridge, task.channel_id, message)) {
        // Owner/peer configuration may have changed while disabled. Never replay revoked work.
        await bridge.sql('DELETE FROM deferred_peer_tasks WHERE id=?', task.id).run(); continue;
      }
      await ingestPeer(bridge, task.channel_id, message);
      // If disabled again during replay, retain the task for the next activation.
      await bridge.sql('DELETE FROM deferred_peer_tasks WHERE id=? AND (EXISTS(SELECT 1 FROM peer_jobs WHERE id=?) OR EXISTS(SELECT 1 FROM peer_cancellations WHERE id IN (?,?)))', task.id, task.id, task.id,JSON.parse(message.embeds[0].fields[0].value).from+':'+task.id).run();
    }
  }
  const stopped = queues.unsettled ? (await bridge.sql(`SELECT r.*,h.id AS handoff_id,h.expires_at,h.channel_id AS transport_channel,h.round_no,h.max_rounds,h.recipient,h.state AS child_state,o.last_error AS dispatch_error,o.state AS dispatch_state FROM handoffs h JOIN requests r ON r.id=h.parent_id
    LEFT JOIN peer_outbox o ON o.id=h.id||':task' WHERE h.state IN ('waiting','scheduled') AND (h.expires_at<=? OR r.cancelled_at IS NOT NULL OR o.state IN ('failed','cancelled')) LIMIT 50`, stamp).all()).results : [];
  for (const row of stopped) {
    const uncertain=row.dispatch_error==='network_error' || Number(row.dispatch_error)>=500;
    const state=row.cancelled_at ? 'cancelled' : row.dispatch_state==='failed' || row.dispatch_state==='cancelled' ? (uncertain?'unknown':'failed') : await expiredBranchState(bridge,row);
    const marker='handoff-timeout:'+row.handoff_id, reason=state==='unknown'?textFor(bridge.env)('Check the handoff receipt.','引き継ぎの配達結果を確認してください。'):state==='failed'?textFor(bridge.env)('Handoff delivery failed.','引き継ぎの配信に失敗しました。'):textFor(bridge.env)('The handoff expired before a result arrived.','期限内に相手の結果が届かなかったため、引き継ぎを停止しました。');
    const text=row.recipient ? row.recipient+'：'+reason : reason;
    await bridge.db.batch([
      bridge.sql("UPDATE handoffs SET state=? WHERE id=? AND state IN ('waiting','scheduled')",state,row.handoff_id),
      bridge.sql("UPDATE peer_outbox SET state='cancelled' WHERE handoff_id=? AND kind='task' AND state IN ('queued','held','sending')", row.handoff_id),
      ...(row.child_state==='scheduled' ? [] : [enqueue(bridge, metadata(bridge, row, row.handoff_id, 'cancel', row.expires_at, row.transport_channel,row.round_no,row.max_rounds,row.recipient), textFor(bridge.env)('The original task stopped or the handoff expired.','元の依頼が停止、または引き継ぎが期限切れになりました。'))]),
      ...addPeerOutcome(bridge, row.id, row.handoff_id, state, marker, row.channel_id, JSON.stringify({ content:text, attachments:[], _bridge_source:'handoff_timeout' }), stamp),
      reawaken(bridge, row.id)
    ]);
  }
  if (queues.check_expiry) await bridge.sql(`UPDATE requests SET cancelled_at=?,claim_token=NULL,lease_until=0
    WHERE status!='done' AND cancelled_at IS NULL AND id IN (${expiredRequests})`, stamp, stamp, stamp).run();
  await updateCollaborationMonitor(bridge);
  try { return await flushPeerOutbox(bridge); }
  finally { await runOriginProgress(bridge); }
}
async function checkQueuedResult(bridge, job, lease, payload, revision, files, uncertain) {
  const child = await bridge.sql(`SELECT j.request_id,json_extract(r.payload,'$.origin_read_revision') AS read_revision
    FROM peer_jobs j JOIN requests r ON r.id=j.request_id WHERE j.id=? AND j.channel_id=? AND r.source='handoff'`,
    job.handoff_id, job.channel_id).first();
  const origin = child && await bridge.ctx?.readHandoffOrigin?.(child.request_id, {stateOnly:true,refreshControls:!uncertain});
  if (origin?.result_message_id) return {received:origin.result_message_id};
  if (uncertain) {
    // Polling may not have delivered the receiver's receipt yet. Match the actual
    // envelope, author and files before recording a lost response as delivered.
    if (origin) {
      const messages = await bridge.discord(`/channels/${job.channel_id}/messages?limit=100`), expected = payload.embeds[0];
      const match = messages.find(m => m.channel_id === job.channel_id && m.author?.bot && m.author.id === bridge.env.DISCORD_APPLICATION_ID &&
        !m.webhook_id && (!m.nonce || m.nonce === payload.nonce) && m.embeds?.[0]?.footer?.text === expected.footer.text &&
        m.embeds[0].fields?.[0]?.value === expected.fields[0].value && m.embeds[0].description === expected.description &&
        (m.attachments || []).length === files.length && files.every((f,i) => m.attachments[i].filename === f.filename && m.attachments[i].size === f.size));
      if (match) return {received:match.id};
    }
    const state = !origin || origin.handoff_stopped ? 'failed' : 'queued';
    await bridge.sql("UPDATE peer_outbox SET state=?,last_error='result_needs_reconciliation',lease_until=? WHERE id=? AND lease_until=?",
      state, Date.now()+60000, job.id, lease).run();
    return {ready:false};
  }
  if (!origin || origin.handoff_stopped || origin.handoff_state !== 'waiting') {
    const closed = await bridge.sql("UPDATE peer_outbox SET state='cancelled',last_error=?,lease_until=0 WHERE id=? AND lease_until=?",
      origin ? 'origin_stopped' : 'origin_unavailable', job.id, lease).run();
    if (closed.meta.changes) await discardPeerFiles(bridge, files);
    return {ready:false};
  }
  // Old jobs didn't freeze a revision. Their read watermark is sufficient only
  // for an unchanged original; later versions need a fresh read before first POST.
  if (origin.revision === revision || (revision === undefined && origin.revision === 0 && child.read_revision === 0)) return {ready:true};
  const [removed] = await bridge.db.batch([
    bridge.sql("DELETE FROM peer_outbox WHERE id=? AND state='sending' AND lease_until=?", job.id, lease),
    bridge.sql(`UPDATE requests SET status='pending',completed_at=NULL,claim_token=NULL,lease_until=0,read_revision=-1,ready_at=?
      WHERE changes()=1 AND id=? AND status='done' AND cancelled_at IS NULL`, Date.now(), child.request_id),
    reawaken(bridge, child.request_id)
  ]);
  if (removed.meta.changes) await discardPeerFiles(bridge, files);
  return {ready:false};
}

export async function flushPeerOutbox(bridge, handoffId = null) {
  const stamp = Date.now();
  const selected = Array.isArray(handoffId) ? handoffId : handoffId ? [handoffId] : null;
  const jobs = (await bridge.sql("SELECT * FROM peer_outbox WHERE state IN ('queued','sending') AND lease_until<? AND (? IS NULL OR handoff_id IN (SELECT value FROM json_each(?))) ORDER BY rowid LIMIT ?",
    stamp, selected ? 1 : null,JSON.stringify(selected || []),selected ? Math.max(10, selected.length) : 10).all()).results;
  let sent = 0;
  for (const job of jobs) {
    const token = stamp + 120000, reserved = await bridge.sql("UPDATE peer_outbox SET state='sending',lease_until=?,attempts=attempts+1 WHERE id=? AND state IN ('queued','sending') AND lease_until<?", token, job.id, stamp).run();
    if (!reserved.meta.changes) continue;
    const uncertainResult = job.kind === 'result' && (job.state === 'sending' || job.last_error === 'result_needs_reconciliation' ||
      job.last_error === 'network_error' || Number(job.last_error) >= 500);
    let attempted = false;
    try {
      const { _origin_revision, _input_hash, ...payload } = JSON.parse(job.payload);
      if (job.kind==='alert' && job.id==='alert:deadline:'+job.handoff_id) {
        const card=payload.embeds[0];
        card.title=alertText(bridge.env,card.title);
        card.description=textFor(bridge.env)('Work stopped. Task ID '+job.handoff_id,card.description);
      }
      if (job.kind !== 'alert') {
        const meta = JSON.parse(payload.embeds[0].fields[0].value);
        check(meta.v === 2 && isHandoffFooter(payload.embeds[0].footer?.text) && meta.channel === job.channel_id && job.channel_id === await transportChannel(bridge), 'Handoff must use the configured #bridge channel', 409);
        check(allowedUsers(bridge.env).includes(meta.owner), 'Requester no longer allowed', 403);
        if (job.kind !== 'cancel' && !uncertainResult) check(meta.expires > Date.now(), 'Handoff expired', 409);
        if (job.kind === 'task') {
          const origin=await bridge.sql('SELECT r.* FROM requests r JOIN handoffs h ON h.parent_id=r.id WHERE h.id=?',job.handoff_id).first();
          if (origin && JSON.parse(origin.payload).explicit_task) await syncTaskControls(bridge,origin);
          check(origin && !await bridge.sql("SELECT 1 FROM requests WHERE id=? AND (cancelled_at IS NOT NULL OR deadline_at<=?)",origin.id,Date.now()).first(),'Request cancelled',409);
        }
      } else check(job.channel_id === await transportChannel(bridge), 'Alert channel changed', 409);
      await checkChannel(bridge, job.channel_id);
      payload.nonce = (await sha(job.id)).slice(0, 24); payload.enforce_nonce = true;
      const files = JSON.parse(job.files);
      if (!uncertainResult) await readyPeerFiles(bridge, files);
      let response;
      if (job.kind === 'result') {
        const result = await checkQueuedResult(bridge, job, token, payload, _origin_revision, files, uncertainResult);
        if (result.received) response = {id:result.received};
        else if (!result.ready) continue;
      }
      if (job.kind === 'alert' && job.attempts > 0) {
        const recent = await bridge.discord(`/channels/${job.channel_id}/messages?limit=100`);
        response = recent.find(m => m.author?.id === bridge.env.DISCORD_APPLICATION_ID && m.embeds?.[0]?.footer?.text === job.id);
        if (!response && (job.last_error === 'network_error' || Number(job.last_error) >= 500)) {
          await bridge.sql("UPDATE peer_outbox SET state='failed',last_error='notification_needs_reconciliation' WHERE id=? AND lease_until=?", job.id, token).run();
          continue;
        }
      }
      if (!response) {
        attempted = true;
        response = await sendPayload(bridge, `/channels/${job.channel_id}/messages`, 'POST', payload, files);
      }
      check(/^[1-9][0-9]{0,19}$/.test(response?.id || ''), 'Discord returned no message ID', 502);
      const saved = await bridge.sql("UPDATE peer_outbox SET state='sent',message_id=?,sent_at=?,last_error=NULL WHERE id=? AND lease_until=?", response.id, Date.now(), job.id, token).run();
      if (saved.meta.changes) {
        if (job.kind !== 'alert') bridge.forwardPeer(job.channel_id,response.id,false,JSON.parse(payload.embeds[0].fields[0].value).to);
        await discardPeerFiles(bridge, files);
      }
      sent++;
    } catch (error) {
      let state = job.attempts + 1 >= 8 ? 'failed' : 'queued';
      let reason = String(error.discordStatus || error.status || 'network_error');
      if (uncertainResult || (job.kind === 'result' && attempted && (!error.discordStatus || error.discordStatus >= 500))) {
        reason = 'result_needs_reconciliation';
      } else if (error.status === 409 || error.status === 403) {
        state = 'cancelled';
      } else if (job.kind === 'result' && !attempted) {
        reason = 'preflight_unavailable';
      }
      await bridge.sql("UPDATE peer_outbox SET last_error=?,state=?,lease_until=? WHERE id=? AND lease_until=?", reason, state, Date.now() + Math.min(300000, 15000 * 2 ** job.attempts), job.id, token).run();
    }
  }
  return { sent };
}
