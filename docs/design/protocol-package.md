# protocol-package: packages/protocol の構成

## コンテキスト

`packages/protocol` は、daemon・CLI・webui・hooks module が共有する「外部境界の JSON スキーマ」をまとめるパッケージである。プロセスをまたいで読み書きされるデータ構造 (wire のリクエスト / レスポンス / push、サイドカーのリクエスト / レスポンス、Claude Code の transcript や各種ファイル、hook の stdin、ccmsg が書き別プロセスが読むファイル) はここに定義し、読み手と書き手で同一スキーマを共有する。単一パッケージ内でのみ読むデータ (daemon の設定ファイル、webui の localStorage など) は各パッケージ側に置く ([DR-0038](../decisions/DR-0038-json-is-parsed-by-schema.md) §3)。あわせて、両端で一致させる必要がある定数・パス解決・小規模な文法 (検索クエリ等) もここに置く。

この文書は [README-ja.md](../../README-ja.md) の「ディレクトリ構成」における `protocol/` を補足する。ファイル単位の詳細は各ファイルの冒頭コメントを正本とする。

## アーキテクチャと依存境界

```mermaid
flowchart TB
  subgraph Consumers["利用パッケージ"]
    Daemon["daemon"]
    CLI["CLI"]
    WebUI["webui"]
    Hooks["hooks module (bundle)"]
  end

  subgraph Protocol["packages/protocol"]
    Index["index.ts (全 re-export / 共通定数)"]
    subgraph BundleSafe["hooks bundle 境界 (valibot + protocol 内のみ)"]
      Core["基盤: parse.ts / json-value.ts"]
      Sidecar["サイドカー・tool: sidecar / peer-tools* / request-override / event-samples / launch / session-tool"]
      SubShared["その他のサブパス: agy / comment-reply / nothing-to-reply / permit-request / landed-prompts / module-op / protocol-version / session-files"]
    end
    Wire["wire: request-* / response-* / stream-event / frame / session-status / userscript / project-auto-mode"]
    CCFiles["Claude Code 由来: transcript-* / agent-meta / workflow-run"]
    CcmsgFiles["ccmsg ファイル・HTTP: allowed-origins / say-dictionary / attachment-upload / paths"]
    Utils["共通ユーティリティ: search-query / file-search-query / webui-url / tree-order / version* / config-migration / ccmsg-address / ccmsg-direct-transcript"]
  end

  Daemon --> Index
  CLI --> Index
  WebUI --> Index
  Hooks -->|"サブパス import"| BundleSafe
  Index --> BundleSafe
  Index --> Wire
  Index --> CCFiles
  Index --> CcmsgFiles
  Index --> Utils
  Wire --> Core
  Sidecar --> Core
  CCFiles --> Core
  CcmsgFiles --> Core
```

`src/index.ts` は全ファイルを re-export し、daemon・CLI・webui は `@ccmsg/protocol` から import する。hooks module (`hooks/` の `register.ts` とその依存) だけは bundle サイズを絞るため、`packages/protocol/package.json` の `exports` にあるサブパスから import する。hooks が import しているのは `parse`・`sidecar`・`peer-tools`・`peer-tools-text`・`request-override`・`event-samples`・`session-tool`・`agy`・`comment-reply`・`nothing-to-reply`・`permit-request`・`landed-prompts`・`module-op`・`protocol-version`・`session-files`・`json-value` の 16 個 (`hooks/*.ts` のうちテストを除く)。ルートの `@ccmsg/protocol` からは型のみを `import type` で参照し (`module-pipe.ts`・`transcript-push.ts`)、bundle には含まれない。`index.ts` 自体は系統をまたぐ定数 (`ADMIN_ID`、各種上限値・既定値、`ErrorCode`) と `Identity` 型を持つ。

## ファイルの系統

### 基盤部品

