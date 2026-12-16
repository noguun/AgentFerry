// Used by setup, offline deployment checks and the Worker. No network access.
const valid = (ok, message, ja) => {
  if (!ok) throw Object.assign(new Error(message),{ja});
};
const plain = value => typeof value==='string' && value.length>0 && value.length<=2048 && !/[\s\\\x00-\x1f\x7f]/.test(value);
function address(value) {
  const invalid=()=>valid(false,'Invalid OAuth URL','OAuth URL が正しくありません。');
  if (!(plain(value) && /^https?:\/\/[^/?#]+/.test(value) && !value.includes('#') && !/^[^:]+:\/\/[^/?#]*@/.test(value))) invalid();
  let url;
  try { url=new URL(value); } catch { invalid(); }
  if (url.username || url.password) invalid();
  return url;
}
export function metadataURL(value) {
  const url=address(value), host=url.hostname.replace(/\.$/,'');
  valid(url.protocol==='https:' && url.pathname!=='/' && host.includes('.') &&
    !/^[\d.]+$|^\[|(?:^|\.)(?:localhost|local|internal|home|lan|arpa)$/i.test(host),'Use a trusted public HTTPS metadata URL with a path','信頼できる公開 HTTPS URL をパス付きで指定してください。');
  return value; // The literal approved string is the identifier.
}
const loopback=/^http:\/\/(127\.0\.0\.1|\[::1\])(?::([0-9]+))?(\/[^#]*|\?[^#]*|$)$/;
export function validateRedirect(value,type) {
  const url=address(value);
  valid(!['code','state','iss','error'].some(k=>url.searchParams.has(k)),'OAuth response parameter in redirect URI','戻り先の URL から OAuth 応答用のパラメーターを削除してください。');
  if(type==='native') {
    const m=loopback.exec(value);
    valid(m && (!m[2] || Number(m[2])>0),'Register an HTTP loopback redirect on 127.0.0.1 or [::1]','戻り先には 127.0.0.1 または [::1] の HTTP URL を指定してください。');
  } else valid(url.protocol==='https:','Use an HTTPS web redirect','Web の戻り先には HTTPS URL を指定してください。');
}
export function matchesRedirect(client, value) {
  try { validateRedirect(value,client.type); } catch { return false; }
  return client.redirect_uris.some(uri=>{
    if (uri===value) return true;
    if (client.type!=='native') return false;
    const a=loopback.exec(uri), b=loopback.exec(value);
    return a[1]===b[1] && a[3]===b[3];
  });
}
export function publicClient(value,type) {
  const {client_id,client_name,redirect_uris}=value;
  valid(plain(client_id) && typeof client_name==='string' && client_name.trim() && client_name.length<=160,'Supply client_id and client_name','client_id と client_name を入力してください。');
  valid(Array.isArray(redirect_uris) && redirect_uris.length && redirect_uris.length<=32,'Supply redirect_uris','redirect_uris に戻り先を 1〜32 件指定してください。');
  for (const uri of redirect_uris) validateRedirect(uri,type);
  return {client_id,client_name,redirect_uris,type};
}
export function registeredClients(entries=[]) {
  valid(Array.isArray(entries) && entries.length<=32,'Use an array of up to 32 OAuth clients','OAuth クライアントを 32 件以内の配列で指定してください。');
  valid(new TextEncoder().encode(JSON.stringify(entries)).length<=16384,'OAuth configuration exceeds 16 KiB','OAuth 設定は 16 KiB 以内にしてください。');
  const seen=new Set(), enabled=new Map();
  for (const entry of entries) {
    valid(entry && typeof entry==='object' && !Array.isArray(entry),'Invalid OAuth client entry','クライアントの各項目を JSON オブジェクトで指定してください。');
    const {type='web',enabled:active=true}=entry;
    valid(['web','native'].includes(type) && typeof active==='boolean','Invalid client type or enabled flag','type には web または native、enabled には真偽値を指定してください。');
    const remote=Object.hasOwn(entry,'metadata_url');
    const fields=remote ? ['metadata_url'] : ['client_id','client_name','redirect_uris'];
    valid(Object.keys(entry).every(k=>['type','enabled',...fields].includes(k)),'Unexpected client setting. Register only public clients','未対応の項目があります。公開クライアントだけを登録してください。');
    const client=remote ? {client_id:metadataURL(entry.metadata_url),metadata_url:entry.metadata_url,type} : publicClient(entry,type);
    valid(!seen.has(client.client_id),'Duplicate OAuth client ID','OAuth クライアント ID が重複しています。');
    seen.add(client.client_id);
    if (active) enabled.set(client.client_id,client);
  }
  return enabled;
}
export function validateAuth(config) {
  const {MCP_AUTH:mode,OAUTH_CLIENTS:entries}=config;
  valid(['bearer','oauth','both'].includes(mode),'Choose MCP_AUTH bearer, oauth or both','MCP_AUTH に bearer、oauth、both のいずれかを指定してください。');
  valid(mode==='bearer' ? entries===undefined : Array.isArray(entries),'Set OAUTH_CLIENTS only for OAuth','OAuth 使用時だけ OAUTH_CLIENTS を配列で指定してください。');
  return registeredClients(entries);
}
