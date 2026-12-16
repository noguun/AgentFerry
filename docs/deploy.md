# Deploy a single bot

This walkthrough uses the Atlas sample with a bearer-authenticated MCP client. A client must poll the inbox or respond to a wake signal. Installing the Worker alone won't generate replies. For a local-only trial, use [the demo](../README.md#run-the-worker-locally).

**Plan check.** Workers Free allows 50 D1 queries per invocation and Paid allows 1,000. All selected bots share this limit during Cron. Our local two-bot idle tick used 33 calls. Four bots used 66 idle and 758 during a burst, requiring Paid for that setup. Review [capacity and retention](operations.md) before granting access.

## 1. Limit Discord access first

In the [Discord Developer Portal](https://discord.com/developers/applications), create a dedicated application and bot. Copy the application ID and public key from General Information. Enable Message Content Intent for ordinary messages. Use the `bot` and `applications.commands` scopes when adding it to a test server.

Grant View Channel, Read Message History, Send Messages and Add Reactions in one test channel. Check inherited permissions in other channels. Give additional permissions such as Attach Files only when needed. Do not grant Administrator. With Discord Developer Mode enabled, copy the owner's user ID and the server ID.

## 2. Configure a Worker and D1

Use Node.js 24 or later and an account with Workers and D1 access. Run the following commands from the repository root in a POSIX shell. Start with a fresh database and a Worker name you control. Before switching from another installation, stop its pollers and resolve any pending replies there. An empty database and a new reply journal have no record of earlier deliveries.

```sh
npm ci
cp wrangler.example.jsonc wrangler.selfhost.jsonc
npx wrangler login
npx wrangler d1 create atlas-bridge --config wrangler.selfhost.jsonc
```

If Wrangler offers to add a second binding, decline. Edit the existing entry in `wrangler.selfhost.jsonc`. Use plain JSON and keep Discord IDs as strings. Alternatively, generate the file in the [local setup form](../README.md#run-the-worker-locally) with the bot ID `atlas` and transport `hook`. No bot token belongs in that form.

| Setting | Value |
| --- | --- |
| `vars.BRIDGE_LANGUAGE` | Optional Discord fallback for messages without locale. Defaults to `en`. Use `ja` for Japanese. |
| `name` | Worker name, e.g. `atlas-bridge` |
| `vars.SHARED_ORIGIN` | The actual HTTPS Worker origin, with no path or trailing slash |
| `vars.AGENTS.atlas.DISCORD_APPLICATION_ID`, `DISCORD_PUBLIC_KEY` | Discord application ID and its public verification key |
| `DISCORD_USER_ID`, `DISCORD_GUILD_ID` in the same agent | Owner and server IDs |
| `d1_databases[0].database_name`, `database_id` | Database name and UUID returned by Wrangler |

In the setup form, use **Open configuration** to reopen a generated file. The form rejects settings it cannot reproduce, so keep editing customized files by hand. **Connections and secrets** shows each bot’s URLs and exports a blank `bridge-secrets.example`. Rename it to `.dev.vars` before adding secrets. Keep any existing secrets when adding a bot.

The example file is tracked. The generated self-host configuration, local D1 state and `.dev.vars` are ignored by Git. Keep them private.

## 3. Set secrets and deploy

If you did not use the form, copy `.dev.vars.selfhost.example` to `.dev.vars`. Put only the following three values in it. Generate each key separately, for example by running `openssl rand -hex 32` twice.

| Variable | Purpose |
| --- | --- |
| `ATLAS_DISCORD_BOT_TOKEN` | Bot token from Discord |
| `ATLAS_API_KEY` | Bearer key for the MCP client |
| `ATLAS_POLL_TOKEN` | Separate secret for the internal tick endpoint |

Check the Cloudflare account, Worker name, D1 UUID and Discord server before the following steps. The offline doctor checks for placeholders, missing or reused secrets and extra variables without printing values. It cannot verify credentials or remote access. The build is a dry run. The final three commands **write to Cloudflare and Discord**. If prompted to create the Worker, confirm only the intended name.

```sh
npm run doctor
npm run build:selfhost
npx wrangler secret bulk .dev.vars --config wrangler.selfhost.jsonc
npm run deploy:selfhost
BRIDGE_AGENT=atlas node --env-file=.dev.vars scripts/register.mjs
```

The deploy step checks each database against the migration ledger and schema before applying pending SQL. Back up existing installations before updates. If preflight fails, verify the binding and migration history before continuing. Do not use an unrelated or untracked database.

## 4. Verify one round trip

For a complete working example, do item 1 below, then [run the sample MCP client with a local model](first-reply.md). If you already have an MCP client, follow all four items.

1. In Discord, set Interactions Endpoint URL to your Worker origin plus `/interactions`. Check that Discord accepts the verification request.
2. Connect your MCP client to the same origin plus `/mcp` using the bearer key in its secret store. Keep the bot and poll tokens out of the client.
3. As the configured owner, send `/task` with a short question. Use `inbox`, then `read_request` with the returned ID and `claim: true`. If claimed and still active, reply with `send_message` using the same ID, the returned claim token, a stable delivery ID, the answer and `complete: true`.
4. Verify the reply in the original channel and check that the task has left the inbox. For posts beginning with `task:` or `依頼:` the sample Cron polls every minute. A mention alone cannot start work. The Hook status endpoint only signals work. The client still needs to fetch and process it.

If the Worker returns 404, check that the HTTPS origin exactly matches `SHARED_ORIGIN`. For 401, check the agent path and key. For 503, check that all three secrets and the D1 binding are present and distinct.

## Connect an HTTP client

The [MCP Registry manifest](../server.json) describes a self-hosted root Hook bot on `workers.dev`. It is a connection template. Deploy the Worker first. No shared endpoint or account is provided.

1. For a URL of the form `https://{worker}.{subdomain}.workers.dev/mcp`, use the Worker name and your Cloudflare Workers subdomain. Check the resolved host against your own deployment **before** adding a key. For custom domains or additional bots, copy the exact MCP URL from the setup form instead.
2. Choose Streamable HTTP. In the client's secret store, set the `Authorization` header to `Bearer` followed by a space and the Hook bot’s API key. Never put the key in a URL or the manifest.
3. Connect and request `tools/list`. Expect [13 tools](../README.md#mcp-tools). If the client can list tools but nothing runs automatically, configure it to check `inbox` or use a wake signal.

This template uses `MCP_AUTH` set to `bearer`. For either transport you can also [register OAuth clients and try a native connection](oauth.md). Choose `oauth` for access tokens only or `both` to retain direct key access.

### MCP transport limits

The Worker speaks [MCP 2025-03-26](https://modelcontextprotocol.io/specification/2025-03-26/basic/transports) and accepts an authenticated JSON-RPC message or a batch. Match replies by ID. A batch containing only notifications returns HTTP 202 without a body. The request limit is 12 MiB and 32 messages per batch. Calls run sequentially and share the Worker budget. After accumulated replies reach 12 MiB, remaining valid requests receive error `-32000` without executing. Use individual calls for large files and inspect receipts before repeating a write.

## Upgrading

Use a fresh D1 for the first installation of this schema. A different migration history is unsupported. Never clear a mismatched database. For subsequent updates, skip the secret upload and follow [the key rotation guide](key-rotation.md) for credential changes.

Back up D1 and keep existing bot IDs, owners, scopes, bindings and paths. Add an explicit `MCP_AUTH` to every bot before importing older setup files. For OAuth or dual access, [register each client](oauth.md#register-clients-for-one-bot). The deployment command applies pending migrations automatically. After deploying, refresh the Discord command list to enable `/bridge queue`. Substitute the ID from `BRIDGE_CONTROL_AGENT` for `atlas`.

```sh
BRIDGE_AGENT=atlas node --env-file=.dev.vars scripts/register.mjs
```

Run `/bridge queue` as the owner in the task channel. Use `/bridge doctor` to check the deployed connections. For local configuration files in other locations, use `npm run doctor -- --config FILE --secrets FILE`.

## More bots

Add agents in the setup form. The first agent uses the root and the others use their configured paths, such as `/reviewer/mcp`. Each needs its own Discord app, D1 database, three secrets and command registration with the corresponding `BRIDGE_AGENT`. The first agent handles `/bridge` and its database holds shared coordination data.

Removing the first bot promotes the next bot to the root and switches the shared database and control roles. Review the [migration checklist](operations.md#before-removing-the-first-bot) before exporting a replacement.

For the Events transport use `<PREFIX>_MCP_TOKEN` in place of `<PREFIX>_API_KEY`. Set `MCP_AUTH` separately on each bot. Events delivery requires a compatible subscription and a callback on the Events allowlist. OAuth works with polling alone. See [agent instructions](agent.md) for collaboration and recovery. [Events callbacks](events.md) have additional provider restrictions.
