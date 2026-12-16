import assert from 'node:assert/strict';
import test from 'node:test';
import { makeConfig, formFromConfig, connections } from '../public/setup/config.js';
import { readDeploymentConfig, validateDeployment } from '../scripts/check-deploy.mjs';
import { agentForPath } from '../src/agent-profiles.js';
import { agentContext, agentEnvironment } from '../src/shared.js';

const example = readDeploymentConfig(new URL('../wrangler.example.jsonc', import.meta.url));
const atlas = example.vars.AGENTS.atlas;
const input = {
  workerName: example.name, origin: example.vars.SHARED_ORIGIN,
  ownerId: atlas.DISCORD_USER_ID, guildId: atlas.DISCORD_GUILD_ID,
  agents: [{id: 'atlas', transport: atlas.TRANSPORT, applicationId: atlas.DISCORD_APPLICATION_ID,
    publicKey: atlas.DISCORD_PUBLIC_KEY, databaseId: example.d1_databases[0].database_id}]
};
const second = {id: 'a-b', transport: 'events', applicationId: '444444444444444444',
  publicKey: 'bc'.repeat(32), databaseId: 'ab000000-0000-4000-8000-000000000002'};
const third = {id: 'setup', transport: 'hook', applicationId: '555555555555555555',
  publicKey: 'de'.repeat(32), databaseId: 'ab000000-0000-4000-8000-000000000003'};

function checkRuntime(config) {
  const profiles = validateDeployment(config);
  const bindings = {...config.vars};
  for (const p of profiles.values()) {
    bindings[p.db] = {};
    for (const key of [p.token, p.poll, p.key]) bindings[key] = 'test-only-' + key;
  }
  const ids = Object.keys(config.vars.AGENTS);
  for (const [index, id] of ids.entries()) {
    const db = config.d1_databases[index];
    const base = index ? '/' + id : '';
    const env = agentEnvironment(bindings, id);
    assert.equal(agentForPath(base + '/mcp', profiles), id);
    assert.equal(env.PUBLIC_BASE_URL, config.vars.SHARED_ORIGIN + base);
    assert.equal(env.BRIDGE_COMMAND_OWNER, index === 0);
    assert.equal(env.CHANNEL_SETUP_AGENT, ids[0]);
    assert.equal(env.DB, bindings[db.binding]);
    assert.equal(db.database_name, id + '-bridge');
    assert.equal(agentContext(bindings, id, {}).knowledgeDb, bindings[config.d1_databases[0].binding]);
    assert.deepEqual(Object.keys(env.BRIDGE_AGENTS), ids);
    if (env.BRIDGE_TRANSPORT === 'events') {
      assert.equal(env.OAUTH_ISSUER,env.MCP_AUTH==='bearer'?undefined:env.PUBLIC_BASE_URL);
      assert.equal(env.EVENTS_ENABLED, 'true');
      assert.deepEqual(env.EVENTS_ALLOWED_ORIGINS.split(','), ['https://chatgpt.com', 'https://connectors.api.openai.com']);
      assert.equal(env.MCP_TOKEN, bindings[profiles.get(id).key]);
    } else {
      assert.equal(env.EVENTS_ENABLED, 'false');
      assert.equal(env.HOOK_API_KEY, bindings[profiles.get(id).key]);
    }
  }
}

test('the setup form generates the complete self-host example and runs its single root agent', () => {
  const config = makeConfig({...input, origin: input.origin + '/'});
  assert.deepEqual(config, example);
  checkRuntime(config);
});

test('three reordered agents use the first registrars and shared D1, with isolated bindings and routes', () => {
  const config = makeConfig({...input, workerName: 'my-agents', agents: [second, third, input.agents[0]]});
  assert.deepEqual(config.d1_databases.map(d => d.binding), ['A_B_DB', 'SETUP_DB', 'ATLAS_DB']);
  checkRuntime(config);
});

test('setup rejects invalid public configuration and collisions before generating files', () => {
  const agent = input.agents[0];
  for (const [overrides, error] of [
    [{workerName: 'bad/name'}, /Worker/], [{workerName: '-'}, /Worker/],
    [{origin: 'http://example.invalid'}, /URL/], [{origin: input.origin + '/mcp'}, /URL/],
    [{origin: 'https://secret@example.invalid'}, /URL/], [{origin: input.origin + '?token=test'}, /URL/],
    [{ownerId: 123456789012345678}, /利用者ID/], [{guildId: '18446744073709551616'}, /サーバーID/],
    [{agents: []}, /Bot/], [{agents: [null]}, /担当ID/],
    [{agents: [{...agent, id: 'mcp'}]}, /予約/], [{agents: [{...agent, id: '1bot'}]}, /担当ID/],
    [{agents: [{...agent, transport: 'unknown'}]}, /接続方式/],
    [{agents: [{...agent, applicationId: '0123'}]}, /Application ID/],
    [{agents: [{...agent, publicKey: 'abcd'}]}, /公開鍵/], [{agents: [{...agent, databaseId: '123'}]}, /UUID/],
    [{agents: [agent, {...second, id: agent.id}]}, /担当IDが重複/],
    [{agents: [agent, {...second, applicationId: agent.applicationId}]}, /Application IDが重複/],
    [{agents: [second, {...third, databaseId: second.databaseId.toUpperCase()}]}, /D1 IDが重複/],
    [{agents: [second, {...third, id: 'a_b'}]}, /バインディング/]
  ]) assert.throws(() => makeConfig({...input, ...overrides},'ja'), error);
});

