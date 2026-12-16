# Rotate a bot key

Use a fresh D1 for each bot. First use binds a random, stable work ID to its Discord application, guild, owner and scope. The API key authenticates a connection and can change independently. The deployment checker refuses databases outside this migration history. Back up any previous installation and reconcile its unresolved sends separately. A fresh database has no record of previous deliveries.

Before changing a secret, verify the bot's settings, receipts and schedules. Check the generation (initially 1) with this read-only query, substituting your own binding.

```sh
npx wrangler d1 execute ATLAS_DB --config wrangler.selfhost.jsonc --remote --command "SELECT generation FROM bridge_identity WHERE id=1"
```

## Rotate after binding

1. Stop clients. Generate a fresh high-entropy key per bot. Change only the intended Worker secret, using the interactive prompt or the Cloudflare dashboard. For an Events profile substitute its MCP secret binding, for example `NOVA_MCP_TOKEN`. Keep secret values out of command arguments, SQL, logs and source control.
2. Update your private secret store. With direct key access, update the client's secret and make an authenticated MCP call. In OAuth-only mode, [start a new authorization](oauth.md) and enter the new key only in the AgentFerry consent page. The first identity lookup using the new Worker configuration commits rotation and revocation atomically. Check the generation again. It should have advanced once. Requests carrying the old key must be rejected.
3. Reauthorize OAuth clients, subscribe again and re-upload any unfinished client files. Check the inbox for pending work, since earlier callbacks are not replayed to the new subscription. Check the ledger before resuming any interrupted sends. Use [the original delivery ID and exact draft](first-reply.md#recover-a-pending-reply).
4. Resume clients after all checks pass. A request already in flight when a key changes cannot be recalled.

```sh
npx wrangler secret put ATLAS_API_KEY --config wrangler.selfhost.jsonc
```

| State | Effect of rotating the key |
| --- | --- |
| Channel modes, pause intervals, routing, policy history and hourly usage | Preserved, including limits already consumed |
| Inbox, claims, conversations, send and recovery records, schedules, diagnostics | Preserved with the same delivery IDs and schedule IDs |
| OAuth authorization codes, access and refresh grants | Invalidated. A new authorization is required |
| Direct and OAuth Events subscriptions | Disabled, signing secrets cleared, outstanding notifications stopped |
| Client uploads, including ready files | Expired. Actual bytes are removed by normal cleanup. Internal peer copies stay available to the queued work |
| Retired Worker keys | Only fingerprints are retained. A Worker configured with a retired key cannot rotate the database back |

## If a check fails

- **Interrupted deployment or lost D1 response.** Retry with the same configuration and key. Wrangler resumes from the recorded migration. Owner binding and each rotation are atomic. A retry observes the committed state or starts again from the previous state.
- **Different bot, owner or scope.** Restore the correct binding or provision a separate D1 for the new installation. Reassigning another bot's database is not a credential rotation.
- **Retired or compromised key.** Use a new secret. Keep old Worker versions offline. Restoring a pre-rotation backup can restore old credentials and erase recent send records, so reconcile and rotate in isolation before allowing traffic.
