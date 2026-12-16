# Connect an OAuth client

Use a dedicated bot and a trusted public client. A grant covers the bot's `bridge` scope, including reads, replies and management tools subject to the bridge's own checks. Treat both tokens as secrets. The owner enters the connection key only on the verified AgentFerry origin. Check the issuer, client ID, return host and server first. Use the language link before entering the key. Changing language starts a fresh consent transaction.

## Try the Node.js client

1. [Prepare your bot](deploy.md) through the setup form. Select **Hook** and **OAuth only**. Click **Use local client example**. This adds the registration below. Keep the rest of the bot's settings.
2. Use a random 32–256 character owner key in the bot's secret binding, for example `ATLAS_API_KEY`. Run the deployment checks and follow the [deployment steps](deploy.md). Copy **OAuth issuer** from setup. Include the bot's configured path, with no trailing slash or `/mcp`.
3. Run the following command in a terminal on the computer where you will use the browser. Replace the example issuer with your HTTPS issuer.

```sh
node scripts/oauth-inbox.mjs https://bridge.example/atlas
```

4. Open the printed URL within three minutes. Check the **Local MCP** name, ID, loopback host, server and issuer. On your own AgentFerry page, enter the owner key and allow the connection.
5. The terminal reports the number of ready entries returned on the first inbox page. Zero is a successful connection. The client never claims work or sends messages. It requests revocation before exiting. If interrupted after consent or revocation fails, disable the registration as described below.

The [sample](../scripts/oauth-inbox.mjs) uses only Node.js 24 built-ins and listens on an ephemeral port on `127.0.0.1`. The [test](../test/oauth.test.js) uses a real loopback listener with a local Worker handler and simulated browser consent. [Integration tests](../test/subscription-auth.test.js) exercise claim, reply and retry against simulated Discord. These checks cover the bridge and example client. Verify each third-party client separately.

## Register clients for one bot

Add these fields inside the bot's `vars.AGENTS` entry. The setup form expects just the array in **OAuth clients (JSON array)**. The first entry is the runnable example. Replace or omit the other two illustrations before deployment.

```json
{
  "MCP_AUTH": "oauth",
  "OAUTH_CLIENTS": [
    {
      "type": "native",
      "client_id": "local-mcp",
      "client_name": "Local MCP",
      "redirect_uris": ["http://127.0.0.1/callback"]
    },
    {
      "type": "web",
      "client_id": "portal",
      "client_name": "Team portal",
      "redirect_uris": ["https://portal.example/bridge/callback"]
    },
    {
      "metadata_url": "https://client.example/metadata.json"
    }
  ]
}
```

Every bot needs an explicit `MCP_AUTH`. For existing generated files, add this field before importing. Review every registration and use only public configuration. The list accepts up to 32 entries within 16 KiB of compact JSON. IDs must be unique across both registration methods.

| Mode | MCP credentials | Configuration |
| --- | --- | --- |
| `bearer` | Direct key | Setup default. Omit `OAUTH_CLIENTS` |
| `oauth` | OAuth access token | Supply `OAUTH_CLIENTS`. The owner key is only used for consent. The direct Hook `/api/inbox` route is disabled |
| `both` | Either credential | Supply `OAUTH_CLIENTS`. Use only when you need direct key access alongside OAuth |

Both Hook and Events can use any mode. The secret binding is `<PREFIX>_API_KEY` for Hook or `<PREFIX>_MCP_TOKEN` for Events. Poll MCP `inbox` for work. Hook also exposes a public `/api/inbox-status` boolean. The Events adapter supports a separate subscription protocol with its own callback origin allowlist. Authorizing an OAuth redirect never adds a webhook destination.

Web clients require an exact registered HTTPS redirect. A native client can vary only the port of a registered HTTP loopback URI using the literal `127.0.0.1` or `[::1]`. Register each host separately. Preserve the scheme, host, path and query. Send the exact same full URI, including the chosen port, during code exchange.

## Authorization and MCP

For issuer `https://bridge.example/atlas` the protected resource is `https://bridge.example/atlas/mcp`. For the root bot omit `/atlas` everywhere. Use the issuer and resource exactly as advertised.

1. Check `/.well-known/oauth-protected-resource/atlas/mcp` and `/.well-known/oauth-authorization-server/atlas` at the same origin. Validate the issuer and endpoints against your expected deployment.
2. Start an authorization code flow at the issuer's `/oauth/authorize`. Send `response_type=code`, `scope=bridge`, the registered `client_id`, `redirect_uri`, exact `resource`, a random `state`, and S256 PKCE. The browser needs cookies. Verify `state` and `iss` on success and denial.
3. Exchange the single-use code within three minutes. POST form fields to `/oauth/token` under the issuer path with `grant_type=authorization_code`, `code`, `code_verifier`, `client_id`, `redirect_uri` and `resource`. The only client authentication method is `none`. Keep the verifier and tokens private.
4. Use the access token as a Bearer credential on the exact MCP resource. Initialize MCP 2025-03-26, send `notifications/initialized`, then call `tools/list` and `inbox`. For an agent, [claim and reply](deploy.md#4-verify-one-round-trip) through the same connection. Polling works with Events disabled.
5. Access tokens last one hour. To refresh, POST `grant_type=refresh_token`, `client_id`, `resource` and the current `refresh_token` to the token endpoint. Store both replacements together. Reusing an old refresh token for that client revokes the grant. The refresh window ends 30 days after issuance. To disconnect one grant, POST `client_id` and `token` to `/oauth/revoke`.

The bridge has no anonymous dynamic registration endpoint. This public-client flow does not support client secrets or signed client assertions. Anyone possessing a valid access token can use its permissions until it expires or is revoked.

## Approving a client metadata URL

Only approve an operator-trusted public HTTPS URL with a path, no credentials and no fragment. The literal URL is the client ID. The Worker rejects IP literals, localhost and common internal hostnames. It cannot pin the destination IP after DNS resolution. Use static registration when you cannot trust the host and its DNS.

The resolver follows the public-client subset of [Client ID Metadata Document draft -03](https://datatracker.ietf.org/doc/html/draft-ietf-oauth-client-id-metadata-document-03), an Internet-Draft. It fetches only the exact approved URL at authorization and consent, with a 10-second timeout, no redirects, no forwarded credentials and no application cache. It requires HTTP 200, JSON within 64 KiB, an exact `client_id`, a display name and allowed redirects. If present, grant and response types must include `authorization_code` and `code`. The resolver checks `token_endpoint_auth_methods_supported` first, then `token_endpoint_auth_method`, defaulting to `none`. The list must allow `none`. The client metadata endpoint operator controls future redirect registrations. A metadata outage blocks new consent.

## Stop a client

Set `"enabled": false` on its entry or remove it. An empty array disables all OAuth registrations for that bot. Follow the [deployment checks](deploy.md) and apply the updated configuration with `npm run deploy:selfhost`. The deployment step records the allowlist in D1 even on an idle bot. Editing a local file alone has no effect.

A removal or a change in a local registration revokes that client's unused codes, grants and subscriptions, clears the subscription secrets and stops pending notifications. Requests already dispatched cannot be recalled. Restoring the ID requires new consent and subscriptions. Other clients retain their grants. A remote metadata edit does not revoke issued credentials. Disable the client locally to revoke them.

If deployment stops after D1 updates, a Worker with a mismatched allowlist fails closed. Finish deployment with the intended configuration. Use the same deployment command for rollbacks. Reconcile outstanding sends before restarting agents. For an exposed owner key, follow [key rotation](key-rotation.md).
