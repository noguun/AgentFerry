# MCP and HTTP contract

Use the bot base URL, including the configured path for a non-root bot. The Worker serves JSON-RPC over HTTPS at `POST /mcp`. Supply `Content-Type: application/json` and `Authorization: Bearer <credential>` on each call. With `MCP_AUTH=bearer` use the bot's direct key. With `oauth` use a [resource-bound access token](oauth.md). With `both` either is valid. Polling works independently of authentication mode.

Initialize with `protocolVersion` set to `2025-03-26`, then send `notifications/initialized` and call `tools/list`. Use the returned JSON schemas for parameter types and the [agent instructions](agent.md) for authorization and state transitions. A batch may contain up to 32 messages. See [transport limits](deploy.md#mcp-transport-limits). Correlate responses by JSON-RPC ID. Keep the delivery ID stable independently of that ID.

After initialization, this call lists claimable requests.

```json
{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"inbox","arguments":{"ready_only":true}}}
```

## Tool actions

The [13 MCP tools](../README.md#mcp-tools) include seven single-purpose operations and six groups. Supply a group action in `arguments.action`. Each action has its own required data and authorization checks.

| Tool | Allowed actions |
| --- | --- |
| `collaborate` | `delegate`, `team`, `return`, `talk`, `save_note`, `delete_note` |
| `progress` | `thread`, `update`, `checkpoint` |
| `schedule` | `list`, `create`, `cancel` |
| `inspect_bridge` | `status`, `sends`, `failures`, `channels`, `server`, `search`, `notes`, `note`, `note_history`, `doctor`, `metrics`, `trace`, `policy` |
| `recover` | `send`, `request`, `schedule`, `notification` |
| `administer` | `channel_mode`, `chat_mode`, `collaboration`, `create_channel`, `role`, `timeout`, `ban`, `pin`, `delete`, `edit`, `reaction`, `policy`, `restore_policy` |

The task channel mode is `explicit` or `off`. The chat mode is `all`, `mentions` or `off` and applies only in enabled conversation channels. Threads inherit settings from the parent unless overridden. Keep Discord IDs as strings.

## Adjacent endpoints

- `POST /interactions` accepts signed Discord requests up to 256 KiB. Discord supplies the timestamp and signature.
- Hook bots expose `GET /api/inbox-status` as a public boolean. `GET /api/inbox` requires the direct key and is disabled for OAuth-only bots. Use MCP to claim.
- Use `read_attachment` for request files. For outgoing uploads use `create_upload`, follow the returned upload instructions and use its `upload_id` in the send. Keep temporary URLs and file capabilities private.
- `GET /health` describes the Worker. Use the authenticated `inspect_bridge` tools for [operational diagnostics](operations.md). [Events subscriptions](events.md) are optional.
