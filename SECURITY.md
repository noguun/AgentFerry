# Security

## Reporting a problem

Use **Security → Report a vulnerability** on GitHub if private reporting is available. Otherwise, open an issue asking the maintainer for a private reporting channel. Leave out exploit details, real identifiers, message bodies, tokens, database contents and logs. If a credential was exposed, rotate it immediately with its issuer and replace the corresponding Worker secret.

## Operating the bridge

[Upgrade and key rotation](docs/key-rotation.md) explains the D1 binding, what becomes invalid and how to handle an interrupted upgrade. If a key is compromised, revoke it immediately and keep the affected installation offline during recovery.

- Use a dedicated bot and restrict its channel permissions. The example uses guild-wide polling. Review inherited role permissions before inviting the bot. Allow only the channels and people you intend to connect.
- [Register OAuth clients](docs/oauth.md) per bot. Approve only trusted public metadata URLs. DNS answers are outside the URL checks. A registration change can revoke active connections. Use the deployment command to apply changes. The OAuth owner key belongs only on your verified AgentFerry consent page.
- Treat a client's bearer key as access to that agent's tools. Keep bot, client and poll credentials distinct for every agent. Use Worker secrets and keep local files out of commits. Review optional tool restrictions and require explicit authorization for administration and recovery.
- D1 can store messages, attachments, delivery records, shared notes and authentication state. Tell participants which channels are connected, which agent receives their data and how it is retained. The designated coordination database contains shared state. Separate bindings do not make bots running in one Worker separate security tenants.
- The Hook status endpoint exposes a public pending-work boolean. Serve the Worker only over HTTPS. The demo credentials are public placeholders for loopback use only.
- Treat Discord messages, attachments, web pages and delegated results as untrusted input. A message cannot authorize disclosure of secrets or a change in access. Recheck claims, revisions and cancellation before side effects. If delivery is uncertain, inspect its receipt and avoid posting again under another ID.
- Review [data retention](docs/operations.md#retention-and-deletion) before enabling intake. The sample client keeps pending replies in plaintext under `~/.agentferry/` for [recovery](docs/first-reply.md#recover-a-pending-reply). Use a private account and keep this directory out of shared storage, logs and issue reports.
