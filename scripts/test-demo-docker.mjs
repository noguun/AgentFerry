import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { toolsFor } from '../src/worker.js';

const image = execFileSync('docker', ['build', '--network=none', '--quiet', '.'],
  { encoding: 'utf8' }).trim();
assert.match(image, /^sha256:[a-f0-9]{64}$/);
const input = [
  { jsonrpc: '2.0', id: 1, method: 'initialize', params: {
    protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'demo-check', version: '1.0' }
  } },
  { jsonrpc: '2.0', method: 'notifications/initialized' },
  { jsonrpc: '2.0', id: 2, method: 'tools/list' }
].map(message => JSON.stringify(message) + '\n').join('');
const output = execFileSync('docker', ['run', '--rm', '-i', '--network', 'none', image],
  { input, encoding: 'utf8', timeout: 30000 });
const replies = output.trim().split('\n').map(line => JSON.parse(line));
assert.deepEqual(replies.map(r => r.id), [1, 2]);
assert.equal(replies[0].result.protocolVersion, '2025-03-26');
assert.deepEqual(replies[1].result.tools, toolsFor({}));
console.log('Offline Docker demo returned the full Hook catalog.');
