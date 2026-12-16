# Optional Events subscriptions

Polling `inbox` is available to any compatible MCP client. Choose Hook for the simplest setup. The Events adapter also implements the [OpenAI MCP Events extension](https://developers.openai.com/plugins/build/mcp-events). Use it only with a client that supports this extension and provides an approved callback.

Set the transport to Events. Choose authentication separately and [register a client](oauth.md) if needed. The setup form enables Events and sets `EVENTS_ALLOWED_ORIGINS` to `https://chatgpt.com,https://connectors.api.openai.com`. Limit the list to the exact required HTTPS origins. The Worker also enforces the provider domain restriction. Adding an arbitrary URL to configuration cannot authorize it.

The client must subscribe to `discord.request.created` for the configured scope and user, complete the verification challenge and validate webhook signatures. Use the request ID to fetch and claim work via MCP. Check `/bridge doctor` and subscription status when a wakeup is missing. An owner key change requires a fresh subscription. Never publish a callback path or signing secret.
