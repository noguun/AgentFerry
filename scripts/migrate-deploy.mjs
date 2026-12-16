import { createHash } from 'node:crypto';
import { bindingFields } from '../src/identity.js';
import { registrySnapshot } from '../src/oauth-clients.js';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { readDeploymentConfig, selfhostConfig, validateDeployment } from './check-deploy.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const directory = join(root, 'migrations');
const wrangler = join(root, 'node_modules/wrangler/bin/wrangler.js');
const files = readdirSync(directory).filter(name => name.endsWith('.sql')).sort();

function schemaQuery(selector) { return `
  SELECT 'column:' || s.name || '.' || p.name AS key,
         json_array(upper(p.type), p."notnull", p.dflt_value, p.pk) AS value
  FROM sqlite_schema s JOIN pragma_table_info(s.name) p WHERE s.type='table' AND s.name ${selector}
  UNION ALL
  SELECT type || ':' || name, sql FROM sqlite_schema
  WHERE type IN ('index','trigger') AND sql IS NOT NULL AND tbl_name ${selector}
  UNION ALL
  SELECT 'ledger', name FROM sqlite_schema WHERE type='table' AND name='d1_migrations'`;
}

// This scan runs only on the in-memory reference built from our migrations.
const referenceSchemaQuery = schemaQuery("NOT LIKE 'sqlite_%'");

function definitions(rows) {
  return new Map(rows.map(({ key, value }) => {
    // Wrangler and SQLite may format a CREATE statement differently. Keep quoted literals intact.
    if (key.startsWith('index:') || key.startsWith('trigger:')) {
      value = value.match(/'(?:''|[^'])*'|\w+|[^\s]/g).map(token => token.startsWith("'") ? token : token.toLowerCase()).join(' ');
    }
    return [key, value];
  }));
}

function referenceSchemas() {
  const db = new DatabaseSync(':memory:');
  try {
    const schemas = [new Map()];
    for (const file of files) {
      db.exec(readFileSync(join(directory, file), 'utf8'));
      schemas.push(definitions(db.prepare(referenceSchemaQuery).all()));
    }
    // D1 reserves internal tables. Only ask its pragma_table_info about tables
    // defined by the checked-in application schema, never the live catalog at large.
    const names = db.prepare("SELECT quote(name) AS literal FROM sqlite_schema WHERE type='table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all();
    const liveSchemaQuery = schemaQuery('IN (' + names.map(row => row.literal).join(',') + ')');
    return { schemas, liveSchemaQuery };
  } finally { db.close(); }
}

export function migrateForDeploy({ query, apply, config = readDeploymentConfig(), bindings = config.d1_databases.map(db=>db.binding) }) {
  const { schemas, liveSchemaQuery } = referenceSchemas();
  function inspect(binding) {
    const live = definitions(query(binding, liveSchemaQuery));
    const history = live.has('ledger') ? query(binding, 'SELECT name FROM d1_migrations ORDER BY id').map(row=>row.name) : [];
    const schema = schemas[history.length];
    const columns = [...live].filter(([key]) => key !== 'ledger');
    if (!schema || history.some((file,i) => file !== files[i]) || columns.length !== schema.size ||
        columns.some(([key,value]) => schema.get(key) !== value)) {
      throw new Error(binding + ': incomplete bootstrap; migration history disagrees with the database. Unsupported database. Use a fresh D1 for initial setup.');
    }
    const objects = query(binding, "SELECT type,name FROM sqlite_schema WHERE name NOT GLOB 'sqlite_*' AND tbl_name NOT GLOB '_cf_*' AND name!='d1_migrations'");
    const expectedTables = new Set([...schema.keys()].filter(key => key.startsWith('column:')).map(key => key.slice(7).split('.')[0]));
    if (objects.some(({type,name}) => type === 'table' ? !expectedTables.has(name) : !schema.has(type + ':' + name))) {
      throw new Error(binding + ': unrecognized database objects in new agent database.');
    }
    return history.length;
  }

  // Preflight every binding before writing to any of them.
  const plans = bindings.map(binding => ({ binding, pending: files.slice(inspect(binding)) }));
  const profiles=config.vars ? [...validateDeployment(config).values()].filter(p=>bindings.includes(p.db)) : [];
  for (const {id,db} of profiles) {
    if (plans.find(plan=>plan.binding===db).pending.includes(files[0])) continue;
    const [owner]=query(db,'SELECT binding_hash FROM bridge_identity WHERE id=1');
    const expected=createHash('sha256').update(JSON.stringify(bindingFields(config.vars.AGENTS[id]))).digest('hex');
    if (owner && owner.binding_hash!==expected) throw new Error(db+': D1 is bound to another bot, owner or scope.');
  }
  for (const { binding, pending } of plans) {
    if (pending.length) apply(binding, pending);
  }
  for (const binding of bindings) {
    if (inspect(binding) !== files.length) {
      throw new Error(binding + ': D1 migration verification failed; Worker deployment stopped.');
    }
    console.log(binding + ': verified through ' + files.at(-1));
  }
  // Persist removals on deployment even if no OAuth request or tick occurs
  // before a client ID is registered again. Only public registration data is used.
  for (const profile of profiles) {
    const snapshot=registrySnapshot(config.vars.AGENTS[profile.id].OAUTH_CLIENTS);
    // No operator-provided punctuation can be interpreted by the CLI's SQL parser.
    const hex=Buffer.from(snapshot,'utf8').toString('hex');
    const rows=query(profile.db,`UPDATE oauth_policy SET snapshot=CAST(X'${hex}' AS TEXT),managed=1 WHERE id=1 RETURNING id`);
    if (rows.length!==1) throw new Error(profile.db+': missing OAuth policy.');
  }
}

function main(args) {
  const {values}=parseArgs({args,options:{config:{type:'string'},remote:{type:'boolean'},local:{type:'string'}}});
  if (!!values.remote===!!values.local) throw new Error('Use --remote, or --local <isolated persistence directory>.');
  const target=values.remote ? ['--remote'] : ['--local','--persist-to',resolve(values.local)];
  const configPath=resolve(values.config ?? selfhostConfig);
  const config=readDeploymentConfig(configPath);
  validateDeployment(config,{remote:values.remote});
  const scratch = mkdtempSync(join(tmpdir(), 'bridge-d1-release-'));
  try {
    migrateForDeploy({
      config,
      query(binding, sql) {
        const output = execFileSync(process.execPath, [wrangler, 'd1', 'execute', binding, '--config', configPath,
          ...target, '--json', '--command', sql], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
        const [result] = JSON.parse(output);
        if (!result?.success || !Array.isArray(result.results)) throw new Error(binding + ': unreadable D1 response.');
        return result.results;
      },
      apply(binding, pending) {
        // Stage only the migrations that passed preflight.
        const work = join(scratch, binding);
        const migrations = join(work, 'migrations');
        mkdirSync(migrations, { recursive: true });
        for (const file of pending) {
          console.log(binding + ': applying ' + file);
          copyFileSync(join(directory, file), join(migrations, file));
        }
        const db = config.d1_databases.find(entry => entry.binding === binding);
        const stagedConfig = join(work, 'wrangler.json');
        writeFileSync(stagedConfig, JSON.stringify({ name: config.name, account_id: config.account_id,
          compatibility_date: config.compatibility_date, d1_databases: [{ ...db, migrations_dir: 'migrations' }] }));
        execFileSync(process.execPath, [wrangler, 'd1', 'migrations', 'apply', binding, '--config', stagedConfig,
          ...target, '--force'], { stdio: 'inherit' });
      }
    });
  } finally { rmSync(scratch, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
