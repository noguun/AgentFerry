// External process is required for a 15-second target; Workers Cron runs each minute.
const { BRIDGE_URL, POLL_TOKEN } = process.env;
if (!BRIDGE_URL?.startsWith('https://') || !POLL_TOKEN) throw new Error('Set BRIDGE_URL=https://… and POLL_TOKEN');
const base = new URL(BRIDGE_URL);
if (base.username || base.password || base.search || base.hash || !/^\/(?:[a-z][a-z0-9_-]*\/?)?$/.test(base.pathname)) throw new Error('Use the agent HTTPS base URL');
const tick = new URL('internal/tick', base.href.endsWith('/') ? base : base.href + '/');
let stopping = false;
process.on('SIGINT', () => stopping = true);
process.on('SIGTERM', () => stopping = true);
while (!stopping) {
  const started = Date.now();
  try {
    const response = await fetch(tick, { method: 'POST', headers: { authorization: `Bearer ${POLL_TOKEN}` }, signal: AbortSignal.timeout(25000), redirect: 'error' });
    console.log(new Date().toISOString(), response.status);
  } catch { console.error('Tick failed; retry on next interval'); }
  if (!stopping) await new Promise(resolve => setTimeout(resolve, Math.max(0, 15000 - (Date.now() - started))));
}
