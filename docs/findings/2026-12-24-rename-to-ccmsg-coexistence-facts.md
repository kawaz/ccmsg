# plugin `ccmsg-v1` と `ccmsg` の共存に関わる事実: 名前への依存・共有される物・版の入れ替え・v2 の名残 (2026-12-24)

- Date: 2026-12-24 (15:30 JST 頃の実機)
- 対象: ccmsg-v1 v0.556.0 (`main` の 895ca7d3c)、protocol 2.54、Claude Code 2.1.358、macOS (Darwin 25.5.0)、bun 1.4.4
- 動機: issue [2026-12-24-rename-repo-and-plugin-to-ccmsg](../issue/2026-12-24-rename-repo-and-plugin-to-ccmsg.md) の「観測した現状」と「共存で起きること」の裏取り
- 方法:
  - `~/.claude-personal`・`~/.claude-emrd`・`~/.claude-bare` の `settings.json` と `plugins/`、`~/.local/bin/ccmsg*`、`~/.local/state/ccmsg/`、`~/.config/ccmsg/`、`~/.local/share/ccmsg/` の読み取り
  - コードの読解と、`ccmsgSayText`・`ccmsgSendCall`・`compareVersions` を呼ぶ使い捨てのスクリプトの実行
  - 稼働中の daemon の `ps` / `lsof` と `daemon.log` の読み取り
  - 他リポの `rg` による検索
- 範囲: 2 つの plugin を並べた実機試験はしていない。共存時の挙動の記述はコードから導いたものである

## 要点

- daemon と webui は、ツールの完全名 (`mcp__ccmsg-v1__*`) を transcript の行と照合する。daemon を共有すると、名前の違う側の `say` は読み上げられず、`permit` の音声と記録、webui の専用表示も効かない。`send` と `peers` は名前に依存しない
- daemon は相手の plugin 名を受け取っていない。daemon の入れ替えは版の大小だけで決まる
- state を分けると、`peers` / `send` は新旧の間で通らない (`no_module` か `ended`)
- `ccmsg-v1@ccmsg-v1` が有効な面は personal・emrd・bare の 3 つである
- `plugins/data/` の ccmsg 関係のディレクトリは空で、plugin ごとの保存先は `plugins/store/` である

## 1. issue の「観測した現状」との照合

| issue の行 | 結果 |
|---|---|
| `plugin.json` / `marketplace.json` / `package.json` の `name` と `repository` | 一致 |
| 追跡ファイル中の `ccmsg-v1` (docs 以外) 29 ファイル、167 箇所 | 29 ファイルは一致。167 は行数で、出現数は 187 (行数には `hooks/register.bundle.js` の 21 行と `CHANGELOG.md` の 1 行を含む) |
| 各面の marketplace と `enabledPlugins` (personal、emrd) | 一致。bare の記載が漏れている (bare に v2 の `ccmsg` marketplace は無い) |
| ツール名 | 一致 |
| PATH の launcher | 一致。`~/.local/bin/ccmsg` は `ccmsg-v1` への symlink で、中身は `packages/cli/path-launcher.sh` と同一 |
| daemon の state | 一致。ほかのファイルは §8 |
| `~/.config/ccmsg/project-auto-mode.json` のキー (dotfiles 側にも同じファイル) | キーは一致。dotfiles 側は別のファイルではなく同じ実体 (`~/.config` が `~/.dotfiles/config/` への symlink で、`~/.config/ccmsg` と `~/.dotfiles/config/ccmsg` の inode が同一) |
| v2 の marketplace `ccmsg` (source は directory) | personal と emrd で一致。`known_marketplaces.json` の `lastUpdated` は 2026-12-24 |
| `plugins/data/ccmsg-ccmsg` (personal)、`plugins/data/claude-ccmsg-claude-ccmsg` (emrd) | 一致。どちらも空。bare にも空の `ccmsg-ccmsg` がある |

issue に記載の無い事実:

