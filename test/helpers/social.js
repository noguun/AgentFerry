import assert from 'node:assert/strict';
import { Bridge } from '../../src/worker.js';
import { D1 } from './d1.js';

export async function fixture(config = {}, extraChannels = []) {
  const posts = [], calls = [], channels = [{id:'200',name:'general',type:0,guild_id:'100'},{id:'201',name:'bridge',type:0,guild_id:'100'}, ...extraChannels];
  let next = 1000;
  const post = (content, author = {id:'10'}, extra = {}) => {
    const message = {id:String(++next),channel_id:'201',content,author,attachments:[],timestamp:new Date().toISOString(),...extra}; posts.push(message); return message;
  };
  const make = self => new Bridge({DB:new D1(),SOCIAL_CHANNELS:structuredClone(config),DISCORD_CHANNEL_MODE:'guild',DISCORD_GUILD_ID:'100',DISCORD_USER_ID:'10',DISCORD_APPLICATION_ID:self==='nova'?'20':'30',COLLAB_PEER_APPLICATION_ID:self==='nova'?'30':'20',BRIDGE_AGENTS:{nova:'20',atlas:'30'},CHANNEL_SETUP_AGENT:'atlas',COLLAB_SELF:self,DISCORD_BOT_TOKEN:'fixture-bot',MCP_TOKEN:'fixture-'+self}, async(url,options={}) => {
    const u = new URL(url), path = u.pathname.replace('/api/v10',''), method = options.method || 'GET'; calls.push({self,path,method});
    if(method==='GET') {
      if(path==='/guilds/100/channels') return Response.json(channels.filter(c=>![10,11,12].includes(c.type)));
      if(path==='/guilds/100/threads/active') return Response.json({threads:channels.filter(c=>[10,11,12].includes(c.type))});
      if(/^\/channels\/\d+$/.test(path)) return Response.json(channels.find(c=>c.id===path.split('/')[2]));
      if(/\/messages\/\d+$/.test(path)) { const m=posts.find(m=>m.id===path.split('/').at(-1)); return m?Response.json(m):new Response(null,{status:404}); }
      if(path.endsWith('/messages')) return Response.json(posts.filter(m=>m.channel_id===path.split('/')[2]&&(!u.searchParams.has('after')||BigInt(m.id)>BigInt(u.searchParams.get('after')))&&(!u.searchParams.has('before')||BigInt(m.id)<BigInt(u.searchParams.get('before')))).slice(0,100).reverse());
      throw new Error('Unexpected GET '+path);
    }
    if(path.includes('/reactions/') && method==='PUT') return new Response(null,{status:204});
    if(path.endsWith('/typing') && method==='POST') return new Response(null,{status:204});
    const body=JSON.parse(options.body);
    if(method==='PATCH') { const m=posts.find(m=>m.id===path.split('/').at(-1)); Object.assign(m,body); return Response.json(m); }
    const channel=path.split('/')[2];
    assert.ok(path === '/channels/201/messages' || config[channel] && path === '/channels/'+channel+'/messages', 'Unexpected speech destination');
    return Response.json(post(body.content,{id:self==='nova'?'20':'30',bot:true},{...body,channel_id:channel}));
  });
  const nova=make('nova'),atlas=make('atlas');
  for(const bridge of [nova,atlas]) {
    await bridge.sql("INSERT INTO agent_channels VALUES('bridge','ready','201')").run();
    await bridge.tool('configure_collaboration',{enabled:true,create_channels:false});
  }
  const take=async bridge => { const inbox=await bridge.tool('inbox'); assert.equal(inbox.length,1); const {id}=inbox[0], claim=await bridge.tool('claim_request',{id}); assert.equal(claim.claimed,true); const read=await bridge.tool('read_request',{id,claim_token:claim.claim_token}); return {id,claim_token:claim.claim_token,read}; };
  return {nova,atlas,posts,post,calls,take};
}