| ファイル | 役割 / スキーマ | 利用側 |
|---|---|---|
| `parse.ts` | 境界パースの基盤。`parseWith` (唯一 `unknown` を受ける関数)、`Parsed<T>` / `ParseFailure`、`Output<S>` (スキーマ出力を深く readonly にした型)、`jsonText(S)` / `JsonTextSchema` (JSON 文字列をスキーマ込みでパース)、`otherThan` (未知の判別値を受ける)、`errorText` (`catch` 値を文字列化) | 全スキーマと全境界 |
| `json-value.ts` | 任意の JSON 値 (`JsonValueSchema` / `JsonObjectSchema`、型 `JsonValue` / `JsonObject`)。中身が動的に決まる値 (tool の input、未知の種類の余剰 field など) に使う | transcript 系スキーマ、表示側 |

### wire (daemon と client の間、[DR-0003](../decisions/DR-0003-wire-protocol.md))

1 行 1 JSON。client がリクエストを書き、daemon がレスポンスと push を書く。リクエストは `op` で判別する variant で、話題別ファイルに分割したスキーマを `request.ts` / `response.ts` が集約する。

| ファイル | 役割 / スキーマ | 主な読み手 |
|---|---|---|
| `request.ts` | リクエスト 1 行。`RequestBodySchema` (`op` variant)、`RequestEnvelopeSchema` (`request_id`)、`Request` / `RequestOp` / `REQUEST_OPS`、行パーサ `readRequest` (daemon と protocol major が異なる hello は `other_major_hello` として分離) | daemon |
| `request-sessions.ts` | セッション関連リクエスト: `hello` (同一 major 用と、他 major を拒否するための最小形) `subscribe` `peers` `notify` `say_read` `send_message` `peer_list` `dir_tree` `session_launch` `session_tool` `session_launcher_config` `session_kill` `session_restart` `session_rename` `watch_user_abort` `user_prompt` `user_message` `request_override` `turn_abort` `sidecar_reply` `module_hello` `session_facts` `session_env` `session_search` `fork_origin` `session_dump_file` `session_dump_adjust` `agents` `session_status` `session_status_subscribe` `session_status_unsubscribe` `session_errors` | daemon |
| `request-files.ts` | ファイル操作リクエスト: `fs_list` `fs_read` `fs_read_external` `fs_list_workspace` `fs_read_workspace` `fs_create` `fs_delete` `fs_edit` `fs_stat_batch` `fs_find` `sandbox_grant` `sandbox_grant_svg` `sandbox_revoke` | daemon |
| `request-transcripts.ts` | transcript リクエスト: `transcript_read` `transcript_subscribe` `transcript_unsubscribe` `client_trace` | daemon |
| `request-host.ts` | daemon・ホスト関連リクエスト: `ping` `shutdown` `translate` `llm_usage` `llm_stats` `llm_status` `claude_update` | daemon |
| `userscript.ts` | webui ユーザスクリプト ([DR-0057](../decisions/DR-0057-webui-userscript.md)): `userscript_read` `userscript_write` `userscript_load` `userscript_delete` のリクエスト / レスポンス、ソース長上限 | daemon、webui |
| `project-auto-mode.ts` | プロジェクトごとの autoMode ([DR-0063](../decisions/DR-0063-project-auto-mode.md)): `project-auto-mode.json`、`project_auto_mode_read` `project_auto_mode_write` `auto_mode_defaults_read` のリクエスト / レスポンス、`ev: "project_auto_mode"`、user settings と `claude auto-mode defaults` のリスト読取、項目・settings サイズ上限 | daemon、webui |
| `response.ts` | レスポンス定義。`RESPONSE_SCHEMAS` (op → 成功レスポンススキーマ)、`ErrorResponseSchema` (`ok: false`)、`ResponseOf<Op>` / `ReplyOf<Op>` | CLI、webui (`frame.ts` 経由) |
| `response-sessions.ts` / `response-files.ts` / `response-transcripts.ts` / `response-host.ts` | リクエストと同じ話題分割による op ごとの成功レスポンス | CLI、webui |
| `session-status.ts` | transcript・周辺ファイル・hooks module の事実を daemon が集約したセッション状態 (`SessionStatusSnapshotSchema`: TODO・workflow・background・context 使用量・agent tree・外部ファイル・API エラー・tool `watch` の登録 (`WatchStatusSchema`) と通知の項目)。`session_status` 系レスポンスおよび `ev: "session_status"` の本体 | webui (daemon が生成) |
| `watch-notice.ts` | tool `watch` の module が会話に足した文 (出力・失敗・復旧・終わり) を transcript から読み戻す `readWatchNotice` ([DR-0077](../decisions/DR-0077-watch-tool.md) §12)。文の種類は `watch.ts` の文を書く関数から導く。hooks module の bundle に入れないため `watch.ts` と分ける | daemon (Status の fold) |
| `stream-event.ts` | subscribe 済み接続へ daemon が送る push (`ev` variant、`StreamEventSchema`) | CLI、webui |
| `frame.ts` | daemon 出力の 1 行を読む `readDaemonFrame`。push とレスポンスを判別し、レスポンスは op を知る呼び出し元が `reply(op)` で該当スキーマを適用する (行自体には op 名が含まれないため) | CLI、webui |

