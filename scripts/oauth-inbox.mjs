// Public native client. Check the current inbox once, then revoke the grant.
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { pathToFileURL } from 'node:url';

class ClientError extends Error {}
const random=()=>randomBytes(32).toString('base64url');
const check=(ok,message)=>{ if (!ok) throw new ClientError(message); };
const client_id='local-mcp';
const protocolVersion='2025-03-26';

async function authorize(issuer,params,show) {
  const server=createServer();
  try {
    server.listen(0,'127.0.0.1');
    await once(server,'listening');
    const host='127.0.0.1:'+server.address().port, redirect_uri='http://'+host+'/callback';
    const state=random(), query=new URLSearchParams({...params,redirect_uri,state});
    const callback=new Promise((resolve,reject)=>{
      server.on('request',(req,res)=>{
        if (!req.url.startsWith('/callback?')) { res.writeHead(400).end(); return; }
        const url=new URL(req.url,redirect_uri), p=url.searchParams;
        const matches=(key,value)=>p.getAll(key).length===1 && p.get(key)===value;
        if (req.method!=='GET' || req.headers.host!==host || url.origin!=='http://'+host ||
            url.pathname!=='/callback' || !matches('state',state) || !matches('iss',issuer)) {
          res.writeHead(400).end();
          return;
        }
        res.writeHead(200,{'content-type':'text/plain','cache-control':'no-store','referrer-policy':'no-referrer'});
        res.end('Return to the terminal. You can close this tab.');
        if (p.has('error') || p.getAll('code').length!==1 || !p.get('code')) reject(new ClientError('Authorization declined.'));
        else resolve({code:p.get('code'),redirect_uri});
      });
    });
    const timeout=AbortSignal.timeout(180000);
    const expired=new Promise((_,reject)=>timeout.addEventListener('abort',()=>reject(new ClientError('Authorization timed out.')),{once:true}));
    const [result]=await Promise.race([Promise.all([callback,show(issuer+'/oauth/authorize?'+query)]),expired]);
    return result;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

export async function checkInbox(issuer,show,http=fetch) {
  const base=new URL(issuer), prefix=base.pathname==='/'?'':base.pathname;
  check(base.protocol==='https:' && base.origin+prefix===issuer && (!prefix || /^\/[a-z][a-z0-9_-]*$/.test(prefix)),
    'Use the HTTPS issuer from setup, without /mcp or a trailing slash.');
  const resource=issuer+'/mcp', verifier=random();
  async function request(url,options={}) {
    const response=await http(url,{...options,redirect:'error',signal:AbortSignal.timeout(15000)});
    check(response.ok,'AgentFerry HTTP '+response.status+'. Check the issuer and client registration.');
    return response.status===202 ? null : response.json();
  }
  const metadata=await request(base.origin+'/.well-known/oauth-authorization-server'+prefix);
  check(metadata.issuer===issuer && metadata.authorization_endpoint===issuer+'/oauth/authorize' &&
    metadata.token_endpoint===issuer+'/oauth/token' && metadata.revocation_endpoint===issuer+'/oauth/revoke' &&
    metadata.authorization_response_iss_parameter_supported && metadata.code_challenge_methods_supported?.includes('S256'),
    'Unexpected authorization server metadata.');
  const auth=await authorize(issuer,{response_type:'code',scope:'bridge',resource,client_id,code_challenge_method:'S256',
    code_challenge:createHash('sha256').update(verifier).digest('base64url')},show);
  const post=(path,fields)=>request(issuer+path,{method:'POST',headers:{'content-type':'application/x-www-form-urlencoded'},
    body:new URLSearchParams({client_id,...fields})});
  const tokens=await post('/oauth/token',{grant_type:'authorization_code',resource,code_verifier:verifier,...auth});
  let sequence=0;
  async function rpc(method,params,notify=false) {
    const id=notify ? undefined : ++sequence;
    const data=await request(resource,{method:'POST',headers:{authorization:'Bearer '+tokens.access_token,
      'content-type':'application/json',accept:'application/json, text/event-stream','mcp-protocol-version':protocolVersion},
      body:JSON.stringify({jsonrpc:'2.0',id,method,params})});
    if (notify) return;
    check(data?.id===id && data.result && !data.result.isError,'MCP call failed for '+method);
    return data.result;
  }
  try {
    check(tokens.scope==='bridge' && tokens.token_type==='Bearer' && tokens.access_token,'Invalid token response.');
    const init=await rpc('initialize',{protocolVersion,capabilities:{},clientInfo:{name:client_id,version:'1.0.0'}});
    check(init.protocolVersion===protocolVersion,'Unexpected protocol version.');
    await rpc('notifications/initialized',{},true);
    check((await rpc('tools/list',{})).tools.some(t=>t.name==='inbox'),'Missing inbox tool.');
    const result=await rpc('tools/call',{name:'inbox',arguments:{ready_only:true}});
    const entries=JSON.parse(result.content[0].text);
    check(Array.isArray(entries),'Invalid inbox response.');
    return entries.length;
  } finally {
    try { await post('/oauth/revoke',{token:tokens.refresh_token || tokens.access_token}); }
    catch { throw new ClientError('Revocation unconfirmed. Disable the local-mcp registration before retrying.'); }
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  try {
    const count=await checkInbox(process.argv[2],url=>console.log('Open this URL on this computer within 3 minutes.\n'+url));
    console.log('Ready entries returned by inbox — '+count+'. Grant revoked.');
  } catch (error) {
    console.error(error instanceof ClientError ? error.message : 'Connection failed. Verify the HTTPS issuer and network access.');
    process.exitCode=1;
  }
}
