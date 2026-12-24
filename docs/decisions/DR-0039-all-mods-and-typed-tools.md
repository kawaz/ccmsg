# DR-0039: classic hook を全廃して hooks module 1 本に寄せ、エージェントが使う ccmsg の口を typed tool にする

- Status: Accepted (2026-10-15) — ✅ 実装済み (段 1〜6: API error を transcript の行に一本化、classic hook の全廃、typed tool `send` / `say` / `peers` と skill、最初の turn の前の案内、webui から走行中の subagent への直送、旧 op `message_send` / `address_send` と CLI の `post` / `reply` / `peers --addresses` の削除、§9 の subscribe の廃止と知らせの注入、§3 の `agent_id` 付きの送信の `$.session.send` への切り替え (2026-11-11)、§10 の teammate の待機通知への注記 (2026-11-26))。§3 の tool `launch` の状態は [DR-0018](./DR-0018-session-launcher.md) が持つ
- Date: 2026-10-15

## Context

エージェントが ccmsg を呼ぶ口は 2 種類あり、いずれも入出力に型が無い。

- **CLI**: `ccmsg post <sid>` / `ccmsg reply <mid> --to <sid>` (op `message_send`、[DR-0036](./DR-0036-retire-rooms-for-p2p.md) §1)、`ccmsg peers`、`ccmsg say`。本文をコマンド引数で渡すためクォート有無で切れ目がぶれ、長文の truncate 回避やコマンド実行 1 アクションが都度必要になる。また誰でも叩ける注入経路が残る
- **SendMessage の横取り** ([findings 2026-10-09-sendmessage-hook-for-ccmsg-addresses](../findings/2026-10-09-sendmessage-hook-for-ccmsg-addresses.md)): `to` が `ccmsg:` で始まる SendMessage を `session.send` hook で横取りし、daemon 経由で peer 注入する方式。`ccmsg:<sid>` / `ccmsg:<sid>.<pid>` / `ccmsg:path:<dir>` の綴り規約を利用者へ課し、結果文面も harness 固定で ccmsg の成否を正確に表現できず、hook の throw が harness の agent 名探索へ落ちる。エージェント向け案内も CLI help にしかない (issue `2026-10-13-agent-guidance-for-ccmsg-addresses`)

さらに plugin と Claude Code の接点も 2 本に分裂している。

- **command hook**: `hooks.json` の `SessionStart` (`startup|resume|clear|compact`) が `hooks/session-start.ts` を起動し、state file を書いて `daemon start` を detached で起こす
- **hooks module** (`composer-fill.bundle.js`): engine event (`session.start` / `session.end` / `session.measure` / `turn.start` / `turn.complete` / `prompt.submit` / `session.send`) と classic event 5 種 (`classic.SessionStart` / `classic.Stop` / `classic.StopFailure` / `classic.PostModelSwitch` / `classic.UserPromptSubmit`) を hook している ([findings 2026-10-15-mods-reference-opportunities](../findings/2026-10-15-mods-reference-opportunities.md))

2 経路は読み込み条件が異なる上、組織管理下の環境 (managed settings あり、Team / Enterprise) では組み込み `sec-default` が user tier の `classic.*` hook をスキップすると記録されている (`claude-mods/overview`、`context-notify` DR-0003)。その結果 `/clear` 後のサイドカー再起動・`prompt.send` 受付確認 ([DR-0035](./DR-0035-user-input-via-composer-fill.md) §5)・effort・API error 分類・モデル切替追従が機能しなくなる。

Claude Code 2.1.299 の実機検証 ([findings 2026-10-15-mods-event-matrix-startup-resume-clear-compact](../findings/2026-10-15-mods-event-matrix-startup-resume-clear-compact.md)) により、classic を使わず mods のみで同等の処理 (起動・`/clear`・`/resume`・`/model`・busy 中入力・初回 turn 前注入・`$.tool.register` による typed tool・`agentId` 付き `$.session.append`) が成立することを確認した。

kawaz 2026-10-15 の方針: エージェント用の口は CLI ではなく `$.tool.register` の typed tool とし、宛先解決と config dir 跨ぎは裏側で行って `ccmsg:` 接頭辞規約を利用者に課さない。`say` も typed tool にする。CLI からはエージェント向けメッセージ投入経路を外す。classic hook は全廃して mods に一本化し、module なしセッション向けのフォールバック経路は作らない。

## Decision

```mermaid
flowchart LR
  subgraph CC["Claude Code (Engine / Mods)"]
    Events["Engine Events (session.* / command.run / turn.* / prompt.submit / session.append)"]
    Tools["Deferred Typed Tools (send / say / peers / launch / permit / comment_reply)"]
  end
  subgraph Mod["hooks module (hooks/register.ts)"]
    Bus["bus (event ごとに 1 本登録)"]
    Concerns["関心モジュール群 (session-lifecycle / session-facts / prompt-send / subagents / guidance / tools)"]
    Pipe["ccmsg sidecar pipe ($.process.open)"]
  end
  subgraph Daemon["daemon (daemon.sock)"]
    Ops["op dispatch (send_message / peer_list / launch / permit / facts / user_prompt / user_message)"]
    Peer["PeerInjector (peer socket)"]
  end
  Events --> Bus --> Concerns
  Tools -->|"tool.call + valibot 検証"| Concerns
  Concerns <-->|"JSONL"| Pipe
  Pipe <-->|"UDS (DR-0071)"| Ops
  Ops --> Peer
  Ops <--> UI["webui"]
```

