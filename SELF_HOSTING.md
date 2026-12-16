# AgentFerry を自分のDiscordサーバーに配備する

AtlasというBotを1体、自分のCloudflareアカウントで動かす例です。Discordの `/task` や「task:」「依頼:」「依頼：」で始まる投稿がD1の受信箱に入り、接続したエージェントがMCPで依頼を読み、Discordへ返信します。必要なものはNode.js 24以上、CloudflareのWorkers・D1、Discordアプリを追加できるサーバーです。

返信にはMCPクライアントとモデルが必要です。初めての場合は[付属クライアントとローカルAIで返信する手順](SELF_HOSTING.md#4-ローカルaiから最初の返信を受け取る)を使えます。手順のコマンドはBashなどのシェルを想定しています。

**配備前にプランを確認してください。** [D1の上限](https://developers.cloudflare.com/d1/platform/limits/)はWorkerの1実行につきFreeで50回、Paidで1,000回です。1回のCronで全Botがこの枠を共有します。ローカル計測では待機中の2体で33回、4体で66回、4体に20件流入した巡回で758回でした。この4体構成にはPaidが必要です。2体でも負荷によってFreeを超えます。[計測方法・データ保持期間・障害診断](docs/operations.md)も確認してください。

**先頭Botの削除は接続先に影響します。** Atlasを外すとNovaの `/nova/mcp` が `/mcp` になり、DiscordのInteractions URL、共有DB（`ATLAS_DB` → `NOVA_DB`）、コマンド・部屋の管理担当も切り替わります。設定画面はDBのコピーや削除をしません。既存のURLや共有状態を維持する場合は取り消してください。切り替える場合は未解決の送信を確認し、DBをバックアップして、[移行手順](docs/operations.md#before-removing-the-first-bot)に沿って接続設定とコマンド登録を更新します。

画面の初期表示は英語です。上部の言語欄から日本語を選ぶか、`/setup/?lang=ja` を開きます。[設定画面の例](docs/setup-ja.png)。Discordの言語情報がない通知を日本語にするには、別途「通知の言語」で日本語を選びます（`vars.BRIDGE_LANGUAGE` に `ja`）。署名済みコマンドは利用者、次いでサーバーの言語を優先します。OAuth同意画面は言語リンクで切り替えられます。手元の診断には `npm run doctor -- --lang ja` が使えます。

英語の `task:`、`add:`、`cancel` は大文字・小文字を区別しません。元の依頼への返信で `add: テストも追加` または `cancel` を使えます。通常の質問やメンションだけでは依頼になりません。宛先を指定する場合は「@Atlas 依頼: 差分をレビューして」のように実際のBotをメンションします。1投稿が1件です。巡回で確認済みの投稿を編集しても依頼は増えません。補足は元の投稿への返信で「追加: テストも確認」、取り消しは「キャンセル」と伝えます。複数Botで共有するチャンネルでは返信先の指定が必要です。依頼専用のスレッドでは、その依頼を特定できる場合に限り返信先を省略できます。

### 新規DBとキー交換

初回はBotごとに空のD1を作ります。異なる移行履歴のDBは更新できません。古いDBはバックアップし、未送信の依頼と送信結果を確認してから切り替えてください。別の環境から切り替える場合は、以前の巡回を止め、未確認の送信を解決してください。新しいDBと返信用フォルダには以前の送信記録や下書きがありません。

同じDBで[キーを交換](docs/key-rotation.md)する際は自動送信を止め、Bot、所有者、対象範囲を維持します。Cloudflareの対象シークレットだけを新しい値に変更し、ローカルとクライアント側も更新します。秘密の値はコマンド引数やSQLに入れません。新キーで接続して世代が1つ進むことを確認します。旧キー、OAuthの認可コード・トークン、Events購読、クライアントのアップロードは無効になります。再認証・再購読・必要な再アップロードを行い、未処理の依頼と送信記録を確認してから再開してください。

## 1. アカウントなしで試す

リポジトリのルートで次を実行します。最初のコマンドは模擬Discordとメモリ上のDBで受信から返信までを再現し、同じ返信を再度呼び出しても投稿は1通だけになることを確認します。

```sh
node scripts/example.mjs
npm ci
npm run demo
```

初回は公開用スキーマをローカルD1に自動適用します。個別のSQL実行は不要です。Wranglerの起動後、別のターミナルで確認します。開発用証明書を使うこのローカル環境に限り `--insecure` を指定します。

```sh
curl --insecure https://127.0.0.1:8787/health
curl --insecure -H 'Authorization: Bearer local-key' https://127.0.0.1:8787/api/inbox
```

バージョン、公開ツール数13、空の受信箱が返ります。[設定画面](https://127.0.0.1:8787/setup/)もローカルで使えます。停止はCtrl+Cです。

## 2. DiscordとCloudflareを設定する

設定例はサーバー単位で投稿を巡回します。最初はテスト用サーバーを使い、Botの閲覧・送信権限をテスト用チャンネルだけに絞ります。管理者権限は不要です。

Discord Developer PortalでアプリとBotを作成し、Botの **Message Content Intent** を有効にします。アプリをサーバーに追加するときは `bot` と `applications.commands` スコープを選びます。使うチャンネルで閲覧、メッセージ履歴の閲覧、送信、リアクションの追加を許可します。ファイルや埋め込みを送る場合は対応する権限も付けます。

```sh
cp wrangler.example.jsonc wrangler.selfhost.jsonc
npx wrangler login
npx wrangler d1 create atlas-bridge --config wrangler.selfhost.jsonc
```

Wranglerにbindingの追記を提案された場合は断り、既存の設定を置き換えます。`npm run demo` の[設定画面](https://127.0.0.1:8787/setup/)で担当IDを `atlas`、接続方式を `hook` にします。Worker名・公開origin・DiscordのID・検証用公開鍵・D1のIDを入力し、ダウンロードした `wrangler.selfhost.jsonc` をリポジトリのルートに置きます。最初のBotがルートを担当し、2体目以降にはBot名のパスを設定します。秘密鍵とトークンは次の配備手順で設定します。自分のWorkerでも同じ画面を `/setup/` から開けます。

「設定を読み込む」で、以前この画面で保存した設定を再編集できます。画面で再現できない独自設定を含む場合は読み込みを中止します。「接続先・環境変数」から各BotのURLをコピーし、空のひな形を保存できます。[画面例](docs/setup.png)も参照してください。

手で設定する場合は、次の値を例に合わせて編集します。このファイルはコメントや末尾カンマを含まないJSONで記述します。

| 設定 | 入力するもの |
|---|---|
| `name`、`vars.SHARED_ORIGIN` | Worker名と、そのWorkerの実際のHTTPS origin（例 `https://atlas-bridge.<自分のサブドメイン>.workers.dev`）。末尾のスラッシュは省略 |
| `vars.AGENTS.atlas.DISCORD_APPLICATION_ID`、`DISCORD_PUBLIC_KEY` | Developer Portalの **General Information** にあるApplication IDとPublic Key |
| `DISCORD_USER_ID`、`DISCORD_GUILD_ID` | 依頼を出す所有者のユーザーIDと対象サーバーID。Discordの開発者モードでIDをコピー可能 |
| `d1_databases[0].database_name`、`database_id` | 作成したD1の名前と、Wranglerが表示したUUID |

Atlasを別の名前にするには、`AGENTS` のキー、`BRIDGE_CONTROL_AGENT`、`BRIDGE_ROOM_AGENT` を揃えます。D1のbindingと `BRIDGE_SHARED_DB`、3つのSecret名の接頭辞も新しいBot名の大文字に合わせます。例の `PATH: ""` はAtlasをWorkerのルートに配置します。

## 3. 認証情報を登録して配備する

画面で保存した `bridge-secrets.example` を `.dev.vars` に改名するか、`cp .dev.vars.selfhost.example .dev.vars` を実行し、以下の3項目だけを入力します。

| 名前 | 値 |
|---|---|
| `ATLAS_DISCORD_BOT_TOKEN` | Discord Developer PortalのBotトークン |
| `ATLAS_API_KEY` | MCP・受信箱のBearer認証用に生成した秘密鍵 |
| `ATLAS_POLL_TOKEN` | 外部から個別に巡回を起動するための別の秘密鍵 |

APIキーと巡回キーはパスワードマネージャーなどで個別に生成します。Bot名を変えた場合は `ATLAS` をBot名の大文字に置き換え、ハイフンはアンダースコアにします。Events接続のBotは `_API_KEY` の代わりに `_MCP_TOKEN` を使います。`.dev.vars` とローカルD1を置く `.wrangler/` はGitの対象外です。

`wrangler.selfhost.jsonc` もGitの対象外です。1行目の `doctor` はサンプル値の残り、秘密鍵の不足・使い回し、余分な変数を値を表示せずに確認します。認証情報が有効かどうかは確認しません。2行目はビルド確認です。3行目以降はCloudflareとDiscordに変更を加えるため、対象アカウント・Worker・D1・サーバーを確認してください。

```sh
npm run doctor
npm run build:selfhost
npx wrangler secret bulk .dev.vars --config wrangler.selfhost.jsonc
npm run deploy:selfhost
BRIDGE_AGENT=atlas node --env-file=.dev.vars scripts/register.mjs --config wrangler.selfhost.jsonc
```

Wranglerが初回のWorker作成を確認したら、表示されたWorker名を確認します。`deploy:selfhost` はこの設定で登録したD1へマイグレーションを適用・検証してからWorkerを配備します。新規の専用DBを使用してください。既存DBを更新する場合は先にバックアップを取り、移行履歴と実際のスキーマが一致しない場合は接続先を確認します。

Developer Portalの **Interactions Endpoint URL** に、配備したoriginの `/interactions` を設定します。上の登録コマンドがサーバーに `/task` と `/bridge` を作成し、毎分のCronが受信を巡回します。サーバーで `/task` を送り、MCPクライアントに同じoriginの `/mcp` と `ATLAS_API_KEY` によるBearer認証を設定すると、エージェントが受信箱から依頼を取得できます。

既存環境で `/bridge queue` を有効にするには、更新の配備後、上の最終行の `atlas` を `BRIDGE_CONTROL_AGENT` に指定したBotのIDに置き換えて再登録します。Botを追加する際は既存の `.dev.vars` を上書きせず、新しい変数を追記してください。

### OAuthで受信箱を確認する場合

Botごとに `MCP_AUTH` を必ず設定します。設定画面では新着の検出とMCP認証を別々に選べます。`bearer` はAPIキー、`oauth` はOAuthのみ、`both` は両方を受け付けます。古い設定ファイルは読み込む前に各Botにこの項目を追加してください。

1. 「Hook」と「OAuth のみ」を選び、「ローカルクライアントの例を入力」を押します。登録情報に秘密の値を入れないでください。所有者確認用の `ATLAS_API_KEY` は32〜256文字のランダムな値を使います。
2. 上の手順で設定を反映し、設定画面の「OAuth issuer」をコピーします。ブラウザを開くPCで `node scripts/oauth-inbox.mjs https://bridge.example/atlas` のURL部分を自分のissuerに置き換えて実行します。
3. 表示されたURLを3分以内に開き、接続先・クライアント・戻り先を確認します。自分のBridgeの同意画面にだけ所有者用のキーを入力します。ターミナルに受信箱の先頭ページの件数が表示され、接続権限が解除されます。依頼の取得確認までを行い、担当確保や返信はしません。

OAuthのみの場合はMCPの `inbox` を使います。所有者キーでの直接接続と `/api/inbox` は無効です。Events購読は不要です。クライアントを停止するには `OAUTH_CLIENTS` の対象に `"enabled": false` を指定して `npm run deploy:selfhost` で反映します。再登録時は再認可が必要です。[登録例・承認するメタデータURLの条件・復旧方法](docs/oauth.md)も確認してください。

## 4. ローカルAIから最初の返信を受け取る

AtlasをHook方式とAPIキー認証で配備し、DiscordでInteractions Endpoint URLの検証を済ませてから進めます。付属の [Node.jsクライアント](scripts/first-reply.mjs) が指定チャンネルの `/task` を取得し、手元のllama.cppに質問文だけを渡して元の応答を更新します。Events購読は不要です。ほかの利用者やクライアントがいないテスト用チャンネルで試してください。

### モデルを起動する

検証にはLinux x64、Node.js 24、[llama.cpp b13361](https://github.com/ggml-org/llama.cpp/releases/tag/b13361)、[SmolLM2 135M Instruct](https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF) を使いました。次はLinux x64のBashで実行する例です。実行ファイルと約105 MBのモデルはリポジトリの外に保存します。

```sh
mkdir -p "$HOME/bridge-models"
cd "$HOME/bridge-models"
curl -fL https://github.com/ggml-org/llama.cpp/releases/download/b13361/llama-b13361-bin-ubuntu-x64.tar.gz -o llama.tar.gz
echo '873e899923e62c25cf0619b2ce06af144f1442c0ebc6d80501e91a9e1f6066bb  llama.tar.gz' | sha256sum -c - && tar -xzf llama.tar.gz
curl -fL https://huggingface.co/bartowski/SmolLM2-135M-Instruct-GGUF/resolve/main/SmolLM2-135M-Instruct-Q4_K_M.gguf -o small.gguf
echo '2e8040ceae7815abe0dcb3540b9995eaa1fa0d2ca9e797d0a635ae4433c68c2d  small.gguf' | sha256sum -c - &&
./llama-b13361/llama-server -m small.gguf --alias bridge-local --host 127.0.0.1 --port 18485 -c 4096 -np 1 -t 3
```

この端末は開いたままにします。モデルサーバーは認証なしのため、外部に公開しないでください。モデルの回答は自動投稿されます。小型の英語モデルなので、まずは英語の短い質問で動作を確かめてください。

**配備前でも試せます。** 別の端末でリポジトリのルートから `npm ci` の後に次を実行します。模擬Discord、ローカルWorker・D1、起動したモデルを使い、未着手で16分経過した依頼への返信まで確認します。実際のDiscordへの投稿はありません。

```sh
node scripts/test-bridge-release-runtime.mjs --local-model
```

検証時は `Local model answer` に “The capital of France is Paris.” と表示され、元の応答を1回だけ更新しました。CIではモデルの回答も固定しています。

### 実際のDiscordで1件だけ試す

モデルと同じPCのリポジトリ直下に、次の3行を入れた `.env.agent` を作ります。URLは設定画面のMCP接続先、キーは `ATLAS_API_KEY` の値だけ、チャンネルIDはDiscordの開発者モードでコピーした数字に置き換えます。キーを設定する前にURLが自分のWorkerであることを確認します。

```dotenv
BRIDGE_MCP_URL=https://your-worker.your-subdomain.workers.dev/mcp
BRIDGE_API_KEY=REPLACE_ME
BRIDGE_CHANNEL_ID=REPLACE_ME
```

このファイルはGitの対象外です。Botトークンと巡回用キーは入れず、Cloudflareにもアップロードしません。チャンネルの絞り込みはクライアント側で行うため、Bot自体の権限も制限します。

```sh
chmod 600 .env.agent
node --env-file=.env.agent scripts/first-reply.mjs --check
```

`MCP and local model ready.` が表示されたら、テスト用チャンネルでAtlasの `/task` を選び、text欄に `What is the capital of France?` と入力して送ります。次を1回実行します。

```sh
node --env-file=.env.agent scripts/first-reply.mjs
```

端末に `Reply confirmed.` が出て、Discordの元の応答に回答が表示され、`/bridge queue target:atlas` から依頼が消えれば成功です。

### 自動で返信する

```sh
node --env-file=.env.agent scripts/first-reply.mjs --watch
```

起動直後と、処理が終わってから30秒後に受信箱を確認し、毎回最大1件を処理します。WorkerのCronは手元のAIを起動しません。自動返信中は両方の端末を開いておき、停止するときはそれぞれCtrl+Cを押します。

- 取得可能な先頭50件から指定チャンネルの短い `/task` を探します。通常の投稿、添付ファイル、委任、操作履歴がある依頼、1,000文字を超える質問は対象外です。
- 返信直前に読み直し、追記があれば1回だけ再生成します。取消、再度の変更、送信結果不明の場合は送信を続けません。結果が不明なときは再実行前にDiscordと[送信台帳](TOOL_GUIDE.md)を確認してください。
- 返信が来ない場合は、チャンネルID、`/bridge queue`、`/bridge status`、ローカルモデルの起動状態を確認します。モデル停止などで処理が中断した場合、担当の確保が最長5分間残ることがあります。
- `/task` の受付後に元の応答IDを保存し、失敗時はトークンが有効な間に巡回で再取得します。15分以内にIDが一度も取れなければ、誤送信防止のため送信を止めます。

### 返信結果が不明なとき

クライアントは送信前に `~/.agentferry/` へ回答と宛先、依頼ID、revision、delivery IDを平文で保存します。APIキーやclaim tokenは保存しません。所有者だけが読める場所を使い、Windowsではアクセス権を確認してください。送信確認後に削除しますが、中断時には残ることがあります。

1. 自動返信を止め、Discordと、所有者のMCPクライアントで `inspect_bridge(action="sends")` を確認します。端末に出たIDを `original_delivery_id` と照合し、復旧操作には該当行の **`delivery_id`** を使います。
2. 試行から3分以上経過しても `failed` または `sending` の場合、投稿済みなら `recover(action="send", delivery_id=返却ID, resolution="sent", message_id=実際の投稿ID)` で照合します。送信の有無が不明なら再送しません。
3. 所有者が未送信を確認できた場合だけ、`recover(action="send", delivery_id=返却ID, resolution="retry", confirmed_not_sent=true)` を実行します。これだけでは再送されません。モデルを起動し、同じホーム・URL・チャンネルで1件実行します。依頼とrevisionが一致すれば保存した本文を使います。復旧完了を確認してから残ったファイルを整理します。

## 5. 自分のMCPクライアントを使う場合

1. 所有者が `/task` で短い質問を送ります。クライアントで `inbox` を呼び、返ってきたIDで `read_request(id, claim=true)` を実行します。
2. `claimed=true` で取消がないことを確かめます。追記があれば現在の `claim_token` で読み直します。
3. `send_message` に依頼ID、claim_token、一意のdelivery_id、本文、`complete=true` を渡します。元のチャンネルに返信が1通届き、受信箱から消えれば成功です。送信結果が分からない場合はIDを変更せず、[送信台帳と復旧手順](TOOL_GUIDE.md)を確認してください。

Hook接続で公開される `/api/inbox-status` は作業の有無だけを返します。受信箱を読み取って処理するには、クライアント側の定期実行や起動設定が必要です。Botを追加するときは専用のDiscordアプリ、D1、3種類の秘密鍵を用意し、各Botの担当IDを `BRIDGE_AGENT` に指定してコマンドを登録します。2体目以降のURLには担当のパスを含めます。
