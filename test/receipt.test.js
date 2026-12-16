import { claimRequest } from '../src/requests.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import worker, { Bridge } from '../src/worker.js';
import { D1 } from './helpers/d1.js';

function fixture(bot = '20') {
  const env = { DB: new D1(), DISCORD_CHANNEL_MODE: 'guild', DISCORD_GUILD_ID: '100', DISCORD_USER_ID: '10', DISCORD_APPLICATION_ID: bot, DISCORD_BOT_TOKEN: `fixture-${bot}`, MCP_TOKEN: 'fixture' };
  const calls = [];
  const fetcher = async (url, options = {}) => {
    calls.push({ path: new URL(url).pathname.replace('/api/v10', ''), ...options });
    if (options.method === 'PUT') return new Response(null, { status: 204 });
    if (options.method === 'POST') return Response.json({ id: '500' });
    if (String(url).includes('/messages?')) return Response.json([]);
    return Response.json({ id: '200', guild_id: '100', type: 0 });
  };
  const bridge = new Bridge(env, fetcher);
  const save = async (id = '300', source = 'message', user = '10', channel = '200') => {
    const requestId = `${source}:${id}`;
    await bridge.save(requestId, source, channel, id, user, { message: { content: 'Question', attachments: [] }, context: [], context_cached: 1, ...(source === 'conversation' ? { conversation: { expires_at: Date.now() + 60000 } } : {}) });
    return requestId;
  };
  const receipts = () => calls.filter(c => c.path.includes('/reactions/'));
  return { env, bridge, calls, fetcher, save, receipts };
}

test('each Bot marks the original request once on first claim, without extra history or action locks', async () => {
  for (const bot of ['20', '30']) {
    const f = fixture(bot), id = await f.save();
    await f.bridge.sql("UPDATE requests SET thread_id='201' WHERE id=?", id).run();
    const claim = await f.bridge.tool('claim_request', { id });
    assert.equal(claim.claimed, true);
    assert.equal(f.calls.length, 1);
    assert.equal(f.receipts()[0].path, `/channels/200/messages/300/reactions/${encodeURIComponent('👀')}/@me`);
    assert.equal(f.receipts()[0].method, 'PUT');
    assert.equal(f.receipts()[0].headers.Authorization, `Bot fixture-${bot}`);
    assert.ok(f.receipts()[0].signal instanceof AbortSignal);
    assert.equal((await f.bridge.sql('SELECT COUNT(*) AS n FROM request_actions').first()).n, 0);
    assert.equal((await f.bridge.tool('claim_request', { id })).claimed, false);
    await f.bridge.tool('renew_claim', { id, claim_token: claim.claim_token });
    await f.bridge.tool('read_request', { id });
    await f.bridge.sql('UPDATE requests SET lease_until=0 WHERE id=?', id).run();
    assert.equal((await new Bridge(f.env, f.fetcher).tool('claim_request', { id })).claimed, true);
    // Returning delegated work reopens the existing parent, preserving its first-claim timestamp.
    await f.bridge.sql("UPDATE requests SET status='pending',claim_token=NULL,lease_until=0 WHERE id=?", id).run();
    assert.equal((await f.bridge.tool('read_request', { id, claim: true })).claimed, true);
    assert.equal(f.receipts().length, 1);
  }
});

test('only one of eight competing combined claims sends a receipt', async () => {
  const f = fixture(), id = await f.save();
  const claims = await Promise.all(Array.from({ length: 8 }, () => f.bridge.tool('read_request', { id, claim: true, detail: 'compact' })));
  assert.equal(claims.filter(c => c.claimed).length, 1);
  assert.equal(f.receipts().length, 1);
});

test('cancelled, not-ready, active, completed and sending requests never trigger receipts', async () => {
  for (const state of ["cancelled_at=1", `ready_at=${Date.now() + 60000}`, `status='claimed',lease_until=${Date.now() + 60000}`, "status='done'", "status='sending'"]) {
    const f = fixture(), id = await f.save();
    await f.bridge.sql(`UPDATE requests SET ${state} WHERE id=?`, id).run();
    assert.equal((await f.bridge.tool('read_request', { id, claim: true })).claimed, false);
    assert.equal(f.calls.length, 0);
  }
  const f = fixture(), id = await f.save();
  await f.bridge.sql("INSERT INTO request_actions(request_id,action_key,name,target,state,created_at) VALUES(?,'action','send','target','sending',0)", id).run();
  assert.equal((await f.bridge.tool('claim_request', { id })).claimed, false);
  assert.equal(f.calls.length, 0);
});

