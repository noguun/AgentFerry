import { registrySnapshot } from './oauth-clients.js';
import { scopeId, scopeValue } from './scope.js';

const encoder = new TextEncoder();
async function hash(fields) {
  const bytes = await crypto.subtle.digest('SHA-256',encoder.encode(JSON.stringify(fields)));
  return [...new Uint8Array(bytes)].map(x=>x.toString(16).padStart(2,'0')).join('');
}

const columns = 'binding_hash,principal_id,key_hash,generation';
const bindOwner = 'INSERT INTO bridge_identity(id,binding_hash,principal_id,key_hash) ' +
  'VALUES (1,?,lower(hex(randomblob(32))),?) ON CONFLICT(id) DO NOTHING RETURNING '+columns;
const fail = message=>Object.assign(new Error(message),{status:503});

async function resolveIdentity(db, binding, key, registry) {
  const [bindingHash,keyHash] = await Promise.all([hash(binding),hash(['bridge-key-v1',key])]);
  const read = ()=>db.prepare('SELECT '+columns+',p.snapshot,p.managed FROM oauth_policy p LEFT JOIN bridge_identity b ON b.id=1 WHERE p.id=1').first();
  const policy = await read();
  const mismatch = () => fail('OAuth registrations differ from D1. Complete the deployment with the current configuration.');
  if (!policy || (policy.managed && policy.snapshot!==registry)) throw mismatch();
  let row = policy;
  if (!row.principal_id) {
    // Concurrent first requests share the winning random ID.
    row = await db.prepare(bindOwner).bind(bindingHash,keyHash).first() ?? await read();
    if (!row?.principal_id) throw fail('Could not initialize the bridge identity.');
  }
  if (row.binding_hash!==bindingHash) throw fail('D1 is bound to another bot, owner or scope.');
  if (row.key_hash!==keyHash) {
    // Compare-and-swap plus the revocation trigger is one D1 transaction. A
    // retired Worker must never be allowed to rotate the deployment backwards.
    row = await db.prepare(`UPDATE bridge_identity SET key_hash=?1,generation=generation+1
      WHERE id=1 AND binding_hash=?2 AND generation=?3
      AND NOT EXISTS(SELECT 1 FROM retired_bridge_keys WHERE key_hash=?1)
      RETURNING ${columns}`).bind(keyHash,bindingHash,row.generation).first() ?? await read();
    if (row?.key_hash!==keyHash || row.binding_hash!==bindingHash) {
      throw fail('Credential retired or rotation in progress. Check the active Worker key.');
    }
  }
  if (policy.snapshot!==registry) {
    const updated=await db.prepare('UPDATE oauth_policy SET snapshot=? WHERE id=1 AND managed=0').bind(registry).run();
    if (!updated.meta.changes) throw mismatch();
  }
  return {principal:row.principal_id,generation:row.generation};
}

// Each adapter builds a new environment per invocation. Share just its own
// in-flight lookup and discard failures so a retry can resume after a D1 error.
const cache = new WeakMap();
export function bindingFields(env) {
  return ['bridge-owner-v1',env.DISCORD_APPLICATION_ID ?? env.BRIDGE_AGENT,
    env.DISCORD_GUILD_ID,scopeId(env),env.DISCORD_USER_ID];
}
export function identity(env) {
  const {DB:db,MCP_TOKEN:key} = env, binding=bindingFields(env);
  const registry=registrySnapshot(env.OAUTH_CLIENTS);
  const context=JSON.stringify([binding,registry]), prior=cache.get(env);
  if (prior && prior.db===db && prior.context===context && prior.key===key) return prior.pending;
  if (!db || [key,scopeValue(env),env.DISCORD_USER_ID].some(value=>
    typeof value!=='string' || !value.trim() || value==='REPLACE_ME')) {
    throw fail('Missing bridge owner, key, scope or D1.');
  }
  const pending=resolveIdentity(db,binding,key,registry);
  const entry={db,context,key,pending};
  cache.set(env,entry);
  pending.catch(()=>{ if (cache.get(env)===entry) cache.delete(env); });
  return pending;
}
export async function principal(env) { return (await identity(env)).principal; }