### 1. classic hook を全廃し、plugin の経路を hooks module 1 本にする

- `hooks.json` は `{ "modules": [...] }` のみにし、command hook の `SessionStart` (`hooks/session-start.ts`) と module 内の全 `classic.*` hook を削除する
- 従来 classic で担っていた処理は §2 の対応表に従い mods event へ移行する
- **関心ごとのモジュール分割**: `session-lifecycle` (composer 有無、session id と世代、state file)、`module-pipe` (中継プロセスと通信、[DR-0071](./DR-0071-module-pipe-connection.md))、`daemon-requests` (daemon 依頼の振り分け)、`session-facts` (main thread の model / effort / window / turn)、`subagents` (走行中 subagent、`agent.append` / `agent.send`)、`prompt-send` (webui 入力の fill・受付・下書き復元)、`guidance` (§5 の案内)、`tools` (§3 の tool)。下層に `engine`・`facts` を置き、エントリ `hooks/register.ts` は `bus` と tool 登録を呼ぶのみとする
- **`bus` による単一登録**: engine は同一 event への matcher なし重複登録を読み込まず、ネスト内で throw すると外側後続も止まる (2.1.308、[findings 2026-10-23-mods-duplicate-on-and-nesting](../findings/2026-10-23-mods-duplicate-on-and-nesting.md))。そのため `bus` が観測 event ごとに matcher なし 1 本だけを登録し、各関心を登録順に呼ぶ。各関心は自身のスキーマで入力をパースして対象判定を行い、失敗・throw はその関心のみログして隔離する。engine matcher は 1 tool 1 本の `tool.call` のみに使う
- 組織管理下でスキップされる user tier hook (`classic.*`・`prompt.context`・`prompt.attachment`・`session.compact` 等) は必須要件の前提に置かない (`session.compact` のみ §5 の案内再注入に使い、スキップ時の影響は Consequences に明記)

### 2. classic の各口の置き換え

| 従来の口 | 用途 | mods での置き換え | 根拠 |
|---|---|---|---|
| command hook `SessionStart` (`startup` / `--resume` / `--continue`) | state file 書き出しと `daemon start` | `session.start` の after から `$.process.run` で `bin/ccmsg sidecar begin` を非同期実行 (`cwd` は `$.session.root()`、`repo_root` / `branch` は begin が bump-semver で解決) | `session.start` は startup / resume / continue と hot reload で発火 (冪等化)。最初の `session.start` は await されるため待たせず起動 (detached 子生成 25〜26ms、実 `begin` は 0.28〜0.38s) |
| 同 `clear`、`classic.SessionStart (clear)` | 新 `sid` でのサイドカー再接続・事実再読込・turn idle 化・state file 更新 | `session.end` (`reason: 'clear'`) で旧世代を進め、`command.run` (`clear`) の `await next(e)` 後に `$.session.id()` を読み直して state file 更新 | `command.run` の `next(e)` resolve は新セッションの `classic.SessionStart (clear)` dispatch 後であり、`$.session.id()` は新 id (probe 2/2) |
| セッション内 `/resume` | 同上 | `command.run` (`resume`) の after で `$.session.id()` を読み直して同処理。`session.end` (`reason: 'resume'`) で旧世代を進める | `command.run (resume)` → `session.end` → `classic.SessionStart (resume)` の後に after が resolve (`session.start` は不発、probe 2/2) |
| 同 `compact`、`classic.SessionStart (compact)` | state file 書き直し・model / window 再読込 | 事実の再読込は行わない (§5 の `session.compact` のみ) | `session_id` は不変。使用量変化は次の `session.measure` で取得 |
| `classic.Stop` の `effort.level` | 本体 turn の effort | `turn.step` (`async function*` + `yield* next(e)`) で `e.agentId === undefined` の `e.effort` を取得 | request 時点で取得できるため従来より早い (effort 非対応モデルは key なし) |
| `classic.PostModelSwitch` | 切替直後の model / window 再読込 | `command.run` (`model`) の after で `$.session.model()` と `$.session.usage().context.window` を再読込 (`turn.step` の `e.model` でも取得可) | picker / 引数付き `/model` とも `command.run (model)` を通り、`classic.PostModelSwitch` 後に resolve (probe 4/4)。`config.set` は既定保存時しか発火しないため不使用 |
| `classic.UserPromptSubmit` | `prompt.send` の受付確認 (DR-0035 §5) | `prompt.submit` で `origin.kind === 'composer'` と fill 文一致を確認し、`next(e)` が `{ drop }` 以外で resolve した時点を受付とする | idle・tool 実行中 (9〜15ms)・応答 stream 中のいずれでも Enter 時点で発火し resolve (probe 2/2 + 実装確認) |
| `classic.StopFailure` の `error` / `last_assistant_message` | API error の分類と表示文 | daemon が transcript の API error 行 (`isApiErrorMessage`) から表示文と `error` 欄 (分類) を一元的に読む。module は API error を facts に含めない | mods (`session.append` door `response`) からは表示文しか取れず分類が無い。transcript 行の `error` 欄は `classic.StopFailure` の分類語彙を包含する (実測済み、open string として読む)。retry 時は尽きた最終 1 行のみ書かれる |

