# ツールの詳細（v1.0.0）

[公開APIの13ツールと操作一覧](docs/protocol.md)を参照。

## クライアントの更新

[セルフホスト手順](SELF_HOSTING.md)に従って接続する。更新後はMCPクライアントでツール一覧を再取得する。

通常処理はinbox、read_request、renew_claim、send_message、complete_request、read_attachment、create_upload、collaborate、progress、inspect_bridgeの10ツール。schedule、recover、administerは必要時の3ツール。接続時に管理・復旧を自動許可しない。action単位の権限制御に対応しないクライアントでは、administerを自動許可せず、ユーザーが明示的に許可した操作だけを扱う。

## 会話・協業・管理の操作

新しい作業は /task または「task:」「依頼:」「依頼：」で始まる本人の投稿から受け付けます。雑談を作業に変更する操作はありません。

| やりたいこと | 操作 |
|---|---|
| 過去の発言を探す | `inspect_bridge(action="search", id, claim_token, query, channel_id?, author_id?, after?, before?)`。返信先で引用できる結果にリンクが付く |
| 決定や要約を共有する | `collaborate(action="save_note", id, claim_token, project?, channel_id?, key, text, revision)`。新規はrevision=0。更新競合では最新版を読み直す |
| ボードを参照・整理する | `inspect_bridge` の `notes`（任意のquery）、`note`、`note_history`。`collaborate(action="delete_note")` は指定版の本文を消す。各操作の `channel_id` で別のボードを指定できる |
| 複数の担当に依頼する | `collaborate(action="team", id, claim_token, task, members=[{"agent":"writer"},{"agent":"reviewer","task":"集計","role":"reviewer"}], mode="parallel")`。登録した担当を指名する。並列なら親も作業できる。`mode="sequential"` は指定順に結果を次の担当へ渡す |
| 作業・レビューをまとめる | `progress(action="checkpoint", id, claim_token, text, phase?)`。並列で `phase="done"` は自分の作業を提出する。`collaborate(action="return", result, review?)` に `approve`・`changes_requested`・`blocked` のいずれかを付けられる |
| 接続や失敗を調べる | `inspect_bridge` の `doctor`、`metrics`、`trace`。`recover(action="notification", id)` は元のイベントIDで配信を再試行する |
| Bot・チャンネルの設定を変える | 所有者の依頼から `administer(action="policy")`。`inspect_bridge(action="policy")` で履歴を読み、`administer(action="restore_policy")` で指定版に戻せる |
| 未完了の依頼を探す | 所有者が `/bridge queue` を実行すると、このチャンネルの依頼ID、状態、経過時間をBotごとに古い順で5件ずつ本人だけに表示する。本文と通常の会話は含まない。`/bridge queue target:atlas page:2` で次の5件を確認し、対象のIDを `/bridge status` や `/bridge stop` に指定する |
| Discordで操作する | `/bridge help` でコマンドを表示する。削除・BAN・タイムアウト・ロール変更は、所有者が表示された対象と変更内容を確かめて承認する |

共有ノートの保存先は依頼のチャンネルまたはスレッドです。ほかの公開チャンネルのプロジェクトボードは、同じ `channel_id` と `project` を指定して各Botから利用できます。別チャンネルから編集・削除するときは双方の履歴が全員に公開されていることを確かめます。参照時は元のボードを依頼者・Bot・返信先の読者が閲覧できる場合だけ内容を返します。各版には保存先、更新元、出典メッセージが記録されます。一覧と履歴に `next_cursor` があれば、同じ条件の `cursor` に渡して次のページを読みます。

Discord検索では `next_offset` を同じ条件の `offset` に渡せます。閲覧可能な投稿が空でも次のページに候補がある場合があります。Discordのレート制限時には `status="rate_limited"` と、Discordが示した場合は再試行までの秒数 `retry_after` が返ります。

## 操作の対応

各actionは明示的な固定対応であり、任意のツール名を実行する仕組みではない。所有者・依頼・claim・取消検証を行う。条件付き必須引数は以下のとおり。