op とレスポンススキーマの対応は `RESPONSE_SCHEMAS` を正本とする。同一形式を返す op は同じスキーマを参照する (`fs_read_external` / `fs_read_workspace` → `fs_read`、`fs_list_workspace` → `fs_list`、`session_status_subscribe` → `session_status`)。

### サイドカー ([DR-0035](../decisions/DR-0035-user-input-via-composer-fill.md) §3)

hooks module は実行時に外部 import できないため、この系統のファイルは valibot と同じ制約を満たす protocol 内ファイル (`parse.ts` 等) だけを import し、bundle して利用する。

| ファイル | 役割 / スキーマ | 主な読み手 / 利用側 |
|---|---|---|
| `sidecar.ts` | daemon が hooks module の中継プロセスの接続へ送るリクエスト (`SidecarRequestSchema`: `describe` / `prompt.send` / `session.facts` / `agent.append` / `agent.send` / `request.override` / `turn.abort` / `session.rename`) と hooks module のレスポンス (`SidecarReplySchema`、`sidecarReplySchema(result)`)、パーサ `readSidecarRequest`、run id (`SidecarRunIdSchema` / `sidecarRunId`)、Claude Code から取得したセッション事実 (`SessionFactsSchema`) | リクエストは hooks module が読み、レスポンスとセッション事実は hooks module が中継プロセスの接続 (DR-0071) で送り daemon が読む。run id は hooks module が生成し daemon (`module_hello`) が読む |
| `watch-child.ts` | hooks module と watch の子プロセス (`ccmsg sidecar watch`、[DR-0077](../decisions/DR-0077-watch-tool.md) §15) の間の行: 依頼 (`WatchChildRequestSchema`: `start` / `stop` / `sent` / `forget`)、`start` が運ぶ message の選択 (`WatchChildMatchSchema`)、出来事 (`WatchChildEventSchema`: `started` / `message` / `after` / `exit` / `start_failed` / `refused`)、状態のファイルのパス (`watchStatePath`)、`CCMSG_WATCH_STATE`、32 KiB / 5 MiB / 60 秒 / 標準エラーの先頭の上限 | 依頼は CLI (`ccmsg sidecar watch`) が読み、出来事は hooks module が読む (段 3) |
| `peer-tools.ts` | plugin 名 (自分の名前と、受け付ける名前 `CcmsgPluginNameSchema`)、完全名の照合 (`isCcmsgTool` / `mayCallCcmsgTool`)、`installed_plugins.json` のキー (`ccmsgPluginKey`)。ccmsg の tool (`send` / `say` / `peers`、[DR-0039](../decisions/DR-0039-all-mods-and-typed-tools.md) §3) の名前と入力 (`session` は名前のみで入力は `session-tool.ts`)、hooks module が daemon へ送る `send_message` / `peer_list` (中継プロセスの接続、DR-0071) とそのレスポンス | hooks module、CLI、daemon、webui |
| `peer-tools-text.ts` | tool 結果としてモデルへ渡す文面の生成と、transcript 読み手 (webui、dump) が `send` 結果を読み戻す処理。生成と読戻を 1 か所に集約 | hooks module、daemon、webui |
| `request-override.ts` | webui から main thread の model / effort を上書きするスキーマ ([DR-0041](../decisions/DR-0041-request-model-effort-override.md)): `RequestOverrideSchema` (launch と共通語彙)、merge patch (`RequestOverridePatchSchema`)、対象 (`RequestOverrideTargetSchema`: `session` / `once`)、適用状態 (`RequestOverrideStateSchema`、facts と push で運搬)、`patchOverride` / `overrideInForce` / `overrideModel` | daemon、webui、hooks module |
| `event-samples.ts` | hooks module が全 event (`*`) から収集する見本の保存の規則 ([DR-0070](../decisions/DR-0070-mods-event-samples.md)): 保存先 (`eventSamplesDirName`・`eventSamplesKindFile`)、行 (`eventSampleLineText`・`EventSampleLineSchema`)、保持ルール (`keptSamples`: 10 件・2MB・最新 2 件、`kindFileWrite`: 追記か書き直しか)、`http.fetch` の切り詰めと認証のヘッダの値の置き換え (`cutHttpFetch`・`eventOfKind`)、古い版の module の形式 (`EventSampleSchema`) と `event_samples` のリクエスト / レスポンス | hooks module、daemon |
| `launch.ts` | セッション起動 ([DR-0018](../decisions/DR-0018-session-launcher.md) §3) の入力 (`LaunchFieldsSchema` / `LaunchInputSchema`、claude のオプションの組み合わせの検査)、起動コマンド stdin 用スキーマ (`LaunchCommandInputSchema`)、`session_launch` レスポンス (`SessionLaunchResponseSchema`)、`launchErrorText` | daemon、webui、hooks module (`session-tool.ts` 経由) |
| `session-tool.ts` | tool `session` ([DR-0078](../decisions/DR-0078-session-tool.md)) の入力 (`SessionFieldsSchema`、op ごとの検査 `readSessionCall`、`SESSION_RESUMED_PROMPT`)、op `session_tool` の call (`SessionCallSchema`) とレスポンス (`SessionToolResponseSchema`)、結果・拒否・遅れた結果の文 | daemon、hooks module (tool `session`) |

