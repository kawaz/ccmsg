# Decision Records (DR) INDEX

このプロジェクトの設計判断記録一覧（`DR-NNNN-<slug>.md` 形式）。

区分は **現行系（v1 daemon / webui）が今も従っているか** で分ける。「v2 での扱い」列は [DR-0032](./DR-0032-repo-split-protocol-first.md) §3 に基づく振り分け:

| 値 | 意味 |
| --- | --- |
| 据え置き | v2 でもこの判断を踏襲 |
| 契約に吸収 | protocol リポジトリの契約（[protocol-v2](../design/protocol-v2.md) / [op 表](../design/protocol-v2-op-table.md)）へ統合 |
| webui へ移管 | webui リポジトリの設計文書へ移管 |
| 置き換わる予定 | v2 では別設計に置換（現行系は動き続けるため Superseded にはしない） |
| 対象外 | v2 には存在しない |

## Active

現行系が従っている設計判断。詳細は各 DR を参照。

| ID | Status | v2 での扱い | Title |
| --- | --- | --- | --- |
| [DR-0001](./DR-0001-central-daemon-architecture.md) | Accepted | 一部 置き換わる予定 | 中央デーモン構成の骨格（v2 で single host は mesh、room は protocol-v2 §2.1 に置換予定） |
| [DR-0002](./DR-0002-daemon-supervision.md) | Accepted | 置き換わる予定 | daemon の監視・起動・ライフサイクルと互換方針（v2 は常駐登録へ移行予定） |
| [DR-0003](./DR-0003-wire-protocol.md) | Accepted | 契約に吸収 | wire プロトコルと room 意味論（v2 では room 語彙を廃止） |
| [DR-0008](./DR-0008-workspace-file-access.md) | Accepted | 契約に吸収 | ワークスペースのファイルアクセス（`fs_list` / `fs_read`） |
| [DR-0009](./DR-0009-session-transcript-access.md) | Accepted | 契約に吸収 | セッション transcript アクセス（`transcript_read`） |
| [DR-0010](./DR-0010-timeline-markdown-rendering.md) | Accepted | webui へ移管 | Timeline の Markdown 描画（SVG / Mermaid / TeX 数式・編集プレビュー含む） |
| [DR-0015](./DR-0015-composer-attachments.md) | Proposed (実装済み) | webui へ移管 (裁定待ち) | Composer 添付ファイル機能（画像・任意ファイル・クリップボード貼り付け） |
| [DR-0018](./DR-0018-session-launcher.md) | Accepted (✅ 実装済み) | webui へ移管 | Session Launcher（起動コマンド経由の新規作成・continue・resume・fork。エージェントの tool は [DR-0078](./DR-0078-session-tool.md) の `session`） |
| [DR-0020](./DR-0020-session-status-tab.md) | Accepted | webui へ移管 | Status タブと transcript からの状態抽出（identity / 計器 / ENV / 操作） |
| [DR-0021](./DR-0021-session-search.md) | Accepted | webui へ移管 | Session Search（過去セッション検索とセッションブックマーク） |
| [DR-0022](./DR-0022-in-view-search.md) | Accepted (✅ 実装済み) | webui へ移管 | 画面内キーワード検索（Timeline の `?filter=search` フィルタ、agent TL・FileViewer 検索バー） |
| [DR-0023](./DR-0023-daemon-local-translation.md) | Accepted | 据え置き | daemon 経由のローカル翻訳（macOS Translation.framework / Safari フォールバック） |
| [DR-0024](./DR-0024-out-of-project-files.md) | Accepted | webui へ移管 | 触ったファイルセクションとプロジェクト外ファイルの allowlist 読み出し |
| [DR-0025](./DR-0025-workflow-drilldown.md) | Accepted (✅ 実装済み) | webui へ移管 | workflow / subagent / teammate のツリー表示と個別 Timeline ドリルダウン・購読。ツリーの agent の状態は hooks module のイベント (turn の実行中の一覧) だけで決め、active と、turn の終わりから 3 分後の inactive の 2 つ (kawaz 2026-12-11) |
| [DR-0026](./DR-0026-vscode-workspace-section.md) | Accepted | webui へ移管 | VS Code ワークスペースセクション（`.code-workspace` の allowlist 閲覧） |
| [DR-0028](./DR-0028-session-kill.md) | Proposed (実装済み) | webui へ移管 (裁定待ち) | セッションのプロセス停止（`session_kill`）と同 ID 再起動（`session_restart`） |
| [DR-0029](./DR-0029-async-io-principle.md) | Accepted | 契約に吸収 | IO を伴うイベント・メッセージ処理の非同期化原則 |
| [DR-0030](./DR-0030-sandbox-origin-serving.md) | Accepted | 据え置き | sandbox origin 経由の非信頼コンテンツ配信（生ファイル / HTML / 大出力） |
| [DR-0031](./DR-0031-webui-design-tokens-and-catalog.md) | Accepted | webui へ移管 | webui デザイントークンとコンポーネントカタログ（`/catalog`） |
| [DR-0032](./DR-0032-repo-split-protocol-first.md) | Accepted | 据え置き (v2 の起点) | リポジトリ分離・規約ファースト再構築と PATH ランチャー方式（§2.2-4） |
| [DR-0033](./DR-0033-webui-color-system.md) | Proposed | webui へ移管 | webui カラーシステム（3 層導出とテーマエディタ） |
| [DR-0034](./DR-0034-peer-socket-injection.md) | Accepted / 実装済 | 置き換わる予定 | daemon による宛先 peer messaging socket への直接注入 |
| [DR-0035](./DR-0035-user-input-via-composer-fill.md) | Accepted (✅ 実装済み) | 据え置き | webui 入力の composer fill + Enter 送信（1on1 room 廃止） |
| [DR-0036](./DR-0036-retire-rooms-for-p2p.md) | Accepted (✅ 実装済み) | 据え置き | room 廃止と sid 宛 P2P 直送への移行（room の閲覧と残りのコードの削除は DR-0076） |
| [DR-0038](./DR-0038-json-is-parsed-by-schema.md) | Accepted (✅ 実装済み) | 据え置き | valibot スキーマによる境界パース・型導出と `as` / `any` / `!` 禁止 |
| [DR-0039](./DR-0039-all-mods-and-typed-tools.md) | Accepted (✅ 実装済み) | 据え置き | hooks module への一本化と typed tool 化（`send` / `say` / `peers` 等）、teammate 待機通知の注記 |
| [DR-0040](./DR-0040-permit-request-tool.md) | Accepted (✅ 実装済み) | 据え置き | auto mode の許可依頼 tool `permit` と `.claude/settings.local.json` への allow ルール適用 |
| [DR-0041](./DR-0041-request-model-effort-override.md) | Accepted (✅ 実装済み) | 据え置き | 稼働中セッションの model / effort 動的上書き（単発 / 通し） |
| [DR-0043](./DR-0043-sidebar-folds-and-globals.md) | Accepted (✅ 実装済み) | 据え置き | サイドバーの開閉区画化 (SESSIONS / GLOBALS)、GLOBALS、クイックフィルタ、1 本のセッションツリーとブックマーク |
| [DR-0044](./DR-0044-turn-abort.md) | Accepted (✅ 実装済み) | 据え置き | webui からの main turn 中断（`turn_abort` / `$.turn.abort`） |
| [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) | Accepted (✅ 実装済み) | 据え置き | transcript 行 push の正本化、daemon での `say` / `permit` 発声と読み上げ辞書 |
| [DR-0047](./DR-0047-session-rename-via-command-run.md) | Accepted (✅ 実装済み) | 据え置き | Status タブからのセッション名変更（`session_rename` / `$.command.run` の `/rename`） |
| [DR-0048](./DR-0048-changelog-and-version-links.md) | Accepted (✅ 実装済み) | 据え置き | `CHANGELOG.md` の書式・CI 検証と webui バージョン表示からのアンカーリンク |
| [DR-0049](./DR-0049-webui-plamo-translation-tab.md) | Accepted (✅ 実装済み) | 据え置き | 翻訳比較タブへの `ja(plamo)` 追加と段落単位の並列翻訳・自動タブ選択 |
| [DR-0050](./DR-0050-timeline-notification-badges.md) | Accepted (✅ 実装済み) | 据え置き | Timeline の 🔔 / 🔐 通知バッジ・フィルタと subagent / teammate の `say` 合流表示 |
| [DR-0051](./DR-0051-file-editor-syntax-highlight.md) | Accepted (✅ 実装済み) | 据え置き | Files エディタでの Shiki 構文ハイライト維持（CSS Custom Highlight API + 増分トークン化） |
| [DR-0052](./DR-0052-secret-handoff-to-session.md) | Accepted | 据え置き | Status タブからセッションへの秘密値の一時受け渡し（`secret_put` / `ccmsg secret take`） |
| [DR-0053](./DR-0053-session-row-values-from-transcript.md) | Accepted (✅ 実装済み) | 据え置き | Sessions 一覧の経過時間・model/effort・最終プロンプト時刻を transcript 初回読込で補完 |
| [DR-0054](./DR-0054-timeline-day-bands.md) | Accepted (✅ 実装済み) | 据え置き | Timeline の日付帯（祝日名・前後ジャンプ・空き時間表示）と待機中の末尾経過時間表示、今のプロセスの起動の印 |
| [DR-0056](./DR-0056-scroll-motion-by-cause.md) | Accepted (✅ 実装済み) | 据え置き | 原因別のスクロール演出（ユーザ操作は smooth、自動追従・復元は即時） |
| [DR-0057](./DR-0057-webui-userscript.md) | Accepted (✅ 実装済み) | 据え置き | webui ユーザスクリプト（daemon での検査・トランスパイル、ブラウザ別有効化） |
| [DR-0058](./DR-0058-timeline-bookmarks.md) | Accepted (✅ 実装済み) | 据え置き | Timeline 項目のブックマーク（⭐ フィルタ）・ユーザ発言フィルタ（👤）・`seek=true` 探索 |
| [DR-0059](./DR-0059-timeline-waiting-notice.md) | Accepted (✅ 実装済み) | 据え置き | セッション待機中（Waiting）の Timeline 末尾 `Waiting...` バナー表示 |
| [DR-0060](./DR-0060-btw-mode.md) | Accepted (✅ 実装済み) | 据え置き | 会話履歴に残さない横道質問 `btw` モード（hooks module の `fork` サブエージェント実行） |
| [DR-0061](./DR-0061-no-clear-handling.md) | Accepted (N/A) | 据え置き | `/clear` による sid 切替時の状態引き継ぎを ccmsg の責務外とする判断 |
| [DR-0062](./DR-0062-comments.md) | Accepted (✅ 実装済み) | 据え置き | メッセージ・ファイルへのインラインコメント・返信スレッド（`comment_reply`）・解決済み折りたたみ・キュー送信 |
| [DR-0063](./DR-0063-project-auto-mode.md) | Accepted (🟡 部分実装) | 据え置き | プロジェクト別 `autoMode` 設定と起動時 `--settings` 注入・Status タブ編集 UI |
| [DR-0065](./DR-0065-paste-html-as-markdown.md) | Accepted (✅ 実装済み) | 据え置き | 入力欄への構造化 HTML 貼り付け時の Markdown 自動変換 |
| [DR-0066](./DR-0066-agy-conversation-tool.md) | Accepted (✅ 実装済み) | 据え置き | Antigravity CLI (`agy`) との非同期会話委譲 tool `agy`（run / status / abort・プロセス管理） |
| [DR-0067](./DR-0067-svg-script-run.md) | Accepted (✅ 実装済み) | webui へ移管 | SVG コードブロック・`.svg` ファイルの sandbox origin 別タブ実行 |
| [DR-0068](./DR-0068-timeline-read-marks.md) | Accepted (✅ 実装済み) | 据え置き | Timeline の応答吹き出しへの既読マークと既読項目の 1 行折りたたみ |
| [DR-0069](./DR-0069-pane-tree-swipe-hide.md) | Accepted (✅ 実装済み) | webui へ移管 | モバイル幅でのタブ内左ペインの左スワイプ格納 |
| [DR-0070](./DR-0070-mods-event-samples.md) | Accepted (✅ 実装済み) | 据え置き | hooks module の全イベント見本収集と種別ごとの JSONL への保存 (op `event_samples` の受け口は移行期間のみ) と 30 日ローテーション |
| [DR-0071](./DR-0071-module-pipe-connection.md) | Accepted (✅ 実装済み) | 据え置き | hooks module と daemon の通信を中継プロセス（`ccmsg sidecar pipe`）の常時接続 1 本に統合（段 6 で `http.sock` とサイドカーの受け口を削除） |
| [DR-0072](./DR-0072-agent-tree-one-tree.md) | Accepted (✅ 実装済み) | 据え置き | Timeline の agent tree を main を根とした 1 本の木にする (kawaz 2026-12-07)。model の見出しと state の区画とその開閉をやめ、行はどれも `{ラベル} {dur} {fork の印} {name}` (最上段と配下で同じ。agy の会話も同じ木に入れる)。ラベル (kawaz 2026-12-08) は提供元のアイコンと系統の名前 (`opus`・`fable`・`carbon`・`sol`。提供元・版・`[1m]` を出さず、agy 経由の claude も `opus`、分からない間は `?`) をまとめ、色相が model の tier、上辺の 5 つの目盛りの点灯数が effort。子を持つ行はラベルを押すと開閉し、ラベルに子孫の active と inactive の数のカウンターを重ねる (kawaz 2026-12-09)。行の状態は active と inactive の 2 つで、inactive の行はラベルを灰色に (kawaz 2026-12-11、DR-0025 §2)。🤖 の吹き出しの `(model/effort)` は変えない。各層は inactive でないもの → tier → effort の高い順 → 系統の順 (mythos・fable・carbon・astra・opus・neon・sol・sonnet・hydrogen・luna・haiku、読み取れない id、`?`) → `last_activity_ms` の新しい順。木の上の `[ ] inactive を表示` (既定 off) で、inactive の agent・30 分以上動いていない idle・時刻の無い idle を隠す (動いている子孫を持つ行は出す)。fork の行は名前の前に薄い印 (案 `⑂`)。agy の tool に新しい会話で必須の短い名前の引数を足して行の名前に出し (DR-0066 の変える点を列挙)、agy の子孫も `role` を名前にして木に出す。DR-0020 の「agent tree パネルの行」を置き換える。追加の決定 (統括 2026-12-08): workflow の run を main または開始した agent の下のノードにし (Workflows の節を廃止)、agy の子孫の木は daemon がセッションの状態としてイベントで更新して保持し、agy の会話の TL の範囲の確認もこの木を参照する。agy の子は、根の会話にプロセスが居て、kill されておらず、transcript の最後の行が turn の途中なら動いていると判定する |
| [DR-0073](./DR-0073-agent-timeline-links-and-scroll.md) | Accepted (✅ 実装済み) | 据え置き | エージェントの Timeline (claude の subagent と agy) (kawaz 2026-12-07)。agy の会話の TL は子も孫も `/s/<sid>/timeline/agent/agy/<conversationId>` (今の形のまま、親を URL に入れない) で、daemon はその id がセッションの始めた会話かその子孫かを親の記録から辿って確かめてから返す。main と同じメッセージごとのリンク (吹き出しのクリックで URL をその位置に置き換え、位置の付いた URL でそこへスクロール。subagent は main と同じ位置の文法、agy は transcript の `step_index`)、開いた時は一番下 (URL の位置が優先)、main と同じ一番下へのボタン。エージェントの TL では fold の中の file・ccmsg・SendMessage の項目を既定で開かない (main の既定は変えない、重さの原因は未計測) |
| [DR-0074](./DR-0074-macos-login-identity.md) | Accepted (✅ 実装済み) | 据え置き | セッションと daemon が属する macOS のログイン (`bootsessionuuid` と `asid`) を保持する。各セッションの値は daemon が run の接続の相手から `LOCAL_PEERTOKEN` で読み取り、`ccmsg peers` に含め、tool `peers` には含めない。「現在のログイン」(daemon と同じ利用者の GUI のログイン) は `launchctl print user/<uid>` の `gui asid` を、別のログインの接続・利用者の hello・セッションの起動の直前・60 秒ごとに読み取り、変化を Web UI に push する。Status 画面に `BOOTSESSIONUUID` と `ASID` を常に表示し、現在のログインと異なる場合のみ警告と再起動を促すメッセージを表示し (リモート接続のセッションも対象)、Timeline の末尾にもメッセージを表示する。セッションのプロセスだけが現在のログインとは別のログインに残り、daemon が現在のログインで動作している場合は、メインセッションのターン中 (ターンの開始時と、ターンの途中で daemon が値を再送した時) に、自身の再起動で正常化できる旨のメッセージを、エージェントのコンテキストに現在のログインごとに 1 回だけ追加する (kawaz 2026-12-15。追加済みのフラグは hooks module のメモリに持ち、判定に使う値は module が `module_hello` の応答と `current_login` の push から取得する)。daemon は現在のログインのクライアントの `ensureDaemon` (経路 A) と、opt-in で登録するログイン時の launchd のジョブ (`ccmsg service register`、ログインシェルの環境で起動、`KeepAlive` なし) で現在のログインで起動し直し、各セッションは自動で再起動しない。中継プロセスは daemon の停止で自動で起動し直すが、`asid` は変わらない |
| [DR-0075](./DR-0075-webui-history-stacking.md) | Accepted (✅ 実装済み) | 据え置き | webui のブラウザの履歴の積み方 (kawaz 2026-12-08)。既定は push (セッションのタブの切替・Files 内でのファイルの選択・サブエージェントの Timeline の「呼び出し元に戻る」・`/usage` の期間と日数を含む)。同じ Timeline の中で位置・`filter`・`seek` のみが変わる遷移は、どの操作からでも `navigate` の listener が replace にし、表示中の URL への遷移は何もしない。自動の正規化・復元は push / replace で新規に到達したエントリのみ (戻る / 進む・リロードでは書き換えない、到達の種類はエントリ単位で記録)、存在しない対象への戻る / 進むは取り消さない。サイドバーのパネルの開閉は URL に載せず (store と sessionStorage)、閉じる時にそのパネルの `sb.*` を replace で外し、`sb.*` 付きの URL への新規の到達でそのパネルを開く。Files の編集は `?edit=true` の URL を持ち、開始は push、保存・キャンセルでの終了は直前が同じファイルの閲覧なら戻り、そうでなければ replace。未保存の変更がある間は編集の画面の枠の色を変える |
| [DR-0076](./DR-0076-remove-room-code.md) | Accepted (✅ 実装済み) | 据え置き | room 関連の機能を UI とコードからすべて削除する (kawaz 2026-12-08)。Timeline の room ログからの全文の取得、dump の room のメッセージの復元と context の `rooms` 欄、transcript 内の room のメッセージの解釈も削除し、ccmsg の解釈は直送のみにする。`<dataDir>/rooms/` のファイルは残し、daemon は読み書きしない。過去の 1on1 のユーザの発言は transcript の通常のプロンプトの行に置換済み。トップページはセッションの選択を案内する文のみ、`rNmM` はテキストのまま、`/r/…` は未知のパス。終了コード 0 で直送の答えの形でない JSON を返した呼び出しは送信とみなさない |
| [DR-0077](./DR-0077-watch-tool.md) | Accepted (🚧 進行中、段 1〜8 済み、段 3〜8 の実機の確認は未実施) | 据え置き | コマンドの出力の変化をセッションのコンテキストに追加する tool `watch` (kawaz 2026-12-10)。hooks module がセッションの環境でコマンドを実行し、出力の変化を登録した会話 (メインセッション、または subagent / teammate) に追加して、アイドル中なら turn を始める。subagent / teammate の登録の `owner` は `"session_proc"` に限る (kawaz 2026-12-17)。daemon は登録を保存し、セッションの起動時に再開を module に伝えるのみで、コマンドを実行しない。起動し直しは `"never"` / `"on_error"` / `{ every }`、登録の `owner` は `"session_proc"` / `"session_id"` / `"cwd"`。通知する message の選択 (`message.match`、正規表現は watch の子プロセスで当てる) と送り方 (`message.buffer`) を持つ。Web UI の Status 画面に登録の一覧と停止、通知の項目を出す |
| [DR-0078](./DR-0078-session-tool.md) | Accepted (✅ 実装済み、実機の確認は未実施) | 据え置き | セッションを起動・続きから開く・再起動・停止する tool `session` (kawaz 2026-12-11)。tool `launch` を置き換え、op は `launch` / `continue` / `resume` / `restart` / `stop`。`tool.run` で答えて permission の判定に通す。`restart` は model / effort を変えず、`stop` は SIGKILL を使わない。`resume` は止まっているセッションのみを transcript の cwd と最後の名前で開く。自分を `restart` / `stop` すると結果は返らない。daemon は op `session_tool` で既存の起動・`session_restart`・`session_kill` の手順を呼ぶ |
| [DR-0079](./DR-0079-auto-restart-stale-sessions.md) | Accepted (✅ 実装済み、実機の確認は未実施) | 据え置き | 版の古い、長く止まっているセッションを daemon が自動で再起動する (kawaz 2026-12-11)。daemon が 60 分ごとに見回り、ccmsg の module か Claude Code の版が入っている最新より古く、本体の最後の `turn.complete` から 6 時間以上経ったセッションを、1 回に 1 つ、止まっている時間の長い順に、prompt なしの resume (DR-0028 の restart、依頼者 `daemon`) で再起動して hyoui で開く。外す指定の手段は設けない。background の task、Cron の予定、turn を実行中の agent (subagent・teammate)、`watch` の登録 (`owner` によらない) を持つセッションは、追えているなら外す。最後の自動の再起動は daemon.log と Status 画面に出る |
| [DR-0080](./DR-0080-timeline-process-ended-notice.md) | Accepted (✅ 実装済み) | 据え置き | セッションの Claude Code のプロセスがすべて止まったら、TL の一番下に赤で「プロセスは停止済み」と出す (kawaz 2026-12-11)。停止は、受け持ちの全ての config dir を丸ごと読めた agents poll の最新の回に、transcript がある config dir (realpath) が入っていて、その session id のプロセスが一覧に無く、hooks module の生きている run も無い時。読めていない間・poll が off の間・受け持ちの外は出さない。daemon を起動し直した後も最初の回の後に出る。TL を開いているセッションにだけ、`session_status` の `process_ended` で知らせる。行の横の「再起動」で、Status タブへ移って再起動の dialog を開いた状態にする (kawaz 2026-12-14。dialog は遷移の `info` で渡し、リロード・戻る / 進むでは開かない) |
| [DR-0081](./DR-0081-timeline-dump-dialog.md) | Accepted (✅ 実装済み) | 据え置き | assistant の吹き出しの ☰ のメニューは「チャットを dump」だけにし、押すと dump のダイアログを開く (kawaz 2026-12-13)。ダイアログは除外 (thinking・agent 機構、既定で両方入れる)、範囲 (すべて・ここまで・ここから。選択中の項目が基準でその項目を含み、選択が無ければすべてだけ)、調整プロンプト (見出しは枠線の上)、その下の調整のモデルの分割ボタン (sonnet / hydrogen、プロンプトが空の間は押せない)、実行。dump はそのセッションのプロセスの `TMPDIR` (無ければユーザーの一時ディレクトリ) に書く。調整プロンプトがあれば dump を書いた後、op `session_dump_adjust` で daemon が自分の書いた dump だけを入力に、dump のディレクトリを cwd に、sonnet なら `claude -p` (effort low、`acceptEdits`)、hydrogen なら `agy -p` (`gemini-4-hydrogen-low`、`accept-edits`) を 1 回実行して書き直させる。結果は dump と調整後のそれぞれを、パスのコピーのボタン、Files タブで開くリンク、大きさ (bytes) の 1 行で出す |
| [DR-0082](./DR-0082-gone-sessions.md) | Accepted (✅ 実装済み) | 据え置き | daemon が macOS のログイン (`bootsessionuuid` と `asid`) ごとに、知っているセッションの sid・cwd・最後の活動・model/effort などを `<stateDir>/login-sessions/` に保存し、サイドバーの SESSIONS の最後の「Show gones」で、他のログインに居て今は居ない (cwd が一致しない) セッションを、保存したログインごとの開閉で見せる (kawaz 2026-12-14)。保存はセッションの出入りから 5 分出入りが無い時 (活動だけなら 5 分に高々 1 回)。現在のログインが daemon のログインでない間は保存しない。他のログインのファイルは 3 日以内のものを全部、無ければ一番新しい 1 つだけ残す。Show gones は読み込みのたびに閉じていて、開くたびに op `gone_sessions` を 1 回聞く (全部の保存を返す)。行は木の行と同じ部品で描くセッションの画面へのリンクで、操作は行を保存から消す × (op `gone_session_remove`) だけ。クイックフィルタは行にも効く |