- personal と emrd の `permissions.allow` に `mcp__ccmsg-v1__agy`・`mcp__ccmsg-v1__send`・`mcp__ccmsg-v1__session`・`mcp__ccmsg-v1__watch` の 4 件がある。`autoMode` に ccmsg の文字列は無い
- personal と emrd の `sandbox.network.allowUnixSockets` に `~/.local/state/ccmsg/daemon.sock` を指す絶対パスがある。`sandbox.enabled` はどちらも `false`
- `gh api repos/kawaz/ccmsg` は `kawaz/claude-ccmsg` を返す (転送が生きている)
- インストール済みの版は 3 面とも 0.556.0
- `plugins/cache/ccmsg-v1` の `du` は personal 20G、emrd 8.3G、bare 4.8G。`du` の値と実占有量の差は [2026-11-25-plugin-cache-versions](2026-11-25-plugin-cache-versions.md) にある
- `plugins/store/` には `ccmsg-v1_ccmsg-v1-*.json` (personal 120 件、emrd 59 件) と `ccmsg-v1_inline-*.json` (personal 13 件) がある。キーは `guided:<session_id>`

## 2. plugin 名に依存している箇所

名前は 1 か所に集約されていない。`packages/protocol/src/peer-tools.ts:17-26` の `CCMSG_TOOLS` が中心だが、直書きも多い。

| 種類 | 場所 |
|---|---|
| ツール名の接頭辞 | engine が plugin 名から決める。登録は `name: "send"` のような短い名前 (`hooks/tools.ts:80-123`)。engine の型定義 `.claude-plugin/types/claude-code/index.d.ts:3238` に `mcp__<plugin>__<name>` とある |
| ツール呼び出しを受ける hook の matcher (直書き) | `hooks/tools.ts:493,498,499,502,507,515,523,531` |
| daemon・protocol の transcript 照合 (`CCMSG_TOOLS` 経由) | `packages/protocol/src/ccmsg-direct-transcript.ts:543,553,563,614,634`、`packages/daemon/src/permit-state.ts:288` |
| daemon の transcript 照合 (直書き) | `packages/daemon/src/say-unread.ts:344` |
| webui の照合 | `packages/webui/src/client/agy-note.ts:41`、`packages/webui/src/client/transcript-model.ts:709,1845,1926,1943,1961,1978` |
| 案内文 | `hooks/guidance.ts:17` (skill 名 `ccmsg-v1:ccmsg` を含む)、`hooks/tool-descriptions.ts:20,32,75,112`、`hooks/login-note.ts:39` (`CCMSG_TOOLS.session` 経由) |
| skill | `skills/ccmsg/SKILL.md` の 13 行。`ccmsg-v1:ccmsg` の前半は plugin 名、後半は skill のディレクトリ名 |
| インストール記録のキー `ccmsg-v1@ccmsg-v1` | `packages/cli/path-launcher.sh:18`、`packages/daemon/src/auto-restart.ts:81` |
| cache のパスと更新コマンド | `justfile:247,260` |
| manifest | `package.json`、`.claude-plugin/plugin.json`、`.claude-plugin/marketplace.json` (2 か所) |
| 生成物 | `hooks/register.bundle.js` の 21 行 (`just build-hooks` が生成) |
| テスト | `hooks/register.test.ts` 58 行、`packages/cli/test/path-launcher.test.ts` 8 行、`packages/webui/test/agy-transcript-model.test.ts` 8 行ほか |
| README | `README.md`・`README-ja.md` 各 4 行 |

- `.github/workflows/` は `ci.yml` だけで、`ccmsg-v1` への依存もリリース用の workflow も無い
- `CLAUDE_PLUGIN_ROOT`・`CLAUDE_PLUGIN_DATA`・`plugins/data` はコードで使っていない。module は `$.plugin.root` を使う (`hooks/module-pipe.ts:405,469`、`hooks/watch.ts:143`、`hooks/session-lifecycle.ts:112`)
- `$.store` の用途は、案内を会話に入れたかの記録だけである (`hooks/guidance.ts:81-133`)

リポ名 `claude-ccmsg` に依存している箇所:

- launchd のラベル `com.github.kawaz.claude-ccmsg.daemon` (`packages/cli/src/service.ts:43`)
- 添付の置き場 `<TMPDIR>/claude-ccmsg-<uid>/attachment` (`packages/daemon/src/attachment.ts:110`) と、そのパスを認識する webui の正規表現 (`packages/webui/src/client/attachment-path.ts:47`)。過去の会話の添付リンクもこのパスを持つ
- CHANGELOG の URL (`packages/webui/src/client/changelog-url.ts:10`)
- `package.json` と `plugin.json` の `repository`

