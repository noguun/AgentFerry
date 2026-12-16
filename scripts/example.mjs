// Run the actual bridge and migrations with an in-memory D1 adapter and fake Discord HTTP.
import assert from 'node:assert/strict';
import pkg from '../package.json' with { type: 'json' };
import { ingest } from '../src/workflow.js';
import { Bridge } from '../src/worker.js';
import { agentEnvironment } from '../src/shared.js';
import { D1 } from '../test/helpers/d1.js';
import { readDeploymentConfig } from './check-deploy.mjs';

const { vars } = readDeploymentConfig(new URL('../wrangler.example.jsonc', import.meta.url));
const db = new D1();
const env = agentEnvironment({
  ...vars, ATLAS_DB: db, ATLAS_DISCORD_BOT_TOKEN: 'local-bot',
  ATLAS_API_KEY: 'local-key', ATLAS_POLL_TOKEN: 'local-poll'
}, 'atlas');
let replies = 0;
const bridge = new Bridge(env, async (url, options = {}) => {
  const { pathname, search } = new URL(url);
  if (options.method === 'PUT' && pathname.includes('/reactions/')) return new Response(null, { status: 204 });
  if (pathname.endsWith('/channels/200')) return Response.json({ id: '200', guild_id: env.DISCORD_GUILD_ID, type: 0 });
  if (pathname.endsWith('/channels/200/messages')) {
    if (search && !options.method) return Response.json([]);
    if (options.method === 'POST') {
      replies++;
      console.log('Atlas → Discord (simulated):', JSON.parse(options.body).content);
      return Response.json({ id: '500' });
    }
  }
  throw new Error('Unexpected mock request: ' + pathname);
});

try {
  const question = 'Which release should I test?';
  await ingest(bridge,'200',{id:'300',channel_id:'200',author:{id:env.DISCORD_USER_ID},
    content:'依頼: '+question,attachments:[]},[]);
  const [entry] = await bridge.tool('inbox', {});
  const request = await bridge.tool('read_request', { id: entry.id, claim: true, detail: 'compact' });
  assert.ok(request.claimed && !request.cancelled);
  console.log('Discord → Atlas (simulated):', request.message.content);
  const reply = {
    id: request.id, claim_token: request.claim_token, delivery_id: 'demo-reply-300',
    text: `Try v${pkg.version}. Start with npm run demo.`, complete: true
  };
  const result = await bridge.tool('send_message', reply);
  assert.equal(result.completed, true);
  // Replay an already confirmed delivery with the same ID and body.
  const repeat = await bridge.tool('send_message', reply);
  assert.equal(repeat.already_sent, true);
  assert.equal(repeat.message_id, result.message_id);
  assert.equal(replies, 1);
  assert.deepEqual(await bridge.tool('inbox', {}), []);
  console.log('Confirmed one reply across two calls. The inbox is empty.');
} finally {
  db.db.close();
}
