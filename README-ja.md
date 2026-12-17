# claude-ccmsg

> 🇬🇧 [README.md](./README.md)

Claude Code セッションを束ねる中央デーモンと Web UI、およびセッション用プラグインのセット。単一ホスト上で動く複数の Claude Code セッションをブラウザから一覧・閲覧・操作でき、セッション間のメッセージ送信、音声通知、セッションの起動・再起動・停止、許可依頼、コメント返信、`agy` 会話委譲、コマンドの出力の変化の監視を提供する。

```mermaid
flowchart LR
  subgraph CC["Claude Code セッション (複数)"]
    HM["hooks module (7 種の tool)"]
    PIPE["ccmsg sidecar pipe"]
    PEER["peer messaging socket"]
    HM <--> PIPE
  end

  subgraph D["中央デーモン (bun)"]
    UDS["daemon.sock (UDS)"]
    HTTP["HTTP / WebSocket (127.0.0.1:8642)"]
    SAY["発声コマンド (/usr/bin/say 等)"]
    LAUNCH["起動コマンド (hyoui / claude 等)"]
    AGY["agy プロセス"]
  end

  CLI["ユーザ CLI (ccmsg)"]
  WEB["Web UI (ブラウザ / スマホ)"]

  PIPE <--> UDS
  CLI <--> UDS
  D -- "直接注入" --> PEER
  D --> SAY
  D --> LAUNCH
  D <--> AGY
  HTTP <--> WEB
```

## 主な機能

- **Web UI** — 稼働中・過去のセッション一覧、Timeline（transcript 閲覧・Markdown / SVG / Mermaid / TeX 描画・翻訳・検索・ブックマーク・既読、エージェントツリーと subagent・`agy` 会話の Timeline）、Files（閲覧・編集）、Status（状態・再起動・`autoMode` 調整・秘密値の受け渡し）を提供
- **Web UI からのセッション操作** — 入力欄からセッションの composer へ直接入力して送信。`btw` モードや吹き出し・ファイルへのレビューコメント（`comment_reply`）にも対応
- **セッション間通信 (`send` / `peers`)** — セッション同士が直接メッセージを送り合い、daemon が宛先の peer messaging socket へ即時配送
- **音声通知 (`say`) と許可依頼 (`permit`)** — エージェントからの通知や auto mode の許可依頼を macOS の音声読み上げと Web UI のバッジ（🔔 / 🔐）で通知
- **セッション操作 (`session`) と `agy` 委譲 (`agy`)** — 設定した起動コマンド経由でのセッションの新規作成・continue・resume、動いているセッションの再起動と停止、および Antigravity CLI (`agy`) への非同期依頼
- **コマンドの出力の監視 (`watch`)** — 登録したコマンドをセッションの環境で実行し、出力が変化した時だけ、その出力を登録した会話（メインセッション、subagent、teammate）に追加する。アイドル中の会話は起床させる。時間の上限は無く、Status タブで登録の一覧の確認と停止ができる（[DR-0077](./docs/decisions/DR-0077-watch-tool.md)）

## 要件とインストール