test('interaction, peer work, conversation and unavailable original messages have no receipt', async () => {
  for (const source of ['interaction', 'handoff', 'conversation']) {
    const f = fixture(), id = await f.save('300', source);
    assert.equal((await claimRequest(f.bridge, await f.bridge.get(id))).claimed, true);
    assert.equal(f.calls.length, 0);
  }
  for (const field of ['message_id', 'channel_id']) for (const value of [null, '../301']) {
    const f = fixture(), id = await f.save();
    if (field === 'channel_id' && value === null) continue; // NOT NULL in the schema.
    await f.bridge.sql(`UPDATE requests SET ${field}=? WHERE id=?`, value, id).run();
    assert.equal((await f.bridge.tool('claim_request', { id })).claimed, true);
    assert.equal(f.calls.length, 0);
  }
});

test('read failure releases the claim without retrying the receipt on the next read', async () => {
  const f = fixture(), id = await f.save();
  await f.bridge.sql("UPDATE requests SET payload=json_remove(payload,'$.context_cached') WHERE id=?", id).run();
  f.bridge.fetch = async (url, options) => {
    if (String(url).includes('/messages?')) throw new Error('context offline');
    return f.fetcher(url, options);
  };
  await assert.rejects(f.bridge.tool('read_request', { id, claim: true }), /context offline/);
  assert.equal((await f.bridge.get(id)).status, 'pending');
  f.bridge.fetch = f.fetcher;
  assert.equal((await f.bridge.tool('read_request', { id, claim: true })).claimed, true);
  assert.equal(f.receipts().length, 1);
});

test('receipt rejection or timeout never blocks normal send/complete or adds uncertain action state', async () => {
  for (const status of [403, 404, 429, 500, 'timeout']) {
    const f = fixture(), id = await f.save(); let attempts = 0;
    f.bridge.fetch = async (url, options) => {
      if (String(url).includes('/reactions/')) {
        attempts++;
        if (status === 'timeout') throw new DOMException('Timed out', 'TimeoutError');
        return new Response(null, { status });
      }
      return f.fetcher(url, options);
    };
    const claim = await f.bridge.tool('read_request', { id, claim: true, detail: 'compact' });
    assert.equal(claim.claimed, true);
    assert.equal((await f.bridge.sql('SELECT COUNT(*) AS n FROM request_actions').first()).n, 0);
    const sent = await f.bridge.tool('send_message', { id, claim_token: claim.claim_token, text: 'Answer', delivery_id: 'receipt-answer', complete: true });
    assert.equal(sent.completed, true);
    assert.equal((await f.bridge.get(id)).status, 'done');
    assert.equal(attempts, 1);
  }
});

test('authenticated MCP claim/read returns while its waitUntil receipt is still in flight', async () => {
  for (const name of ['read_request']) {
    const f = fixture(), id = await f.save(), pending = [];
    const originalFetch = globalThis.fetch;
    let release, receiptFinished = false, timer;
    const held = new Promise(resolve => { release = resolve; });
    globalThis.fetch = async (url, options) => {
      if (String(url).includes('/reactions/')) { await held; receiptFinished = true; }
      return f.fetcher(url, options);
    };
    try {
      const request = new Request('https://example.test/mcp', { method: 'POST', headers: { authorization: 'Bearer fixture' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { id, ...(name === 'read_request' ? { claim: true, detail: 'compact' } : {}) } } }) });
      const response = await Promise.race([
        worker.fetch(request, f.env, { waitUntil(p) { pending.push(p); } }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('MCP waited for the receipt')), 1000); })
      ]);
      const rpc = await response.json();
      assert.equal(JSON.parse(rpc.result.content[0].text).claimed, true);
      assert.equal(receiptFinished, false);
      assert.ok(pending.length > 0);
      release();
      await Promise.all(pending);
      assert.equal(f.receipts().length, 1);
    } finally { clearTimeout(timer); release(); await Promise.allSettled(pending); globalThis.fetch = originalFetch; }
  }
});

test('claim authorization and stored scope checks run before any receipt', async () => {
  const f = fixture(), otherUser = await f.save('301', 'message', '11'), otherScope = await f.save('302');
  await f.bridge.sql("UPDATE requests SET scope_channel_id='guild:999' WHERE id=?", otherScope).run();
  for (const id of [otherUser, otherScope, 'message:missing']) await assert.rejects(f.bridge.tool('read_request', { id, claim: true }), /not found/);
  assert.equal(f.calls.length, 0);
});