## Superseded (一部)

一部が後続文書に置き換わった DR。残りの節は現行系で有効。

| ID | 置き換えた文書 | v2 での扱い | Title |
| --- | --- | --- | --- |
| [DR-0004](./DR-0004-webui-architecture.md) | §4 実装方式 → [DR-0005](./DR-0005-webui-frontend-architecture.md) / §5 locator → [webui-url-grammar](../design/webui-url-grammar.md) | 置き換わる予定 | webui アーキテクチャ（HTTP/WS トランスポートと UI） |
| [DR-0005](./DR-0005-webui-frontend-architecture.md) | §1 action/reducer・§3 配信形態 → [DR-0032](./DR-0032-repo-split-protocol-first.md) §2.1 | webui へ移管 | webui フロントエンド構成（workspace 化を見込んだ器） |
| [DR-0007](./DR-0007-path-installation.md) | §1 symlink・§2 自己更新 → [DR-0032](./DR-0032-repo-split-protocol-first.md) §2.2-4 | 対象外 | PATH への symlink インストールと自己更新（現行は §3 `version` のみ有効） |
| [DR-0046](./DR-0046-module-op-over-http.md) | `http.sock` の `POST /op` の口 (§1・§2・§4・§7、§3・§6 の一部) → [DR-0071](./DR-0071-module-pipe-connection.md) | 据え置き | hooks module の依頼元をソケット相手のプロセス (`sessions/<pid>.json` と開始時刻) で判定する（`POST /op` の口は削除済み） |
| [DR-0027](./DR-0027-tl-ccmsg-canonical-lookup.md) | §1〜§4 room ログからの全文の取得 → [DR-0076](./DR-0076-remove-room-code.md) / §2.1 救済 parse → [DR-0038](./DR-0038-json-is-parsed-by-schema.md) §6 / §6.3 say 時刻差込 → [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §7 | webui へ移管 | Timeline の ccmsg 表示復元と AI 発 post/reply 表示 |

## 撤退

撤退した設計判断。現行系には含まれない。

| ID | Status | v2 での扱い | Title |
| --- | --- | --- | --- |
| [DR-0019](./DR-0019-fs-write-inbox.md) | ❌ 撤退 | 対象外 | `fs_write`（webui Files からの新規ファイル作成、docs/inbox 先行） |

## Archived

後続 DR に全面置換された記録は [archive/INDEX.md](./archive/INDEX.md) を参照。
