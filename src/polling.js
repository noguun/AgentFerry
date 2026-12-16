import { principal } from './events.js';
import { allowedUsers, scopeId } from './scope.js';

const INTERVAL = 5 * 60 * 1000;
export const pollScanLimit = 40;
const newer = (next, prior) => /^[1-9][0-9]{0,19}$/.test(next || '') && BigInt(next) > BigInt(prior || '0');

// Start at the persisted rotation cursor. A page is bounded before applying
// cooldowns; even thousands of sleeping threads cannot turn one tick into a full scan.
export async function historyPage(bridge,cursor) {
  const page=(comparison,limit)=>`SELECT thread_id,MIN(channel_id) AS channel_id
    FROM requests INDEXED BY requests_poll_threads WHERE scope_channel_id=?1 AND thread_id ${comparison} ?2
    AND user_id IN (SELECT value FROM json_each(?3)) GROUP BY thread_id ORDER BY thread_id LIMIT ${limit}`;
  const {results}=await bridge.sql(`WITH later AS (${page('>','?4')}), earlier AS (
    ${page('<=','(?4-(SELECT COUNT(*) FROM later))')})
    SELECT * FROM later UNION ALL SELECT * FROM earlier`,scopeId(bridge.env),cursor,JSON.stringify(allowedUsers(bridge.env)),pollScanLimit).all();
  return results;
}
export async function knownTaskThreads(bridge,activeIds) {
  if (!activeIds.length) return [];
  const users=allowedUsers(bridge.env);
  const rows=await bridge.sql(`SELECT DISTINCT thread_id FROM requests INDEXED BY requests_poll_threads
    WHERE scope_channel_id=? AND thread_id IN (SELECT value FROM json_each(?)) AND user_id IN (${users.map(()=>'?').join(',')})`,
    scopeId(bridge.env),JSON.stringify(activeIds),...users).all();
  return rows.results.map(r=>r.thread_id);
}

export class PollBackoff {
  static async load(bridge,channels) {
    const owner=await principal(bridge.env), scope=scopeId(bridge.env), users=JSON.stringify(allowedUsers(bridge.env));
    const live="cancelled_at IS NULL AND status IN ('pending','claimed','waiting_peer','sending')";
    const rows=await bridge.sql(`WITH channels(id) AS (SELECT value FROM json_each(?))
      SELECT c.id,b.reason,b.next_poll_at,b.last_message_id,b.listed,u.message_id AS cursor,
        (EXISTS(SELECT 1 FROM requests WHERE ${live} AND scope_channel_id=? AND channel_id=c.id AND user_id IN (SELECT value FROM json_each(?)))
        OR EXISTS(SELECT 1 FROM requests WHERE ${live} AND scope_channel_id=? AND thread_id=c.id AND user_id IN (SELECT value FROM json_each(?)))) AS has_work
      FROM channels c LEFT JOIN channel_poll_backoff b ON b.principal_id=? AND b.channel_id=c.id
      LEFT JOIN cursors u ON u.channel_id=c.id`,JSON.stringify(channels),scope,users,scope,users,owner).all();
    return new PollBackoff(bridge,owner,new Map(rows.results.map(row=>[row.id,row])));
  }
  constructor(bridge,owner,states) {
    this.bridge=bridge; this.owner=owner; this.states=states;
    this.recovered=new Set();
  }
  eligible(channel,details) {
    const row=this.states.get(channel);
    if (!row?.reason || row.next_poll_at<=Date.now()) return true;
    if (details && (!row.listed || newer(details.last_message_id,row.last_message_id))) return true;
    return row.reason==='inactive' && !!row.has_work;
  }
  async defer(channel,reason,details,cursor='0') {
    this.recovered.delete(channel);
    await this.bridge.sql(`INSERT INTO channel_poll_backoff(principal_id,channel_id,next_poll_at,failures,reason,last_message_id,listed)
      VALUES(?,?,?,?,?,?,?) ON CONFLICT(principal_id,channel_id) DO UPDATE SET
      next_poll_at=excluded.next_poll_at+CASE WHEN excluded.reason='unavailable' THEN MIN(channel_poll_backoff.failures,2)*? ELSE 0 END,
      failures=CASE WHEN excluded.reason='unavailable' THEN MIN(channel_poll_backoff.failures+1,3) ELSE 0 END,
      reason=excluded.reason,last_message_id=excluded.last_message_id,listed=excluded.listed`,
    this.owner,channel,Date.now()+INTERVAL,reason==='unavailable'?1:0,reason,
    /^[1-9][0-9]{0,19}$/.test(details?.last_message_id || '')?details.last_message_id:cursor || '0',details?1:0,INTERVAL).run();
  }
  markRecovered(channel) {
    if (this.states.get(channel)?.reason) this.recovered.add(channel);
  }
  clearBeforeRelease(leaseOwner) {
    if (!this.recovered.size) return null;
    return this.bridge.sql(`DELETE FROM channel_poll_backoff WHERE principal_id=?
      AND channel_id IN (SELECT value FROM json_each(?))
      AND EXISTS(SELECT 1 FROM locks WHERE name='poll' AND owner=? AND expires>?)`,
      this.owner,JSON.stringify([...this.recovered]),leaseOwner,Date.now());
  }
}
