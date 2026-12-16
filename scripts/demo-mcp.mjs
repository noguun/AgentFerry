// Stdio entry point for offline inspection of the real Hook MCP catalog.
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';
import hook from '../src/hook-agent.js';
import { D1 } from '../test/helpers/d1.js';

const methods = new Set(['initialize', 'ping', 'tools/list']);

// Let the Worker handle IDs, errors, notifications and batches. Replace every
// unsupported method with an unknown one and never forward its arguments.
function catalogOnly(rpc) {
  if (typeof rpc?.method !== 'string' || methods.has(rpc.method)) return rpc;
  return { jsonrpc: rpc.jsonrpc, id: rpc.id, method: 'demo/disabled' };
}

export async function runDemo(input, output) {
  const db = new D1();
  const bindings = {
    DB: db,
    BRIDGE_AGENT: 'agentferry-demo',
    HOOK_API_KEY: crypto.randomUUID(),
    DISCORD_USER_ID: '10',
    DISCORD_CHANNEL_ID: '20'
  };
  const respond = message => output.write(JSON.stringify(message) + '\n');
  const error = (id, code, message) => respond({ jsonrpc: '2.0', id, error: { code, message } });

  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      let rpc;
      try {
        rpc = JSON.parse(line);
      } catch {
        error(null, -32700, 'Parse error');
        continue;
      }
      const request = Array.isArray(rpc) ? rpc.map(catalogOnly) : catalogOnly(rpc);
      const response = await hook.fetch(new Request('https://demo.invalid/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${bindings.HOOK_API_KEY}`, 'content-type': 'application/json' },
        body: JSON.stringify(request)
      }), bindings);
      if (response.status === 202) continue;
      if (response.status === 413) {
        error(null, -32600, 'Request exceeds the MCP message or batch limit');
        continue;
      }
      if (!response.ok) {
        error(null, -32603, `Demo Hook failed with HTTP ${response.status}`);
        continue;
      }
      respond(await response.json());
    }
  } finally {
    db.db.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await runDemo(process.stdin, process.stdout);
}