- `turn.*` / `turn.step` は subagent loop でも発火するため、本体事実は `agentId === undefined` に限定する
- transcript path を返す `$` API は無いため、daemon の既存解決経路 (`resolvePendingTranscripts`) を使う

### 3. エージェントが使う ccmsg の口は typed tool にする

module が `session.start` で `$.tool.register` により 6 つの typed tool を登録し、`tool.call` handler で応答する (対話セッション = composer あり限定。`-p` / SDK と codex は対象外、kawaz 2026-10-09)。handler では呼び出し元の `$.session.id()` (subagent 経由でも本体 id)、`$.session.cwd()`、subagent なら `e.agentId` を取得できる。登録は `/clear`・`/resume` 後も維持されるため `session.start` 時の 1 回で足りる (probe 各 2/2)。

| tool 名 (`mcp__<plugin>__<name>`) | 引数 | 役割と正本 |
|---|---|---|
| `send` | `{ session_id, agent_id?, text }` | セッション間送信 (`send_message`) または他セッションの subagent / teammate 宛て送信 (`agent.send`) |
| `say` | `{ text }` | ユーザへの通知・発声 ([DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md)) |
| `peers` | `{ cwd_prefix? }` | 送信候補セッション一覧 (`peer_list`、realpath 前方一致。1 セッション 1 行で `session_id` / `name` / `cwd` / module 不在注記) |
| `launch` | DR-0018 §3.7 | 別セッション起動 ([DR-0018](./DR-0018-session-launcher.md) §3) |
| `permit` | DR-0040 §1 | auto mode classifier 停止時の許可依頼 ([DR-0040](./DR-0040-permit-request-tool.md)) |
| `comment_reply` | DR-0062 §5 | TL コメントへの返信 ([DR-0062](./DR-0062-comments.md) §5) |

#### `send` の詳細仕様

- **セッション宛て (`agent_id` なし)**: daemon の `send_message` が `session_id` の生存セッションを config dir 跨ぎで解決し (面で絞らず全検出 dir + hello 申告 dir が対象)、[DR-0034](./DR-0034-peer-socket-injection.md) の peer 注入で届ける。複数 run があればすべてへ書き込み 1 つでも受理すれば成功。送り主自身への送信は `self` で拒否する。結果は「到達 / 未達理由 / 未確認」(DR-0036 §1) を model が読める文で返す
- **厳格な引数検査**: `send` に `session_id` 以外の宛先指定フィールド (`cwd` / `name` / `pid` / `cwd_prefix`) を含めた呼び出し、および `peers` に `cwd_prefix` 以外を含めた呼び出しは黙って落とさず拒否する
- **subagent / teammate 宛て (`agent_id` 指定)**: 親以外のセッションから対象 agent へ確実に話しかける経路 (kawaz 2026-11-11。同一セッション内の subagent 連絡は通常 `SendMessage` を使い、`agent_id` は `SendMessage` が使えない時の手段と description に明記)
  - 経路: daemon が対象セッションの module へ `agent.send` (`{ agentId, from, text }`) を送り、module が `$.session.send({ to: { agentId }, text })` を実行する (§6 の `$.session.append` と異なり、待機中 teammate の起床・終了済み subagent の transcript resume・走行中 agent への配送のすべてに対応する、[findings 2026-11-10-session-append-vs-send](../findings/2026-11-10-session-append-vs-send.md))
  - 送り主識別印: 本文先頭に `ccmsg:<送り主の session_id> から:` を付与する (engine 封筒上は親からのメッセージに見え plugin 名も出ないため、真の送り主を伝える唯一の印。teammate では `summary` にもなる)。`send` で起きた agent は turn 終了時に親へ `idle_notification` / `task-notification` を送るが、この代償は受け入れる (kawaz 2026-11-11)。宛先は agent なので送り主自身のセッションも除外しない
  - 複数 run / 旧 module / 結果: 生存 run へ順に試し、届いた時点で止める (`no_agent` のみ次 run へ進む、`refused` は停止、5 秒無応答・不正応答は `unconfirmed`)。`agent.send` 未対応の旧 module は無応答で `unconfirmed` とし後方互換分岐は置かない。結果は `delivered` (受信箱投入済み) / `unconfirmed` / `not_delivered` (`no_agent`・`no_module`・`refused`・`session_changed`・`ended`) を返し、Claude Code の生エラー文は `daemon.log` にのみ記録する
  - daemon 自身が subagent の `launch` 結果を通知する際 (DR-0018 §3.7、印 `ccmsg:daemon から:`) も同一経路を共用する

#### 登録・実行・封筒・待ち方の共通規約

