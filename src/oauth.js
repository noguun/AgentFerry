import { language, textFor } from './language.js';
import { Events } from './events.js';
import { identity, principal } from './identity.js';
import { resolveClient } from './oauth-clients.js';
import { registeredClients } from '../public/setup/oauth-config.js';
export const OAUTH_SCOPE = 'bridge';
const encoder = new TextEncoder();
const b64 = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
export const digest = async text => b64(await crypto.subtle.digest('SHA-256', encoder.encode(text)));
const random = () => b64(crypto.getRandomValues(new Uint8Array(32)));
const fail = (error, status = 400) => Object.assign(new Error(error), { oauthError: error, status });
const requireValue = (condition, error = 'invalid_request', status = 400) => { if (!condition) throw fail(error, status); };
const headers = { 'cache-control': 'no-store', pragma: 'no-cache', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };
const json = (value, status = 200, extra = {}) => Response.json(value, { status, headers: { ...headers, ...extra } });
const escape = value => String(value).replace(/[&<>"']/g, x => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[x]);
async function equal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const aa = await digest(a), bb = await digest(b); let difference = 0;
  for (let i = 0; i < aa.length; i++) difference |= aa.charCodeAt(i) ^ bb.charCodeAt(i);
  return difference === 0;
}
async function signingKey(secret) {
  return crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify']);
}
function decode(value) {
  requireValue(typeof value === 'string' && value.length%4!==1 && /^[A-Za-z0-9_-]+$/.test(value),'access_denied',403);
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0));
}
export class OAuth {
  constructor(env, fetcher = fetch) { this.env = env; this.fetch = (...args) => fetcher(...args); }
  sql(query, ...args) { return this.env.DB.prepare(query).bind(...args); }
  get issuerConfig() {
    const value = this.env.OAUTH_ISSUER;
    if (this.validatedIssuer && value === this.validatedIssuer.value) return this.validatedIssuer;
    requireValue(typeof value === 'string', 'server_error', 503);
    const url = new URL(value);
    const suffix = url.pathname === '/' ? '' : url.pathname;
    requireValue(url.protocol === 'https:' && (!suffix || /^\/[a-z0-9][a-z0-9_-]*$/.test(suffix)) &&
      url.origin + suffix === value, 'server_error', 503);
    this.validatedIssuer = { value, origin:url.origin, prefix:suffix };
    return this.validatedIssuer;
  }
  get issuer() { return this.issuerConfig.value; }
  get origin() { return this.issuerConfig.origin; }
  get prefix() { return this.issuerConfig.prefix; }
  get resource() { return this.issuer + '/mcp'; }
  get csrfCookie() {
    if (this.prefix) return '__Host-bridge-oauth-'+this.prefix.slice(1);
    return '__Host-bridge-oauth';
  }
  get resourceMetadataPath() { return '/.well-known/oauth-protected-resource'+this.prefix+'/mcp'; }
  challenge() {
    const metadata = this.prefix ? this.resourceMetadataPath : '/.well-known/oauth-protected-resource';
    return json({ error: 'unauthorized' }, 401, { 'www-authenticate': `Bearer resource_metadata="${this.origin}${metadata}", scope="${OAUTH_SCOPE}"` });
  }
  async authenticate(request) {
    return Boolean(await this.authenticatedGrant(request));
  }
  async authenticatedGrant(request) {
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/i.exec(request.headers.get('authorization') || '');
    if (!match) return null;
    const owner=await principal(this.env);
    const grant = await this.sql(`SELECT g.* FROM oauth_grants g JOIN oauth_clients c ON c.client_id=g.client_id
      WHERE access_hash=? AND revoked=0 AND access_expires>? AND c.registration IS NOT NULL`,await digest(match[1]),Date.now()).first();
    return grant && grant.resource === this.resource && registeredClients(this.env.OAUTH_CLIENTS).has(grant.client_id) && grant.scope === OAUTH_SCOPE && grant.principal_id === owner ? grant : null;
  }
  async limit(request, action, maximum) {
    const time = Date.now(), window = Math.floor(time / 600000);
    const ip = request.headers.get('cf-connecting-ip') || 'unknown';
    const bucket = await digest(`${action}:${ip}:${window}`);
    const row = await this.sql('INSERT INTO oauth_limits VALUES (?, 1, ?) ON CONFLICT(bucket) DO UPDATE SET count=count+1 RETURNING count', bucket, (window + 1) * 600000).first();
    requireValue(row.count <= maximum, 'temporarily_unavailable', 429);
  }
  async client(clientId, redirect) {
    await principal(this.env);
    return resolveClient(this.env.OAUTH_CLIENTS,clientId,redirect,this.fetch);
  }
  async registration(clientId) {
    const client=registeredClients(this.env.OAUTH_CLIENTS).get(clientId);
    requireValue(client,'invalid_client');
    const row=await this.sql('SELECT generation FROM oauth_clients WHERE client_id=? AND registration=?',clientId,JSON.stringify(client)).first();
    requireValue(row,'invalid_client');
    return row.generation;
  }
  async form(request) {
    requireValue((request.headers.get('content-type') || '').split(';')[0] === 'application/x-www-form-urlencoded');
    // Bounded streaming read: content-length is not trusted.
    const reader = request.body?.getReader(); requireValue(reader);
    let text = '', length = 0; const decoder = new TextDecoder();
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      length += value.length;
      if (length > 8192) { await reader.cancel(); throw fail('invalid_request', 413); }
      text += decoder.decode(value, { stream: true });
    }
    const params = new URLSearchParams(text + decoder.decode());
    for (const key of params.keys()) requireValue(params.getAll(key).length === 1);
    return Object.fromEntries(params);
  }
  async authorize(request) {
    requireValue(request.url.length <= 8192);
    const query = new URL(request.url).searchParams;
    for (const key of query.keys()) requireValue(query.getAll(key).length === 1);
    const p = Object.fromEntries(query);
    requireValue(p.response_type === 'code' && p.resource === this.resource && p.code_challenge_method === 'S256' && /^[A-Za-z0-9_-]{43}$/.test(p.code_challenge || ''));
    requireValue(p.scope === undefined || p.scope === OAUTH_SCOPE, 'invalid_scope');
    requireValue(typeof p.state === 'string' && p.state.length > 0 && p.state.length <= 2048);
    await this.limit(request, 'authorize', 60);
    await principal(this.env);
    const generation=await this.registration(p.client_id);
    const client=await this.client(p.client_id,p.redirect_uri);
    const redirect=new URL(p.redirect_uri);
    const nonce = random();
    const tx = { generation, client_id: p.client_id, redirect_uri: p.redirect_uri, resource: p.resource, scope: OAUTH_SCOPE, challenge: p.code_challenge, state: p.state, csrf: await digest(nonce), expires: Date.now() + 600000 };
    const payload = b64(encoder.encode(JSON.stringify(tx)));
    const signature = b64(await crypto.subtle.sign('HMAC', await signingKey(this.env.MCP_TOKEN), encoder.encode(payload)));
    const transaction = payload + '.' + signature;
    const name = this.env.BRIDGE_AGENT || 'bridge';
    const displayName = escape(this.env.BRIDGE_AGENT_LABEL || (name[0].toUpperCase()+name.slice(1)));
    const locale=language(['en','ja'].includes(p.lang) ? p.lang : request.headers.get('accept-language')?.split(/[,;]/)[0]?.trim(),this.env.BRIDGE_LANGUAGE);
    const t=textFor(this.env,locale);
    query.set('lang',t('ja','en'));
    const clientName=escape(client.client_name);
    const html = `<!doctype html><html lang="${locale}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>AgentFerry · ${displayName}${t(' connection','への接続')}</title><style>body{font-family:system-ui,sans-serif;background:#f4f6fa;color:#182334;margin:0;padding:32px 20px}main{max-width:520px;margin:5vh auto;background:white;padding:32px;border-radius:16px}h1{font-size:24px}p{line-height:1.8}input{box-sizing:border-box;width:100%;padding:12px;margin:12px 0 20px;font:inherit}button{padding:12px 18px;margin-right:8px;font:inherit;cursor:pointer}small{color:#526174}main{overflow-wrap:anywhere}</style>
<main><a href="?${escape(query.toString())}" hreflang="${t('ja','en')}">${t('日本語','English')}</a>
<h1>${t(`Connect ${clientName} to ${displayName} on AgentFerry`,`${clientName} と AgentFerry の ${displayName} を接続`)}</h1>
<p>${t(`This client can read requests and attachments from allowed Discord users, send replies with files, edit progress and replies, react, create task threads, ${this.env.EVENTS_ENABLED==='true'?'subscribe to notifications, ':''}post to selected channels, schedule messages, change intake settings and recover requests. Large files use temporary storage for up to one hour. Administrative actions (pinning, creating channels, changing roles, deleting messages, timeouts, bans and unbans) require an owner request and Discord bot permissions.`,`登録クライアントに、設定済みDiscordサーバーの許可ユーザーから届く依頼・添付の読み取り、ファイル付き返信、進捗・返信の編集、リアクション、タスク用スレッドの作成、${this.env.EVENTS_ENABLED==='true'?'通知の購読、':''}指定チャンネルへの投稿、予約送信、受信設定の変更、依頼の復旧を許可します。大きいファイルは最大1時間の一時保存を使います。管理操作（ピン・チャンネル作成・ロール変更・メッセージ削除・タイムアウト・BAN／解除）は、設定済み所有者からの依頼だけを受け付けます。Discord側のBot権限も必要です。`)}</p>
<p>${t('Client ID: ','クライアント ID：')}${escape(client.client_id)}<br>${t('Return host: ','戻り先：')}${escape(redirect.host)}<br>${t('Discord server or channel: ','対象サーバー：')}${escape(this.env.DISCORD_GUILD_ID || this.env.DISCORD_CHANNEL_ID)}<br>${t('Issuer: ','接続先：')}${escape(this.issuer)}</p>
<form method="post" action="${this.prefix}/oauth/authorize"><input type="hidden" name="transaction" value="${escape(transaction)}"><label for="key">${t('Owner connection key','所有者の接続キー')}</label><input id="key" name="owner_key" type="password" autocomplete="off" maxlength="256"><small>${t('Enter the connection key for this bot. Keep the Discord bot token separate. The client will never receive this key.','このBot用の接続キーを入力してください。DiscordのBotトークンではありません。このキーは接続先アプリに渡りません。')}</small><p><button name="decision" value="allow">${t('Allow connection','接続を許可')}</button><button name="decision" value="deny" formnovalidate>${t('Cancel','キャンセル')}</button></p></form></main></html>`;
    // no-referrer makes browsers send Origin:null for HTML form POSTs. Keep
    // same-origin form provenance; redirect responses still suppress Referer.
    return new Response(html, { headers: { ...headers, 'content-type': 'text/html; charset=utf-8', 'referrer-policy': 'same-origin', 'content-security-policy': `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${redirect.origin}; frame-ancestors 'none'; base-uri 'none'`, 'x-frame-options': 'DENY', 'set-cookie': `${this.csrfCookie}=${nonce}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=600` } });
  }
  async consent(request) {
    requireValue(request.headers.get('origin') === this.origin, 'access_denied', 403);
    await this.limit(request, 'consent', 20);
    const p = await this.form(request);
    const parts = (p.transaction || '').split('.'); requireValue(parts.length === 2);
    requireValue(await crypto.subtle.verify('HMAC', await signingKey(this.env.MCP_TOKEN), decode(parts[1]), encoder.encode(parts[0])), 'access_denied', 403);
    const tx = JSON.parse(new TextDecoder().decode(decode(parts[0])));
    const cookie = (request.headers.get('cookie') || '').split(';').map(v=>v.trim())
      .find(v=>v.startsWith(this.csrfCookie+'='))?.slice(this.csrfCookie.length+1);
    requireValue(cookie && await equal(await digest(cookie), tx.csrf) && tx.expires > Date.now() && tx.resource === this.resource, 'access_denied', 403);
    await this.client(tx.client_id,tx.redirect_uri);
    requireValue(tx.generation===await this.registration(tx.client_id),'access_denied',403);
    const location = new URL(tx.redirect_uri); location.searchParams.set('state', tx.state); location.searchParams.set('iss', this.issuer);
    if (p.decision === 'deny') location.searchParams.set('error', 'access_denied');
    else {
      requireValue(p.decision === 'allow' && typeof this.env.MCP_TOKEN === 'string' && this.env.MCP_TOKEN.length >= 32 && await equal(p.owner_key, this.env.MCP_TOKEN), 'access_denied', 403);
      const code = random(), {principal:owner,generation}=await identity(this.env);
      const inserted = await this.sql('INSERT OR IGNORE INTO oauth_codes SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 0 FROM bridge_identity WHERE generation=? AND EXISTS(SELECT 1 FROM oauth_clients WHERE client_id=? AND generation=? AND registration IS NOT NULL)', await digest(code), tx.csrf, tx.client_id, tx.redirect_uri, tx.resource, tx.scope, tx.challenge, owner, Date.now() + 180000, generation,tx.client_id,tx.generation).run();
      requireValue(inserted.meta.changes === 1, 'access_denied', 403);
      location.searchParams.set('code', code);
    }
    return new Response(null, { status: 303, headers: { ...headers, location: location.href, 'set-cookie': `${this.csrfCookie}=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` } });
  }
  tokens() { return { access: random(), refresh: random(), accessExpires: Date.now() + 3600000 }; }
  tokenResponse(tokens) { return json({ access_token: tokens.access, refresh_token: tokens.refresh, token_type: 'Bearer', expires_in: 3600, scope: OAUTH_SCOPE }); }
  async token(request) {
    await this.limit(request, 'token', 120);
    const p = await this.form(request);
    requireValue(!request.headers.has('authorization') && !Object.hasOwn(p,'client_secret') && !Object.hasOwn(p,'client_assertion'), 'invalid_client', 401);
    const owner=await principal(this.env);
    requireValue(registeredClients(this.env.OAUTH_CLIENTS).has(p.client_id), 'invalid_client', 401);
    requireValue(p.resource === this.resource, 'invalid_target');
    requireValue(p.scope === undefined || p.scope === OAUTH_SCOPE, 'invalid_scope');
    const tokens = this.tokens();
    if (p.grant_type === 'authorization_code') {
      requireValue(/^[A-Za-z0-9_-]{43}$/.test(p.code || '') && /^[A-Za-z0-9._~-]{43,128}$/.test(p.code_verifier || ''), 'invalid_grant');
      const hash = await digest(p.code);
      const code = await this.sql('SELECT * FROM oauth_codes WHERE hash=? AND used=0 AND expires_at>?', hash, Date.now()).first();
      requireValue(code && code.scope===OAUTH_SCOPE && code.client_id === p.client_id && code.resource === p.resource && code.redirect_uri === p.redirect_uri && code.principal_id === owner && await equal(code.challenge, await digest(p.code_verifier)), 'invalid_grant');
      // The code claim and grant insertion are one D1 transaction. A replay inserts nothing.
      const result = await this.env.DB.batch([
        this.sql('INSERT INTO oauth_grants SELECT ?, client_id, resource, scope, principal_id, ?, ?, ?, ?, 0 FROM oauth_codes WHERE hash=? AND used=0 AND expires_at>?', random(), await digest(tokens.access), await digest(tokens.refresh), tokens.accessExpires, Date.now() + 2592000000, hash, Date.now()),
        this.sql('UPDATE oauth_codes SET used=1 WHERE hash=? AND used=0', hash)
      ]);
      requireValue(result[0].meta.changes === 1, 'invalid_grant');
    } else if (p.grant_type === 'refresh_token') {
      requireValue(/^[A-Za-z0-9_-]{43}$/.test(p.refresh_token || ''), 'invalid_grant');
      const hash = await digest(p.refresh_token);
      const grant = await this.sql('SELECT * FROM oauth_grants WHERE refresh_hash=? AND revoked=0 AND refresh_expires>?', hash, Date.now()).first();
      if (!grant) {
        const spent = await this.sql('SELECT s.grant_id FROM oauth_spent_refresh s JOIN oauth_grants g ON g.id=s.grant_id WHERE s.hash=? AND g.client_id=? AND g.resource=? AND g.principal_id=?', hash,p.client_id,p.resource,owner).first();
        if (spent) await this.revokeGrant(spent.grant_id);
        throw fail('invalid_grant');
      }
      requireValue(grant.client_id === p.client_id && grant.resource === p.resource && grant.scope === OAUTH_SCOPE && grant.principal_id === owner, 'invalid_grant');
      const result = await this.env.DB.batch([
        this.sql('INSERT OR IGNORE INTO oauth_spent_refresh SELECT refresh_hash, id, refresh_expires FROM oauth_grants WHERE id=? AND refresh_hash=? AND revoked=0', grant.id, hash),
        this.sql('UPDATE oauth_grants SET access_hash=?, refresh_hash=?, access_expires=? WHERE id=? AND refresh_hash=? AND revoked=0', await digest(tokens.access), await digest(tokens.refresh), tokens.accessExpires, grant.id, hash)
      ]);
      if (result[1].meta.changes !== 1) { await this.revokeGrant(grant.id); throw fail('invalid_grant'); }
    } else throw fail('unsupported_grant_type');
    return this.tokenResponse(tokens);
  }
  async revokeGrant(id) {
    // Revoke only subscriptions explicitly owned by this connection.
    const [stopped] = await this.env.DB.batch([
      this.sql(`UPDATE subscriptions SET active=0, secret='', old_secret=NULL
        WHERE (active=1 OR secret!='' OR old_secret IS NOT NULL) AND principal_id IN (SELECT principal_id FROM oauth_grants WHERE id=?)
        AND id IN (SELECT subscription_id FROM subscription_auth WHERE oauth_grant_id=?)`, id, id),
      this.sql(`UPDATE outbox SET failed_reason='grant_revoked' WHERE delivered_at IS NULL AND failed_reason IS NULL
        AND subscription_id IN (SELECT subscription_id FROM subscription_auth WHERE oauth_grant_id=?)`,id),
      this.sql('UPDATE oauth_grants SET revoked=1 WHERE id=?', id)
    ]);
    if (stopped.meta.changes) await new Events(this.env).connectionIssue('OAuth接続の解除によりMCP Events購読が停止しました',id,Date.now());
  }
  async revoke(request) {
    const p=await this.form(request);
    requireValue(!request.headers.has('authorization') && !Object.hasOwn(p,'client_secret') && !Object.hasOwn(p,'client_assertion'), 'invalid_client', 401);
    await principal(this.env);
    requireValue(registeredClients(this.env.OAUTH_CLIENTS).has(p.client_id),'invalid_client');
    if (typeof p.token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(p.token)) {
      const hash = await digest(p.token);
      const grant = await this.sql('SELECT id FROM oauth_grants WHERE client_id=? AND (access_hash=? OR refresh_hash=? OR id IN (SELECT grant_id FROM oauth_spent_refresh WHERE hash=?))', p.client_id, hash, hash, hash).first();
      if (grant) await this.revokeGrant(grant.id);
    }
    return json({});
  }
  async cleanup() {
    const time = Date.now();
    await this.env.DB.batch([
      this.sql('DELETE FROM oauth_codes WHERE expires_at<?', time - 600000),
      this.sql('DELETE FROM oauth_spent_refresh WHERE expires_at<?', time),
      this.sql('DELETE FROM oauth_grants WHERE refresh_expires<?', time),
      this.sql('DELETE FROM oauth_limits WHERE expires_at<?', time)
    ]);
  }
  async route(request) {
    const path = new URL(request.url).pathname;
    if (!path.startsWith('/oauth/') && !path.startsWith('/.well-known/')) return null;
    try {
      requireValue(new URL(request.url).origin === this.origin, 'invalid_request');
      if (request.method === 'GET' && (path === this.resourceMetadataPath || (!this.prefix && path === '/.well-known/oauth-protected-resource'))) return json({ resource: this.resource, authorization_servers: [this.issuer], scopes_supported: [OAUTH_SCOPE], bearer_methods_supported: ['header'] });
      if (request.method === 'GET' && path === '/.well-known/oauth-authorization-server'+this.prefix) return json({ issuer: this.issuer, authorization_endpoint: this.issuer + '/oauth/authorize', token_endpoint: this.issuer + '/oauth/token', revocation_endpoint: this.issuer + '/oauth/revoke', authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: [...registeredClients(this.env.OAUTH_CLIENTS).values()].some(c=>c.metadata_url), token_endpoint_auth_methods_supported: ['none'], response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], scopes_supported: [OAUTH_SCOPE] });
      if (path === '/oauth/authorize' && request.method === 'GET') return await this.authorize(request);
      if (path === '/oauth/authorize' && request.method === 'POST') return await this.consent(request);
      if (path === '/oauth/token' && request.method === 'POST') return await this.token(request);
      if (path === '/oauth/revoke' && request.method === 'POST') return await this.revoke(request);
      return json({ error: 'invalid_request' }, 404);
    } catch (error) {
      if (error.name==='TimeoutError' || error.name==='AbortError') return json({error:'temporarily_unavailable'},503);
      return json({ error: error.oauthError || 'server_error' }, error.oauthError ? error.status : 500);
    }
  }
}