## 3. 同じマシンで共有される物

どのパスも plugin 名を含まない。

| 物 | 既定値と決まる場所 | 変える環境変数 |
|---|---|---|
| socket・pid・lock・state | `~/.local/state/ccmsg` (`packages/protocol/src/module-op.ts` の `stateDirOf`、`packages/protocol/src/paths.ts`) | `CCMSG_STATE_DIR`、`XDG_STATE_HOME` |
| 設定 | `~/.config/ccmsg` (`paths.ts` の `resolveConfigDir`) | `CCMSG_CONFIG_DIR`、`XDG_CONFIG_HOME` |
| データ (dumps) | `~/.local/share/ccmsg` (`paths.ts` の `resolveDataDir`) | `CCMSG_DATA_DIR`、`XDG_DATA_HOME` |
| HTTP の待ち受け | `127.0.0.1:8642,[::1]:8642` (`packages/protocol/src/index.ts:75`) | `CCMSG_HTTP_BIND` |
| `ccmsg_url` | `CCMSG_HTTP_ALLOW_ORIGIN`、次に `allowed-origins.json` の先頭 (`packages/daemon/src/http.ts` の `webuiUrlsOf`) | `CCMSG_HTTP_ALLOW_ORIGIN` |
| 添付 | OS のユーザ別 TMPDIR の `claude-ccmsg-<uid>/` | 専用の変数は無い |
| launchd のラベル | 固定 (`packages/cli/src/service.ts:43`)。この環境では登録されていない | 無い |

- HTTP の bind に失敗した daemon は、`failed to bind http` をログに書いて起動を続ける (`packages/daemon/src/server.ts:7389-7406`)。既定の port が使用中で bind できない daemon が起きた実例は [2026-12-10-watch-child-process](2026-12-10-watch-child-process.md) にある
- caddy は `ccmsg.*.kawaz.jp` を `127.0.0.1:8642` へ渡す (caddy-app-proxy の `Caddyfile:127-130`)。`~/bin/ccmsg-say:26` も webui の URL を直書きしている
- `~/.config/ccmsg/ccmsg-config.d.ts` は、daemon が起動のたびに自分の plugin cache のパスを指す内容で上書きする (`packages/daemon/src/config.ts:342`)
- `launch-settings/` は `--settings` に渡すファイルの置き場で、内容はプロジェクトの autoMode である。user settings には書き込まない (`packages/daemon/src/project-auto-mode.ts`)
- `permit` の `project_permissions` は、プロジェクトの設定の `permissions.allow` に書く (`packages/daemon/src/project-permissions.ts`)
- PATH は `~/.local/bin` が先で、その後に Claude Code が足した plugin の `bin/` が並ぶ。観測したセッションの PATH には ccmsg-v1 の 5 つの版の `bin/` があった
- `just install-launcher` の既定の置き先は `~/.local/bin/ccmsg` で、置き先が symlink なら上書きせずに止まる (`justfile` の `install-launcher`)。この環境の `~/.local/bin/ccmsg` は symlink である

## 4. 版の違う client と daemon

### 入れ替えの仕組み

- daemon を入れ替えるのは `ensureDaemon` を通るコマンド (`peers`、`daemon start`、`daemon restart`、`sidecar begin` など) である。自分の版が daemon の版より厳密に新しい時だけ shutdown を送り、自分の版の daemon を起こす。同じか古い時はそのまま使う (`packages/cli/src/client.ts:600-624`)
- 別に、macOS のログインが違う時の入れ替えがある。client の版が daemon の版以上の時だけ起きる (`client.ts` の `replacesDaemonForLogin`)
- `sidecar begin` は、対話セッションの開始・`/clear`・`/resume` の時に、その module 自身の plugin の `bin/ccmsg` から走る (`hooks/session-lifecycle.ts` の `sessionBegin`)
- 中継プロセス (`sidecar pipe`) と module は版を比べず、daemon も起こさない。切れたら繋ぎ直す (`hooks/module-pipe.ts`)
- `ccmsg status` は `ensureDaemon` を通らない
- protocol の major が違う hello は拒否される (`packages/daemon/src/server.ts` の `refuseOtherMajor`)。minor の違いは通し、peers の行に版を載せる (`packages/protocol/src/protocol-version.ts`)
- `hello` と `module_hello` が送る自分の情報は `ccmsg_version` と `protocol` で、plugin 名の欄は無い (`client.ts` の `helloRequest`、`module-pipe.ts` の `moduleHelloOf`)
- `[local-daemon-upgrade] contacted daemon with v… client (newer-wins)` は `justfile` の `_local-daemon-upgrade` の出力で、cache の最新版の `ccmsg peers` を 1 回実行した後に出る