- **deferred 登録**: 全 tool を `isDeferred: true` で登録し、ToolSearch (`select:<フルネーム>`) で読み込むまで名前のみ context へ載せる (subagent でも同様、`deferred_tools_delta` のみ)。kawaz 個人面の実セッションで ToolSearch が有効であることを確認済み (`mode=tst-auto, result=true` 約 177 万行 vs `disabled` 826 行)
- **入口の valibot 検証**: engine は input schema で入力検証しないため、handler 入口で valibot スキーマ検証を行う。JSON Schema は valibot スキーマから自動導出し二重定義を避ける ([DR-0038](./DR-0038-json-is-parsed-by-schema.md) §1)
- **permission 非経由**: handler は `next` を呼ばず常に `{ result }` を返す (permission 判定・classifier を通らない、kawaz 2026-10-15 承認。`{ isError: true }` は `is_error` に反映されないため失敗も文面で示す)。`session.send` (`SendMessage`) と `PushNotification` は hook しない
- **封筒の `from`**: 送り主は `from="ccmsg:<送り主の session_id>"` とする。受け手 model がそのまま `SendMessage` へ誤返信するのを防ぐため、skill に「`from` が `ccmsg:` 始まりの相手には ccmsg の `send` tool で返す」と明記する
- **daemon 通信とタイムアウト予算**: `send` / `peers` / `launch` / `permit` / `comment_reply` は中継プロセスの接続 ([DR-0071](./DR-0071-module-pipe-connection.md)) で daemon へ依頼する。hook の 10 秒予算内に収めるため、daemon は 8 秒 (`TOOL_REPLY_WAIT_MS`) 以内に応答し、module は 9 秒を上限に待機する (DR-0071 Q12)。時計待ち (`$.clock.sleep`) は使わない。タイムアウト時は「確かめられなかった」旨を返し、daemon の送信記録を正本とする
- **skill (`SKILL.md`)**: tool フルネーム一覧と 1 行の使い所、および tool 呼び出し前に知るべき規約 (届いた封筒への返信方法、返信不要な知らせ、`ccmsg:<session_id> から:` 印の読み方、コメント JSON 行と `comment_reply`、図の書き方) のみを記す (kawaz 2026-11-26、2026-11-30)

#### plugin 名の持ち方 (2026-12-24)

Claude Code は tool の完全名を `mcp__<plugin 名>__<tool 名>` で作る。plugin 名が `ccmsg-v1` のセッションと `ccmsg` のセッションは 1 つの daemon と webui を共有し、過去の会話の transcript には呼ばれた時の名前の呼び出しが残る。そのため、受け付ける名前と、この plugin 自身の名前を分けて持つ。どちらも `packages/protocol/src/peer-tools.ts` に置く。

- **読む側 (`CCMSG_PLUGIN_NAMES`)**: transcript の `tool_use` を ccmsg の tool と見分ける箇所 (daemon の発声・未読・許可依頼、webui の表示、dump) は、`isCcmsgTool(name, tool)` (完全名の照合) と `mayCallCcmsgTool(line, tool)` (jsonl の行をパースする前の絞り込み) を通し、受け付ける plugin 名のどれでも同じに扱う
- **自分の名前 (`CCMSG_PLUGIN`)**: tool の完全名 (`CCMSG_TOOLS`)、skill 名 (`CCMSG_SKILL`)、`installed_plugins.json` のキー (`CCMSG_PLUGIN_KEY`) はここから導く。`CCMSG_PLUGIN_NAMES` に含まれることは型で検査する
- **セッションの module の名前 (`module_hello` の `ccmsg_plugin`)**: module は自分の名前 (`CCMSG_PLUGIN`) を daemon に名乗り、daemon は `CcmsgPluginNameSchema` (`CCMSG_PLUGIN_NAMES` の picklist) で読む。名前の無い名乗りは `ccmsg-v1` (`UNANNOUNCED_CCMSG_PLUGIN`) とする。daemon がセッションの plugin のインストール記録を引く時は、自分の名前ではなくこの名前を使う ([DR-0079](./DR-0079-auto-restart-stale-sessions.md) §7)
- **hook の matcher はマクロでリテラルに展開する**: `claude plugin validate` は bundle を静的に読み、matcher の tool 名がリテラルでないと `tool.call{tool=?}` と報告する (Claude Code 2.1.358 で確認)。`hooks/own-tool-name.ts` を Bun のマクロとして import し、bundle には完全名の文字列を入れる
- **import できないファイル**: manifest (`plugin.json`・`marketplace.json`・`package.json`)、`packages/cli/path-launcher.sh`、`skills/ccmsg/SKILL.md`、README は名前を直書きする。`packages/protocol/test/plugin-name.test.ts` が `CCMSG_PLUGIN` との一致を検査し、名前を変えた時に直す箇所の一覧を兼ねる。`justfile` は `plugin.json` の `name` を読む

#### mods の tool の作り方

mods で ccmsg 専用 tool を設計する規約 (kawaz 2026-10-25、2026-11-26、2026-11-30)。ccmsg の tool は汎用発見性不要のため deferred 登録し、description と input schema を以下のように分離する。

