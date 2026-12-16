# Operating AgentFerry

## Choose a plan before adding bots

Cloudflare [limits D1 queries per Worker invocation](https://developers.cloudflare.com/d1/platform/limits/) to **50 on Free and 1,000 on Paid**. The shared Cron runs all selected bots in one invocation. Separate D1 databases share that budget. A batch counts as one binding call. Statements inside the batch still read and write rows.

**Use Workers Paid for the four-bot workload below.** Even a quiet poll exceeds Free. For a first trial, start with one bot in one private channel. Two idle bots fit the query limit in this fixture. Activity, discovery, maintenance, retries and concurrent tools can change the result. The setup form cannot check your plan. Neither plan guarantees capacity for a given bot count.

| One warm poll | D1 calls | Discord HTTP | Rows read | Rows written |
| --- | ---: | ---: | ---: | ---: |
| 2 bots, idle | 33 | 6 | 131 | 6 |
| 4 bots, idle | 66 | 12 | 710 | 12 |
| 4 bots, 20 new messages across 20 rooms | 758 | 88 | 2,647 | 1,669 |

Each active bot reads its [D1 identity](key-rotation.md) once per shared poll. These warm runs exclude first-use inventory and credential revocation.

Reproduce locally after `npm ci` with Node 24 or later.

```sh
node scripts/benchmark-bridge-cost.mjs --d1
node scripts/benchmark-bridge-cost.mjs --d1 --burst
```

These are local Miniflare D1 measurements with migrated, isolated databases, simulated Discord, public discovery, channel metadata and a 60-second tick. The four-bot case also adds 20 rooms. In the burst run the first poll collected 19 messages and the next collected all 20 cumulatively. The two-bot output also includes a separate `chat` scenario combining polling, claim and reply across calls. Do not compare that combined number to the single-invocation limit.

The script sums D1 result metadata (`rows_read` and `rows_written`), including results within batches. Without `--d1`, it uses SQLite and reports changed rows only. For actual costs, check the deployed database's analytics, [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) and [Workers limits](https://developers.cloudflare.com/workers/platform/limits/). Table scans, indexes, stored data, CPU time and outbound requests matter. A local run cannot measure your bill.

## Before removing the first bot

In generated configs, removing Atlas promotes Nova. Review the confirmation in the setup form before exporting.

| Setting | Before | After |
| --- | --- | --- |
| Nova MCP path | `/nova/mcp` | `/mcp` |
| Nova interactions | `/nova/interactions` | `/interactions` |
| Shared coordination binding (`BRIDGE_SHARED_DB`) | `ATLAS_DB` | `NOVA_DB` |
| Command and room owners (`BRIDGE_CONTROL_AGENT`, `BRIDGE_ROOM_AGENT`) | `atlas` | `nova` |

The form changes configuration only. It leaves the original database intact and copies no shared state. Cancel if you need the original routes or coordination data. To change owners deliberately, pause clients and intake, settle outstanding deliveries, back up both databases and the old config, and plan how to preserve shared records before deploying. Compare the exported paths and bindings. Retire old integrations targeting the root. Update Discord's Interactions Endpoint URL, MCP and Hook URLs, reconnect OAuth clients as needed, and [register commands for the new owner](deploy.md#upgrading). Check each bot with a test task before resuming intake.

## Find a stalled task

1. Check `/bridge queue` in the original channel, then `/bridge status` or `/bridge doctor`. The owner can call `inspect_bridge(action="metrics")`. The oldest pending age (`oldest_pending_age_ms`) includes pending work still waiting to become ready. It is null when none is pending. `unresolved_send_count` counts failed, sending and retryable deliveries. The list shows at most 20.
2. For a slash command, the Worker tries to record the original response ID after acknowledgement. Each poll retries up to eight due lookups. A failed lookup moves back by 15 seconds. HTTP 429 pauses new lookups for that bot using Discord's retry delay. If the ID is still missing after 15 minutes, check Discord and the task state before requesting new work. The Worker cannot safely infer the target.
3. Check shared Worker logs for `agent_tick_failed` with agent, stage and category. To trace completion times, set the top-level Worker variable `BRIDGE_TICK_LOGS` to the string `"true"` and enable Workers logging. Look for the latest `agent_tick_completed` per bot (`completed_at` in Unix milliseconds). This marks return from the scheduled stages. Check Discord errors and background work separately. Success logging is off by default.
4. If delivery is uncertain, stop the sender and [reconcile the receipt](first-reply.md#recover-a-pending-reply) before retrying.

## Retention and deletion

Deleting a Discord message does not purge D1 or client files. D1 cleanup does not remove posts from Discord. Treat database exports and backups as sensitive.

| Data | Location | Lifetime and removal |
| --- | --- | --- |
| Slash tasks, ordinary messages, additions and replies | Bot D1, including `requests.payload`, `request_messages` and `requests.reply_text` | No automatic text expiry for ordinary tasks, including promoted work. Review and redact settled records manually. |
| Conversation content | D1 conversation tables and conversation requests | Polling cleans up aged content after `SOCIAL_RETENTION_HOURS` (default 24, range 1–168). For a configured channel in the matching guild, an ISO timestamp in `SOCIAL_CHANNELS[channel].forget_before` also cancels older live conversation turns. |
| Attachments | Discord files and metadata in request records, temporary upload bytes in D1 `file_uploads` and `file_chunks` | Metadata follows the request. Standard temporary uploads expire after one hour. Later upload or scheduling cleanup removes expired rows and their chunks. Expiry alone does not ensure immediate physical deletion. |
| Delivery and action records | D1 `message_sends`, `request_actions` and receipts | No general expiry. Preserve IDs, hashes and receipts needed for reconciliation and duplicate prevention. |
| First-reply drafts | Local `~/.agentferry/` | Plaintext until the client confirms delivery. Review any leftovers after [recovery](first-reply.md#recover-a-pending-reply). |

For manual redaction, pause intake and clients, identify the bot, channel and request IDs, and resolve any in-flight sends first. Test the change on a protected copy, review related additions and attachment metadata, and verify that receipt lookup and duplicate prevention still work. There is no all-data purge command. Apply your retention policy separately to backups, logs, Discord and any model service.

## Recover a delivery

1. Pause automated retries. Check `inspect_bridge(action="sends")`, `inspect_bridge(action="failures")` and the actual channel, thread and author. Keep the original client delivery ID and payload. The ledger returns a separate receipt ID.
2. If the result is still uncertain, leave it unresolved. After at least three minutes, the owner can reconcile a known post with `recover(action="send", delivery_id=<receipt ID>, resolution="sent", message_id=<Discord ID>)`. Confirm the bot, destination and contents first.
3. Only after confirming absence in Discord, the owner may choose `resolution="retry"` with `confirmed_not_sent=true`. Reread the task, check the claim and revision, then reuse the original **client** delivery ID, exact contents and destination. See [first-reply recovery](first-reply.md#recover-a-pending-reply).
4. Resolve sends before recovering a schedule or request. Use `schedule(action="list")` to identify the schedule. After three minutes, an owner can use `recover(action="schedule", schedule_id, resolution, confirmed_not_sent=true)` with `retry` or `cancel`. For uncertain actions or thread creation, wait at least two minutes past lease expiry and inspect Discord. Use `recover(action="request", id, reason, resolution="done")` to close, or `retry` only with confirmed absence. Recovery cannot undo a Discord action.