### 観測

- `daemon.log` に `graceful shutdown (upgrade)` と新しい版の `listening on` が組で並ぶ。間隔は 0.3〜3.6 秒だった
- daemon 0.556.0 に、0.550.0・0.553.2・0.555.0・0.556.0 の plugin から起きた中継プロセスが同時に繋がっている

### 版の比較の結果

`compareVersions` を実行した結果と、`ensureDaemon` の条件から決まる動作。動いている daemon は 0.556.0 とする。

| client の版 | `compareVersions(client, daemon)` | 動作 |
|---|---|---|
| 0.557.0、1.0.0 | 正 | client の版の daemon に入れ替わる |
| 0.556.0 | 0 | 動いている daemon のまま |
| 0.1.0 | 負 | 動いている daemon のまま |

比較に plugin 名は入らない。

### 自動再起動の判定

- daemon は、自分のコードの `PLUGIN_KEY` で `installed_plugins.json` を引いた版と、セッションの module が名乗った版を比べる (`packages/daemon/src/auto-restart.ts:81,97-112,221`)。module がどちらの plugin かは見ない
- `PLUGIN_KEY` が `ccmsg@ccmsg` の daemon が動き、その面の `ccmsg@ccmsg` の版が高い時、版の低い `ccmsg-v1` の module で動くセッションは「古い」と判定される。ほかの条件 (main thread が 6 時間以上 idle、実行中の subagent や watch が無い等) も満たすと再起動の対象になる
- 同じ版に向けた再起動は 1 回だけで、その記録はメモリ上にある (`AutoRestartPatrol` の `#records`)

## 5. 1 つのセッションで両方が有効な時

以下はコードから導いた動作で、実測ではない。別々の plugin の hooks module が同じイベントをそれぞれ受けることを前提にしている。

### 1 回で済む物

| 物 | 根拠 |
|---|---|
| `say` の読み上げ | tool_use の id ごとに 1 回 (`packages/daemon/src/row-effects.ts` の `done`)。daemon の持つツール名と一致する側だけが対象 |
| webui からの prompt | run を古い順に 1 つずつ聞き、受け付けた所で止まる (`packages/daemon/src/user-prompt.ts:119`) |
| agy の応答の追加 | 最初に答えた run で止まる (`packages/daemon/src/server.ts:1807`) |
| subagent / teammate 宛の送信 | 最初に届けた run で止まる (`packages/daemon/src/agent-send.ts:83`) |
| 他セッションからの `send` | run ではなく Claude Code のプロセスごとに届く (`packages/daemon/src/send-message.ts` の `sendToPeer`) |
| ツールの応答 | ツールの完全名が plugin ごとに違う |

### 二重に走る物

- 会話への案内 (`hooks/guidance.ts`、最初の prompt の直前。記録の `$.store` は plugin ごとに別)、待機通知の注記 (`hooks/idle-note.ts`)、ログインの注記 (`hooks/login-note.ts`)
- `sidecar begin`、中継プロセス、facts と会話の行の送信。facts は時刻の古い物を捨て (`packages/daemon/src/session-facts.ts` の `take`)、行は uuid で既読を見分ける (`packages/daemon/src/transcript-relay.ts`)
- webui からの改名。全部の run に送る (`packages/daemon/src/session-rename.ts:146`)
- ツールの登録。8 個が 2 組になる

### 前提が崩れる物

