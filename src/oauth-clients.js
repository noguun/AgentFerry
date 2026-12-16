import { registeredClients, publicClient, matchesRedirect } from '../public/setup/oauth-config.js';

// Keep the snapshot stable when profiles are reordered.
export function registrySnapshot(entries) {
  const clients=[...registeredClients(entries)].sort(([a],[b])=>a<b ? -1 : a>b ? 1 : 0);
  return JSON.stringify(Object.fromEntries(clients.map(([id,client])=>[id,JSON.stringify(client)])));
}
const invalid=()=>Object.assign(new Error('invalid_client'),{oauthError:'invalid_client',status:400});
async function readDocument(response) {
  if(response.status!==200 || !/^application\/(?:[\w.+-]+\+)?json(?:\s*;|$)/i.test(response.headers.get('content-type') || '')) {
    await response.body?.cancel();
    throw Object.assign(new Error('temporarily_unavailable'),{oauthError:'temporarily_unavailable',status:503});
  }
  const reader=response.body?.getReader();
  if(!reader) throw invalid();
  const decoder=new TextDecoder('utf-8',{fatal:true});
  let bytes=0, text='';
  try {
    for (;;) {
      const {done,value}=await reader.read();
      if(done) break;
      bytes+=value.byteLength;
      if(bytes>65536) throw invalid();
      text+=decoder.decode(value,{stream:true});
    }
    return JSON.parse(text+decoder.decode());
  } catch {
    await reader.cancel().catch(()=>{});
    throw invalid();
  }
}
const supports=(values,entry)=>Array.isArray(values) && values.every(v=>typeof v==='string') && values.includes(entry);
export async function resolveClient(entries, id, redirect, fetcher) {
  let client=registeredClients(entries).get(id);
  if(!client) throw invalid();
  if(client.metadata_url) {
    // Only operator-approved public endpoints. No inbound headers, redirects or shared cache.
    const response=await fetcher(client.metadata_url,{method:'GET',redirect:'manual',signal:AbortSignal.timeout(10000),
      headers:{accept:'application/json','cache-control':'no-cache'}});
    const doc=await readDocument(response);
    if(!doc || doc.client_id!==id) throw invalid();
    const methods=Object.hasOwn(doc,'token_endpoint_auth_methods_supported') ? doc.token_endpoint_auth_methods_supported :
      [Object.hasOwn(doc,'token_endpoint_auth_method') ? doc.token_endpoint_auth_method : 'none'];
    if(!supports(methods,'none') || doc.grant_types!==undefined && !supports(doc.grant_types,'authorization_code') ||
       doc.response_types!==undefined && !supports(doc.response_types,'code')) throw invalid();
    try { client=publicClient(doc,client.type); } catch { throw invalid(); }
  }
  if(!matchesRedirect(client,redirect)) throw invalid();
  return client;
}