### Claude Code 由来のファイル・コマンド出力

外部ツール (Claude Code) が生成するデータ構造であり、ccmsg が使用するフィールドのみを定義する。

| ファイル | 役割 / スキーマ | 主な読み手 |
|---|---|---|
| `transcript-row.ts` | transcript の 1 行 (`TranscriptRowSchema`: `type` variant + Other) と部分投影 (`TranscriptRowHeadSchema`、uuid / cwd / timestamp の `*LineSchema`) | daemon、webui |
| `transcript-content.ts` | message の content ブロック (`ContentBlockSchema`)、tool_result 内ブロック、tool ごとの `tool_use` 入力 (`ToolUseSchema`: `name` variant + Other)、`tool_use` からのファイルパス抽出 | daemon、webui |
| `transcript-attachment.ts` | `attachment` 行の中身 (`AttachmentSchema`: `type` variant + Other) と turn の出どころ (`OriginSchema`)、Other から読む plugin の note (`PluginNoteAttachmentSchema`・`pluginNoteTexts`) | daemon、webui |
| `transcript-tool-result.ts` | 行の `toolUseResult` を tool ごとに読むスキーマ (Agent / SendMessage / Task* / Monitor / Bash / Read 等) | daemon、webui |
| `agent-meta.ts` | spawn された agent の `subagents/agent-<agentId>.meta.json` | daemon |
| `session-files.ts` | Claude Code の `sessions/<pid>.json` (`ClaudeSessionFileSchema`)。同ファイルに ccmsg 側の `sessions/<sid>.json` (下表) も配置 | CLI、daemon |
| `workflow-run.ts` | workflow run の状態ファイル `workflows/<runId>.json` と実行ログ `journal.jsonl` の行 | daemon |

### ccmsg 自身のファイルと HTTP レスポンス

ccmsg 自身が書き出して別プロセスが読むデータ構造。両端が ccmsg であるため、Claude Code 由来と異なり使用フィールドだけには絞らない。