- `watch`: daemon は 1 つのプロセスの現在の run を 1 つとし、名乗った run へ同じプロセスの登録を移す (`packages/daemon/src/watch-registry.ts` の `movedTo`)。前の run は module の読み込み直しで終わったものとして扱うが、2 つの plugin では前の run も生きている
- model / effort の 1 回だけの上書き: prompt を受けた module だけが持つ。セッション全体の上書きは全部の run に送られ (`packages/daemon/src/request-override.ts` の `sendRequestOverride`)、両方の module が `turn.step` で自分の持つ値を重ねる (`hooks/request-override.ts` の `overriddenStep`)。どちらの値が残るかは hook の入れ子の順による (推測)
- イベントサンプル: 両方が `~/.local/state/ccmsg/sessions/<sid>.event-samples/` に書く。除外するのは自分の中継の通信だけなので、もう一方の中継の通信はサンプルに入る (`hooks/event-samples.ts`、`hooks/module-pipe.ts` の `seenOnPipe`)

### issue の見立てとの差

- 「同じ発言を 2 回記録・配送する」: コード上は上の表の仕組みで 1 回になる
- 「セッション開始の案内が 2 回入る」: 2 回入るが、時点は session.start ではなく最初の prompt の直前である

## 6. セッションをまたぐ配送

### daemon を共有している時

- `send` と `peers` の対象は、Claude Code の `sessions/<pid>.json` と、module が名乗った run の有無で決まる (`packages/daemon/src/send-message.ts`、`packages/daemon/src/server.ts` の `peerDeps`)。セッションの識別は session_id と中継プロセスの親プロセスで、plugin 名は使わない (`server.ts` の `nameModuleRun`)
- 届く封筒は `ccmsg:<session_id>` で、plugin 名を含まない

ツール名の照合を実行した結果:

| 入力 | `ccmsgSayText` | `ccmsgSendCall` |
|---|---|---|
| `mcp__ccmsg-v1__*` | 本文を返す | 本文と session_id を返す |
| `mcp__ccmsg__*` | `null` | `null` |

動いている daemon と名前の違う側のセッションでは、次のようになる (コードから)。

- `say`: module は daemon に聞かずに「読み上げを依頼した」と返す (`hooks/tools.ts:217-221`)。daemon は行を say と認識しないので、読み上げも webui の 🔔 も出ない
- `permit`: 音声が鳴らず、transcript から依頼を見つける処理にも載らない (`packages/daemon/src/permit-state.ts:288,309`)。webui の操作が引くのもこの記録である (`packages/daemon/src/server.ts:4766,4790,4821,4890,4926`)
- `comment_reply`・`send`・`agy` の行: webui で専用の表示にならない
- 過去の会話の行も同じ照合を通るので、名前を替えた daemon と webui では、過去の `mcp__ccmsg-v1__*` の行が専用の表示にならない

### state を分けた時

- 相手の module は自分の daemon に名乗っていないので、送信は `no_module` になる
- 既定の state dir の daemon は `~/.claude*` の全部の面を対象にする。`CCMSG_STATE_DIR` で既定と違う場所にした daemon は、`CCMSG_CLAUDE_CONFIG_DIRS` で指定しない限り、名乗ってきたセッションだけを対象にする (`packages/daemon/src/agents.ts` の `servedConfigDirs`)。その daemon の `peers` には相手側のセッションが出ず、送信は `ended` になる

## 7. リポの外で名前が現れる所

`~/.local/share/repos/github.com/` の複数 owner のリポを、gitignore を尊重して検索した (このリポは除く)。`ccmsg-v1` か `claude-ccmsg` が出るのは 136 ファイルで、大半は `claude-ccmsg` を出典として挙げる docs である。`ccmsg-v1` が出るのは 10 リポの 18 ファイル (md 15、json 2、ts 1)。

動作や手順に関わる物:

