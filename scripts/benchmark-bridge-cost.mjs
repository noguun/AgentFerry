// Compare the same Discord workload across checkouts.
// node scripts/benchmark-bridge-cost.mjs [checkout] [--d1] [--burst] [--no-public-discovery] [--no-catalog-metadata]
import assert from 'node:assert/strict';
import { resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const { values, positionals } = parseArgs({
  allowPositionals: true, allowNegative: true,
  options: {
    d1: { type:'boolean', default:false },
    burst: { type:'boolean', default:false },
    'catalog-metadata': { type:'boolean', default:true },
    'public-discovery': { type:'boolean', default:true }
  }
});
assert.ok(positionals.length < 2, 'Pass at most one checkout path');
const root = positionals.length ? pathToFileURL(resolve(positionals[0]) + sep) : new URL('../', import.meta.url);
const { D1 } = await import(new URL('test/helpers/d1.js', root));
const { sharedFixture } = await import(new URL('test/helpers/shared-fixture.js', root));
const { runSharedTick } = await import(new URL('src/shared.js', root));

const names=Array.from({length:values.burst ? 4 : 2},(_,i)=>'BENCH_'+i);
let runtime;
async function localDatabases() {
  const {Miniflare}=await import('miniflare');
  const {readFileSync,readdirSync}=await import('node:fs');
  const dir=new URL('migrations/',root);
  const migrations=readdirSync(dir).filter(n=>n.endsWith('.sql')).sort()
    .map(n=>readFileSync(new URL(n,dir),'utf8').replace(/^--.*$/gm,'').replace(/\n/g,' '));
  const config = {
    name: 'bench', compatibilityDate: '2026-11-01',
    manifest: { mainModule: 'bench.mjs', modules: {
      'bench.mjs': { type:'esm', contents:'export default {fetch(){return new Response(null)}}' }
    } },
    env: Object.fromEntries(names.map(name=>[name,{type:'d1',id:'bench-'+name}]))
  };
  runtime=new Miniflare({workers:[{config}]});
  try {
    return await Promise.all(names.map(async name=>{
      const db=await runtime.getD1Database(name);
      for (const sql of migrations) await db.exec(sql);
      return {prepare:db.prepare.bind(db),batch:db.batch.bind(db)};
    }));
  } catch(error) { await runtime.dispose(); throw error; }
}
const dbs = values.d1 ? await localDatabases() : names.map(()=>new D1());
let rowsRead=0, rowsWritten=0;
function record(result) {
  if (values.d1) {
    assert.ok(Number.isFinite(result.meta.rows_read) && Number.isFinite(result.meta.rows_written));
    rowsRead+=result.meta.rows_read;
    rowsWritten+=result.meta.rows_written;
  }
  return result;
}
const counters = { writes:0, reads:0, calls:0, batches:0 };
for (const db of dbs) {
  const prepare = db.prepare.bind(db), batch = db.batch.bind(db);
  const statements = new WeakMap();
  db.prepare = sql => {
    let raw = prepare(sql);
    // A write with RETURNING may execute via first() or all().
    const kind = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql) ||
      (/^\s*WITH\b/i.test(sql) && /\)\s*(?:INSERT|UPDATE|DELETE|REPLACE)\s/i.test(sql)) ? 'writes' : 'reads';
    const wrapped = { bind(...args) { raw=raw.bind(...args); return wrapped; } };
    for (const method of ['run','first','all']) wrapped[method] = async (...args) => {
      counters.calls++;
      counters[kind]++;
      if (values.d1 && method==='first') {
        // first() discards D1 metadata. Keep one query and select its first row.
        const row=record(await raw.all()).results[0];
        return row ? (args.length ? row[args[0]] : row) : null;
      }
      return record(await raw[method](...args));
    };
    statements.set(wrapped, { get raw(){return raw;}, kind });
    return wrapped;
  };
  db.batch = group => {
    // One binding call, regardless of the number of SQL statements in its transaction.
    counters.calls++;
    counters.batches++;
    return batch(group.map(statement => {
      const { raw, kind } = statements.get(statement);
      counters[kind]++;
      return raw;
    })).then(results=>results.map(record));
  };
}
const rowsChanged = () => values.d1 ? null : dbs.reduce((sum, db) => sum + db.db.prepare('SELECT total_changes() AS n').get().n, 0);
const savedFetch = globalThis.fetch, RealDate = Date;
let clock = Date.parse('2026-11-29T09:15:00Z');
class BenchDate extends RealDate {
  constructor(...args) { super(...(args.length ? args : [clock])); }
  static now() { return clock; }
}
globalThis.Date = BenchDate;
try {
  const f = await sharedFixture(dbs[0], dbs[1], values.burst ? {haru:dbs[2],sora:dbs[3]} : undefined);
  f.bindings.INTAKE_AGENTS = Object.keys(f.bindings.AGENTS);
  // Compare old and new checkouts even when the fixture uses different agent IDs.
  const primary = f.bindings.INTAKE_AGENTS.find(id => f.bindings.AGENTS[id].DISCORD_APPLICATION_ID === '20');
  assert.ok(primary, 'The benchmark requires a fixture with application ID 20');
  const rooms = values.burst ? Array.from({length:20}, (_,i) => ({...f.channels[0],id:String(600+i),name:'public-'+i})) : [];
  f.channels.push(...rooms);
  if (values['public-discovery']) f.bindings.SOCIAL_PUBLIC_GUILD_ID = f.bindings.AGENTS[primary].DISCORD_GUILD_ID;
  // Include the production registration hook in the warm steady-state measurement.
  if (await dbs[0].prepare("SELECT 1 FROM sqlite_schema WHERE name='command_registration'").first()) {
    f.bindings.AGENTS[primary].BRIDGE_COMMAND_REVISION = '1';
    await dbs[0].prepare("INSERT INTO command_registration(revision,ready,next_attempt_at) VALUES('1',1,0)").run();
  }
  globalThis.fetch = f.fetcher;
  async function measure(run) {
    f.calls.length = counters.writes = counters.reads = counters.calls = counters.batches = 0;
    rowsRead=rowsWritten=0;
    const before = rowsChanged();
    await run();
    await f.drain();
    return {
      discord_http:f.calls.filter(c => c.host === 'discord.com').length,
      other_http:f.calls.filter(c => c.host !== 'discord.com').length,
      d1_calls:counters.calls, d1_batches:counters.batches,
      d1_reads:counters.reads, d1_writes:counters.writes, ...(values.d1 ?
        {rows_read:rowsRead,rows_written:rowsWritten} : {d1_rows_changed:rowsChanged() - before})
    };
  }
  async function tick() {
    clock += 60000;
    if (values['catalog-metadata']) {
      for (const channel of f.channels) channel.last_message_id = f.posts.findLast(m => m.channel_id === channel.id)?.id ?? null;
    }
    const results = await runSharedTick({}, f.bindings, f.ctx);
    assert.ok(results.every(r => r.ok), JSON.stringify(results));
    await f.drain();
  }
  await tick();
  await tick(); // Both cursor sets have observed the setup panel.
  const idle = await measure(tick);
  async function shortChat() {
    const message = f.post('<@20> おはよう', { id:'10' }, { mentions:[{id:'20'}] });
    await tick();
    const claim = await f.claim(f.make(primary), 'message:' + message.id);
    await f.make(primary).tool('collaborate', { action:'talk', id:claim.id, claim_token:claim.claim_token,
      text:'おはよう！', delivery_id:'benchmark-chat-reply' });
    assert.equal(f.posts.filter(p => p.content === 'おはよう！').length, 1);
  }
  const config = { agents:dbs.length, public_discovery:values['public-discovery'], catalog_metadata:values['catalog-metadata'], tick_seconds:60 };
  if (values.burst) {
    for (let i=0; i<6; i++) await tick(); // Warm all rooms across cursor rotations.
    const ids = rooms.map(room => 'message:'+f.post('<@20> おはよう', {id:'10'}, {channel_id:room.id,mentions:[{id:'20'}]}).id);
    const burst = await measure(tick);
    const received = () => Promise.all(dbs.map(async db => {
      const query='SELECT COUNT(*) AS n FROM requests WHERE id IN (SELECT value FROM json_each(?))';
      return (await db.prepare(query).bind(JSON.stringify(ids)).first()).n;
    }));
    const first = await received();
    await tick();
    const second = await received();
    assert.deepEqual(second,[20,0,0,0]);
    console.log(JSON.stringify({config,idle,burst,received_by_agent:{first_tick:first,after_two_ticks:second}}));
  } else {
    console.log(JSON.stringify({config,idle,chat:await measure(shortChat)}));
  }
} finally {
  globalThis.fetch = savedFetch;
  globalThis.Date = RealDate;
  await runtime?.dispose();
}
