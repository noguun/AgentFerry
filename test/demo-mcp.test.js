import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import test from 'node:test';
import { runDemo } from '../scripts/demo-mcp.mjs';
import { toolsFor } from '../src/worker.js';

const rpc = (method, id, params) => ({ jsonrpc: '2.0', method, id, params });
const call = rpc('tools/call', 3, { name: 'inbox', arguments: {} });

async function exchange(...messages) {
  const input = Readable.from(messages.map(m => (typeof m === 'string' ? m : JSON.stringify(m)) + '\n'));
  let stdout = '';
  const output = new Writable({
    write(chunk, _encoding, callback) {
      stdout += chunk;
      callback();
    }
  });
  await runDemo(input, output);
  return stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

test('offline stdio demo exposes the Hook catalog and disables tool calls', async () => {
  const responses = await exchange(
    rpc('initialize', 1, {
      protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'demo-check', version: '1.0' }
    }),
    rpc('notifications/initialized'), rpc('tools/list', 2), call
  );
  assert.deepEqual(responses.map(rpc => rpc.id), [1, 2, 3]);
  assert.equal(responses[0].result.protocolVersion, '2025-03-26');
  assert.deepEqual(responses[0].result.capabilities, { tools: {} });
  assert.deepEqual(responses[1].result.tools, toolsFor({}));
  assert.equal(responses[2].error.code, -32601);
});

test('mixed batches preserve IDs and isolate disabled calls, invalid items and notifications', async () => {
  const note = rpc('notifications/initialized');
  const reply = { jsonrpc: '2.0', id: 7, result: {} };
  const [batch, single] = await exchange(
    [note, reply, rpc('tools/call')], [rpc('ping', 0), note, call, null, reply, rpc('tools/list', 'list')],
    [rpc('ping', 1)]
  );
  assert.deepEqual(batch.map(r => r.id), [0, 3, null, 'list']);
  assert.deepEqual(batch[0].result, {});
  assert.equal(batch[1].error.code, -32601);
  assert.equal(batch[2].error.code, -32600);
  assert.deepEqual(batch[3].result.tools, toolsFor({}));
  assert.deepEqual(single, [{ jsonrpc: '2.0', id: 1, result: {} }]);
});

test('stdio recovers after syntax errors, empty batches and oversized batches', async () => {
  const full = Array.from({ length: 32 }, (_, i) => rpc('ping', i));
  const [bad, empty, large, ok] = await exchange('{', [], [...full, call], full);
  assert.deepEqual([bad, empty, large].map(r => [r.id, r.error.code]),
    [[null, -32700], [null, -32600], [null, -32600]]);
  assert.equal(ok.length, 32);
  assert.deepEqual(ok[31].result, {});
});