| 場所 | 内容 |
|---|---|
| claude-rules-personal の `for-all/plugins.json:4` | 全面に入れる plugin の宣言 (`kawaz/claude-ccmsg`、`ccmsg-v1@ccmsg-v1`)。`just plugins-setup` が読む。issue に記載なし |
| claude-rules-personal の `repos_mapping.local.json` (gitignore 対象) | bare 面に入れる plugin の宣言。`repos_mapping.example.json:23,26` にも同じ項がある。issue に記載なし |
| claude-rules-personal の `reference/session-state/handoff.md:72,126` | `mcp__ccmsg-v1__send` を使う手順 |
| 業務用リポの runbook 1 件 | `mcp__ccmsg-v1__launch` と `ccmsg-v1:ccmsg` を使う手順 (`launch` は現行のツールに無い) |
| caddy-app-proxy の `public/links.json:30-32` | リポのパスと URL |
| sandbox-jev の `justfile:19` | リポ名の一覧 |
| `~/.config/ccmsg/project-auto-mode.json` | キー `repo:github.com/kawaz/claude-ccmsg` |
| `~/bin/claude-ccmsg-v1` | `plugins/cache/claude-ccmsg/` を探すスクリプト。personal の `plugins/cache/` にそのディレクトリは無い |

- `~/bin/itumono-run-claude.sh:155,172` と `~/bin/ccmsg-ctl.zsh` は PATH の `ccmsg` を呼ぶ
- `~/bin/claude-plugin-update.sh` は、`~/.claude*/settings.json` のある全部の面で、有効な plugin を全部更新する
- sandbox-jev には gitignore 対象の実験データに約 970 ファイルある
- Claude Code のメモリは 8 プロジェクトの 25 ファイルに出る
- 各プロジェクトの `.claude/settings*.json` の `permissions.allow` に `mcp__ccmsg-v1__*` が 8 件ある (`agy` 3、`watch` 2、`session` 2、`send` 1)

## 8. `ccmsg` という名前の席に残る物

### `~/.local/state/ccmsg/`

コードがそのパスを読み書きするかで分けた。

| 区分 | 物 |
|---|---|
| 今の daemon・module・CLI が使う | `daemon.sock`、`daemon.pid`、`daemon.lock`、`daemon.log`、`daemon.log.1`、`trace.jsonl`、`trace.jsonl.1`、`sessions/`、`agy/`、`agy-models.json`、`watch/`、`login-sessions/`、`launch-settings/`、`permit-state.json`、`say-read.json`、`bookmarks.json`、`userscript.js` |
| 開発用 (`scripts/verify-cwd.ts` と verify skill が使う) | `tmp-test-trusted-dirs/` |
| v2 の物 | `.claude-personal-2f49b514/`、`.claude-emrd-17631c4f/`、`.claude-bare-0396450b/`、`.codex-af342d16/` (中のファイルの最終更新はどれも 2026-11-06 15:01)、`config/` (2026-10-01) |
| 現行のコードに参照が無い物 | `sidecars/` (26 個。[DR-0071](../decisions/DR-0071-module-pipe-connection.md) で廃止した受け口)、`last-live-sessions.json`、`say-shim` |
| v2 と名前が重なる物 | `service.log`。v2 の launchd ジョブの出力先で、最終更新は 2026-11-06。現行の `ccmsg service` も同じ名前を使う (`packages/cli/src/service.ts:182`) |

- この state dir の socket を開いているプロセスは、現行の daemon だけだった (`lsof -U`)
- `.claude-personal-2f49b514/` (17M) には `auth/`、`entry.token`、`dumps/`、`inbox.jsonl` (2 行)、`plugins/claude` (v2 の plugin 1.3.0) などがある。`auth/` と `entry.token` の中身は読んでいない
- personal と emrd の marketplace `ccmsg` は、それぞれ `.claude-personal-2f49b514/plugins/claude` と `.claude-emrd-17631c4f/plugins/claude` を指している

### そのほかの場所

- `~/.config/ccmsg/` の v2 の物: `config_v2.ts`、`ccmsg-config_v2.d.ts`、`endpoints.json`、`instances/`、`supervisor.json`
- `~/.local/share/ccmsg/`: `rooms/` は現行の daemon は読み書きしない (`packages/protocol/src/paths.ts` の冒頭)。`webhook-llm-gateway.token` は現行の `config.ts` が参照している
- `~/Library/LaunchAgents/com.github.kawaz.ccmsg.plist.disabled-20261106`: v2 の `daemon supervise` のジョブ (無効化済み)
- caddy-app-proxy の `Caddyfile` に v2 の instance ごとの経路が残る

## 9. 面で有効な plugin を外から読む手段