| ファイル | 役割 / スキーマ | 主な読み手 |
|---|---|---|
| `session-files.ts` | `ccmsg sidecar begin` が書く `<state dir>/sessions/<sid>.json` (`SessionStateFileSchema`) | CLI |
| `allowed-origins.ts` | `<config dir>/allowed-origins.json` | CLI (`ccmsg origins`)、daemon |
| `say-dictionary.ts` | `<config dir>/say-dictionary.tsv` の行 (`word<TAB>読み`) と発声前のテキスト置換 ([DR-0045](../decisions/DR-0045-say-speaks-in-tool-shown-from-transcript.md) §6)。手編集しやすいよう TSV 形式。行パース・同梱辞書との重ね合わせ・置換は純関数としてここに置き、ファイル読込と発声は daemon が担う | daemon (say の `tool_use` と許可依頼の音声) |
| `attachment-upload.ts` | `POST /attachment` のレスポンス (multipart HTTP のため wire レスポンスとは別系統) | webui |
| `paths.ts` | state / config / data 各ディレクトリの解決 (`resolvePaths` 等) | CLI、daemon |

### 共通ユーティリティ・定数

| ファイル | 役割 | 利用側 |
|---|---|---|
| `version.ts` | `VERSION` (ルート `package.json` の版)。`protocol-version.ts` を re-export | CLI、daemon、webui |
| `protocol-version.ts` | `PROTOCOL_VERSION` (`{ major, minor }`、更新規約は [DR-0002](../decisions/DR-0002-daemon-supervision.md) §4)、`UNANNOUNCED_PROTOCOL_MAJOR`、hello が名乗る版の読取 (`claimedProtocol`) と整形 (`formatProtocol`)。リリース版更新で bundle が変わらないよう `version.ts` と分離されており、hooks module に bundle される | CLI、daemon、webui、hooks module |
| `version-compare.ts` | `compareVersions` (daemon の版不一致の判定) | CLI、webui |
| `config-migration.ts` | data dir に残存した設定ファイルを config dir へ移行する起動時処理 | CLI、daemon |
| `search-query.ts` | transcript 検索窓のクエリ文法 | daemon、webui |
| `file-search-query.ts` | Files ペインのパス検索 (`fs_find`) のクエリ文法。daemon の探索と client の照合で解釈を一致させるため共有 | daemon、webui |
| `webui-url.ts` | 外部から webui を開くリンクの path 生成 (`sessionHref`、`timelineHref`、`TimelineFilter`、[webui-url-grammar](./webui-url-grammar.md))。webui 遷移時と daemon が発声コマンドへ渡す `url` ([say-command](./say-command.md)) で共有。読戻は webui の `locator.ts` | daemon、webui |
| `tree-order.ts` | `compareTreeOrder` (ファイルツリーの兄弟順: ディレクトリ優先、次いで名前の codepoint 順)。daemon の `fs_list` と webui の Files ペインで共有 | daemon、webui |
| `ccmsg-address.ts` | 封筒の `from` に付与する `ccmsg:` 接頭辞 (`DIRECT_ADDRESS_PREFIX`、[DR-0039](../decisions/DR-0039-all-mods-and-typed-tools.md) §3) と session id の形式判定 (`isSessionIdShape`) | CLI、daemon |
| `ccmsg-direct-transcript.ts` | transcript 内の ccmsg 直送 (配送封筒、`send` tool 呼び出し、agent の `ccmsg post` / `reply` / `notify` Bash 呼び出しと結果、PushNotification) の認識および daemon 封筒の描画。生成と読戻を 1 か所に集約 | daemon、webui |

## 読み方の規則 (全系統共通)

- **単一定義**: データ構造はスキーマで 1 度だけ定義し、型は `Output<typeof Schema>` で導出する。同じ形を手書きの `interface` で重複定義しない。スキーマはモジュール最上位で 1 回だけ生成する
- **境界での即時パース**: 外部入力は受け取った境界で `parseWith(Schema, input)` に通す。JSON テキストなら `jsonText(Schema)` で 1 段でパースする。戻り値は `Parsed<T>` で、失敗は例外ではなく値 (`{ ok: false, failure }`) として扱う。失敗時の振る舞い (エラー返却・行スキップ・劣化表示) は境界ごとに決める
- **object スキーマの使い分け**: 構造の所有者に従って選ぶ
  - Claude Code 由来 (transcript、meta.json、`claude agents`、`sessions/<pid>.json`、workflow、hook の stdin): `v.looseObject` で必要なフィールドのみ定義し、余剰フィールドは透過させる。必須にするのは実機で必ず存在するフィールドのみ
  - ccmsg 自身の wire とファイル: `v.object`。宣言済みフィールドの型不一致は失敗とし、未宣言フィールドは出力から落とす (拒否はしない)。両端が同一ホストで同時に更新され、異なる protocol major の client は hello の `protocol` で拒否するため ([DR-0002](../decisions/DR-0002-daemon-supervision.md) §4、`request.ts` 冒頭コメント)
  - `v.strictObject`: 未知のフィールド自体が送信側の誤りとなる箇所のみ (サイドカーの `describe` の空 args 等)