[bun](https://bun.sh/) と **Claude Code 2.1.336 以降** が必要（2.1.330 未満では hooks module が読み込まれず、2.1.336 未満では `$.process.open` による daemon 接続が使えない。[DR-0060](./docs/decisions/DR-0060-btw-mode.md)・[DR-0071](./docs/decisions/DR-0071-module-pipe-connection.md)）。

```bash
claude plugin marketplace add kawaz/claude-ccmsg
claude plugin install ccmsg-v1@ccmsg-v1
```

アップデート:

```bash
claude plugin marketplace update ccmsg-v1
claude plugin update ccmsg-v1@ccmsg-v1
```

### シェルから `ccmsg` を使う（PATH ランチャー）

プラグイン同梱の `bin/ccmsg` はバージョン付きキャッシュ配下にあるため、既定では `PATH` に通っていない。シェルや launchd から `ccmsg` を呼ぶ場合は、リポジトリの checkout からランチャーを配置する（`jq` が必要）。

```bash
just install-launcher            # packages/cli/path-launcher.sh を ~/.local/bin/ccmsg にコピー
just install-launcher <dest>     # 任意のパスに配置
```

- 実行のたびに Claude Code がインストールしているプラグインのバージョンを `$CLAUDE_CONFIG_DIR/plugins/installed_plugins.json`（未設定時は `~/.claude`）から取得し、そのバージョンの `bin/ccmsg` を `exec` する。プラグイン更新時にランチャーを置き直す必要はない
- launchd など `CLAUDE_CONFIG_DIR` を引き継がない環境で `~/.claude` 以外を使う場合は、`CLAUDE_CONFIG_DIR` を明示する
- `install-launcher` は既存のランチャー以外を上書きしない。プラグイン自身の `bin/ccmsg` は自バージョンの CLI のみを起動し、`PATH` 上の `ccmsg` は参照しない（[DR-0032](./docs/decisions/DR-0032-repo-split-protocol-first.md) §2.2-4）

### ログイン時に daemon を起動する（macOS、opt-in）

登録しない場合、daemon はセッションまたは `ccmsg` コマンドが最初に必要とした時点で起動する。macOS にログインした時点から daemon を動作させる場合（再起動の後、および以前のログインに残った daemon の入れ替え）は、launchd のジョブを登録する。ジョブは上記の PATH ランチャーを経由するため、先にランチャーを配置する。

```bash
ccmsg service register           # ~/Library/LaunchAgents/com.github.kawaz.claude-ccmsg.daemon.plist を書いて読み込む
ccmsg service status             # {registered, service: {loaded, running, pid, last_exit}}
ccmsg service unregister         # ジョブを解除して plist を削除する
```

- ログインのたびに、このログインでジョブの版以上の daemon が動作中でなければ、ジョブはログインシェルの環境を 1 回取得し（`$SHELL -lic`）、その環境で daemon を起動する（以前のログインに残った daemon は入れ替える）。環境の取得は `-lic` と位置引数を解釈する sh 系のシェル（zsh・bash・sh）に対応する。それ以外のシェル、10 秒を超えた場合、シェルがエラーで終了した場合は launchd の環境のまま起動する。どちらの環境を使ったかは `<state dir>/service.log` に記録する。常駐の監視はしない（`KeepAlive` を設定しない）。停止した daemon は次のクライアントが起動し、新しい版の daemon への入れ替えも従来どおりクライアントが行う
- plist には、登録したシェルの `CLAUDE_CONFIG_DIR` と、daemon のファイルの場所を決める変数（`CCMSG_STATE_DIR`・`CCMSG_CONFIG_DIR`・`CCMSG_DATA_DIR`・`XDG_STATE_HOME`・`XDG_CONFIG_HOME`・`XDG_DATA_HOME`）を記載する。これらはジョブとジョブが起動する daemon の両方で、ログインシェルの値より優先する。異なる値のシェルから登録し直すと差分を示して拒否し、`--force` で置き換える
- 登録の時点でジョブが 1 回実行される。このログインで動作中の daemon は、同じ版か新しい版であればそのまま残る。詳細は [DR-0074](./docs/decisions/DR-0074-macos-login-identity.md) §10

## Web UI

daemon は既定で `http://127.0.0.1:8642` に Web UI を配信する。

- **入力と添付** — 入力欄への送信はセッション本体のプロンプト入力と同じ扱いになる（[DR-0035](./docs/decisions/DR-0035-user-input-via-composer-fill.md)）。Finder でコピーしたファイルは添付、ディレクトリは名前として貼り付く。フルパスを貼りたい場合は Finder の ⌘⌥C（パス名をコピー）を使う
- **`btw` モード** — `btw` を有効にして送信すると、入力内容はセッションの会話を引き継いだ fork（セッションの ccmsg hooks module が起動する subagent）に渡り、回答は Web UI のみに、そのセッションの Timeline の質問位置の直後に表示される。質問も回答もセッション本体の会話には含まれない（[DR-0060](./docs/decisions/DR-0060-btw-mode.md)）
- **macOS のログインの警告** — Status の「セッション情報」に、セッションのプロセスが属する macOS のログイン（`BOOTSESSIONUUID` と `ASID`）を常に表示する。ログアウト・ログインの後などで現在のログインと異なる場合のみ、Status に警告と再起動の案内を、そのセッションの Timeline の末尾にも再起動を促す行を表示する。daemon が現在のログインで動作している場合は、そのセッションのエージェントのコンテキストにも、ターン中に現在のログインごとに 1 回だけ、プロセスがログインを跨いで生存しているためネットワークや Keychain へのアクセスが失敗しやすいことと、`mcp__ccmsg-v1__session` で自身を再起動すれば正常化することを伝えるメッセージを追加する。再起動のタイミングはエージェントに任せ、アイドル中のセッションは起床させない。subagent・teammate のコンテキストには追加しない（[DR-0074](./docs/decisions/DR-0074-macos-login-identity.md) §18）
- **版の古いセッションの自動の再起動** — 起動コマンドを設定している場合、daemon は 60 分ごとにセッションを見回り、ccmsg の module か Claude Code の版が入っている最新より古く、最後の応答から 6 時間以上経ったセッションを、1 回に 1 つ、prompt なしの resume で再起動する（request は送らない）。background の task・Cron の予定・応答中の agent・`watch` の登録を持つセッションと、別のログインのセッションは外す。再起動したことは Status の「セッション操作」と daemon.log に残る（[DR-0079](./docs/decisions/DR-0079-auto-restart-stale-sessions.md)）
- **アクセス制御** — bind は既定で loopback のみ。ブラウザからの接続は `Origin` 検証で制御し、loopback と同ポート前段の `tailscale serve` は自動許可する（tailnet 経由のスマホ等からは追加設定不要）。他のリバースプロキシは `CCMSG_HTTP_ALLOW_ORIGIN`（カンマ区切り）で追加する。多層防御として送信元 IP allowlist（`CCMSG_HTTP_ALLOW`、既定 loopback）も併用し、`CCMSG_HTTP_BIND`（カンマ区切り `host:port`、`off` で無効）で bind 先を変更できる
- **URL 構造** — 画面状態は URL で表現する（例: `/s/<sid>/timeline/…`、`/s/<sid>/files`、`/s/<sid>/status`）。詳細は [webui-url-grammar](./docs/design/webui-url-grammar.md)・[DR-0004](./docs/decisions/DR-0004-webui-architecture.md)

## 音声通知（`say` / `permit`）と読み上げ辞書

エージェントが `say` または `permit` を呼ぶと、daemon が transcript の行から検出して発声コマンドを実行し（既定は macOS の `/usr/bin/say`、`config` の `say_command` で差し替え可能。[say-command](./docs/design/say-command.md)）、Web UI の Timeline に 🔔 / 🔐 のバブルを表示する。

- **未読管理** — 複数セッションのどれが通知したか分かるよう、Sessions 一覧に未読件数を表示する。既読状態は `<state dir>/say-read.json`・`permit-state.json` に永続化し、タブ間で同期する
- **読み上げ辞書** — 発声前に単語を読みへ置換する（例: `daemon`、`1Password`）。`${XDG_CONFIG_HOME:-~/.config}/ccmsg/say-dictionary.tsv`（`CCMSG_CONFIG_DIR` 設定時はその配下）に `単語<TAB>読み` を 1 行ずつ書く（`#` はコメント）。発声のたびに読み込み、同梱辞書に上書き適用される（[DR-0045](./docs/decisions/DR-0045-say-speaks-in-tool-shown-from-transcript.md) §6〜§7）

## アーキテクチャ概要

設計判断の詳細は [docs/decisions/INDEX.md](./docs/decisions/INDEX.md)（起点は [DR-0001](./docs/decisions/DR-0001-central-daemon-architecture.md)・[DR-0002](./docs/decisions/DR-0002-daemon-supervision.md)・[DR-0003](./docs/decisions/DR-0003-wire-protocol.md)・[DR-0004](./docs/decisions/DR-0004-webui-architecture.md)）を参照。

- **Single host** — 1 台のマシンで完結する構成で、federation なし。モバイルアクセスは Tailscale 経由の LAN 内リモートアクセスとして扱う
- **プラグインと daemon のライフサイクル** — hooks module はセッション開始時・`/clear`・`/resume` 時に daemon が落ちていれば起動する（それ以外に daemon を起動するのは人が実行する `ccmsg` CLI のみ）。対話セッションでは 8 つの deferred tool（`send`・`say`・`peers`・`session`・`permit`・`comment_reply`・`agy`・`watch`）を登録し、セッションのコンテキストには初回 turn の前に短い案内（tool の description とプラグインの skill への誘導、および Web UI が図と数式を描画できること）のみを、会話ごとに 1 回と compaction 後にもう 1 回追加する
- **ステートレスな配送と保存** — daemon はメッセージ本文を独自保存せず、送受信セッションの transcript を正本とする。`<data dir>/rooms/` は読み書きしない（[DR-0076](./docs/decisions/DR-0076-remove-room-code.md)）。セッション間メッセージは宛先の peer messaging socket へ即時書き込み、到達したかを送信元に返す。未達メッセージの保留は行わない（[DR-0034](./docs/decisions/DR-0034-peer-socket-injection.md)・[DR-0039](./docs/decisions/DR-0039-all-mods-and-typed-tools.md) §3）
- **トランスポートと認証** — ローカルクライアントは UNIX Domain Socket（`daemon.sock`、`0600` + UID 検証）で通信する。hooks module は常駐子プロセス `ccmsg sidecar pipe` 経由で常時接続を 1 本張り、双方向の依頼と応答を多重化する。daemon は接続元プロセスの親 PID と `sessions/<pid>.json` を照合してセッションを認証する（[DR-0071](./docs/decisions/DR-0071-module-pipe-connection.md)）。Web UI は WebSocket (`/ws`) で同一プロトコルを話し、role を User に固定した上で loopback bind・IP allowlist・`Origin` 検証で保護する
- **クライアント** — hooks module、ユーザ CLI（`peers`・`agents`・`dump`・`status`・`daemon`・`stop`・スクリプトから会話へ通知する `notify` 等）、および Web UI

## ディレクトリ構成

```text
CHANGELOG.md         # バージョンごとの変更点 (bump 前に記載、DR-0048)
bin/                 # プラグイン同梱の CLI エントリポイント (bin/ccmsg)
hooks/               # Claude Code hooks module 本体と bundle (register.bundle.js)
skills/ccmsg/        # エージェント向け ccmsg スキル定義
packages/
  protocol/          # 共有スキーマ・型・定数・XDG パス (詳細: docs/design/protocol-package.md)
  daemon/            # 中央デーモン (bun)
  cli/               # CLI クライアント (ユーザ CLI + hooks module 用サブコマンド)
  webui/             # Web UI (Hono + Preact、daemon が配信)
  testkit/           # テスト共通ユーティリティ・preload 環境
  translate-helper/  # macOS Translation.framework 用 Swift ヘルパー
docs/
  decisions/         # DR-NNNN 設計判断記録
  design/            # 設計・契約ドキュメント
  runbooks/          # 運用・セットアップ手順書
  issue/             # アクティブな課題 (claude-local-issue 管理)
  findings/          # 実測・調査で確定した事実
  journal/           # 時系列の作業記録
  research/          # 一次資料 (設計発言の逐語録など)
  inbox/             # 一時メモ置き場
  TESTING.md         # テスト規約
  QUESTIONS.md       # 裁定・確認待ち一覧
```

## ライセンス

MIT — [LICENSE](./LICENSE) 参照。Copyright (c) Yoshiaki Kawazu.
