import { readDeploymentConfig } from './check-deploy.mjs';
import { pathToFileURL } from 'node:url';
import { configuredProfiles } from '../src/agent-profiles.js';
import { validateStagingConfig } from './validate-staging.mjs';


// Read only. Source IDs are supplied by the operator from a real Discord acceptance run.
export async function collectTrace(config, channel, request, credentials, fetcher=fetch) {
  if (!/^[1-9]\d{0,19}$/.test(channel) || !/^(?:(?:message|interaction):)?[1-9]\d{0,19}$/.test(request)) throw new Error('Supply a Discord channel ID and origin message or request ID.');
  const profiles=configuredProfiles(config.vars), agents=[...profiles.keys()];
  if (!agents.length) throw new Error('No configured agents to trace.');
  const outcomes = await Promise.allSettled(agents.map(async agent => {
    if (!credentials[agent]) return {agent,traces:[],unavailable:true,reason:'missing_poll_credential'};
    const url = new URL(profiles.get(agent).path+'/internal/trace',config.vars.SHARED_ORIGIN);
    url.searchParams.set('channel_id',channel); url.searchParams.set('id',request);
    const response=await fetcher(url,{method:'GET',redirect:'error',headers:{authorization:'Bearer '+credentials[agent]},signal:AbortSignal.timeout(15000)});
    if (!response.ok) {
      const reason=await response.json().catch(()=>null);
      if (response.status===404 && reason?.error==='Request not found') return {agent,traces:[]};
      return {agent,traces:[],unavailable:true,http_status:response.status};
    }
    const report=await response.json();
    if (report.agent!==agent || !Array.isArray(report.traces)) return {agent,traces:[],unavailable:true,reason:'invalid_response'};
    return report;
  }));
  const reports=outcomes.map((outcome,i)=>outcome.status==='fulfilled' ? outcome.value : {agent:agents[i],traces:[],unavailable:true,reason:'transport_error'});
  return {channel_id:channel,request,observed:reports.some(r=>r.traces.length>0), complete:reports.every(r=>!r.unavailable),agents:reports};
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  const [target,channel,request,configPath,...extra]=process.argv.slice(2);
  if (!['production','staging'].includes(target) || !!configPath!==(target==='staging') || extra.length) throw new Error('Usage: node scripts/trace-live.mjs production CHANNEL REQUEST | staging CHANNEL REQUEST STAGING_CONFIG');
  const config=target==='staging'?validateStagingConfig(configPath):readDeploymentConfig();
  const prefix=target==='staging'?'STAGING_':'';
  const credentials=Object.fromEntries([...configuredProfiles(config.vars)].map(([id,profile])=>[id,process.env[prefix+profile.poll]]));
  const report=await collectTrace(config,channel,request,credentials);
  console.log(JSON.stringify(report,null,2));
  if (!report.complete) process.exitCode=1;
  else if (!report.observed) process.exitCode=2;
}
