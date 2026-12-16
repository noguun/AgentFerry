import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { constants } from 'node:sqlite';
import { readDeploymentConfig } from '../scripts/check-deploy.mjs';
import { principal } from '../src/identity.js';
import { migrateForDeploy } from '../scripts/migrate-deploy.mjs';
import { D1 } from './helpers/d1.js';

const files = readdirSync(new URL('../migrations/', import.meta.url)).filter(name => name.endsWith('.sql')).sort();
const schema = file => readFileSync(new URL('../migrations/' + file, import.meta.url), 'utf8');
const ledger = 'CREATE TABLE IF NOT EXISTS d1_migrations(id INTEGER PRIMARY KEY, name TEXT UNIQUE, applied_at TEXT DEFAULT CURRENT_TIMESTAMP NOT NULL)';

function fixture(t, novaVersion, atlasVersion) {
  const dbs = { NOVA_DB: new D1(novaVersion).db, ATLAS_DB: new D1(atlasVersion).db };
  t.after(() => Object.values(dbs).forEach(db => db.close()));
  const operations = [];
  const config = {d1_databases: Object.keys(dbs).map(binding => ({binding}))};
  for (const [binding, version] of [['NOVA_DB',novaVersion], ['ATLAS_DB',atlasVersion]]) {
    const db = dbs[binding];
    db.exec(ledger);
    for (const file of files.filter(file => file.slice(0,4) <= version)) {
      db.prepare("INSERT INTO d1_migrations(name,applied_at) VALUES (?, 'original time')").run(file);
    }
  }
  const client = {
    config,
    query: (binding, sql) => dbs[binding].prepare(sql).all(),
    apply(binding, pending) {
      const db = dbs[binding];
      db.exec(ledger);
      for (const file of pending) {
        operations.push([binding, file, 'apply']);
        db.exec('BEGIN');
        try {
          db.exec(schema(file));
          db.prepare('INSERT INTO d1_migrations(name) VALUES (?)').run(file);
          db.exec('COMMIT');
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      }
    }
  };
  return { dbs, operations, client };
}

test('preflight rejects unsupported ledgers without touching either database', t=>{
  const {dbs,client,operations}=fixture(t,'0000','0000');
  dbs.ATLAS_DB.exec("INSERT INTO d1_migrations(name) VALUES ('0001.sql')");
  assert.throws(()=>migrateForDeploy(client),/ATLAS_DB: .*Unsupported database/);
  assert.equal(operations.length,0);
});

test('interrupted bootstrap retries only the remaining database', t=>{
  const {client,operations,dbs}=fixture(t,'0000','0000');
  const apply=client.apply;
  assert.throws(()=>migrateForDeploy({...client,apply(binding,pending){
    if(binding==='ATLAS_DB') throw Error('interrupted');
    apply(binding,pending);
  }}),/interrupted/);
  dbs.NOVA_DB.exec("INSERT INTO cursors VALUES ('channel','message')");
  operations.length=0;
  migrateForDeploy(client);
  assert.deepEqual(operations,files.map(f=>['ATLAS_DB',f,'apply']));
  assert.equal(dbs.NOVA_DB.prepare('SELECT message_id FROM cursors').get().message_id,'message');
  assert.throws(()=>migrateForDeploy({...client,bindings:['ATLAS_DB'],query(binding,sql){
    return client.query(binding,sql).map(r=>r.key?.startsWith('index:')?{...r,value:r.value+' WHERE 0'}:r);
  }}),/migration history disagrees/);
});

test('postflight detects a skipped migration',t=>{
  const {client}=fixture(t,'0000','0000');
  assert.throws(()=>migrateForDeploy({...client,apply(){}}),/verification failed/);
});

test('a recorded release cannot deploy with a missing feature table', t => {
  const { dbs, client } = fixture(t, '9999', '9999');
  migrateForDeploy(client);
  dbs.ATLAS_DB.exec('DROP TABLE shared_notes');
  assert.throws(() => migrateForDeploy(client), /ATLAS_DB: .*migration history disagrees/);
});

test('production preflight checks the application schema when D1 denies metadata for its internal table', t => {
  const { dbs, client } = fixture(t, '9999', '9999');
  for (const db of Object.values(dbs)) {
    db.exec('CREATE TABLE _cf_KV (key TEXT PRIMARY KEY, value BLOB)');
    db.setAuthorizer((action, name, target) =>
      action === constants.SQLITE_PRAGMA && name === 'table_info' && target === '_cf_KV'
        ? constants.SQLITE_DENY : constants.SQLITE_OK);
    assert.throws(() => db.prepare("SELECT * FROM pragma_table_info('_cf_KV')").all(), /not authorized/);
  }
  migrateForDeploy(client);
  migrateForDeploy(client);
});

test('new agent databases resume from every committed Wrangler bootstrap boundary', t => {
  const { dbs, client, operations } = fixture(t, '0000', '0000');
  const all = readdirSync(new URL('../migrations/', import.meta.url)).filter(f => f.endsWith('.sql')).sort();
  const bindings = all.map((_,i) => 'NEW_' + i);
  for (const [i,binding] of bindings.entries()) {
    const db = dbs[binding] = new D1('0000').db;
    db.exec('CREATE TABLE _cf_KV(key BLOB PRIMARY KEY,value BLOB)');
    db.setAuthorizer((action,name,target) =>
      action === constants.SQLITE_PRAGMA && name === 'table_info' && target === '_cf_KV'
        ? constants.SQLITE_DENY : constants.SQLITE_OK);
    if (i) client.apply(binding, all.slice(0,i));
  }
  operations.length = 0;
  migrateForDeploy({ ...client, bindings });
  for (const [i,binding] of bindings.entries()) {
    assert.deepEqual(operations.filter(([b]) => b === binding).map(([,file,action]) => [file,action]), all.slice(i).map(file => [file,'apply']));
    assert.deepEqual(dbs[binding].prepare('SELECT name FROM d1_migrations ORDER BY id').all().map(r => r.name), all);
    assert.equal(dbs[binding].prepare('SELECT count(*) AS n FROM subscription_auth').get().n, 0);
  }
  operations.length = 0;
  migrateForDeploy({ ...client, bindings });
  assert.equal(operations.length, 0);
});

test('a missing table, an untracked new schema and an unrelated database all block writes', t => {
  const { dbs, client, operations } = fixture(t, '9999', '9999');
  dbs.ATLAS_DB.exec('DROP TABLE subscription_auth');
  dbs.NEW_DB = new D1('0000').db;
  dbs.PARTIAL_DB = new D1('0012').db;
  assert.throws(() => migrateForDeploy({ ...client, bindings:['NEW_DB','ATLAS_DB'] }), /ATLAS_DB: incomplete/);
  assert.throws(() => migrateForDeploy({ ...client, bindings:['NEW_DB','PARTIAL_DB'] }), /PARTIAL_DB: incomplete bootstrap/);
  dbs.NEW_DB.exec("CREATE VIEW existing_view AS SELECT 'existing data' AS value");
  assert.throws(() => migrateForDeploy({ ...client, bindings:['NOVA_DB','NEW_DB'] }), /NEW_DB: unrecognized database/);
  assert.equal(dbs.NEW_DB.prepare('SELECT value FROM existing_view').get().value, 'existing data');
  assert.equal(operations.length, 0);
});

test('deployment records removals without traffic, fences a draining Worker and preserves other clients',async t=>{
  const {client,dbs}=fixture(t,'0002','0002');
  const config=readDeploymentConfig(new URL('../wrangler.example.jsonc',import.meta.url));
  const profile=config.vars.AGENTS.atlas, db=dbs.ATLAS_DB;
  Object.assign(profile,{MCP_AUTH:'oauth',OAUTH_CLIENTS:[
    {client_id:'app',client_name:"Owner's app",redirect_uris:['https://portal.example/cb']},
    {metadata_url:'https://other.example/client.json'}
  ]});
  const deploy=()=>migrateForDeploy({...client,config});
  const generation=id=>db.prepare('SELECT generation FROM oauth_clients WHERE client_id=?').get(id).generation;
  const adapter=Object.assign(Object.create(D1.prototype),{db});
  const env=()=>({...structuredClone(profile),DB:adapter,MCP_TOKEN:'x'.repeat(64)});
  deploy();
  const original=env(),owner=await principal(env());
  profile.OAUTH_CLIENTS.reverse();
  deploy();
  assert.equal(generation('app'),1);
  const removed=profile.OAUTH_CLIENTS.pop();
  deploy();
  await assert.rejects(principal(original),/registrations differ/);
  assert.equal(db.prepare("SELECT registration FROM oauth_clients WHERE client_id='app'").get().registration,null);
  profile.OAUTH_CLIENTS.push(removed);
  deploy();
  assert.equal(generation('app'),3);
  assert.equal(generation(profile.OAUTH_CLIENTS[0].metadata_url),1);
  assert.equal(await principal(env()),owner);
  profile.DISCORD_USER_ID='999999';
  profile.OAUTH_CLIENTS=[];
  assert.throws(deploy,/bound to another bot/);
  assert.equal(generation('app'),3);
});