test('validation errors identify the affected input, including its row after a binding collision', () => {
  assert.throws(() => makeConfig({...input, origin: ''}), {field: 'origin', agentIndex: undefined});
  assert.throws(() => makeConfig({...input, agents: []}), {field: 'agents', agentIndex: undefined});
  assert.throws(() => makeConfig({...input, agents: [input.agents[0], {...second, publicKey: 'bad'}]}),
    {field: 'publicKey', agentIndex: 1});
  assert.throws(() => makeConfig({...input, agents: [second, {...third, id: 'a_b'}]}),
    {field: 'id', agentIndex: 1});
});

test('setup reopens generated files losslessly and derives the same bindings as the Worker',()=>{
  const config=makeConfig({...input,agents:[second,input.agents[0]]});
  assert.deepEqual(makeConfig(formFromConfig(config)),config);
  for (const item of connections(config)) {
    const profile=validateDeployment(config).get(item.id);
    assert.deepEqual(item.secrets,[profile.token,profile.key,profile.poll]);
    assert.equal(item.urls.MCP,config.vars.SHARED_ORIGIN+profile.path+'/mcp');
    assert.equal('Hook Status' in item.urls,profile.transport==='hook');
  }
  for (const change of [
    c=>{c.vars.EXTRA='private';},
    c=>{c.vars.AGENTS.atlas.PATH='/other';},
    c=>{c.d1_databases.reverse();},
    c=>{c.vars.AGENTS.atlas.DISCORD_USER_ID='123';},
    c=>{c.vars.AGENTS.atlas.DISCORD_BOT_TOKEN='example';},
    c=>{c.triggers.crons=[];}
  ]) {
    const custom=structuredClone(config);
    change(custom);
    assert.throws(()=>formFromConfig(custom));
  }
});

test('setup round trips independent MCP auth and transport and rejects ambiguous or unsafe registrations',()=>{
  const remote={metadata_url:'https://client.example/client.json'};
  const web={client_id:'portal',client_name:'Portal',redirect_uris:['https://portal.example/callback']};
  const build=clients=>makeConfig({...input,agents:[{...input.agents[0],auth:'oauth',clients},second]});
  const config=build([remote,web,{...web,client_id:'paused',enabled:false}]);
  checkRuntime(config);
  assert.deepEqual(makeConfig(formFromConfig(config)),config);
  const profiles=validateDeployment(config);
  assert.equal(profiles.get('atlas').auth,'oauth');
  assert.equal(profiles.get('a-b').auth,'bearer');
  assert.equal(build([]).vars.AGENTS.atlas.OAUTH_CLIENTS.length,0);
  assert.throws(()=>makeConfig({...input,agents:[{...input.agents[0],auth:'oauth',clients:[web,web]}]},'ja'),/ID が重複/);
  assert.throws(()=>build([web,web]),/Duplicate OAuth client ID/);
  for (const clients of [[web,web],[remote,{...web,client_id:remote.metadata_url}],[{...web,client_secret:'forbidden'}],
    [{...web,type:'native'}],[{...web,redirect_uris:['http://portal.example/cb']}],[{...remote,enabled:'0'}],
    ...['http://public.example/client','https://public.example/','https://x@public.example/a','https://public.example/a#',
      'https://localhost/a','https://10.0.0.1/a','https://[::1]/a','https://test.local/a','https://dev.internal/a'
    ].map(metadata_url=>[{metadata_url}])]) assert.throws(()=>build(clients),{field:'clients',agentIndex:0});
  delete config.vars.AGENTS.atlas.MCP_AUTH;
  assert.throws(()=>validateDeployment(config),/MCP_AUTH/);
});

test('UI locale is independent of notification language',()=>{
  assert.throws(()=>makeConfig({...input,origin:''}),/HTTPS origin/);
  for (const language of ['ja','en']) {
    const config=makeConfig({...input,language});
    assert.deepEqual(makeConfig(formFromConfig(config),'ja'),config);
    assert.equal(config.vars.BRIDGE_LANGUAGE,language);
  }
  assert.throws(()=>makeConfig({...input,language:'bad'}),{field:'language'});
});
