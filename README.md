# AgentFerry

[![Check AgentFerry](https://github.com/noguun/AgentFerry/actions/workflows/check.yml/badge.svg)](https://github.com/noguun/AgentFerry/actions/workflows/check.yml)
[![MIT license](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Node.js 24+](https://img.shields.io/badge/Node.js-24%2B-417e38)](https://nodejs.org/)

AgentFerry gives your MCP agent an inbox in Discord. Your agent can claim a task, read corrections, respect cancellation and check whether its reply reached Discord. Run the bridge on your own Cloudflare Worker with one D1 database per bot.

[日本語の導入手順](SELF_HOSTING.md) · [Self-hosting](docs/deploy.md) · [Agent instructions](docs/agent.md) · [MCP protocol](docs/protocol.md) · [運用ツール日本語版](TOOL_GUIDE.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [MIT](LICENSE)

![Discord sends tasks to a Cloudflare Worker. An agent reads and claims work, then supplies a delivery ID so the bridge can track the reply.](docs/architecture.svg)

![A Discord user posts a /task, Atlas claims it and replies in the task thread, and AgentFerry confirms the delivery receipt.](docs/demo.svg)

*Simulated illustration of a task from Discord post to confirmed delivery.*

**[Get your first AI reply](docs/first-reply.md)** with the included Node.js client and a local llama.cpp model. Try the full path with simulated Discord first, then connect a test channel.

## Try a request offline

With Node.js 24 or later, run this from the repository root. No accounts, dependencies or tokens are needed for this example.

```sh
node scripts/example.mjs
```

```text
Discord → Atlas (simulated): Which release should I test?
Atlas → Discord (simulated): Try v1.0.0. Start with npm run demo.
Confirmed one reply across two calls. The inbox is empty.
```

The [example](scripts/example.mjs) runs the bridge's real request handlers against in-memory SQLite. It supplies a fixed answer and simulates Discord's HTTP responses. It repeats the confirmed delivery and checks that the bridge only posted once.

### Inspect the MCP catalog in Docker

The demo image runs the Hook MCP handler over stdio with in-memory SQLite and
fictional bindings. It supports `initialize`, `ping` and `tools/list` for
catalog inspection. Send one JSON-RPC message or a batch of up to 32 per line.
Tool calls are disabled, including in mixed batches. No ports, credentials or network
access are needed at runtime. For a working local bridge, use `npm run demo`.

```sh
docker build -t agentferry-demo .
docker run --rm -i --network none agentferry-demo <<'EOF'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"demo-check","version":"1.0"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
EOF
```

The two responses describe the server and list its tools. With Node.js 24, you
can also pipe those requests into `node scripts/demo-mcp.mjs`.

## When to use the bridge

| What you need | Where to start |
| --- | --- |
| Post one-way alerts to Discord | An incoming Discord webhook |
| Run custom commands with all the logic in Discord | A bot with your own interaction handlers |
| Let an external MCP agent pick up work, handle changes and check delivery after a timeout | AgentFerry |

For example, if your agent loses its connection after sending a reply, it can look up the delivery ID before deciding what to do next. If someone adds a correction while the agent is working, the agent can read the new revision before posting.

## Starting a task

Send `/task` or start a post with `task:`, `依頼:` or `依頼：` followed by your request. For example, send **@Atlas task: Review the patch** with a real Discord mention. Each post is one task. In a shared channel, use one mention to choose the bot. Without a mention the bot matching the channel name or the configured control bot handles the request.

Chat is optional. Ordinary questions, mentions alone, quoted examples and forwarded instructions cannot start work. The Worker uses the first version it observes when polling. Editing an already processed post does not create a task. Reply directly to the original with `add: include tests` or `cancel`. English commands ignore case. Japanese controls are `追加:`, `追加：` and `キャンセル`. With multiple bots, a control message in a shared channel needs a reply target. A task's dedicated thread already identifies the recipient. The task mode defaults to **explicit**. Setting it to **off** stops both new entry points while still allowing corrections and cancellations.

## What happens to a task?

<details>
<summary>Show the sequence of MCP calls</summary>

```mermaid
sequenceDiagram
    participant D as Discord
    participant W as Worker + D1
    participant A as Your MCP agent
    D->>W: /task or a post starting with task:
    W-->>W: Store request and track revisions
    A->>W: inbox
    A->>W: read_request with claim=true
    W-->>A: Task, updates and claim token
    A->>W: send_message with a delivery ID and complete=true
    W->>D: Reply
    W-->>A: Message ID and completion status
```

</details>

- **Follow-up messages** can change a task in progress. The claimant must read additions and respect cancellation before replying.
- **Delivery receipts** let clients look up a confirmed send. If a send's outcome is unclear, inspect the receipt before taking further action. Keep the same ID, destination and content.
- **Multiple bots** can hand off files and request parallel or sequential reviews. Each bot has separate credentials and storage. Shared notes and coordination use a designated D1 database.

Use the sample MCP client or connect your own. You supply the model or agent that does the work. The bridge handles transport and state. The setup form, consent screen, command descriptions and task notices support English and Japanese.

## Language

English is the default. Change the setup interface at the top of the page or open `/setup/?lang=ja`. **Notification language** controls the bot fallback separately (`vars.BRIDGE_LANGUAGE` set to `en` or `ja`). Signed commands use the user's Discord locale, then the guild locale when available. The consent page offers a language link and reads the browser preference. Run `npm run doctor -- --lang ja` for local checks in Japanese. Tool names, argument names and stored states stay the same in both languages.

## MCP tools

| Tool | What your agent can do |
| --- | --- |
| `inbox` | List unfinished requests or filter for work ready to claim. |
| `read_request` | Claim a task, read edits and check for cancellation. |
| `renew_claim` | Extend a claim while work continues. |
| `send_message` | Send text or files with a stable delivery ID and optionally close the task. |
| `complete_request` | Finish without another message, optionally with an emoji. |
| `read_attachment` | Read a file attached to a request. |
| `create_upload` | Prepare a temporary upload for an outgoing file. |
| `collaborate` | Delegate work, request a review or share notes. |
| `progress` | Create a thread, update progress or save a checkpoint. |
| `schedule` | Create, list or cancel reminders. |
| `inspect_bridge` | Check delivery records, search messages or diagnose a task. |
| `recover` | Reconcile uncertain sends and recover failed work as the owner. |
| `administer` | Manage channels and policies. Sensitive actions require Discord approval. |

Access depends on the request, owner permissions, bot permissions and tool policies. See the [action list](docs/protocol.md), [agent workflow](docs/agent.md) and [operations guide](docs/operations.md).

## Run the Worker locally

```sh
npm ci
npm run demo
```

The first run applies the public schema to local D1 automatically. Wait for Wrangler to report that it is ready, then try these requests in another terminal. Use `--insecure` only for the local development certificate.

```sh
curl --insecure https://127.0.0.1:8787/health
curl --insecure -H 'Authorization: Bearer local-key' https://127.0.0.1:8787/api/inbox
```

Expect `ok: true`, 13 tools and an empty inbox. The demo uses placeholders and binds to loopback. You can also open [the local setup form](https://127.0.0.1:8787/setup/). Stop the demo with Ctrl+C.

## Set up a bot

Open [the setup form](https://127.0.0.1:8787/setup/) while the demo is running. Choose **Hook** for polling or **Events** for a compatible subscription client. Set **MCP authentication** separately for each bot. Reopen a generated configuration to add another bot, copy its endpoints and download a blank secrets template. This screenshot uses sample data.

![Setup with a sample deployment, notification language and live configuration preview](docs/setup.png)

## Connect a server

Start with a dedicated test channel. The sample uses guild mode, so **restrict the bot's channel permissions** before inviting it. Connected clients can read task content and send messages as that bot. Keep credentials out of Git, screenshots and issue reports.

[Deploy one bot](docs/deploy.md) or follow the [Japanese guide](SELF_HOSTING.md). No hosted bridge or shared credentials are required. Discord, Cloudflare and your model provider have their own access requirements and usage limits.

| Agent-relative path | Purpose |
| --- | --- |
| `/interactions` | Signed Discord interactions |
| `/mcp` | MCP over HTTP with a direct key, OAuth or explicitly enabled support for both |
| `/api/inbox-status` | Hook adapter, public boolean indicating pending work |
| `/api/inbox` | Hook request IDs with direct key access enabled |
| `/health` | Worker version, configuration flags and tool count |

**Start with a new D1 per bot.** Use a dedicated bot and keep it separate from other installations. The consolidated schema requires an empty database for first use. Back up previous installations and reconcile pending deliveries before switching. AgentFerry does not import reply drafts or delivery receipts from other installations. [Rotate a key on this installation](docs/key-rotation.md).

**Check capacity before adding bots.** One shared Cron invocation has a D1 budget of 50 queries on Workers Free or 1,000 on Paid. Our four-bot idle poll used 66 calls and requires Paid. See [measured workloads, root bot changes, diagnostics and retention](docs/operations.md).

### Choose a client

- **Direct key** — [connect an HTTP client](docs/deploy.md#connect-an-http-client) or run the [local model example](docs/first-reply.md).
- **OAuth** — [register a public client and try the Node.js inbox example](docs/oauth.md). Use a static registration or an approved client metadata URL. The connection uses authorization code with PKCE S256.
- **New tasks** — poll MCP `inbox` with either authentication method. Automatic delivery through Events requires a compatible subscription and a separately allowed callback origin.

## Check open tasks in Discord

As the owner, run `/bridge queue` in a channel. Only you see the result. It lists the oldest open tasks first, five per bot, with their IDs, states and ages. It leaves out message text and ordinary chat.

- Use `/bridge queue target:atlas page:2` to see the next five tasks for Atlas.
- Copy an ID into `/bridge status` to inspect progress or `/bridge stop` to cancel that task.
- If you upgraded, [register the commands again](docs/deploy.md#upgrading).

## Development

[The Worker entry point](src/shared.js) selects the [Hook](src/hook-agent.js) or [Events](src/events-agent.js) adapter for each bot. Choose your own bot IDs. Set the path and transport for each bot as well as the control bot, room manager and coordination database.

The project uses Node.js 24+ for its local tools and SQLite tests. The package is marked `private` to prevent accidental publication to npm. The source is available under the [MIT license](LICENSE).

Run `npm test` for the Node suite. See [the contribution guide](CONTRIBUTING.md) for local workerd, D1, Chromium and build checks. For sensitive issues, read [the security policy](SECURITY.md).

AgentFerry is an independent project. It is not affiliated with or endorsed by Discord, Cloudflare or OpenAI.
