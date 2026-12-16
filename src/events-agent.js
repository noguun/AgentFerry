import worker from './worker.js';

export function eventsEnv(env) { return { ...env, BRIDGE_AGENT: env.BRIDGE_AGENT || 'events', BRIDGE_TRANSPORT: 'events' }; }
export default {
  fetch(request, env, ctx) { return worker.fetch(request, eventsEnv(env), ctx); },
  scheduled(event, env, ctx) { return worker.scheduled(event, eventsEnv(env), ctx); }
};
