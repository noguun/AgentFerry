// Hook polling and MCP authentication are independent. No Events callbacks on this adapter.
import worker, { Bridge } from './worker.js';
import { readyRequests } from './inbox.js';

export function hookEnv(env) {
  return { ...env, BRIDGE_AGENT: env.BRIDGE_AGENT || 'hook', BRIDGE_TRANSPORT: 'hook',
    MCP_TOKEN: env.HOOK_API_KEY ?? (env.BRIDGE_TRANSPORT === 'hook' ? env.MCP_TOKEN : undefined), OAUTH_ISSUER: ['oauth','both'].includes(env.MCP_AUTH) ? env.PUBLIC_BASE_URL : undefined,
    EVENTS_ENABLED: 'false', EVENTS_ALLOWED_ORIGINS: '' };
}

export async function readyInbox(env, limit = 50) {
  return (await readyRequests(new Bridge(env), limit)).map(row => row.id);
}

export default {
  async fetch(request, bindings, ctx) {
    const env = hookEnv(bindings), path = new URL(request.url).pathname;
    if (path === '/api/inbox-status') {
      const headers = { 'cache-control': 'no-store' };
      if (request.method !== 'GET') return new Response(null, { status: 405, headers: { ...headers, Allow: 'GET' } });
      try {
        // Deliberately public: disclose one boolean, never IDs, counts or content.
        // This is a read-only signal; a wake must fetch/claim via authenticated MCP.
        return Response.json({ has_work: (await readyInbox(env, 1)).length > 0 }, { headers });
      } catch { return Response.json({ error: 'Status unavailable' }, { status: 503, headers }); }
    }
    if (path === '/api/inbox' && env.MCP_AUTH==='oauth') return new Response(null,{status:404});
    if (path === '/api/inbox' || path === '/mcp' && !env.OAUTH_ISSUER) {
      const headers = { 'cache-control': 'no-store' };
      if (!env.MCP_TOKEN || request.headers.get('authorization') !== `Bearer ${env.MCP_TOKEN}`) {
        return Response.json({ error: 'Unauthorized' }, { status: 401,
          headers: { ...headers, 'www-authenticate': `Bearer realm="${env.BRIDGE_AGENT}-bridge"` } });
      }
      const method = path === '/api/inbox' ? 'GET' : 'POST';
      if (request.method !== method) return new Response(null, { status: 405, headers: { ...headers, Allow: method } });
      if (path === '/api/inbox') {
        try {
          const request_ids = await readyInbox(env);
          return Response.json({ has_work: request_ids.length > 0, request_ids }, { headers });
        } catch { return Response.json({ error: 'Inbox unavailable' }, { status: 503, headers }); }
      }
    }
    const response = await worker.fetch(request, env, ctx);
    const result = new Response(response.body, response);
    result.headers.set('cache-control', 'no-store');
    return result;
  },
  scheduled(event, env, ctx) { return worker.scheduled(event, hookEnv(env), ctx); }
};
