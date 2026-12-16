import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import worker from '../src/shared.js';
import { D1 } from './helpers/d1.js';

const read = file => readFileSync(new URL('../' + file, import.meta.url), 'utf8');

test('the package, MCP template and public documentation identify AgentFerry', () => {
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  const manifest = JSON.parse(read('server.json'));
  assert.equal(pkg.name, 'agentferry');
  assert.equal(lock.name, pkg.name);
  assert.equal(lock.packages[''].name, pkg.name);
  assert.equal(manifest.name, 'io.github.noguun/' + pkg.name);
  assert.equal(manifest.title, 'AgentFerry');
  assert.equal(manifest.repository.url, 'https://github.com/noguun/AgentFerry');
  const readme = read('README.md');
  assert.equal(readme.split('\n')[0], '# ' + manifest.title);
  assert.ok(readme.includes(manifest.repository.url + '/actions/workflows/check.yml/badge.svg'));
});

test('the registry template connects to the root Hook bot and exposes exactly the documented tools', async t => {
  const manifest = JSON.parse(read('server.json'));
  const [remote] = manifest.remotes;
  assert.equal(remote.type, 'streamable-http');
  const [header] = remote.headers;
  assert.equal(header.name, 'Authorization');
  assert.ok(header.isRequired && header.isSecret);
  assert.equal(header.value, undefined);
  assert.equal(header.default, undefined);

  const { name, vars } = JSON.parse(read('wrangler.example.jsonc'));
  const values = { worker: name, subdomain: 'test-owner' };
  const url = remote.url.replace(/\{(\w+)\}/g, (_, key) => {
    assert.equal(remote.variables[key].isRequired, true);
    return values[key];
  });
  const origin = 'https://' + name + '.test-owner.workers.dev';
  assert.equal(url, origin + '/mcp');
  const db = new D1();
  t.after(() => db.db.close());
  const env = { ...vars, SHARED_ORIGIN: origin, ATLAS_DB: db, ATLAS_API_KEY: 'local-key',
    ATLAS_DISCORD_BOT_TOKEN: 'local-bot', ATLAS_POLL_TOKEN: 'local-poll' };
  const call = (method, headers = {}) => worker.fetch(new Request(url, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method })
  }), env, {});
  assert.equal((await call('initialize')).status, 401);
  const auth = { [header.name]: 'Bearer ' + env.ATLAS_API_KEY };
  const init = await (await call('initialize', auth)).json();
  assert.equal(init.result.serverInfo.version, manifest.version);
  assert.equal(manifest.version, JSON.parse(read('package.json')).version);
  const { result } = await (await call('tools/list', auth)).json();
  const table = read('README.md').split('## MCP tools\n')[1].split('\n## ')[0];
  const documented = Array.from(table.matchAll(/^\| `(\w+)` \|/gm), match => match[1]);
  assert.deepEqual(documented.sort(), result.tools.map(tool => tool.name).sort());
});

test('the lockfile and user guides match the package release', () => {
  const { version } = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  assert.equal(lock.version, version);
  assert.equal(lock.packages[''].version, version);
  const example = read('README.md').split('## Try a request offline')[1].split('\n## ')[0];
  for (const text of [example, read('TOOL_GUIDE.md').split('\n')[0]]) {
    assert.equal(text.match(/\bv(\d+\.\d+\.\d+)\b/)?.[1], version);
  }
});

test('documented action groups match the public MCP catalog', async()=>{
  const {toolGroups}=await import('../src/tool-catalog.js');
  const rows=read('docs/protocol.md').split('## Tool actions')[1].split('## Adjacent')[0];
  const actions=Object.fromEntries([...rows.matchAll(/^\| `(\w+)` \| (.+) \|$/gm)]
    .map(([,name,list])=>[name,list.split(', ').map(item=>item.slice(1,-1))]));
  assert.deepEqual(actions,Object.fromEntries(Object.entries(toolGroups).map(([k,v])=>[k,Object.keys(v)])));
});
