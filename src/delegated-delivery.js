import { trustedParticipant } from './routing.js';
import { principal } from './events.js';
import { allowedUsers, scopeId } from './scope.js';
import { sha } from './files.js';

const check = (ok, message) => { if (!ok) throw Object.assign(new Error(message), { status: 409 }); };
export const delegatedDeliveryId = handoffId => `handoff:${handoffId}:delivery`;
export const delegatedDeliveryPrefix = handoffId => `handoff:${handoffId}:`;

export async function delegatedDestination(bridge, row, args, readRevision = JSON.parse(row.payload).origin_read_revision, refreshControls = false) {
  const origin = await bridge.ctx?.readHandoffOrigin?.(row.id, {stateOnly:true,refreshControls});
  check(origin?.delivery && origin.user_id === bridge.env.DISCORD_USER_ID, 'Only a verified owner handoff may publish directly; return the result');
  check(!origin.handoff_stopped && origin.handoff_state === 'waiting', 'Original request was stopped or handoff already returned');
  check(origin.revision === readRevision, 'Original request additions must be read before publishing');
  check(args.delivery_id.startsWith(origin.delivery.delivery_id_prefix) && args.delivery_id.length > origin.delivery.delivery_id_prefix.length, 'Use a stable delivery_id under origin_request.delivery.delivery_id_prefix');
  check(!row.cancelled_at && row.status === 'claimed' && row.claim_token === args.claim_token && row.lease_until > Date.now(), 'Valid delegated claim required');
  check(!await bridge.sql("SELECT 1 FROM message_sends WHERE request_id=? AND principal_id=? AND client_key!=? AND state IN ('sending','failed')", row.id, await principal(bridge.env), args.delivery_id).first(), 'Another publication is unresolved; do not switch delivery IDs or channels');
  const channel = args.channel_id || origin.delivery.channel_id;
  check(channel !== row.channel_id, 'Use a user-facing destination outside #bridge');
  return channel;
}

async function recordedPublications(bridge, requestId) {
  const rows = (await bridge.sql('SELECT state,client_key AS delivery_id,channel_id,message_id FROM message_sends WHERE principal_id=? AND request_id=? ORDER BY client_key',
    await principal(bridge.env), requestId).all()).results;
  check(rows.every(row => row.state === 'sent'), 'Publication outcome is unresolved; inspect and recover the original delivery before returning');
  return rows.map(({ state, ...receipt }) => receipt);
}
const digest = receipts => sha(JSON.stringify(receipts.map(r => [r.delivery_id, r.channel_id, r.message_id])));
export async function publicationReceipt(bridge, row) {
  const receipts = await recordedPublications(bridge, row.id);
  return { count: receipts.length, digest: await digest(receipts) };
}

// Validate a returned publication against the publishing Bot's own durable send
// ledger. An envelope or model-written "sent" result alone is not a receipt.
export async function verifyPublication(receiver, publisher, meta) {
  if (meta.from !== publisher.env.COLLAB_SELF || meta.to !== receiver.env.COLLAB_SELF) return null;
  const job = await acceptedPublicationJob(receiver, publisher, meta);
  if (!job) return null;
  let receipts;
  try { receipts = await recordedPublications(publisher, job.id); }
  catch (error) { if (error.status === 409) return null; throw error; }
  return receipts.length === meta.publication.count && await digest(receipts) === meta.publication.digest ? receipts : null;
}

// Used only with an origin handoff and the configured peer. Expose the matching
// job's send records, never a general query over the other agent's inbox.
export async function acceptedPublicationJob(receiver, publisher, meta) {
  if (receiver.env.DISCORD_GUILD_ID !== publisher.env.DISCORD_GUILD_ID ||
      receiver.env.DISCORD_USER_ID !== publisher.env.DISCORD_USER_ID ||
      !trustedParticipant(receiver.env,publisher.env) || !trustedParticipant(publisher.env,receiver.env) ||
      !allowedUsers(publisher.env).includes(meta.owner) || !allowedUsers(receiver.env).includes(meta.owner)) return null;
  return publisher.sql(`SELECT r.id FROM peer_jobs j JOIN requests r ON r.id=j.request_id
    WHERE j.id=? AND j.parent_id=? AND j.channel_id=? AND r.source='handoff' AND r.user_id=? AND r.scope_channel_id=? AND r.principal_id=?
      AND r.channel_id=j.channel_id`, meta.id, meta.parent, meta.channel, meta.owner, scopeId(publisher.env), await principal(publisher.env)).first();
}
