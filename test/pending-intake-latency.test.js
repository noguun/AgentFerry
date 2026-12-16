import { test } from 'node:test';
import assert from 'node:assert/strict';
import { principal } from '../src/events.js';
import { D1 } from './helpers/d1.js';
import { sharedFixture } from './helpers/shared-fixture.js';

test('slow receipt lookups leave time to receive an unrelated channel during the same poll', async t => {
  const fixture = await sharedFixture(new D1(), new D1());
  const reader = fixture.make('atlas'), owner = await principal(reader.env);
  const start = Date.now();
  let clock = start;
  t.mock.method(Date, 'now', () => clock);

  const pending = new Set();
  for (let n = 0; n < 14; n++) {
    const id = String(50000 + n);
    pending.add('/api/v10/channels/201/messages/' + id);
    await reader.sql(`INSERT INTO pending_conversation_receipts
      (principal_id,channel_id,message_id,group_id,expires_at) VALUES (?,?,?,?,?)`,
      owner,'201',id,'40000',start + 30*60000).run();
  }
  const incoming = fixture.post('<@30> 依頼: 別の依頼です', {id:'10'}, {channel_id:'203',mentions:[{id:'30'}]});
  const fetcher = reader.fetch;
  let normalRead, retried = false;
  reader.fetch = async (url, options) => {
    const path = new URL(url).pathname;
    if (pending.has(path)) {
      retried = true;
      clock += 12000; // Simulate a slow Discord call without a wall-clock wait.
      return new Response(null, {status:503});
    }
    if (path === '/api/v10/channels/203/messages') normalRead ??= clock;
    return fetcher(url, options);
  };

  await reader.poll();
  await fixture.drain();
  assert.ok(normalRead - start < 120000, 'the unrelated channel must be read within the first poll lease');
  assert.equal((await reader.get('message:' + incoming.id)).source, 'message');
  assert.ok(retried, 'the poll must also make progress on due receipts');
});