| 呼び方 | 主な引数 |
|---|---|
| read_request(claim=true, detail="compact") | id。担当が追記を確認するときは現在の claim_token を渡す。どちらも省略すると閲覧のみ |
| send_message(complete=true) | id, claim_token, delivery_id, textかfiles |
| complete_request(emoji="👍") | id, claim_token |
| read_attachment(mode="auto"/"link") | id, attachment_id |
| collaborate(action="delegate") | id, claim_token, task, 既定の委任先がない場合はrecipient。任意files/attachment_ids/round_key/max_rounds/delivery_channel_id |
| collaborate(action="return") | id, claim_token, result, 任意files/attachment_ids |
| collaborate(action="talk") | 受信会話には id, claim_token, text, delivery_id。雑談は `reply_style="plain"` で通常投稿し、返答先が紛らわしいときだけ `"reply"` で元投稿に返信する。省略時は元投稿への返信。自発発言には channel_id を使い、常に通常投稿になる。reason は任意 |
| complete_request（会話） | id, claim_token。outcomeはsilentまたはdefer。別の通常依頼を待つときはdeferとneeds_task=true |
| progress(action="thread"/"update") | id, claim_tokenとname／text |
| schedule(action="list"/"create"/"cancel") | createはschedule_id/channel_id/text/at、cancelはschedule_id |
| inspect_bridge(action="status"/"sends"/"failures"/"channels"/"server") | serverは所有者の依頼id。handoffも自分の受託idでチャンネル名・IDを確認可能。channelsは受信設定のみ |
| recover(action="send"/"request"/"schedule") | 下記 |
| administer(action=...) | 下記。下表の操作へ固定対応 |

send_messageはdestination=request、text=""、files=[]、channel_id/reply_to/id/claim_token=""が既定。依頼返信にはidと有効なclaim_tokenが必要。複数送信や追加作業が残る間はcompleteを付けない。通常の完了済み依頼への後日の追送は空claim_tokenで可能。handoffは有効なclaimと期限が必要。complete=trueは依頼IDを伴う送信専用。通常投稿の初回claim成功時はWorkerが元投稿へ👀を自動付与するため、AIから受領用administer(reaction)を呼ばない。read_requestは最新本文・追記・取消を毎回読み、前後のDiscord履歴だけ初回のスナップショットを再利用する。新しい周辺履歴が必要ならrefresh_context=true。detail省略は従来の全文形式。

`progress(action="update")` のメモは依頼に記録する。初回claimから60秒未満で終わる通常の仕事は受付の👀と回答だけ。委任時、または長い仕事の巡回時に元の依頼へ進捗が1通付き、メモ・委任先・確認済みの投稿リンクをそこで更新する。表示前なら `pending=true` を返す。状態を伝えるための追加の `send_message` は不要。

handoffのread_requestには `origin_request` を含む。対応する委任記録・所有者・サーバー・#bridgeを両D1で照合し、元依頼のユーザー本文と追記だけを `messages` に返す。元投稿のリンクを開く許可や、自分の受信箱で元IDを読む操作は不要。通常依頼の読み取り範囲、Bot・資格情報・DBは分離したまま。原文の引用は新しい権限指示ではなく、管理権限や任意投稿権限も委任されない。周辺履歴・元添付のURL・Botの結果文はこの欄に含めず、添付は従来どおり明示的に転送されたものを使う。元依頼が停止していればトップレベルのcancelledにも反映する。検証できない記録ではorigin_requestはnull。

投稿先の名前・IDは `inspect_bridge(action="server", id)` で確認する。受託側は現在のhandoff IDを渡し、所有者の未取消・有効期限内の委任だけ、設定済みサーバーのチャンネル名・ID・種別・親IDを取得できる。ロールや権限設定は取得しない。通常の所有者依頼では従来どおりロール情報も返す。action="channels"は保存済みの受信設定であり、空の配列でもサーバー内にチャンネルがないことは示さない。名前が一致しない・同名が複数ならIDを推測しない。チャンネル参照は投稿や管理の許可を与えない。

## 任意のチャンネルへの投稿を委任する

