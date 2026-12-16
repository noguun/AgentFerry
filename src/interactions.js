import { principal } from './events.js';
import { allowedUsers, scopeId } from './scope.js';

export const interactionLimit = 256 * 1024;
const lifetime = 15 * 60000;
const check = (ok, message, status) => { if (!ok) throw Object.assign(new Error(message), {status}); };
const bytes = hex => Uint8Array.from(hex.match(/../g), pair => parseInt(pair, 16));

export async function verifiedInteraction(request, publicKey) {
  check(/^[a-f0-9]{64}$/i.test(publicKey || ''), 'Discord public key is not configured', 503);
  const signature = request.headers.get('x-signature-ed25519') || '';
  const stamp = request.headers.get('x-signature-timestamp') || '';
  check(/^[a-f0-9]{128}$/i.test(signature) && /^\d{1,12}$/.test(stamp) &&
    Math.abs(Date.now() / 1000 - Number(stamp)) < 300, 'Invalid signature', 401);
  check(Number(request.headers.get('content-length') || 0) <= interactionLimit, 'Interaction too large', 413);
  check(request.body, 'Invalid signature', 401);

  // Discord signs the timestamp followed by the exact bytes, before UTF-8 decoding.
  const signed = new Uint8Array(stamp.length + interactionLimit);
  signed.set(new TextEncoder().encode(stamp));
  let end = stamp.length;
  const reader = request.body.getReader();
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      if (value.byteLength > signed.length - end) {
        reader.cancel().catch(() => {});
        throw Object.assign(new Error('Interaction too large'), {status:413});
      }
      signed.set(value, end);
      end += value.byteLength;
    }
  } finally { reader.releaseLock(); }
  const key = await crypto.subtle.importKey('raw', bytes(publicKey), 'Ed25519', false, ['verify']);
  check(await crypto.subtle.verify('Ed25519', key, bytes(signature), signed.subarray(0,end)), 'Invalid signature', 401);
  try {
    const data = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(signed.subarray(stamp.length,end)));
    if (data && typeof data === 'object' && !Array.isArray(data)) return data;
  } catch { /* Never reflect request content. */ }
  throw Object.assign(new Error('Invalid interaction JSON'), {status:400});
}

export function interactionWebhook(createdAt, payload) {
  if (!payload.interaction_token || !payload.application_id || Date.now() >= createdAt + lifetime) return null;
  return `/webhooks/${payload.application_id}/${encodeURIComponent(payload.interaction_token)}/messages/@original`;
}

// A cached target is not a progress update. Setting progress_id on intake would
// trigger the progress renderer even for short tasks. Keep it in the private payload.
const outstanding = `status IN ('pending','claimed','waiting_peer') AND source='interaction'
  AND cancelled_at IS NULL AND reply_id IS NULL AND progress_id IS NULL
  AND json_extract(payload,'$.interaction_response_id') IS NULL
  AND json_extract(payload,'$.interaction_token') IS NOT NULL`;

// Sort by the time each item became eligible, so failures yield to waiting work.
// Persist in D1 because the next poll can run on another Worker instance.
const nextLookup = "COALESCE(json_extract(payload,'$.interaction_retry_at'),created_at)";
const notLimited = clock => `NOT EXISTS(SELECT 1 FROM locks WHERE name='interaction-lookup' AND expires>${clock})`;

// Piggyback on the poll lease so an idle tick does not need another D1 call.
export const interactionDueSql = `EXISTS(SELECT 1 FROM requests WHERE created_at>?3-${lifetime}
  AND created_at<=?3-3000 AND ${nextLookup}<=?3 AND ${outstanding}) AND ${notLimited('?3')}`;

export async function rememberOriginals(bridge, id = null) {
  // The type 5 acknowledgement has to reach Discord before @original exists.
  if (id) await new Promise(resolve => setTimeout(resolve, 500));
  const owner = await principal(bridge.env), scope = scopeId(bridge.env), now = Date.now();
  const {results} = await bridge.sql(`SELECT id,channel_id,created_at,
    json_extract(payload,'$.interaction_token') AS interaction_token,
    json_extract(payload,'$.application_id') AS application_id
    FROM requests WHERE principal_id=? AND scope_channel_id=? AND user_id IN (SELECT value FROM json_each(?))
    AND created_at>? AND ${id ? 'id=?' : 'created_at<=?'} AND ${outstanding}
    AND json_extract(payload,'$.application_id')=? AND ${nextLookup}<=? AND ${notLimited('?')}
    ORDER BY ${nextLookup},created_at,id LIMIT 8`,
    owner,scope,JSON.stringify(allowedUsers(bridge.env)),now-lifetime,id || now-3000,bridge.env.DISCORD_APPLICATION_ID,now,now).all();
  for (const row of results) {
    const path = interactionWebhook(row.created_at, row);
    if (!path) continue;
    let original;
    const match = `WHERE id=? AND principal_id=? AND scope_channel_id=? AND channel_id=? AND created_at=?
      AND json_extract(payload,'$.interaction_token')=? AND ${outstanding}`;
    const args = [row.id,owner,scope,row.channel_id,row.created_at,row.interaction_token];
    let pause = 0;
    try {
      original = await bridge.discord(path, {signal:AbortSignal.timeout(2500)});
    } catch (error) {
      if (error.discordStatus === 429) pause = Math.max(1000,error.retryAfterMs ?? 60000);
    }
    if (typeof original?.id === 'string' && /^[1-9]\d{0,19}$/.test(original.id) &&
        original.channel_id === row.channel_id && (!original.application_id || original.application_id === row.application_id) &&
        (!original.interaction_metadata?.id || 'interaction:'+original.interaction_metadata.id === row.id)) {
      await bridge.sql(`UPDATE requests SET payload=json_remove(json_set(payload,'$.interaction_response_id',?),
        '$.interaction_retry_at') ${match}`,original.id,...args).run();
      continue;
    }
    const retryAt = Date.now() + (pause || 15000);
    const defer = bridge.sql(`UPDATE requests SET payload=json_set(payload,'$.interaction_retry_at',?) ${match}`,
      retryAt,...args);
    if (!pause) {
      await defer.run();
      continue;
    }
    // A shared rate limit stops this batch and subsequent lookups for this bot.
    await bridge.db.batch([defer,bridge.sql(`INSERT INTO locks(name,owner,expires) VALUES('interaction-lookup','discord',?)
      ON CONFLICT(name) DO UPDATE SET expires=MAX(expires,excluded.expires)`,retryAt)]);
    break;
  }
}
