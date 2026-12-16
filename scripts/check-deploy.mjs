import { readFileSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { configuredProfiles } from '../src/agent-profiles.js';

export const selfhostConfig = fileURLToPath(new URL('../wrangler.selfhost.jsonc',import.meta.url));

export function readDeploymentConfig(path=selfhostConfig) {
  return JSON.parse(readFileSync(path,'utf8'));
}

export function validateProfiles(config) {
  const vars=config.vars || {}, profiles=configuredProfiles(vars), entries=config.d1_databases || [];
  const check=(ok,text)=>{ if (!ok) throw new Error(text); };
  const unique=(values)=>new Set(values).size===values.length;
  const list=[...profiles.values()];
  const registered=id=>profiles.has(id);
  check(entries.length===list.length && unique(entries.map(d=>d.binding)) && unique(entries.map(d=>d.database_id)) &&
    entries.every(d=>d.database_id && d.migrations_dir==='migrations'), 'Bind a distinct migrated D1 for every agent');
  check(unique(list.flatMap(p=>[p.db,p.token,p.poll,p.key])), 'Use distinct database and credential binding names');
  check(unique(list.map(p=>vars.AGENTS[p.id].DISCORD_APPLICATION_ID)), 'Discord Bots must be distinct');
  for (const p of list) {
    const c=vars.AGENTS[p.id];
    check(![p.token,p.poll,p.key].some(key=>Object.hasOwn(vars,key)), 'Use secret bindings instead of plaintext credentials');
    check(entries.some(d=>d.binding===p.db) && [c.DISCORD_APPLICATION_ID,c.DISCORD_USER_ID,c.DISCORD_GUILD_ID].every(id=>/^[1-9]\d{0,19}$/.test(id)),'Missing Bot identity, scope or D1 for '+p.id);
    check(typeof c.DISCORD_PUBLIC_KEY === 'string' && /^[0-9a-f]{64}$/i.test(c.DISCORD_PUBLIC_KEY), 'Missing Discord interaction verification key for '+p.id);
    check(!c.DEFAULT_RECIPIENT || (registered(c.DEFAULT_RECIPIENT) && c.DEFAULT_RECIPIENT!==p.id &&
      vars.AGENTS[c.DEFAULT_RECIPIENT].DISCORD_GUILD_ID===c.DISCORD_GUILD_ID && vars.AGENTS[c.DEFAULT_RECIPIENT].DISCORD_USER_ID===c.DISCORD_USER_ID),'Invalid default recipient for '+p.id);
    check(!Object.keys(c).some(k=>/TOKEN|SECRET|API_KEY/.test(k)), 'Use secret bindings instead of plaintext credentials');
    check(!('PUBLIC_BASE_URL' in c) && !('OAUTH_ISSUER' in c),'Public addresses derive from the shared origin');
  }
  if (vars.INTAKE_AGENTS!==undefined) check(Array.isArray(vars.INTAKE_AGENTS) && unique(vars.INTAKE_AGENTS) && vars.INTAKE_AGENTS.every(registered),'Invalid intake agents');
  return profiles;
}
export function validateDeployment(config, {remote=false}={}) {
  const profiles=validateProfiles(config);
  const origin=new URL(config.vars.SHARED_ORIGIN);
  if (config.main!=='src/shared.js' || origin.protocol!=='https:' || origin.origin!==config.vars.SHARED_ORIGIN) {
    throw new Error('Use src/shared.js and an HTTPS origin without a path');
  }
  if (remote) {
    const example = readDeploymentConfig(new URL('../wrangler.example.jsonc',import.meta.url));
    const sample = example.vars.AGENTS.atlas;
    const placeholder = origin.hostname.endsWith('.invalid') ||
      config.d1_databases.some(db => db.database_id === example.d1_databases[0].database_id) ||
      Object.values(config.vars.AGENTS).some(agent =>
        ['DISCORD_APPLICATION_ID','DISCORD_PUBLIC_KEY','DISCORD_USER_ID','DISCORD_GUILD_ID']
          .some(key => agent[key] === sample[key]));
    if (placeholder) throw new Error('Replace example values before deploying to Cloudflare.');
  }
  return profiles;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const {values}=parseArgs({options:{config:{type:'string'}}});
  const path=resolve(values.config ?? selfhostConfig);
  const profiles=validateDeployment(readDeploymentConfig(path));
  console.log('Validated '+profiles.size+' isolated agent registrations and the shared Worker.');
}