- **拡張される variant の扱い**: 将来種類が増える variant (transcript の行・ブロック・attachment・tool、workflow の entry) は、最後の option の判別値を `otherThan(既知の名前)` にして未知の種類を Other として受ける。既知の種類で構造が壊れている場合は失敗させ、Other に逃がさない。判別には `isKnown*` (`isKnownTranscriptRow`、`isKnownContentBlock`、`isKnownToolUse`、`isKnownAttachment` 等) を使う
- **不変性**: パース結果は深く readonly (`Output<S>`) とする。直接書き換えず必要なオブジェクトを新しく組み立て、任意キーでの動的参照を避ける
- **型安全性**: `as` (`as const` を除く)・`any`・非 null アサーション `!` は禁止 ([DR-0038](../decisions/DR-0038-json-is-parsed-by-schema.md) §5)。`unknown` を扱うのは `parseWith` の引数と `catch` の束縛のみ

## 新しいスキーマを追加するとき

1. **配置先の判断**: 2 つ以上のパッケージ (hooks module を含む) が読み書きするなら `packages/protocol`、単一パッケージ内のみならそのパッケージに置く
2. **ファイルの選択**: 既存の系統に収まるなら該当ファイルに追加する。wire の op を追加する場合は対応する `request-*.ts` と `response-*.ts` に定義し、`request.ts` の op 一覧と `response.ts` の `RESPONSE_SCHEMAS` に登録する (`RESPONSE_SCHEMAS` は全 op の網羅を型検査している)
3. **object の選択**: 外部プログラム所有なら `looseObject`、ccmsg 所有なら `object`、未知フィールドをエラーとして弾く必要がある場合のみ `strictObject`
4. **Other の有無**: 外部プログラムが種類を増やす variant なら `otherThan` + `isKnown*` で Other を受け、ccmsg 管理の variant なら受けない (未知の種類は失敗)
5. **bundle 制約**: hooks module が参照するスキーマは、valibot と protocol 内の他スキーマ以外を import しない

## 制約 / 前提

- valibot 1.x を採用している ([DR-0038](../decisions/DR-0038-json-is-parsed-by-schema.md) §2)。`Output<S>` で深い readonly を自前定義しているのは、valibot の `v.readonly()` が 1 段しか効かず variant の option に pipe を付けられないため
- スキーマファイルは hooks module (`hooks/`) で bundle できるよう、valibot と protocol 内ファイル以外を import しない。例外は Node API を使う `paths.ts` / `config-migration.ts` と `package.json` を読む `version.ts` で、これらは hooks module からは参照しない
- wire は同一ホスト上の daemon と client が一緒に更新される前提 ([DR-0002](../decisions/DR-0002-daemon-supervision.md) §4)。protocol バージョン (`major.minor`) の差異は hello の `protocol` で 1 度だけ判定する (major 不一致は拒否、minor 不一致は受け入れて `PeerInfo.protocol` で公開する)

## 関連

- [README-ja.md](../../README-ja.md) — ディレクトリ構成
- [DR-0038](../decisions/DR-0038-json-is-parsed-by-schema.md) — スキーマによるパース規則、配置先 (§3)、型水準 (§5)、不変性 (§6)
- [DR-0003](../decisions/DR-0003-wire-protocol.md) — wire protocol
- [DR-0035](../decisions/DR-0035-user-input-via-composer-fill.md) — サイドカーと hooks module
- [DR-0076](../decisions/DR-0076-remove-room-code.md) — room の機能の削除
