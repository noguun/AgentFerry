import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), 'bridge-test-migration-'));
const state = join(scratch, 'state');
const directory = join(root, 'migrations');
const files = readdirSync(directory).filter(name => name.endsWith('.sql')).sort();
const wrangler = join(root, 'node_modules/wrangler/bin/wrangler.js');
const options = { cwd: root, encoding: 'utf8', env: { ...process.env, WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: join(scratch, 'wrangler.log') } };
const config = 'wrangler.example.jsonc';
function localSql(sql) {
  return JSON.parse(execFileSync(process.execPath, [wrangler, 'd1', 'execute', 'ATLAS_DB',
    '--config', config, '--local', '--persist-to', state, '--json', '--command', sql], options))[0].results;
}
const migrate = () => execFileSync(process.execPath, ['scripts/migrate-deploy.mjs', '--config', config, '--local', state], options);
try {
  const first = migrate();
  assert.match(first, /ATLAS_DB: applying 0001/);
  assert.ok(first.includes('ATLAS_DB: verified through ' + files.at(-1)));
  assert.deepEqual(localSql('SELECT name FROM d1_migrations ORDER BY id').map(row=>row.name), files);
  localSql("INSERT INTO requests(id,source,channel_id,user_id,payload,created_at,status,first_claimed_at,progress_due_at) VALUES ('original','message','c','u','{}',5,'claimed',20,777)");
  // Exercise the policy triggers in workerd as well as the SQLite fixture.
  localSql(`UPDATE oauth_policy SET snapshot='{"demo":"registered"}' WHERE id=1`);
  assert.equal(localSql("SELECT generation FROM oauth_clients WHERE client_id='demo'")[0].generation,1);
  const second = migrate();
  assert.doesNotMatch(second, /: applying /);
  assert.ok(second.includes('ATLAS_DB: verified through ' + files.at(-1)));
  assert.deepEqual(localSql("SELECT generation,registration FROM oauth_clients WHERE client_id='demo'"),[{generation:2,registration:null}]);
  assert.equal(localSql("SELECT progress_due_at FROM requests WHERE id='original'")[0].progress_due_at, 777);
  console.log('Wrangler first install and repeat deployment verified against isolated local D1.');
} finally { rmSync(scratch, { recursive: true, force: true }); }
