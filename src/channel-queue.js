import { textFor } from './language.js';
import { principal } from './events.js';
import { pendingApprovalSql } from './inbox.js';
import { allowedUsers, scopeId } from './scope.js';

const japanese = {
  ready: '未着手', working: '作業中', approval: '承認待ち',
  peer: '他のBotの返答待ち', review: '要確認', batching: '追記待ち'
};
const pageSize = 5;

// Owner-only, read-only command. Never load message content or credentials.
export async function channelQueue(bridge, channel, page = 1, t=textFor(bridge.env)) {
  const labels=t({ready:'Ready',working:'In progress',approval:'Awaiting approval',peer:'Waiting for peer',review:'Needs review',batching:'Waiting'},japanese);
  const now = Date.now();
  const rows = (await bridge.sql(`
    SELECT r.id, r.created_at,
      CASE
        WHEN ${pendingApprovalSql('r','?1')} THEN 'approval'
        WHEN r.status='waiting_peer' THEN 'peer'
        WHEN r.status='sending' OR EXISTS (SELECT 1 FROM request_actions WHERE request_id=r.id AND state IN ('sending','failed'))
          OR EXISTS (SELECT 1 FROM message_sends WHERE request_id=r.id AND state IN ('sending','failed'))
          OR (r.thread_state IS NOT NULL AND r.thread_state!='created') THEN 'review'
        WHEN r.status='claimed' AND r.lease_until>=?1 THEN 'working'
        WHEN r.ready_at>?1 THEN 'batching'
        ELSE 'ready'
      END AS phase
    FROM requests r
    WHERE r.channel_id=?2 AND r.scope_channel_id=?3 AND r.principal_id=?4
      AND r.user_id IN (SELECT value FROM json_each(?5))
      AND r.source IN ('message','interaction')
      AND r.status IN ('pending','claimed','waiting_peer','sending') AND r.cancelled_at IS NULL
      AND (r.deadline_at IS NULL OR r.deadline_at>?1)
    ORDER BY r.created_at,r.id LIMIT ?6 OFFSET ?7`,
    now,channel,scopeId(bridge.env),await principal(bridge.env),
    JSON.stringify(allowedUsers(bridge.env)),pageSize+1,(page-1)*pageSize).all()).results;
  if (!rows.length) return page===1 ? t('No open tasks in this channel.','このチャンネルの未完了の依頼はありません。') : t('No tasks on this page.','このページに依頼はありません。');
  const lines = rows.slice(0,pageSize).map(row =>
    `${labels[row.phase]} · \`${row.id}\` · <t:${Math.floor(row.created_at/1000)}:R>`);
  if (rows.length>pageSize) lines.push(t('Next page → /bridge queue page:','次のページ → /bridge queue page:')+(page+1));
  return lines.join('\n');
}