Claude Code 2.1.358 の `claude plugin list --json` は、入っている plugin ごとに `id`・`version`・`scope`・`enabled` を返す。隔離した `CLAUDE_CONFIG_DIR` に `ccmsg-v1@ccmsg-v1` と `ccmsg@ccmsg` (中身は manifest のみ) を user scope で記録し、`enabledPlugins` を書く場所を変えて `enabled` を読んだ結果:

| `enabledPlugins` を書いた場所 | `ccmsg-v1` | `ccmsg` |
|---|---|---|
| user の `settings.json` で `ccmsg-v1` だけ有効 | true | false |
| user の `settings.json` で `ccmsg` だけ有効 | false | true |
| user は `ccmsg-v1`、cwd の `.claude/settings.json` で `ccmsg` だけ有効 | false | true |
| user は `ccmsg-v1`、cwd の `.claude/settings.local.json` で `ccmsg` だけ有効 | false | true |
| user は `ccmsg-v1`、コマンドの `--settings` で `ccmsg` だけ有効 | false | true |
| どこにも書かない | false | false |

- 有効な plugin は config dir だけでなく cwd と起動時の `--settings` でも変わる。別のプロセスから読む時、相手のセッションの起動コマンドが渡した `--settings` は結果に入らない
- 設定で無効にしても、`installed_plugins.json` の記録は残る
- 個人面の実 config dir での 1 回の実行は 0.6 秒だった

## 確かめられなかった事

- 2 つの plugin を同じ面・同じセッションに実際に入れた時の挙動 (§5 の全部、§6 の配送)
- 同じ名前 `ccmsg` の marketplace を directory から github へ替える時の Claude Code の挙動
- v2 の marketplace が指すディレクトリを先に消した時の `claude plugin marketplace update` の挙動
- plugin 名 `ccmsg` で `claude plugin validate` が通るか。[過去の記録](../issue/archive/2026-10-08-plugin-name-reserved-by-validate.md) にある予約名の規則には当たらず、v2 の plugin がこの名前で入っていた
- `ccmsg-v1` を uninstall した時に、その cache のコードで動いている daemon がどうなるか。使われなくなった版のディレクトリが 14 日後に消えることは [2026-11-25-plugin-cache-versions](2026-11-25-plugin-cache-versions.md) にある
- セッションごとの有効・無効の切り替え。`--settings` でインストール済みの plugin を無効にした記録はある ([2026-11-05-relay-gave-up](2026-11-05-relay-gave-up.md))。`~/bin/itumono-run-claude.sh` のコメントは「`--settings` は後の 1 つしか効かない」とし、ccmsg の起動はそれを autoMode に使っている。両者を合わせた時の挙動は見ていない

## 共有する場合と分ける場合の事実

| 観点 | daemon と state を共有 | `CCMSG_STATE_DIR` 等で分ける |
|---|---|---|
| 必要な変更 | 既定のパスが同じなので、何も変えなければこの形になる | state・HTTP の port・`ccmsg_url`・caddy の経路・`ccmsg-say` の URL・`allowUnixSockets` がそれぞれ別の設定 |
| 新旧の間の `send` / `peers` | 通る | 通らない |
| `say`・`permit` の音声と記録・webui の専用表示 | 動いている daemon と名前の違う側で効かない | それぞれの daemon の側で効く |
| 動く daemon | 版の大小で決まり、plugin 名は見ない | それぞれ |
| protocol | 2 つのリポで別々に変えると、同じ番号が違う内容を指しうる。major が違えば片側が拒否される | それぞれ |
| コメント・キュー・ブックマーク・既読・permit の状態 | 同じファイルを使う | 別のファイルになる |
| 設定 `~/.config/ccmsg` | 同じ | `CCMSG_CONFIG_DIR` を別に指定しなければ同じで、`ccmsg-config.d.ts` は後から起動した daemon が上書きする |

どちらの形でも同じ事実:

- 新しいツール名は、`permissions.allow` の `mcp__ccmsg-v1__*` に一致しない
- 新しい plugin の `$.store` は空から始まるので、続きから開いた会話には案内がもう一度入る
- `for-all/plugins.json` と `repos_mapping.local.json` に `ccmsg-v1@ccmsg-v1` がある間、`just plugins-setup` は未導入の面にそれを入れる
