import { registerGuildCommands } from '../src/commands.js';
import { parseArgs } from 'node:util';
import { readDeploymentConfig } from './check-deploy.mjs';
import { configuredProfiles } from '../src/agent-profiles.js';

const {values}=parseArgs({options:{config:{type:'string'}}});
const {vars}=readDeploymentConfig(values.config);
const id=process.env.BRIDGE_AGENT;
const profiles=configuredProfiles(vars), profile=profiles.get(id);
if (!profile) throw new Error('Set BRIDGE_AGENT to one of '+[...profiles.keys()].join(', '));
const config=vars.AGENTS[id];
const DISCORD_APPLICATION_ID=process.env.DISCORD_APPLICATION_ID || config.DISCORD_APPLICATION_ID;
const DISCORD_GUILD_ID=process.env.DISCORD_GUILD_ID || config.DISCORD_GUILD_ID;
const DISCORD_BOT_TOKEN=process.env.DISCORD_BOT_TOKEN || process.env[profile.token];
if (![DISCORD_APPLICATION_ID,DISCORD_GUILD_ID,DISCORD_BOT_TOKEN].every(Boolean)) throw new Error('Set application ID, guild ID and bot token');
const result=await registerGuildCommands({BRIDGE_AGENT:id,BRIDGE_AGENT_LABEL:profile.label,BRIDGE_COMMAND_OWNER:id===(vars.BRIDGE_CONTROL_AGENT),
  DISCORD_APPLICATION_ID,DISCORD_GUILD_ID},async(path,options={})=>{
  const response=await fetch('https://discord.com/api/v10'+path,{...options,
    headers:{authorization:'Bot '+DISCORD_BOT_TOKEN,'content-type':'application/json'}});
  if (!response.ok) throw Object.assign(new Error('Registration HTTP '+response.status),{discordStatus:response.status});
  return response.status===204 ? null : response.json();
});
console.log('Registered /task for '+id);
if (result.bridge_registered) console.log('Registered /bridge');
if (result.bridge_removed) console.log('Removed the former /bridge registration');