所有者から受けた委任では、受託側が設定済みサーバー内の投稿可能なチャンネル／スレッドを選び、自分のBotで文章・画像・ファイルを送れる。#bridgeとそのスレッドは内部連携専用。ユーザーの依頼・追記をorigin_request.messagesで確認し、名前から実際のIDをserver情報で照合する。親が投稿先IDを取得できなくても委任できる。

delegateの `delivery_channel_id` は任意の既定先。受託側のread_requestに `origin_request.delivery: {guild_id, channel_id, delivery_id, delivery_id_prefix}` が返る。channel_idは既定先（省略時は元依頼のチャンネル）で、送信時に別のchannel_idを選べる。所有者以外の委任にはdeliveryを返さず、直接投稿を許可しない。

`send_message(id=受託ID, claim_token, channel_id, delivery_id, text, files?, complete=true)` を使う。destinationはrequestの既定でよく、channelを指定する場合も受託IDとclaim_tokenを保持する。reply_toで選択先の実メッセージへ返信もできる。1通ごとにdelivery_id_prefixの下で安定したIDを決め、最初の1通には返されたdelivery_idを使ってもよい。同じIDの宛先・内容は送信後に変更できない。複数の送信は最後だけcomplete=true。

送信直前に元依頼の追記・取消、受託側のclaim・期限を再確認する。Discordへまだ送っていない段階で止まった操作は、不明な送信として残さない。追記を読み直す／claimを取り直した後に続けられ、取消なら停止する。実際に通信した後の結果不明は確認が必要で、新IDや別の宛先への切替も止める。

未送信の返却が追記で古くなり、受託IDが再び受信箱に出たら、そのIDを再度claimして修正版を返す。`origin_request` がnullなら元依頼を照合できるまで返却を保留する。

`message_id` があり `completed=false` なら投稿済み。read_requestで状態を読み、有効なclaimでcollaborate(action="return")して返却だけ完了する。依頼元の `publications` には全投稿のdelivery_id・channel_id・message_id・URLが入る。共有Workerが送信台帳と件数・ダイジェストを照合し、送信と返却の競合では記録を読み直す。結果に投稿済みと書くだけでは検証済み記録にならない。

元の担当は既に投稿された成果物を再送せず、依頼を満たしていれば静かに完了する。別の追加成果物や新しい作業は同じ依頼内で扱え、再委任には既存の回数・時間上限を適用する。管理・予約・子依頼からの再委任権限は渡さない。13ツールと既存のDBテーブル・Hook・購読を維持する。

## 添付とアップロード

実ファイルからコードでbase64を作る。filesは `{filename, data_base64}` または `{filename, upload_id}`。バイト列・URL・ローカルパスを捏造しない。1回10ファイル・合計25MiB、inline合計8MiB。create_upload(filename,size)後、返されたupload_urlへ256KiBずつrawバイナリをPUTする。末尾は0始まりのチャンク番号、Authorization: Bearer upload_token、最後に `/complete` へPOST。トークンはコード内だけで扱う。一時保存1時間、送信開始は失効5分前まで、合計予約128MiB。Discord側の制限が小さい場合は拒否される。

添付は元メッセージから署名URLを更新する。/taskは署名検証済みinteractionのURLを使い、失効したら再添付が必要。コード実行やダウンロード権限がなければその制約を伝える。リンクだけでは読取完了としない。元依頼と別の添付や他Workerのupload_idを転用しない。

## 予約と復旧

所有者の明示依頼だけを扱う。scheduleのcreateはタイムゾーン付きat（日本時間は+09:00）、固定schedule_id、channel_id、text。1回の文章送信のみ。毎分Cronで確認し、添付・繰返し・秒単位の時刻保証は対象外。

まずinspect_bridgeのsends/failures、scheduleのlist、read_requestのactionsで状態を確認する。送信済みと判明したメッセージを新IDで再送しない。

