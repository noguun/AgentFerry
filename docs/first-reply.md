# From /task to your first local AI reply

Use the included [Node.js MCP client](../scripts/first-reply.mjs) with a **Hook** bot, direct bearer key access and a local model. For an OAuth connection check, see the [native inbox client](oauth.md). The client polls the Worker, passes the task text to llama.cpp and sends the answer back to the same Discord response. You do not need an Events subscription, a ChatGPT account or a paid inference API for this example.

**What we tested.** Node.js 24, llama.cpp [b13361](https://github.com/ggml-org/llama.cpp/releases/tag/b13361) on Linux x64 and [SmolLM2 135M Instruct Q4_K_M](https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF). The real model answered “The capital of France is Paris.” through the client and a local Worker with D1. The test used a signed simulated Discord request aged 16 minutes before the claim. Discord HTTP was mocked. CI runs that path with a fixed model response.

## 1. Run a small model

Install the official `llama-server` executable from the release above for your platform. Put its directory on your PATH and keep the included libraries next to it. In a Bash terminal, download the model outside the repository and start it on loopback. The file is about 105 MB. This tiny English model is useful for testing the connection and can give incorrect answers.

```sh
mkdir -p "$HOME/bridge-models"
cd "$HOME/bridge-models"
curl -fL https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF/resolve/main/SmolLM2-135M-Instruct-Q4_K_M.gguf -o small.gguf
echo '2e8040ceae7815abe0dcb3540b9995eaa1fa0d2ca9e797d0a635ae4433c68c2d  small.gguf' | sha256sum -c - &&
llama-server -m small.gguf --alias bridge-local --host 127.0.0.1 --port 18485 -c 4096 -np 1 -t 3
```

Leave this terminal open. The sample model server has no authentication. Keep it local. Stop it with Ctrl+C when finished.

**Try it before deploying.** In another terminal, from the repository root, run the following. The test creates isolated local databases and uses the running model for a synthetic question. No real Discord or Cloudflare credentials are needed.

```sh
npm ci
node scripts/test-bridge-release-runtime.mjs --local-model
```

Look for `Local model answer` followed by a successful release flow. The remaining steps use **your Discord server**.

## 2. Connect one test channel

Follow [the deployment guide](deploy.md) through step 3 and the Interactions Endpoint verification in step 4. Use Atlas in Hook mode. Restrict the bot to a dedicated test channel with one owner and no competing clients. Check that the bot can view the channel, read history and send messages. Copy the channel ID with Discord Developer Mode enabled.

On the machine running llama-server, create `.env.agent` in the repository root. Git ignores it. Keep the file private, for example with `chmod 600 .env.agent`. Replace all three values before starting the client.

```dotenv
BRIDGE_MCP_URL=https://your-worker.your-subdomain.workers.dev/mcp
BRIDGE_API_KEY=REPLACE_ME
BRIDGE_CHANNEL_ID=REPLACE_ME
```

- Copy the exact **MCP** URL from the setup form. Check the hostname before using a key. A second bot may have a path such as `/atlas/mcp`.
- Use the value of `ATLAS_API_KEY` without the word `Bearer`. Keep bot and poll tokens out of this file. Never upload this client file with `wrangler secret bulk`.
- Use the numeric **channel** ID. The client filters work locally. The bearer key still has the full access granted to the bot.

## 3. Get one answer

Check the MCP handshake, required tools and local model alias without claiming work.

```sh
node --env-file=.env.agent scripts/first-reply.mjs --check
```

Expect `MCP and local model ready.` In the Discord test channel, choose Atlas's `/task` command and put `What is the capital of France?` into its **text** field. Run this command once to process the oldest eligible text task in the channel.

```sh
node --env-file=.env.agent scripts/first-reply.mjs
```

Expect `Reply confirmed.` and one answer on the original Discord response. Check that the ID is gone from `/bridge queue`. For automatic replies, run the following **instead of starting additional clients**.

```sh
node --env-file=.env.agent scripts/first-reply.mjs --watch
```

The client checks immediately, then waits 30 seconds after each cycle. It handles one eligible task per cycle. Keep both processes running. Ctrl+C stops each process. The Worker Cron maintains Discord state and retries missing response IDs. It cannot start the model on your computer.

## What the client does

1. Request `inbox(ready_only=true)`. Consider only slash tasks in the selected channel within the first 50 results. Skip files, handoffs, previous actions and questions over 1,000 characters.
2. Check the task, then call `read_request` with `claim=true`. Pass only the task text to the model. The system instruction asks for a brief plain-text answer in the same language. The model gets no tools, credentials or channel history.
3. Read again using the claim token. Discard a cancelled answer. On an addition, regenerate once. If changes continue, leave the task for a later claim.
4. Call `send_message` with a stable delivery ID for the revision and `complete=true`. The bridge rechecks changes before sending. Model output is posted automatically, so use a private test channel.

## If the reply is missing

- **401 or 404** — Check the Worker origin, bot path and Hook API key. For model errors, check that `http://127.0.0.1:18485/v1/models` lists `bridge-local`.
- **No eligible task** — Check `/bridge queue target:atlas`, the channel ID, bot selection and whether another client holds a claim. A failed model run may leave a claim active for up to five minutes.
- **Long wait** — The Worker fetches the original response ID after acknowledging a command and retries on polling ticks while the token is valid. If Discord never returns the ID before expiry, the bridge stops rather than posting to a guessed target. Inspect the task with `/bridge status`.
- **Reply unconfirmed** — The client stops. Check Discord and the [delivery records](../TOOL_GUIDE.md) with the displayed delivery ID before attempting recovery. A timeout alone does not establish that the send failed.

## Recover a pending reply

Before sending, the client saves the exact answer, endpoint, channel, request ID, revision, destination and delivery ID in **plaintext** under `~/.agentferry/`. It does not store the prompt, API key or claim token there. Answers can contain sensitive information. Use a private local home directory with hard-link support. On POSIX, the client creates the directory with mode 0700 and files with 0600. On Windows, restrict the folder ACL to your account. Never share this directory in an issue.

1. Stop all senders. In an owner-authorized MCP client, call `inspect_bridge(action="sends")`. Match the printed ID to `original_delivery_id` and verify the channel and request. The last 50 receipts are shown. Use the **returned internal `delivery_id`** for recovery. If unsure which record matches, stop.
2. Check the actual Discord message. If already confirmed, do not send again. For a `sending` or `failed` receipt, wait at least three minutes after the attempt. If the reply is present, call `recover(action="send", delivery_id=INTERNAL_ID, resolution="sent", message_id=DISCORD_MESSAGE_ID)` to verify it. If the result is still uncertain, leave the record in place.
3. **Only after the owner verifies that no reply was posted**, call `recover(action="send", delivery_id=INTERNAL_ID, resolution="retry", confirmed_not_sent=true)`. This grants permission to retry. It sends nothing.
4. Keep the model running for the connection check. Use the same home directory, MCP URL and channel. Wait for the old claim to expire if needed. Run `node --env-file=.env.agent scripts/first-reply.mjs` once. When this request becomes eligible, the client reuses the saved answer for the same revision, then checks for cancellation and changes. Verify the receipt and Discord before resuming watch mode.

A confirmed client send removes its draft. Crashes, manual reconciliation, changed revisions or cancellation can leave files behind. Delete leftover files only after checking the affected deliveries. If a draft is lost, do not regenerate a different reply under the same ID or use a new ID to bypass the ledger.
