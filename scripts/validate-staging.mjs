import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { readDeploymentConfig, validateProfiles } from './check-deploy.mjs';

// Validate the actual staging config before using stage credentials or deploying test bindings.
export function validateStagingConfig(path,production=readDeploymentConfig()) {
  const stage=JSON.parse(readFileSync(path,'utf8')), config=stage.vars||{};
  const fail=condition=>{if(!condition)throw new Error('Staging requires its own Worker, origin, isolated D1 databases, Discord applications and guild.');};
  const origin=new URL(config.SHARED_ORIGIN);
  fail(stage.name && stage.name!==production.name && !stage.routes?.length && !stage.route && !stage.services?.length &&
    stage.main===production.main && origin.protocol==='https:' && origin.origin===config.SHARED_ORIGIN &&
    origin.origin!==production.vars.SHARED_ORIGIN && origin.hostname.endsWith('.workers.dev') && origin.hostname.split('.')[0]===stage.name);
  const dbs=stage.d1_databases||[], bots=Object.values(config.AGENTS||{}), prodBots=Object.values(production.vars.AGENTS);
  try { validateProfiles(stage); } catch { fail(false); }
  fail(dbs.every(d=>/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(d.database_id)&&production.d1_databases.every(p=>p.database_id!==d.database_id && p.database_name!==d.database_name)));
  const id=v=>typeof v==='string' && /^[1-9]\d{0,19}$/.test(v);
  fail(bots.length>0);
  fail(bots.every(b=>id(b.DISCORD_APPLICATION_ID)&&id(b.DISCORD_GUILD_ID)&&b.DISCORD_GUILD_ID===bots[0].DISCORD_GUILD_ID&&prodBots.every(p=>p.DISCORD_APPLICATION_ID!==b.DISCORD_APPLICATION_ID && p.DISCORD_GUILD_ID!==b.DISCORD_GUILD_ID)));
  return stage;
}
if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  validateStagingConfig(process.argv[2]);
  console.log('Verified isolated staging bindings.');
}