- **description (`hooks/tool-descriptions.ts`)**: 使い方・field 規約・入力例・結果文ごとの次行動・非適用場面の正本とし、日本語で完結に書く
- **skill**: tool 名列挙・1 行の使い所・呼び出し前規約のみに絞り、詳細仕様は各 tool の description に委ねる (skill の description は常時 context 載りのため tool 名・読む場面・コメント返信 1 文に絞る、[DR-0062](./DR-0062-comments.md) §5)
- **field の description**: 名前から自明な field (`cwd` / `model` / `text` 等) には付けず、名前だけでは決まらない項目 (`send.agent_id`、`say.text`、`launch.resume` 等) のみ数語で付ける
- **input schema**: `hooks/tool-input-schemas.ts` の `toolInputSchemaOf` が valibot スキーマから型 (`string` / `boolean` / `integer`)・enum・`required`・短い description・非 object union の `anyOf` のみを自動導出し、メタキー (`$schema` / `$id` / `title` / `additionalProperties`) や細則 (`minLength` / `pattern` / `format` 等) は落とす (top-level に `anyOf` / `oneOf` を置かない)。厳密検査は handler 入口の valibot スキーマが担い、違反時は「`<tool>` の入力が形に合わないので何もしていない: `<理由>`」で書き直しを促す
- **断りの文に今の例を添える (kawaz 2026-12-11)**: handler が入力を断る文は、理由の後に「この会話の tool の説明は前の版のものかもしれない。今の版の形:」と、その tool の description の最初の「例:」の部分を添える (`hooks/tool-descriptions.ts` の `inputRefusalText`、例は description から取り出し二重に書かない、全 tool の断りの共通の 1 か所)。理由は、Claude Code が deferred の tool の説明と schema を ToolSearch で読み込んだ時点で会話に記録し、同じ会話では module を新しくしても古い説明を使い続けるため (resume をまたいでも同じ、[findings](../findings/2026-12-11-deferred-tool-schema-recorded-in-transcript.md))。入力の形を変えた版の後に、既に動いている会話の model が前の版の形で呼んでも、断りの文から今の形に辿り着ける
- **断りの理由の言い分け**: op や呼び出しごとの strict な schema は、受けない field を「この op には書けない field」、必須の field が無い時を「この op に必要な field が無い」と分けて言う (`strictObjectMessage`、valibot の message に issue を受ける関数を渡す)。engine が入力に足す field (tool 名・呼び出しの id・subagent の id) があるため tool 全体は strict にせず、model が間違えて書く名前 (`session` の `sid` 等) を名指しで断る (`refusesFieldsTheToolLacks`)

### 4. CLI は人の口と module の transport の 2 面に縮める

- **人の口**: `daemon` / `status` / `stop` / `origins` 等、ユーザが端末から使う管理コマンド
- **module の transport**: `sidecar begin` (`$.process.run`) と中継プロセス `sidecar pipe` (`$.process.open`、[DR-0071](./DR-0071-module-pipe-connection.md))
- **削除対象**: エージェントがメッセージを送る CLI (`ccmsg post` / `ccmsg reply`、op `message_send`、`ccmsg peers --addresses`) および `ccmsg subscribe` (§9)
- **維持**: webui からのユーザ入力 (`user_prompt`、DR-0035 §1)、および例外としての `ccmsg secret take <ID>` ([DR-0052](./DR-0052-secret-handoff-to-session.md) §10。秘密値を会話に載せずパイプへ渡すため CLI が必須)

### 5. 最初の turn の前に、エージェント向けの案内を会話に入れる

- `prompt.submit` の before で未注入なら `$.session.append` (`type: 'user'`) により案内 (`hooks/guidance.ts` の `GUIDANCE`) を追加し、`$.store` の `guided:<session id>` に記録する (event-matrix 推奨 E)。`session.compact` の after で記録をクリアし次の `prompt.submit` で再注入する (同 I。自動 compact 時は 1 turn 遅れて次 turn の request から載る、probe 2/2)
- 記録は session id 単位のため `--resume` / `/resume` / hot reload では重複せず、`/clear` で新 id になれば再注入される。記録の TTL は最終利用から 30 日とし、`session.start` 後に期限切れを掃く (注入済み会話では 1 日以上古い場合のみ時刻更新)。`-p` (`isInteractive: false`) には注入しない
- **含める内容**:
  - `ccmsg_url: <url>` の 1 行 (daemon の `ping` で得た `webui_url` のうち非 loopback 最初の http(s) Origin、取得不能時は省略、kawaz 2026-10-23)
  - web UI がコード色付け・`svg` / `mermaid` 図・`$…$` 数式を描画でき、分かりやすくなるなら応答や md ファイルで積極的に活用してよい旨の簡潔な案内 (kawaz 2026-11-24、2026-11-25)
  - tool の使い方は ToolSearch で読み込む各 tool の description に、封筒への返信規約は skill (§3) にある旨の誘導のみ (tool の詳細使い方やサイドカーの socket path / 依頼形式は書かない、kawaz 2026-11-30、DR-0035 §4)

### 6. webui から走行中の subagent へ文脈を直送する

