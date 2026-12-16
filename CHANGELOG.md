# AgentFerry changelog

## 1.0.0 · 2026-12-16

The first stable release of AgentFerry connects a Discord server to an MCP agent through a self-hosted Cloudflare Worker.

### Tasks and replies

- Submit a task with `/task`, `task:`, `依頼:` or `依頼：`. Each explicit message creates one task. Use `add:` or `cancel` in a reply to update it.
- Claim a task, track revisions and check for cancellation before posting. Use a stable delivery ID to retry a confirmed reply without posting it twice.
- Check receipts and recover uncertain sends. The [example client](docs/first-reply.md) keeps pending drafts in a private local directory until it can confirm delivery.
- Use `/bridge queue` to see the oldest open tasks in the current channel without revealing message bodies.

### Setup and operation

- Choose Hook or Events per bot. Use a direct key, [OAuth](docs/oauth.md) or explicitly enable both. The MCP server supports version 2025-03-26 and batches of up to 32 messages.
- Configure bots in English or Japanese, reopen a saved configuration and run `npm run doctor` offline before deploying.
- [Rotate credentials](docs/key-rotation.md) while preserving intake settings, policies, quotas, schedules and delivery receipts for the same bot and owner.
- Check [capacity and retention](docs/operations.md) before adding bots. Each bot needs its own D1 database, and all bots in a scheduled run share its query limit.

Start with a dedicated test bot and an empty D1 database. See the [setup guide](docs/deploy.md), [日本語の導入手順](SELF_HOSTING.md) and [agent instructions](docs/agent.md).
