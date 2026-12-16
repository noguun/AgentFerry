import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { OAuth, digest } from '../src/oauth.js';
import { D1 } from '../test/helpers/d1.js';

// Isolated browser, mock hostname and mock CIMD. No real keys or account sessions.
const fixtureClient='https://client.example/metadata.json';
const fixtureRedirect='https://client.example/connect';
const origin = 'https://bridge.example';
const env = { DB: new D1(), MCP_AUTH:'oauth', OAUTH_CLIENTS:[{metadata_url:fixtureClient}], OAUTH_ISSUER: origin, MCP_TOKEN: 'test-owner-key-'.repeat(5), DISCORD_USER_ID: 'owner', DISCORD_CHANNEL_ID: 'channel' };
const oauth = new OAuth(env, async () => Response.json({ client_name:'Example App', client_id: fixtureClient, redirect_uris: [fixtureRedirect], token_endpoint_auth_methods_supported: ['none'] }));
const browser = await chromium.launch({ headless: true, ...(process.env.CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.CHROMIUM_EXECUTABLE_PATH } : {}), args: ['--no-sandbox'] });
try {
  const context = await browser.newContext();
  const observed = [];
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  let callbackSeen = false,expectedRedirect=fixtureRedirect;
  let interceptionError;
  await session.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] });
  session.on('Fetch.requestPaused', async event => {
    try {
      const req = event.request;
      const requestHeaders = Object.fromEntries(Object.entries(req.headers).map(([key, value]) => [key.toLowerCase(), String(value)]));
      let response;
      if (req.url.startsWith(expectedRedirect + '?')) {
        const callback = new URL(req.url);
        assert.equal(callback.searchParams.get('iss'), origin);
        assert.equal(callback.searchParams.get('state'), 'browser-test');
        assert.ok(callback.searchParams.get('code'));
        assert.equal(requestHeaders.referer, undefined);
        callbackSeen = true;
        response = new Response('<h1>Connection accepted</h1>', { headers: { 'content-type': 'text/html' } });
      } else if (req.url.startsWith(origin + '/')) {
        const request = new Request(req.url, { method: req.method, headers: requestHeaders, ...(req.method === 'POST' ? { body: req.postData } : {}) });
        response = await oauth.route(request);
        if (req.method === 'POST') observed.push({ origin: requestHeaders.origin, cookiePresent: Boolean(requestHeaders.cookie), status: response.status });
      } else {
        await session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'BlockedByClient' });
        return;
      }
      await session.send('Fetch.fulfillRequest', { requestId: event.requestId, responseCode: response.status, responseHeaders: [...response.headers].map(([name, value]) => ({ name, value })), body: Buffer.from(await response.text()).toString('base64') });
    } catch (error) {
      interceptionError = error;
      await session.send('Fetch.failRequest', { requestId: event.requestId, errorReason: 'Failed' }).catch(() => {});
    }
  });
  const query = new URLSearchParams({ response_type: 'code', client_id: fixtureClient, redirect_uri: fixtureRedirect, resource: origin + '/mcp', scope: 'bridge', code_challenge_method: 'S256', code_challenge: await digest('v'.repeat(64)), state: 'browser-test' });
  await page.goto(origin + '/oauth/authorize?' + query);
  assert.match(await page.title(),/AgentFerry/);
  assert.match(await page.locator('h1').textContent(),/Example App.*AgentFerry/);
  await page.getByLabel('Owner connection key').fill(env.MCP_TOKEN);
  await Promise.all([page.waitForNavigation(), page.getByRole('button', { name: 'Allow connection', exact: true }).click()]);
  if (interceptionError) throw interceptionError;
  assert.equal(callbackSeen, true);
  assert.deepEqual(observed, [{ origin, cookiePresent: true, status: 303 }]);
  assert.equal(await page.locator('h1').textContent(), 'Connection accepted');
  callbackSeen=false;
  expectedRedirect='http://127.0.0.1:36901/callback';
  env.OAUTH_CLIENTS=[{type:'native',client_id:'local-mcp',client_name:'Local MCP',redirect_uris:['http://127.0.0.1/callback']}];
  query.set('client_id','local-mcp');
  query.set('redirect_uri',expectedRedirect);
  await page.goto(origin+'/oauth/authorize?'+query);
  await page.getByRole('link',{name:'日本語'}).click();
  assert.equal(await page.locator('html').getAttribute('lang'),'ja');
  assert.match(await page.title(),/AgentFerry/);
  assert.match(await page.locator('h1').textContent(),/Local MCP.*AgentFerry/);
  await page.getByLabel('所有者の接続キー').fill(env.MCP_TOKEN);
  await Promise.all([page.waitForNavigation(),page.getByRole('button',{name:'接続を許可',exact:true}).click()]);
  if (interceptionError) throw interceptionError;
  assert.equal(callbackSeen,true);
  assert.equal(observed.length,2);
  console.log('Chromium form navigation: same-origin POST, CSRF cookie, consent redirect, and no cross-site Referer passed. No real account used.');
} finally { await browser.close(); env.DB.db.close(); }