- **経路**: webui の op `user_message` (`user` role) → daemon → 中継プロセス (`agent.append`) → module が `$.session.append({ message: { type: 'user', ... }, agentId })` を実行する。本文先頭に `AGENT_APPEND_MARK` (「ユーザから (ccmsg 経由):」) を付与し、直前の `tool_result` と同じ user message の末尾 text block として子の次 request に載る (本体 request には載らない、実測 5/5)
- **対象と制約**: 同一プロセス内 loop (subagent と in-process teammate) が対象 (split pane teammate は別プロセスのため対象外)。今の turn への割り込み専用であり、待機中・終了済み agent は `refused: no running loop` となる (終了済み・不在への送信は §3 の `agent.send` を使う、[findings 2026-11-10-session-append-vs-send](../findings/2026-11-10-session-append-vs-send.md))。また最終応答の stream 中に足した場合は成功を返すがその turn では読まれない
- **走行中 subagent 一覧と webui**: module が `agentId` 付きの `turn.start` / `turn.complete` を畳んで走行中 `agentId` 一覧を `session_facts` に載せる。webui の入力パネル (DR-0035 §1) は、module が走行中 subagent について何か言っていて、Timeline が subagent の TL を出している間だけ、見出しに agent タブを出す。その間は agent タブが既定で選ばれ、文はその TL の subagent へ送る (走行中でなくなっていても送れ、届かなかった理由を出す)。宛先の agent の名前や id は出さない。agent タブの欄は「追加されるのは文脈であり権限ではない」旨を表示し、単発 effort (DR-0041 §6.3) も btw・後でも付けない (「送る」だけ)。書きかけは agent ごとにメモリに持つ (`localStorage` に置かない)
- **TL 表示**: 追加された行は subagent transcript のみに `isMeta` + `origin: { kind: "plugin" }` として残る。webui の agent TL は `AGENT_APPEND_MARK` + 改行で始まる行を通常ユーザ発言 (`user-prompt`) と同じく fold 外バブルで描画し、印を除いた本文を表示する ([findings 2026-11-17-agent-send-not-shown-in-timeline](../findings/2026-11-17-agent-send-not-shown-in-timeline.md)、DR-0025 §4 の購読により送信直後に表示)
- **権限の線引き**: これは文脈追加であり user prompt ではないため、permission や classifier の許可付与には使わない (§8)。本体へのユーザ入力は引き続き composer fill + Enter (DR-0035 §1) とする

### 7. module の無いセッションは `no_module` の 1 状態とし、フォールバック経路を作らない

- 判定材料は DR-0035 §5 の `input_readiness` と同一とし、対象 `sid` を名乗る生存 run (中継プロセスまたは旧サイドカー、[DR-0071](./DR-0071-module-pipe-connection.md) §5) が無ければ `no_module` とする (未 trust workspace、safe mode、`--bare`、`disableAllHooks` / `allowManagedHooksOnly` / `allowManagedModsOnly`、旧 plugin、`-p` / SDK、`$.process.open` 非対応版が該当)
- `no_module` セッションは ccmsg の送受信・`say`・ユーザ入力を持たず、CLI 送信・PushNotification・`ps` 探索・classic hook 併用などのフォールバック経路は設けない
- 送信 tool が宛先ごとに判定する状態語彙は `ready` / `no_module` / `session_changed` / `ended` とし (`input_readiness` と統一、`no_terminal` は peer 注入に無関係のため見ない)、`ready` 以外へは送らず状態を返す

### 8. やらないこと

- 同一セッション内の `SendMessage` (本体と subagent / teammate 間) には手を出さない
- 同一 config home のセッション同士でも送信には ccmsg の `send` tool を使い、harness の `SendMessage` による名前直接送信は案内しない (kawaz 2026-10-13)
- §7 のフォールバック経路を作らない
- §6 の `agentId` 付き append を permission 許可や classifier 判断材料の代わりに使わない

### 9. session role の subscribe stream を廃止し、セッションへの知らせ (`notify`・回線復帰の wake) を注入で届ける (2026-10-28)

Monitor の `persistent` 廃止後、`ccmsg subscribe` を回すセッションは無くなり、`ev:"notify"` / `ev:"net_online"` は捨てられていた。

- **廃止**: `session` role の `subscribe` stream (`bad_request` で拒否し再起動を促す。`user` role の `subscribe` は webui 用に維持)、CLI の `ccmsg subscribe`、`notify` / `net_online` / `subscribe_superseded` イベント、gateway webhook の `cache_keepalive` 受け口 (`IgnoredGatewayItemSchema` で読み捨て、llm-gateway DR-0027 決定 7 に追従)
- **維持と付け替え**: op `notify` (`session` role 限定、`user` role は `invalid_args`) と CLI `ccmsg notify --self | --sid <sid> --text <text>` を維持し、配送先を §3 と同じ封筒 (`renderAddressedDelivery`) + peer 注入 ([DR-0034](./DR-0034-peer-socket-injection.md) §2) へ切り替える。§3 との違いは自セッション宛て (`--self`) を許容する点のみ。応答は `{ ok: true, result }` (`delivered` のみ CLI exit 0)
- **封筒の `from`**: セッション発は `ccmsg:<呼び手 sid>`、daemon 発 (回線復帰 wake) は `ccmsg:daemon` (`DIRECT_DELIVERY_DAEMON_SENDER`)。自分宛てを別印 (`ccmsg:self` 等) に分けず、skill に「自 `sid` 発と `ccmsg:daemon` には返信しない」と記載する
- **回線復帰の wake**: 対象判定は `session-wake.ts` のまま (API error 停止セッションにつき 1 回、`WAKE_TEXT`)。依頼時点で起こし済みとし、`not_delivered` のみ取り消す
- **`no_module` と protocol 世代**: `no_module` セッションには届けず `no_module` を返す。既存稼働セッション全断を避けるため protocol 世代は上げない

不採用案:

| 案 | 不採用理由 |
|---|---|
| `subscribe` を残す | Monitor `persistent` 不在で常駐セッションが無く、配信経路が 2 本に残る (§8 と同理由) |
| `notify` も廃止して `send` / `say` で代替 | `send` は自分宛て (`self`) 不可、`say` はユーザ向けで会話に入らない |
| 自分宛てに別印 (`ccmsg:self` 等) を使う | 受け手側の扱いは同じで、実在しない送り主を増やすだけ |

