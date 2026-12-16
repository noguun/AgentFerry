import assert from 'node:assert/strict';
import test from 'node:test';
import { readDeploymentConfig, validateDeployment } from '../scripts/check-deploy.mjs';

const example=new URL('../wrangler.example.jsonc',import.meta.url);
test('the self-host example uses only its own agent and database',()=>{
  const config=readDeploymentConfig(example);
  const profiles=validateDeployment(config);
  assert.deepEqual([...profiles.keys()],['atlas']);
  const atlas=profiles.get('atlas');
  assert.equal(atlas.path,'');
  assert.deepEqual([atlas.db,atlas.key,atlas.token,atlas.poll],['ATLAS_DB','ATLAS_API_KEY','ATLAS_DISCORD_BOT_TOKEN','ATLAS_POLL_TOKEN']);
  assert.throws(()=>validateDeployment(config,{remote:true}),/Replace example/);
});
test('deployments require HTTPS and separate secret bindings',()=>{
  const atlas=readDeploymentConfig(example);
  atlas.vars.SHARED_ORIGIN='http://insecure.example.org';
  assert.throws(()=>validateDeployment(atlas),/HTTPS/);
  atlas.vars.SHARED_ORIGIN='https://bridge.example.org';
  atlas.vars.ATLAS_API_KEY=crypto.randomUUID();
  assert.throws(()=>validateDeployment(atlas),/secret binding/);
});

test('remote preflight checks each placeholder independently and accepts a complete config',()=>{
  const config = readDeploymentConfig(example);
  const sample = structuredClone(config);
  const agent = config.vars.AGENTS.atlas;
  config.vars.SHARED_ORIGIN='https://bridge.example.org';
  Object.assign(agent,{ DISCORD_USER_ID:'10', DISCORD_GUILD_ID:'100',
    DISCORD_APPLICATION_ID:'20', DISCORD_PUBLIC_KEY:'ab'.repeat(32) });
  config.d1_databases[0].database_id=crypto.randomUUID();
  const remote = () => validateDeployment(config,{remote:true});
  assert.ok(remote().has('atlas'));
  for (const field of ['DISCORD_USER_ID','DISCORD_GUILD_ID','DISCORD_APPLICATION_ID','DISCORD_PUBLIC_KEY']) {
    const saved=agent[field];
    agent[field]=sample.vars.AGENTS.atlas[field];
    assert.throws(remote,/Replace example/);
    agent[field]=saved;
  }
  config.d1_databases[0].database_id=sample.d1_databases[0].database_id;
  assert.throws(remote,/Replace example/);
});

test('paths, transports, registrars and coordination database are explicit',()=>{
  for (const key of ['BRIDGE_CONTROL_AGENT','BRIDGE_ROOM_AGENT','BRIDGE_SHARED_DB','PATH','TRANSPORT']) {
    const config=readDeploymentConfig(example);
    delete (key.startsWith('BRIDGE_') ? config.vars : config.vars.AGENTS.atlas)[key];
    assert.throws(()=>validateDeployment(config),/registrar|database|profile/);
  }
});
