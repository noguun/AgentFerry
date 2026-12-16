import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { makeConfig } from '../public/setup/config.js';

const script = fileURLToPath(new URL('../scripts/doctor.mjs', import.meta.url));
const valid = makeConfig({
  workerName:'bridge',origin:'https://bridge.example.org',ownerId:'1',guildId:'2',
  agents:['hook','events'].map((transport,i)=>({
    id:['atlas','peer-bot'][i], transport, applicationId:String(3+i),
    publicKey:'ab'.repeat(32),databaseId:crypto.randomUUID()
  }))
});

test('offline doctor checks mixed transports, missing keys, duplicates and unused credentials without logging values',t=>{
  const cwd=mkdtempSync(join(tmpdir(),'bridge-doctor-'));
  t.after(()=>rmSync(cwd,{recursive:true,force:true}));
  const config=join(cwd,'wrangler.selfhost.jsonc');
  const secrets=join(cwd,'.dev.vars');
  function check(status, pattern, ...flags) {
    const result=spawnSync(process.execPath,[script,...flags],{cwd,encoding:'utf8'});
    const output=result.stdout+result.stderr;
    assert.equal(result.status,status,output);
    assert.doesNotMatch(output,/sensitive|local-poll/);
    assert.match(output,pattern);
  }
  check(1,/Cannot read configuration/);
  check(1,/設定を読み込めません/,'--lang','ja');
  writeFileSync(config,'{"private":"sensitive",}');
  check(1,/Cannot read configuration/);
  writeFileSync(config,JSON.stringify({...valid,vars:{...valid.vars,ATLAS_API_KEY:'sensitive'}}));
  check(1,/Move credentials/);
  const invalid=structuredClone(valid);
  invalid.vars.AGENTS.atlas.MCP_AUTH='sensitive';
  writeFileSync(config,JSON.stringify(invalid));
  check(1,/MCP_AUTH に/,'--lang','ja');
  check(1,/Choose MCP_AUTH/);
  writeFileSync(config,JSON.stringify(valid));
  check(1,/Cannot read secrets/);
  writeFileSync(secrets,['ATLAS_API_KEY=sensitive','PEER_BOT_MCP_TOKEN=sensitive','ATLAS_POLL_TOKEN=local-poll'].join('\n'));
  check(1,/Use distinct secrets/);
  check(1,/Missing or empty: PEER_BOT_POLL_TOKEN/);
  check(1,/Replace demo value: ATLAS_POLL_TOKEN/);
  const names=['ATLAS_DISCORD_BOT_TOKEN','ATLAS_API_KEY','ATLAS_POLL_TOKEN',
    'PEER_BOT_DISCORD_BOT_TOKEN','PEER_BOT_MCP_TOKEN','PEER_BOT_POLL_TOKEN'];
  const vars=names.map((key,i)=>key+'=sensitive'+i).join('\n');
  writeFileSync(secrets,vars+'\nEXTRA=sensitive');
  check(1,/Unexpected variables/);
  writeFileSync(secrets,vars);
  check(0,/オフライン検査/,'--lang','ja');
  check(0,/Offline checks passed/,'--config',config,'--secrets',secrets);
});