### 10. teammate の待機通知が main の会話に届いたら、1 文の注記を足す (2026-11-26)

teammate の turn 終了ごとに届く待機通知 (`{"type":"idle_notification",...}`) で main が不要な応答を返し TL の雑音になる問題 (kawaz 2026-11-26) への対策。

- **追加する注記 (`hooks/idle-note.ts` の `IDLE_NOTE`)**: `続く待機通知に新しい中身が無く、人に伝えることも無ければ、応答の本文は nothing_to_reply の 1 語だけにする。` (kawaz 承認 2026-11-26。語は protocol の `NOTHING_TO_REPLY_TEXT` で、webui TL は本文がこの 1 語の応答を畳む、[DR-0062](./DR-0062-comments.md) §5・§12)
- **注入箇所と条件**: `session.append` (door `note`、origin `engine`、main のみ `agentId` なし) の `next` 後に `$.session.append` (`type: 'user'`) を await する。行内に `<teammate-message ...>` が 1 つ以上あり、かつ**すべて**の中身が `type: "idle_notification"` JSON の時のみ注入する (通常メッセージと混在する行では注入しない)。状態は持たず毎回注入し、不正形や append 拒否時は素通しする
- **選定根拠** (Claude Code 2.1.332 実測、[findings 2026-11-26-idle-notification-events](../findings/2026-11-26-idle-notification-events.md)): 待機通知は `prompt.submit` / `agent.report` には現れず (18/18)、待機中・turn 途中・混在行のすべてで通知応答 turn の初回 request に通知より前で載ったのはこの口のみだった (9/9)
- **制約**: 判定が engine の封筒形式に依存する。注記行が毎回会話に積もる。1 語で応答するかは model 依存 (実 model 未計測)

不採用案:

| 案 | 不採用理由 |
|---|---|
| `turn.start` (main) で append | 多くが間に合わず (実測 0/5)、次のユーザ prompt turn へ紛れ込む |
| `session.receive` で append | main の turn 途中だと進行中 turn の次 request に入り、通知 turn に載らない |
| `session.receive` の `text` や行 `content` を改変 | teammate 発言の改ざんや TUI へのユーザ prompt 誤表示を起こす |
| `session.receive` で記憶し行と照合 | 注入先は同じで不要な中間状態が増えるだけ |

## 前提の確認

Proposed 時点の前提を、findings `2026-10-15-mods-event-matrix-startup-resume-clear-compact` の probe (2.1.299) と実セッション debug log で検証した。

| 検証項目 | 結果 | 本 DR への帰結 |
|---|---|---|
| `command.run (clear)` の after で `$.session.id()` が新 id | 成立 (2/2) | §2 の clear 行 |
| セッション内 `/resume` で新 id が読める | 成立 (`command.run (resume)` after、`session.start` 不発、2/2) | §2 の `/resume` 行 |
| busy 中の Enter で `prompt.submit` が Enter 時点で発火 | 成立 (tool 実行中 2/2。同一 turn の次 request に入る) | §2 の受付行 |
| `$.process.run` で detached 子を起こして待たずに返る | 成立 (2/2) | §2 の startup 行 |
| `/clear`・`/resume` 後も tool 登録が残る | 成立 (各 2/2) | §3 (再登録不要) |
| `/model` が `command.run (model)` を通る | 成立 (4/4、`classic.PostModelSwitch` の後) | §2 のモデル切替行 |
| `{ isError: true }` が model に error として届く | 不成立 (3/3) | §3 (文面で失敗を表現) |
| API error 行が `session.append` を通り分類と表示文が読める | 表示文のみ可 (door `response`)、分類は不可 | §2 (transcript 行から読む) |
| handler の待機上限 | `$.process.run` は予算外、時計待ちは 10 秒で飛ばされる。Esc で `aborted` | §3 の待ち方 |
| 自動 compact 後の案内再注入 | 成立 (1 turn 遅れ、2/2) | §5 |
| kawaz 個人面で `isDeferred` が効く | 有効 (`mode=tst-auto, result=true` 約 177 万行 vs `disabled` 826 行) | §3 の deferred 登録 |

実装時の追加確認 (判断変更なし):

- 応答 stream 中の Enter: `prompt.submit` は Enter 時点で発火 (webui 入力 163ms)、queued prompt は現 turn 終了後の別 turn (`promptSource: "queued"`) に入る
- 実 `ccmsg sidecar begin`: daemon 不在時 0.38s、存在時 0.28s。非同期起動のため初回名乗りが state file 書き込みより先になり得る (2026-11-08 観測) ため、`begin` 自身が所在を `hello` し、サイドカーも名乗りのたびに state file を再読込する
- retry 有効時の API error: retry 尽了時に最終 1 行のみ書かれる。transcript の `error` 欄語彙 (`server_error` / `invalid_request` / `rate_limit` / `unknown` / `authentication_failed` / `model_not_found` / `billing_error` 等) はすべて `classic.StopFailure` の 13 語に含まれた

