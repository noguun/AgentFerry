import { accessibleTurns, inboxPriority } from './conversation-access.js';
import { principal } from './events.js';
import { allowedUsers, scopeId } from './scope.js';
export const pendingApprovalSql = (row, clock) => `EXISTS(SELECT 1 FROM operation_approvals approval
  WHERE approval.request_id=${row}.id AND approval.revision=${row}.revision
    AND approval.state='pending' AND approval.expires_at>${clock})`;

export const claimableRequestSql = clock => `r.cancelled_at IS NULL AND r.status IN ('pending','claimed') AND r.ready_at<=${clock}
    AND (r.deadline_at IS NULL OR r.deadline_at>${clock})
    AND (r.status='pending' OR r.lease_until<${clock})
    AND (r.thread_state IS NULL OR r.thread_state='created')
    AND NOT EXISTS(SELECT 1 FROM request_actions a WHERE a.request_id=r.id AND a.state IN ('sending','failed'))
    AND NOT EXISTS(SELECT 1 FROM message_sends s WHERE s.request_id=r.id AND s.state IN ('sending','failed'))
    AND NOT ${pendingApprovalSql('r',clock)}`;

export async function readyRequests(bridge, limit = 50) {
  const users = allowedUsers(bridge.env), time = Date.now();
  if (!users.length) return [];
  const access = accessibleTurns(bridge.env,await principal(bridge.env),time);
  // Filter before LIMIT so blocked rows cannot hide later ready requests.
  return (await bridge.sql(`SELECT r.id,r.source,r.channel_id,r.created_at,r.status FROM requests r
    WHERE r.scope_channel_id=? AND r.user_id IN (${users.map(() => '?').join(',')})
    AND ${claimableRequestSql('?'+(users.length+2))}
    AND ${access.sql} ORDER BY ${inboxPriority},r.created_at,r.id LIMIT ?`, scopeId(bridge.env), ...users, time, ...access.params, limit).all()).results;
}
