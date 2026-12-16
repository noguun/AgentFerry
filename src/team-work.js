import { principal } from './events.js';

const claim = { id: {type:'string'}, claim_token: {type:'string'} };
const phases = ['plan', 'work', 'review', 'done'];
const liveClaim = "status='claimed' AND claim_token=? AND lease_until>? AND revision=read_revision AND cancelled_at IS NULL";
function requireState(ok, message, status = 409) {
  if (!ok) throw Object.assign(new Error(message), {status});
}
export function taskDeadline(value) {
  if (value === undefined) return null;
  const milliseconds = typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/i.test(value) ? Date.parse(value) : NaN;
  requireState(Number.isSafeInteger(milliseconds), 'Use an ISO deadline with timezone', 400);
  return milliseconds;
}

export const teamWorkDefinitions = [
  ['task_checkpoint', 'Save a plan, progress, review, or final local result on the current request. Optional phase=done yields to an outstanding parallel peer and resumes when its result arrives.', {
    ...claim, text: {type:'string', minLength:1, maxLength:3000}, phase: {type:'string',enum:phases}, deadline_at:{type:'string'}
  }, ['phase','deadline_at']]
];

function originKey(bridge, row) {
  const message = row.message_id || (row.source === 'interaction' ? row.id.split(':')[1] : null);
  return [bridge.env.DISCORD_GUILD_ID, row.channel_id, message, row.user_id];
}
export async function assignedTaskLead(bridge, row) {
  if (!bridge.ctx?.coordinationDb || row.source!=='message') return null;
  const record = await bridge.ctx.coordinationDb.prepare('SELECT agent FROM team_origins WHERE guild_id=? AND channel_id=? AND message_id=? AND owner_id=?')
    .bind(...originKey(bridge,row)).first();
  return record?.agent || null;
}
export async function teamLead(bridge, row) {
  const db = bridge.ctx?.coordinationDb, agent = bridge.env.COLLAB_SELF;
  requireState(db && agent, 'Shared task coordination is unavailable', 503);
  const key = originKey(bridge,row), cacheKey = JSON.stringify(key);
  bridge.taskLeads ||= new Map();
  if (bridge.taskLeads.has(cacheKey)) return bridge.taskLeads.get(cacheKey);
  const saved = await db.prepare('INSERT OR IGNORE INTO team_origins(guild_id,channel_id,message_id,owner_id,agent) VALUES(?,?,?,?,?)').bind(...key, agent).run();
  const lead = saved.meta.changes ? agent : (await db.prepare('SELECT agent FROM team_origins WHERE guild_id=? AND channel_id=? AND message_id=? AND owner_id=?').bind(...key).first())?.agent;
  requireState(lead, 'Task assignment unavailable', 503);
  bridge.taskLeads.set(cacheKey,lead);
  return lead;
}
const workActions = new Set(['send_message','handoff_request','task_checkpoint','start_thread','update_progress',
  'complete_request','acknowledge_request','set_reaction','edit_reply','set_pin','create_channel','set_member_role','set_member_timeout','set_member_ban','delete_message']);
export async function reserveTaskWork(bridge,name,args,row) {
  if (!workActions.has(name) || row?.source!=='message' || !bridge.ctx?.coordinationDb || row.cancelled_at ||
      row.status!=='done' && !(row.status==='claimed' && row.claim_token===args.claim_token && row.lease_until>Date.now() && row.revision===row.read_revision)) return;
  const lead = await teamLead(bridge,row);
  if (lead===bridge.env.COLLAB_SELF) return;
  if (row.status==='claimed') await yieldDuplicate(bridge,row,args.claim_token,lead);
  throw Object.assign(new Error('Task is already assigned to '+lead),{status:409});
}

// A duplicate original can retire its own live claim. The lead and its peer child are separate requests.
export async function yieldDuplicate(bridge, row, claimToken, lead) {
  const saved = await bridge.sql(`UPDATE requests SET status='done',completed_at=?,claim_token=NULL,lease_until=0,
    payload=json_set(payload,'$.assigned_to',?) WHERE id=? AND ${liveClaim}
    AND (thread_state IS NULL OR thread_state='created')
    AND NOT EXISTS(SELECT 1 FROM message_sends WHERE request_id=requests.id AND state IN ('sending','failed'))
    AND NOT EXISTS(SELECT 1 FROM request_actions WHERE request_id=requests.id AND state IN ('sending','failed'))
    AND NOT EXISTS(SELECT 1 FROM conversation_sends WHERE request_id=requests.id AND message_id IS NULL)`,
    Date.now(),lead,row.id,claimToken,Date.now()).run();
  return {id:row.id, assigned_to:lead, already_assigned:true, duplicate_completed:!!saved.meta.changes, stop_current_work:true};
}

export async function taskCheckpoint(bridge, row, args) {
  requireState(row.source !== 'conversation' && row.principal_id === await principal(bridge.env), 'Checkpoint requires a task', 403);
  const phase = args.phase ?? 'work';
  requireState(phases.includes(phase) && typeof args.text === 'string' && args.text.trim() && args.text.length <= 3000, 'Invalid checkpoint phase or text', 400);
  const deadline = taskDeadline(args.deadline_at);
  requireState(deadline === null || (['message','interaction'].includes(row.source) && deadline > Date.now()),
    'Only an original task can set a future deadline', 400);
  const prior = JSON.parse(row.payload).checkpoint;
  if (!row.cancelled_at && prior?.phase === phase && prior.text === args.text &&
      (deadline === null || row.deadline_at === deadline) &&
      (row.status === 'waiting_peer' || (row.status === 'claimed' && row.claim_token === args.claim_token &&
        row.lease_until > Date.now() && row.read_revision === row.revision))) {
    return {id:row.id, checkpoint:prior, waiting_peer:row.status==='waiting_peer', ...(row.deadline_at ? {deadline_at:row.deadline_at} : {})};
  }
  const checkpoint = {phase, text:args.text, at:Date.now()};
  const saved = await bridge.sql(`UPDATE requests SET payload=json_set(payload,'$.checkpoint',json(?)),
    status=CASE WHEN ? AND json_type(payload,'$.team_active') IS NOT NULL THEN 'waiting_peer' ELSE status END,
    claim_token=CASE WHEN ? AND json_type(payload,'$.team_active') IS NOT NULL THEN NULL ELSE claim_token END,
    deadline_at=COALESCE(?,deadline_at),
    lease_until=CASE WHEN ? AND json_type(payload,'$.team_active') IS NOT NULL THEN 0 ELSE MIN(lease_until,COALESCE(?,lease_until)) END
    WHERE id=? AND ${liveClaim} AND (deadline_at IS NULL OR deadline_at>?) RETURNING status,deadline_at`, JSON.stringify(checkpoint), +(phase==='done'), +(phase==='done'), deadline, +(phase==='done'), deadline,
    row.id, args.claim_token, Date.now(), Date.now()).first();
  requireState(saved, 'Current claim and latest additions required');
  return {id:row.id, checkpoint, ...(saved.deadline_at ? {deadline_at:saved.deadline_at} : {}), waiting_peer:saved.status==='waiting_peer'};
}