未観測事項: §6 直送の応答 stream 中・`-p` 子への到達、`prompt.submit` の `text` 末尾空白の扱い (既存 `classic.UserPromptSubmit` 実測の許容を流用)。

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| classic を併用する | 読み込み条件の異なる 2 経路が残り、組織管理環境で `classic.*` がスキップされる |
| CLI (`ccmsg post` / `reply` / `peers` / `say`) を残す | 本文切れ目のぶれ・truncate 回避・1 アクション・型欠如が残る |
| `SendMessage` 横取りを継続する | `ccmsg:` 綴り規約、harness 固定文面、throw 時の agent 名探索フォールバック、同一セッション内通信との混在が残る |
| 宛先解決を同一面 (config dir) に絞る | 面跨ぎ送信が本来の用途であり口が無くなる |
| MCP server で tool を提供する | `no_module` セッションでも動き §7 と矛盾し、セッションごとの常駐プロセスが増える |
| `no_module` 向けフォールバックを持つ | §8 のとおり (kawaz 2026-10-15 方針) |
| `tool.call` で `next(e)` を呼んで permission を通す | core まで落ちて `no tool.call hook answered` になる (2.1.332 で permission 後に自前応答するには `tool.run` を使う、[DR-0066](./DR-0066-agy-conversation-tool.md) C15) |
| `$.tool.check` を明示呼び出しする | 送信 tool は permission 非経由を受け入れた (§3) ため不要 |
| 案内を `session.start` / `classic.SessionStart` / `prompt.context` / `turn.start` / `tool.describe` で入れる | それぞれ `/clear`・compact 非対応や hot reload 重複 / classic 依存 / resume 非更新・組織管理スキップ / prompt cache 破壊 / 責務不一致の問題がある |
| `$.http.fetch` (`socketPath`) で daemon へ直接話す (B10) | 当初は見送ったが後に [DR-0046](./DR-0046-module-op-over-http.md) で採用し、さらに [DR-0071](./DR-0071-module-pipe-connection.md) で中継プロセス接続へ統一 |

## Consequences

- **置き換わる判断**: `SendMessage` 横取り・DR-0035 §3 / §5 の classic 依存部分・DR-0036 §1 の CLI 直送と v2 形式返信行・DR-0036 §3 の PushNotification 推奨は本 DR の typed tool と mods event へ置き換わる (DR-0027 §6 の TL 認識に `send` / `say` `tool_use` を追加)
- **段階的移行と op 改名**: 「新設 → 旧 op 非推奨 → 次リリースで削除」の順を踏み、旧名互換は持たず `RETIRED_OPS` で案内を返す
- **組織管理下環境の制約 (未検証)**: `session.compact` スキップにより compact 後の案内再注入が起きず、managed `allowedMcpServers` 下では user tier `$.tool.register` が拒否され送受信・`say` が使えない
- **transcript path 探索・コスト**: module から transcript path が取れないため全セッションが `resolvePendingTranscripts` の走査対象になる。tool 1 件は約 0.5KB (487 byte) だが deferred によりロード前は名前 1 行のみ。`turn.step` hook 導入により DR-0035 §3 の非利用方針は撤回され、daemon の API error tail は全セッション対象へ戻る
- **daemon 起動と state file**: daemon 起動契機は `ccmsg sidecar begin` とユーザ CLI のみ (tool は起こさない)。`begin` が `<state dir>/sessions/<sid>.json` に `cwd` / `repo_root` / `branch` を書き、CLI の `hello` が参照する (`CCMSG_*` 環境変数が優先)
- **整理・追従範囲**: `hook-input.ts`・`ccmsg:<sid>.<pid>` / `ccmsg:path:<dir>` 文法・旧 op を削除。`claude plugin validate` はローカル `just ci` で担保。module 読み込み最低版 (2.1.330) は [DR-0060](./DR-0060-btw-mode.md) と README に記載。`rules` リポの案内は plugin 側 (description / skill / §5) を正本として追従させる。issue `2026-10-14-mods-consolidation-and-turn-events` の 1 と `2026-10-13-agent-guidance-for-ccmsg-addresses` を解消する

## 関連

- [findings 2026-10-15-mods-event-matrix-startup-resume-clear-compact](../findings/2026-10-15-mods-event-matrix-startup-resume-clear-compact.md) — event 対応・注入経路・`$.tool.register`・`agentId` 付き append 実測
- [findings 2026-10-15-mods-reference-opportunities](../findings/2026-10-15-mods-reference-opportunities.md) — classic 全廃 (B5)・宛先案内 (B3)・`turn.step` (B17)・組織管理環境
- [findings 2026-10-14-mods-vs-transcript-information-sources](../findings/2026-10-14-mods-vs-transcript-information-sources.md) — module で取れる事実の棚卸し
- [DR-0035](./DR-0035-user-input-via-composer-fill.md) — hooks module・サイドカー・事実・ユーザ入力・`input_readiness`
- [DR-0036](./DR-0036-retire-rooms-for-p2p.md) — セッション間直送と `say`
- [DR-0027](./DR-0027-tl-ccmsg-canonical-lookup.md) §6 — TL の送信・PushNotification 表示
- [DR-0038](./DR-0038-json-is-parsed-by-schema.md) — tool 入力のスキーマ検証
- [DR-0034](./DR-0034-peer-socket-injection.md) — peer 注入
- `kawaz/claude-context-notify` DR-0003 — classic を使わない hooks module の参照実装