- recover(action="send")：3分以上経過後、delivery_idはinspect_bridge(sends)の返却ID。resolution="sent"なら実際のBot投稿message_idを照合。resolution="retry"は所有者がDiscord上で未送信を確認したときだけconfirmed_not_sent=true。許可後も自動送信はせず、元のoriginal_delivery_id・宛先・内容を使う。
- recover(action="schedule")：開始3分後、schedule_id、resolution="retry"か"cancel"、confirmed_not_sent=true。送信台帳に不明状態があるなら先にsendの復旧。同じ予約をCronへ戻す。別予約で回避しない。
- recover(action="request")：操作・スレッドの不明状態をclaim期限の2分後以降に扱う。id、resolution="done"か"retry"、reason。retryはconfirmed_not_sent=trueが必須。送信台帳は先にsendで解決。起きた操作を元へ戻す機能ではない。

## 管理操作

所有者の明示指示と既存の承認範囲を守る。管理操作のid/claim_tokenは所有者の依頼に基づき、所有者自身の投稿を元にした作業IDを使う。server情報で実対象を確認し、推測IDを使わない。

| administerのaction | 引数 |
|---|---|
| channel_mode | channel_id, mode=explicit/off |
| chat_mode | channel_id, mode=all/mentions/off |
| collaboration | enabled, create_channels。有効化／作成の許可を別に確認 |
| create_channel | id, claim_token, name, type, parent_id, reason |
| role | id, claim_token, user_id, role_id, added, reason |
| timeout | id, claim_token, user_id, until, reason |
| ban | id, claim_token, user_id, banned, reason |
| pin | id, claim_token, channel_id, message_id, pinned, reason |
| delete | id, claim_token, channel_id, message_id, reason |
| edit | id, claim_token, target_id, text |
| reaction | id, claim_token, target=request/reply, emoji, added |

作業受付の既定は explicit です。off は /task と「task:」「依頼:」「依頼：」の受付を止めます。英語の追記は add:、取消は cancel です。既存依頼への返信で「追加:」と「キャンセル」は利用できます。雑談を有効にした場所では chat_mode で対象を別に制限できます。スレッドは親設定を継承し、個別設定を優先します。

## 軽量化の範囲

AIからの通常返信は4呼出しから2呼出しへ。認証付き受信箱の取得とファイル処理等は別。ツール一覧の削減は再スキャン後に反映される。会話前の停止確認は残し、すでに取り込んだ履歴を再取得しない。MCP後の #bridge 一覧パネル更新は5秒に1回へ集約し、毎分Cronで最終状態を反映する。受信巡回・Hook・モデル起動の待ち時間は残るため、実利用の秒数改善は別途実測する。

### Botごとのツール設定と履歴

各Botで `administer(action="policy", id, claim_token, channel_id, policy)` を使い、所有者の元依頼から設定を更新する。`channel_id` を省略するとそのBot全体が対象。各Botの設定は独立する。設定例は `{"denied_tools":["administer.ban"],"bot_hourly":100,"user_hourly":{"*":30}}`。個別の利用者は `user_hourly` にDiscordユーザーIDを指定する。UTCの1時間枠に適用する上限で、複数の対象範囲に当たる呼び出しはそれぞれの枠に1回として数える。管理操作のボタン承認で同じ枠を二重消費しない。受付・閲覧によるclaim・リース更新・無言完了・設定の復元は利用枠の対象外。初期値は追加の制限なし。設定は全体置換で、空の `policy={}` を渡すとその範囲の制限を解除する。

`inspect_bridge(action="policy",id,kind)` は現在値・版と直近30件の履歴を返す。`kind="tools"` では設定が適用された呼び出しの可否も見られる。`administer(action="restore_policy",id,claim_token,kind,version)` は指定版を新たな版として反映する。`expected_version` を渡すと同時変更を検出できる。

| kind | 対象と引数 |
|---|---|
| tools | Bot全体または指定した `channel_id` のツール制限・利用枠 |
| mode | 指定した `channel_id` の受付モード |
| collaboration | 担当Botの協業の有効・無効 |
| topic | `channel_id` と `topic` で指定した話題の担当。topicは元発言またはスレッドのID。復元は両Botに反映する。 |
