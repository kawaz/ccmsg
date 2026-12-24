# DR-0071: hooks module と daemon の通信を常駐中継プロセス経由の常時接続 1 本に統合する

- Status: Accepted (2026-12-07、kawaz 裁定) — ✅ 実装済み (段 1〜6。段 6 の旧口の削除は v0.517.0)
- Date: 2026-12-07

## Context

従来、hooks module と daemon の通信は方向や用途ごとに別々の口へ分散していた。

| 通信内容 | 従来の口 | 定めた DR |
|---|---|---|
| module → daemon の依頼 (`send` / `peers` / `launch` / `comment_reply` / `agy`、セッション事実、transcript 行 push、案内 URL、event 見本通知、daemon 依頼への返事) | state dir の `http.sock` への `POST /op`。1 リクエスト 1 接続で毎回 hello を生成し、相手 pid を `sessions/<pid>.json` と照合 | [DR-0046](./DR-0046-module-op-over-http.md) |
| daemon → module の依頼 (`prompt.send`、`session.facts`、`agent.send`、`turn.abort` 等) | module が `$.process.spawn` で起動するサイドカー (`ccmsg sidecar`) が `<state dir>/sidecars/<sid>.<run id>.sock` を bind し、daemon が connect して依頼を書き込み、サイドカーが stdout へ転送。返事は上の `POST /op` の `sidecar_reply` | [DR-0035](./DR-0035-user-input-via-composer-fill.md) §3 |
| run の生存管理 | サイドカーが `daemon.sock` に張り続ける接続で `sidecar_hello` を名乗り、接続維持中を run 生存とみなす | DR-0035 §3 |
| CLI の都度起動 | セッション開始・`/clear`・`/resume` の `ccmsg sidecar begin`、tool `permit` の `ccmsg sidecar permit`、`describe` の `ccmsg version` (いずれも `$.process.run`) | [DR-0039](./DR-0039-all-mods-and-typed-tools.md) §2・§4、[DR-0040](./DR-0040-permit-request-tool.md)、DR-0035 §3 |

通信口が分かれているため、「module と daemon が話す」ための基盤機構が各所に重複していた:

- **サイドカー** (`packages/cli/src/sidecar.ts`): 独自 socket の bind と後始末 (`0600`、bind 前 unlink、inode 確認後の削除)、daemon への再接続 (250 ms〜5 秒)、harness 終了を stdout socket の切断で検知する工夫 (`$.process.spawn` の子は stdin が最初から閉じている)、名乗りごとの state file 読み込み
- **daemon**: `POST /op` 用の自前 HTTP パーサ (`http1.ts`)、リクエストごとの hello と pid 照合、同一プロセスの過去 session id 記憶 (`op-http.ts` の `PeerSessions`)、サイドカー socket への connect と書き込み (`sidecar-call.ts`)、run と harness プロセスの推定対応付け (`sessions/<pid>.json` の `startedAt` が run 開始に最も近い行、`sidecar-runs.ts`)
- **module**: サイドカーの再起動 (`hooks/sidecar.ts`、500 ms から倍増し最大 30 秒)、`daemonOp` 結果の 4 分類 (`hooks/daemon-op.ts`)、行 push と事実送信の直列化

Claude Code 2.1.336 で導入された `$.process.open` は、stdin と stdout を開いたまま常駐させる子プロセスを hooks module から持てる API である。この子プロセスを中継役とすることで、module は daemon と持続的な双方向ストリームを 1 本だけ維持できる。

kawaz 2026-12-05〜07 の裁定:

- module と daemon 間のやりとりを、`$.process.open` の子プロセスを通じた daemon との常時接続 1 本にまとめる (「絶対そのほうがシンプル」)
- 子プロセスは判断を持たない純粋な中継プロセスとし、名乗り・リクエスト/レスポンスの対応付け・再起動制御は module 側に集約する
- 新経路は既存経路へ追加導入し、旧口を廃止する基準を明文化する
- `-p` で起動したセッションは ccmsg で管理しない (2026-12-07「-p 起動分は ccmsg で管理しねーだろ」)

### 実測結果 (Claude Code 2.1.337、[findings 2026-12-05-process-open-stdio](../findings/2026-12-05-process-open-stdio.md)。2.1.336 の実測は rules リポの reference `claude-mods/dollar-api`)

- `$.process.open({ argv })` は `{ token, pid }` を返し、その `token` で `send` / `read` / `end` / `close` を操作できる。`cat` との 200 往復は 73 ms / 93 ms (1 往復 0.4〜0.5 ms)
- `nc -U` を子プロセスにして Unix socket サーバと双方向通信できた。ただし約 150 byte の絶対パスを渡すと `sun_path` 長制限で `nc` が exit 1 となった
- 子プロセスを保持したまま claude プロセスを `kill -9` すると、約 1 秒以内に子の stdin が EOF になった (1 回)。子は claude と別 process group に属していた
- 子プロセスは `open` した hook の終了後も生存し、同一 load 内の別 hook から同じ `token` で利用できる (reference、2.1.336 対話)。寿命は `token` を持つ load に紐づき、plugin の hot reload・unload・`-p` 完了・対話 `/exit` で終了する (同)
- `read` の 1 piece は子プロセスの write 単位であり、行境界とも `send` 単位とも一致しない。不正 UTF-8 バイト列を text 読みすると U+FFFD に置換される (同)
- `send` は 1 回最大 4 MiB で呼び出し順に書き込まれ、未処理キューが 256 件または 16 MiB を超えると reject される (同)
- `open` および各 `send` は `process.spawn` イベントとしても発火し、それを hook する他 plugin は `input` の改変や `send` の拒否が可能 (同)
- 2.1.335 および 2.1.334 には `$.process.open` が存在せず、呼ぶと `TypeError` になる (同)

## Decision

```mermaid
flowchart LR
    subgraph Before["Before: 用途別の複数経路"]
        BM["hooks module"] -->|"POST /op (1要求1接続)"| BHTTP["http.sock"]
        BM -->|"$.process.spawn"| BS["ccmsg sidecar"]
        BS -->|"sidecar_hello (生存)"| BDS["daemon.sock"]
        BDS -->|"connect + 依頼書込"| BSS["sidecars/*.sock"]
        BSS -->|"stdout"| BM
        BM -->|"$.process.run (都度起動)"| BP["ccmsg sidecar permit"]
        BHTTP --> BD["daemon"]
        BDS --> BD
    end

    subgraph After["After: 単一の双方向多重化接続"]
        AM["hooks module (名乗り・request_id対応付け・再起動)"] <-->|"stdin / stdout ($.process.open)"| AP["ccmsg sidecar pipe (無判断の中継プロセス)"]
        AP <-->|"常時接続 (双方向 JSONL 多重化)"| ADS["daemon.sock"]
        ADS <--> AD["daemon (接続時 PPID 照合・ev: module_request)"]
    end
```

### 1. 接続構成: module が中継プロセスを 1 つ常駐させ、daemon との通信を集約する

- module は `$.process.open` で子プロセスを 1 つ起動し、`token` を module の state に保持する。この子を**中継プロセス**と呼ぶ。中継プロセスは daemon の Unix socket に接続し、module は `send` で書き込み、`read` で読み取る
- module → daemon の依頼、daemon → module の依頼とその返事、および run の生存管理をすべてこの 1 本の接続へ統合する。daemon はこの接続が開いている間を該当 run の生存期間とする (従来のサイドカー名乗り接続と同じ扱い)
- 中継プロセスは `daemon.sock` に接続し、wire プロトコルに module run の名乗りを追加する (Q1 の案 A)。接続上の行形式は Q2 の方針に従う

### 2. 中継プロセスは判断を持たない

- 中継プロセスは ccmsg CLI のサブコマンドとして実装する (名前は段 1 で決定)。module は `<plugin root>/bin/ccmsg` を argv で起動する
- 中継プロセスの責務は以下の 5 点のみに限定する:
  - daemon の socket へ接続する
  - stdin に届いたデータをそのまま socket へ流す
  - daemon から届いたデータをそのまま stdout へ流す
  - stdin が閉じたら終了する
  - socket 接続が切れたら終了する
- 中継プロセスは名乗らず、通過データの内容を解釈せず、再接続せず、daemon も起動しない。依頼種別や名乗り項目が増えても中継プロセス自体は変更不要 (サイドカーを「行を写すだけ」に徹させた DR-0035 §3 と同じ設計思想)
- `nc -U` は使わない。環境ごとの実装差があり長い socket パスを扱えないため (実測)。CLI (Bun) なら `sun_path` 上限を超えるパスでも connect 可能 (macOS 実測、DR-0035 §3、[findings 2026-10-18-unix-socket-long-path-bun](../findings/2026-10-18-unix-socket-long-path-bun.md))
- harness の終了は stdin の EOF で検知する (実測)
- これにより旧サイドカーの以下の仕組みが不要になる:
  - 独自 socket (`<sid>.<run id>.sock`) の bind と `sidecars/` ディレクトリ
  - daemon からサイドカーへの connect
  - stdout socket の切断で harness 終了を検知する工夫
  - 子プロセス内部での再接続ループ
- 中継プロセス用サブコマンドの help は「hooks module が起動する子プロセス」程度にとどめ、接続上のプロトコル行形式はエージェント向け文書 (skill、案内、CLI help) には記載しない (DR-0035 §4 と同方針)

### 3. 名乗り・対応付け・再起動制御は module が担う

- **名乗り**: module 自身が接続へ名乗り行を書き込む。送信内容は従来の `POST /op` hello (`session_id`、`ccmsg_version`、`protocol`) と `sidecar_hello` (`run_id`、run 開始時刻、`CLAUDE_CONFIG_DIR`、自端末確認済み `HYOUI_SESSION_ID`) の統合。所在 (`cwd` / `repo_root` / `branch`) の扱いは Q4 を参照
- **リクエスト/レスポンスの対応付け**: module がリクエストごとに一意な `request_id` を採番し、返ってきた応答を `request_id` で待機中の呼び出し元へ振り分ける (多重化)。daemon の wire 層は同一接続上のリクエストを並行処理し、応答に `request_id` を付けて返す (`server.ts` の `handleRequest`)
- **再起動**: 中継プロセスが終了したら module が再起動して名乗り直す。連続終了時はバックオフで間隔を空ける (旧サイドカー再起動と同じ考え方)。module の unload 時は再起動しない
- **daemon を起動しない**: 中継プロセスも module も daemon を自動起動しない。daemon 不在時は中継プロセスが接続失敗で終了し、module がバックオフ再起動を繰り返して次に立ち上がった daemon へ名乗る。ユーザが止めた daemon をセッション寿命中の常駐口が蘇らせないという [DR-0002](./DR-0002-daemon-supervision.md) §2 の原則を維持する。daemon 起動の契機は `ccmsg sidecar begin` (セッション開始・`/clear`・`/resume`) とユーザの CLI 操作のみとする。tool `permit` も中継接続経由で依頼し、daemon は起動しない (段 5)

### 4. 依頼元の検証: 中継プロセスの親 PID (PPID)

- daemon は接続受理時に相手プロセス (中継プロセス) の pid をカーネルから取得する (`peer-pid.ts`)。その親 pid (PPID) を Claude Code プロセスとみなし、daemon が到達できる config dir から `<config dir>/sessions/<pid>.json` を探して名乗りの `session_id` と照合する
- PID 取得は接続時に 1 回行う
- 該当ファイルが見つからない、または名乗りと `session_id` が一致しない場合は `unknown_peer` で拒否する (DR-0046 §3)
- 親プロセスの開始時刻が記録の `startedAt` 以前であることも確かめ、満たさない記録 (同じ PID を持っていた終了済みセッションの記録) は使わない (DR-0046 §3、issue `2026-11-27-http-op-peer-pid-reuse`)。新しいセッションの記録が書かれる前に名乗りが届いた場合も、古い記録のセッションと取り違えず `unknown_peer` で拒否する
- 保護範囲と非保護範囲は DR-0046 §5 と同じ (同一 uid の悪意あるプロセスを遮断する境界ではない)
- 親 pid の取得方法と中継プロセスの親が Claude Code プロセスであることの実証は Q7 を参照

### 5. 段階的追加導入と旧口の廃止基準

- 新経路は旧経路を置き換えずに追加する。本 DR 以前のバージョンで起動済みのセッションの module は引き続き `http.sock` とサイドカー socket を使うため、daemon は旧口も開けたまま両バージョンを共存させる
- daemon 側に module バージョン値による分岐は書かない。処理経路は「どの口にどの名乗りで接続したか」のみで判定する
  - **daemon からの依頼の届け先 (段 4)**: 中継プロセスの名乗り (`module_hello`) に `takes_requests` がある run には中継接続へ書き込む。`takes_requests` が無い名乗り (段 1〜3 の module。サイドカーでも併用名乗りする) やサイドカーのみ名乗る run にはサイドカー socket へ書き込む。段 1〜3 の module は daemon 再起動後に中継プロセスがサイドカーより先に名乗り直すことがあり、接続数や順序で判定すると依頼が読まれない口へ書かれるため、名乗り自身の能力宣言で分ける
- [DR-0002](./DR-0002-daemon-supervision.md) §4 は「後方互換は原則実装しない。必要に見えた時は kawaz に相談する」と定めている。旧口を残すのは kawaz 裁定であり、互換分岐を増やすのではなく既存受け口の削除時期を下記基準まで遅らせる形をとる
- 廃止対象の daemon 旧口は 2 つ: `http.sock` の `POST /op` と、サイドカー受け口 (`sidecar_hello` および `sidecars/` socket への connect)
- CLI の `ccmsg sidecar` と `ccmsg sidecar permit` は daemon の口ではない。旧版 module は自身の版の CLI を呼ぶ (DR-0046 §8) ため、新版 module が使わなくなった段 (常駐 `ccmsg sidecar` は段 4、`ccmsg sidecar permit` は段 5) で新版 CLI から削除済み
- **旧口の廃止基準**:
  - 段 5 まで完了し、新版 module が旧口を一切使っていないこと
  - 旧口を使う旧版 module のセッションが生存していないことを daemon で確認できること (daemon は hello で各セッションの `ccmsg_version` を把握する。確認方法と表示は Q10)
  - 廃止バージョンを決め、それ以前の module セッションは再起動が必要になる旨を本 DR と CHANGELOG に明記すること (DR-0002 §4「互換を切る場合は意図的な判断として DR に理由を書く」)
- **段 6 の実施 (v0.517.0)**: daemon の旧口 (`http.sock` の `POST /op`、`sidecar_hello` とサイドカー socket への connect) と名乗りの `takes_requests` を削除した。名乗った run には、すべて中継接続へ依頼を書き込む
  - 廃止基準のうち「旧版 module のセッションが生存していないことの確認」は、kawaz の指示 (2026-12-11「もう進めて良い」) で省いた。その時点で残っていた旧版 module のセッションは再起動が必要 (互換を切る判断、DR-0002 §4)
  - 再起動が必要なセッション: v0.478.0 以前の plugin の module (段 4 より前) のセッションには daemon からの依頼 (web UI からの入力・中断・名前の変更・btw 等) が届かない。そのうち v0.477.0 以前の module (段 3 より前) は module からの依頼 (tool の `send` / `peers` / `launch`、セッション事実等) も daemon に届かない

### 6. 移行ステップ

各段で実機の対話セッションにて動作確認してから次段へ進む。

| 段 | 移行対象 |
|---|---|
| 1 | 中継プロセス (CLI サブコマンド)、module の中継プロセス起動・再起動制御、新名乗り、daemon の受け口と依頼元検証 |
| 2 | 呼び出し頻度の高い `transcript_push` と `sidecar_reply` |
| 3 | セッション事実 (`session_facts`)、tool `send` (`send_message`)、tool `peers` (`peer_list`)、agy (`agy_models` / `agy_run` / `agy_status` / `agy_abort`) |
| 4 | daemon からの依頼 (旧サイドカー socket 経由のすべて: `prompt.send`、`describe`、`session.facts`、`agent.append`、`agent.send`、`notice.append`、`request.override`、`turn.abort`、`session.rename`、`fork.ask`、`fork.stop`) |
| 5 | tool `permit` (`ccmsg sidecar permit` の `$.process.run`) |
| 6 | daemon の旧口削除 (§5、v0.517.0) |

- 段 1〜3 の間、新版 module は中継プロセスとサイドカーを併用する。この期間の run カウント方法と表外 op の移行段は Q9 を参照
- 段 1 の確認事項: findings の未確認点 (対話セッションで hook 終了後も同一 `token` を継続利用できるか、数時間維持した際の挙動、`send` 待ち上限)、Q7
- 段 3 前の確認事項: hook 内で応答を待つ際の時間予算 (Q12)

### 7. `-p` で起動したセッションでは module は何もしない

- `-p` (headless / SDK) セッションは ccmsg の管理対象外とする。module は中継プロセスを起動せず、`ccmsg sidecar begin`・セッション事実送信・`transcript_push`・event 見本収集 ([DR-0070](./DR-0070-mods-event-samples.md)) も一切行わない
- 判定条件は既存のものを流用 (`hooks/session-lifecycle.ts`、`hooks/sidecar.ts`):
  - `session.start` の入力が `isInteractive === false` または `surface === null` なら composer 無し
  - hot reload 後に `command.run` が先行した場合は `$.session.surfaces()` が空なら composer 無し
- desktop アプリの Claude セッションはこの条件には該当しない見込みであり、検証待ちせず進める (kawaz 2026-12-07、Q8)。該当すると判明したら判定条件を修正する

### 8. 必要な Claude Code バージョン

- 中継プロセスが `$.process.open` を使うため、Claude Code 2.1.336 以降が必須。README の最低バージョン要件を 2.1.336 へ引き上げる
- plugin manifest に `engines` は記述しない (DR-0039 Consequences・[DR-0060](./DR-0060-btw-mode.md) のとおり ccmsg の install 経路では効かないため)
- 2.1.335 以前で `$.process.open` が無い場合、module は中継プロセスを起動せず debug log に 1 行記録するのみ。daemon との経路が無いため、module 無しセッションと同じ扱いになる (旧経路へのフォールバックはしない)

## Open Questions

Q1〜Q6・Q9 は推しのとおり決定 (統括、2026-12-07。kawaz 方針内の実装判断)。Q7・Q11 は実測と §8 で決着済み。Q8 と Q10 は kawaz 判断でクローズ (Q10 は確認を省いて段 6 を実施、§5)。Q12 は段 3 の実機測定と統括判断 (案 B) で決定。

### Q1. 中継プロセスの接続先 socket

推し: A。

| 軸 | A: `daemon.sock` に接続し、wire に module run の名乗りを追加 | B: state dir に専用 socket を新設 |
|---|---|---|
| 行形式 | wire の 1 行 1 JSON のまま。DR-0046 §1 が `http.sock` を分けた理由は「HTTP と wire を同一 socket で先頭バイト判別したくない」ためであり、wire 形式を話す中継プロセスには当てはまらない | wire 形式を話すなら行形式面で分ける理由は無い |
| 依頼元の検証 | `daemon.sock` の既存 hello は自己申告 (DR-0046 §8)。同一 socket に自己申告接続 (CLI 等) と pid 検証接続 (中継プロセス) が同居し、検証要否は名乗り種別で分岐する | 該当 socket の接続がすべて中継プロセスのため、「接続受理時に pid 検証」を socket 単位の規則にできる (`http.sock` と同構成) |
| 旧 daemon への接続時 | 新名乗りが未知リクエストとして拒否され、`outdated` と判定できる | socket ファイル不在となり DR-0046 §6 と同じ判定になる |
| 旧口削除後の socket 数 | `daemon.sock` の 1 つ | `daemon.sock` + 新 socket の 2 つ |
| daemon への追加量 | 名乗り op 1 つと名乗り時の pid 読み取り (`daemon.sock` の `Bun.listen` は接続 `fd` へ到達可能) | listener 1 つ (bind・0600・起動時 unlink・shutdown 順) + 同じ名乗り |

A を推す理由: `http.sock` を分けた DR-0046 §1 の理由が当てはまらず、旧口削除後に daemon の socket を 1 本へ集約でき、既存の接続基盤 (並行リクエスト処理と `request_id`、切断時クリーンアップ `removeConn`、接続への push) をそのまま再利用できるため。kawaz 判断ポイント: 自己申告 hello と pid 検証名乗りの同居を許容するか。

### Q2. 接続上の行形式 (多重化)

推し:

- **module → daemon**: wire リクエスト (`{ op, ..., request_id }`)。`request_id` は module が接続内で一意に採番し、応答の `request_id` で待機中の呼び出しへ返す
- **daemon → module 依頼**: 既存サイドカー依頼行 (`{ v, op, id, args }`、DR-0035 §3) の中身を変えず、wire イベント行 (`ev` 付き) に包んで同接続へ書く。返事は従来どおり op `sidecar_reply`。依頼の `id` は daemon 採番で `request_id` とは別 field のため衝突しない
- **段 4 で確定した形式**: daemon → module 依頼は `{ "ev": "module_request", "sid": <宛先セッション>, "request": <依頼行の中身> }`。`sid` は依頼書き込み時にその接続で名乗っていた id であり、module はこれで旧 id 宛て依頼を判別する (`/clear` 直後に届いた `prompt.send` は `session_changed`)。module は返事を依頼元と同じ接続へ返し、daemon も依頼を書いた接続からの返事のみ受理する (Q3、Q6)
- **transcript 行 push (`transcript_push`)**: 前回応答を待ってから次を送り、待ち中の行を 1 回にまとめる既存の直列化 ([DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §2) を維持する。daemon は同一接続のリクエストを並行処理するため、待たずに連送すると行順が逆転しうる

決めるべき細部:

- **行境界と文字コード**: `read` の piece は行境界と一致しないため module 側で行を組み立てる。マルチバイト文字の途中で piece が分断されると text 読みでは置換文字になる。中継プロセス側で行単位出力するか、module が `as: 'bytes'` で読んで自前デコードするかは段 1 の実機検証で決定する (hooks module 内で利用可能なデコード API も要確認)
- **ペイロード上限**: `send` は 1 回 4 MiB までだが、旧 `http.sock` は 8 MiB body まで受けていた。4 MiB 超の行 (まとめた push、大きな tool 結果) を分割するか拒否するか
- **`send` の `process.spawn` イベント発火**: ccmsg 自身の `*` hook (event 見本) や `process.spawn` を hook する他 plugin を行ごとに通過する。実環境での往復コスト (実測 0.4〜0.5 ms は隔離 config dir・probe mod 単体時の値) と、event 見本が中継プロセスへの `send` を除外する扱い

### Q3. session id 変化時 (`/clear`・`/resume`) の名乗り直し

推し: 中継プロセスは再起動せず、同一接続へ新しい id で名乗り直す。

- 旧サイドカーを id ごとに再起動していたのは socket 名に `sid` が含まれていたためであり、中継プロセスには当てはまらない
- daemon は名乗り直しのたびに、接続時に取得した pid の `sessions/<pid>.json` を再読み込みして新 id と照合する (`/clear` 後は同一ファイルの `sessionId` が書き換わる、DR-0046 実測 1 回)。§4 の「接続時に 1 回」はカーネルからの pid 取得回数を指す
- 旧 id 宛て依頼への返事: daemon が「依頼を書いた接続からの返事」を受理する設計にすれば、同一プロセスの過去 id 記憶 (`PeerSessions`、DR-0046 §3 の例外) は新口に不要になる
- 旧 id 宛ての `prompt.send` を新セッションへ誤投入しない世代管理 (`hooks/session-lifecycle.ts`) はそのまま維持する
- 代替案: id 変化ごとに中継プロセスを再起動する案。接続と `sid` は 1 対 1 になるが、再起動中は daemon 依頼が届かず、旧 id への返事が別接続から来るため DR-0046 §3 の例外が残る

### Q4. 所在 (`cwd` / `repo_root` / `branch`) を誰が名乗るか

- 所在は `ccmsg sidecar begin` が state file (`<state dir>/sessions/<sid>.json`) に書き、CLI が session role で hello する際 (`begin` 自身・サイドカーの名乗り直し) に読み込んで載せている (DR-0039 Consequences)。サイドカーは daemon 再起動後の再名乗りでも state file を読むため所在が復元される
- 中継プロセスはペイロードを読まず、module 自身は `repo_root` と `branch` を持たない (DR-0046 Alternatives「module が所在を名乗る」)。サイドカー廃止後は daemon 再起動後に所在付き hello が無くなり、登録簿 ([DR-0034](./DR-0034-peer-socket-injection.md) §5) 由来の `cwd` しか残らなくなる
- 推し: module が名乗り前に state file を `$.fs.read` で読んで名乗りに載せる

| 軸 | module が state file を読んで名乗りに載せる | 名乗りに所在が無い場合、daemon が state file を読む |
|---|---|---|
| 名乗りの責務 | 「名乗りは module が持つ」(§3) 裁定と一貫。daemon 側の hello 解釈 (所在は 1 組で有無のみ) も変わらない | 所在だけ daemon 側で補完する形になり、hello 処理にファイル読み込みが加わる |
| state dir の参照 | module は既に `stateDirOf` を持っている | daemon は自身の state dir を読む |
| `begin` 完了前の名乗り | ファイル未作成のため所在を載せられない (`begin` 自身の hello に依存する現行順と同じ) | 同じくファイル未作成で `begin` 自身の hello に依存 |

いずれも「中継プロセスは中身を読まない」原則を満たせる。

`begin` は module の名乗りと並行に動くため、新しいセッションの最初の名乗りは所在を載せないことが多い。所在は `begin` の hello で登録され、module は名乗り直さない。このため daemon は、run の所在をその接続の名乗りからではなく、セッションの登録済みの所在 ([DR-0003](./DR-0003-wire-protocol.md) §3「空 `cwd` の保持規則」) から読む ([DR-0077](./DR-0077-watch-tool.md) §18)。

### Q5. daemon 不在時と再起動時の振る舞い

確定事項 (§3): 中継プロセスも module も daemon を起動しない。

詰める事項:

- **再起動間隔**: 旧サイドカーは 1 プロセス内で 250 ms〜5 秒間隔の connect を繰り返す。一方、中継プロセスは接続失敗で終了するため、daemon 不在時は再試行のたびに CLI プロセスが 1 つ起動する (Bun 起動含め 1 回 0.1〜0.3 秒、DR-0046 Context)。再試行間隔の上限が、daemon 起動後にセッションが名乗り直すまでの最大待ち時間 (その間は `no_module` 扱い) になる
- 起動前に module が `$.fs.exists` で socket ファイルの存在を確認し、不在なら中継プロセスを起動しない最適化を入れるか
- 再起動後の daemon への再名乗り時に、`session.facts` 問い合わせと transcript 追いつき読み込み (DR-0045 §3) を開始するトリガを、旧 `sidecar_hello` から中継プロセスの名乗りへ移すこと
- daemon 停止時に接続へ送られる `{ ev: "restarting" }` を module が読み捨てること
- 新口を持たない旧 daemon に接続した場合: 移行済み依頼を旧口へフォールバックせず `outdated` を返す (推し。DR-0046 §8 と同様、セッション開始の `sidecar begin` が旧 daemon を更新する前提。フォールバック経路を持たない方針は DR-0039 §7・DR-0045 §5 と一貫)

### Q6. 中継プロセス終了時に送信中のリクエストをどう扱うか

推し:

- `send` 完了後・応答受信前に中継プロセスが終了したリクエストは、到達不明 (`daemonOp` の `unanswered`) として待機中の呼び出し元へ返す
- 中継プロセス不在時 (再起動バックオフ中) の依頼は、未送信 (`no_daemon`) として返す
- module 側で自動再送はしない。行 push は破棄し、次の再名乗り時の追いつき読み込みで daemon が jsonl から回収する (DR-0045 §2・§3)。セッション事実は再名乗り時に daemon が問い合わせる。tool は「確かめられなかった」旨を model へ返す (DR-0046 §6)
- daemon 依頼への返事を書く前に中継プロセスが終了した場合は返事を捨てる。daemon は接続切断時点で該当接続に送った依頼を未確認扱いとする

### Q7. 親 PID の読み取り方法と中継プロセスの親が Claude Code であることの確認

- 実測 (2.1.337、`-p`、2 回): `$.process.open` で起動した `sh` の `$PPID` は `$.process.run` で起動した `sh` の `$PPID` (claude の pid) と一致し、`open` の返り値 `pid` は子自身の `$$` だった
- ラッパ (`bin/ccmsg`) は `exec bun run` で bun に置き換わるため、socket へ接続するプロセスの pid は `open` が返した `pid` と一致する見込み (段 1 で中継プロセス実物にて確認)
- daemon が別プロセスの親 pid を外部コマンド起動無しで取得する方法 (macOS は `proc_pidinfo`、Linux は `/proc/<pid>/stat`) は段 1 で確定する

### Q8. `-p` 判定と desktop アプリセッション

- §7 の判定で desktop アプリの Claude セッションが composer あり側に入るかは未確認
- ccmsg は desktop セッションの終了と再起動をサポートしている ([DR-0028](./DR-0028-session-kill.md))
- reference `claude-mods/dollar-api` には `$.process` は「CLI の session のみ」とあり、desktop セッションで `$.process.open` や既存サイドカー (`$.process.spawn`) が動作しているかも未確認
- kawaz 2026-12-07: desktop セッションが巻き込まれることは無いと見て、検証待ちせず進行する。齟齬が出た場合は §7 の判定を修正する

### Q9. 移行順序の細部

- §6 の表に明記が無い依頼: tool `launch` (`launch_tool`)、tool `comment_reply`、案内 URL (`ping`)、event 見本通知 (`event_samples`)、`describe` のバージョン取得用 `ccmsg version`。推し: `launch_tool`・`comment_reply`・`ping`・`event_samples` は段 3、`describe` のバージョン取得は段 4 (module が plugin の `package.json` から直接読めるため CLI 起動不要、`hooks/daemon-op.ts` の hello と同じ読み方)
- `ccmsg sidecar begin` は移行しない (推し)。state file 作成と daemon 起動の役割であり、接続は daemon 不在では張れないため (DR-0046 §7 と同理由)
- 段 1〜3 の間は新版 module が中継プロセスとサイドカーの両方で同じ run を名乗る。daemon 側で同一 run を 1 つとして扱い、依頼届け先を段 4 で中継プロセスへ切り替える。段 4 以降、新版 module はサイドカーを起動しない

### Q10. 旧版 module セッションが生存していないことの確認方法

kawaz 2026-12-11: 確認を省いて段 6 を実施する (§5)。

- 注意点: daemon がセッション単位で保持する `ccmsg_version` (`PeerInfo.ccmsg_version`) は直近 hello のバージョンであり、同 `sid` を名乗る CLI の hello でも上書きされるため、module 自身のバージョンとは限らない
- 案:
  - 旧口 (`sidecar_hello`) で名乗っている run が 0 件であることを確認する
  - 名乗りが運ぶバージョンを run 単位で保持し、廃止対象より古いバージョンの run が 0 件であることを確認する
- 確認結果の表示先 (`ccmsg status`、`ping` 応答、webui) も未決

### Q11. `engines`

§8 で決着済み。`engines` は書かず、DR-0039 Consequences・DR-0060 の方針を維持する。reference `claude-mods/develop` の実測 (2.1.323) では、`engines` が機能するのは cache 複製を伴う install 経路のみで、ローカルフォルダ marketplace や `--plugin-dir` では範囲外でも読み込まれる。

### Q12. hook 内で応答を待つ際の時間予算と上限

決定事項 (統括、2026-12-07、案 B): tool hook が応答を待つ op では、daemon が `TOOL_REPLY_WAIT_MS` (8 秒) 以内に必ず応答を返す。8 秒以内に完了しない処理はバックグラウンドで続行しつつ、`running` または `unconfirmed` で一度返す。module 側の待ち上限は op ごとに daemon 側期限より長く設定する。

#### 時間予算の挙動 (段 3 の実測)

- tool handler (`tool.call`、agy の `tool.run`) や案内 (`prompt.submit` 前の `ping`) は、hook 内で daemon 応答を待つ。旧 `POST /op` ではこの待ちが `$.http.fetch` の待ちだったため、hook の 10 秒予算に計上されなかった。一方、中継プロセス方式では、中継プロセスの読み取りループが応答行を受けて解決する module 内の Promise を待つ形になる
- 段 3 の実機 (対話セッション、2.1.337) で `tool.call` hook が中継応答を 12 秒待つと、10 秒時点で `hook failed closed … (tool.call; its .catch answered)` が発生した (2 回)
- 切り分け検証 (同版・対話・`command.run` hook で 12 秒待ち、各 1 回、[findings 2026-12-07-pipe-stage3](../findings/2026-12-07-pipe-stage3.md)):
  - 別 hook (`session.start`) で起動した読み取りループが解決する Promise を待つ: 10 秒で `ran past its 10s budget`
  - 同一 hook 内で起動した読み取りループが解決する Promise を待つ: 12 秒完走
  - 前者に同一 hook 内の未決 `$.process.run` を併置する (await 有無を問わず): 12 秒完走
- 解釈: hook の 10 秒予算は、その hook 自身の `$` 呼び出しが未決の間だけカウント停止する。中継プロセスの読み取りループは `session.start` の `$` に属するため、別 hook が応答を待つ時間は予算を消費する。段 1 後の追加実測 ([findings 2026-12-05-process-open-stdio](../findings/2026-12-05-process-open-stdio.md)) は同一 hook 内で読み取りループを始めていたためこの条件に当たらなかった
- 不採用案:
  - 案 A (応答待ちの間、同一 hook 内でダミーの `$` 呼び出しを未決にしておく): host の予算計上という非公開仕様に依存する
  - 案 C (10 秒打ち切りをそのまま許容する): 10〜15 秒かかる `launch` 結果が model に届かなくなる (段 3 以前は 15 秒まで同期返却していた)

#### daemon の応答期限 (`TOOL_REPLY_WAIT_MS`、protocol の `module-op.ts`)

- **8 秒**: hook の 10 秒予算から、依頼前の hook 内処理・中継往復 (数 ms)・host worker 間の行き来用に 2 秒の余白を確保
- `launch_tool`: 起動コマンド完了を 8 秒まで待ち、超過時は `running` で返す (DR-0018 §3.7。15 秒から短縮)
- `agy_run`: 受付/拒否の確定を 8 秒まで待ち、超過時は `running` で返す。確定時に受付結果または拒否文を `launch` と同じ経路で呼び出し元会話へ通知する (DR-0066 §6)。agy の `init` 待ち (15 秒) 自体は変更しない
- `send_message`: 配送完了を 8 秒まで待ち、超過時は宛先を `unconfirmed` として返す (tool は既存の「届いたか確かめられなかった」文を返す)。配送処理自体は続行し、完了結果は daemon.log へ記録する (会話には通知しない: 送信側は「相手の返事を待つ」前提であり、到着通知で起こすと不要な turn が増えるため)
- その他の tool op (`peer_list`・`permit_request`・`comment_reply`・`agy_status`・`agy_abort`) は daemon 側待ちを持たないか 8 秒未満 (`agy_abort` は 5 秒)

#### module の応答待ち上限 (`hooks/module-pipe.ts` の `PIPE_REPLY_WAIT_MS`)

| op | 上限 | 理由 |
|---|---|---|
| `send_message`・`peer_list`・`launch_tool`・`permit_request`・`comment_reply`・`agy_run`・`agy_status`・`agy_abort` | 9 秒 | daemon の 8 秒期限 + 1 秒。hook の 10 秒予算内に module 側の「返事が無い」文を返せる |
| `agy_models` | 20 秒 | 一覧取得が `agy models` (15 秒) を待つ場合があり、+5 秒を確保。hook は待たない (名乗り後に登録し、turn 開始時は非同期で再登録) |
| `ping` | 3 秒 | prompt をブロックして待つため daemon 都合によらず 3 秒 (DR-0046 §6) |
| `transcript_push`・`sidecar_reply`・`session_facts`・`conversation_wake` | 10 秒 | hook は待たず、daemon も即時応答する (`conversation_wake` は peer socket への書き込みの順番を待機してから応答する) |

- 上限超過リクエストは `unanswered` とし、遅延到着した応答は破棄する。事実送信や行 push は直列実行のため、上限が無いと応答の無い 1 件が後続を永久に詰まらせる
- 案内用 `ping` は先に run の名乗り完了を待つ (`namedWithin`、最長 3 秒。daemon socket 不在時は待たない)。初回 prompt 付き起動 (`launch` の `prompt` 等) では名乗り完了前に最初の prompt が走るため、待たないと `ccmsg_url` 行が欠落する。合計待ちは `prompt.submit` hook 内で最長 6 秒となり予算内に収まる
- `agy` tool の登録は `session.start` で待たず、名乗り完了時 (`whenNamed`) に一覧を問い合わせて登録する (名乗り前は daemon へ問い合わせられないため)

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| 既存経路のまま (`POST /op` + サイドカー) | 同一通信のための基盤 (名乗り・依頼元照合・再接続・harness 終了検知) が各口へ重複し続ける |
| `POST /op` に HTTP keep-alive を追加する (DR-0046 Alternatives) | daemon → module 方向を運べず、サイドカーと run 生存接続が残る |
| 中継プロセスに `nc -U` を使う | 環境ごとの実装差があり、長い socket パスを渡せない (実測) |
| `$.http.stream` で長寿命接続を維持する | `$.http` は 4 MiB と timeout 制約の下にあり、常時接続を置けない (reference `claude-mods/dollar-api`) |
| 子プロセスに名乗り・再接続を持たせる (サイドカー拡張) | 切断が module から見えず、再名乗りや送信中リクエストの責務が子と module に分散する。名乗り仕様変更のたびに子プロセスも改修が必要になる |
| 新経路で旧経路を一斉に置き換える | 稼働中セッションには起動時点の module が残る (DR-0002 §4) ため、既存セッションの通信が一斉に断たれる |
| daemon 側で module バージョンを見て分岐する | バージョン分岐が daemon に残り廃止時の検証コストが増える。受け口単位で分ければ削除対象が口 1 つで済む |
| `-p` セッションでも中継プロセスを起動する | `-p` 起動セッションは ccmsg で管理しない (kawaz 2026-12-07) |

## Consequences

- **段 6 で削除したもの**: `http.sock` と自前 HTTP パーサ、リクエストごとの hello / pid 照合と同一プロセスの過去 session id 記憶 (`PeerSessions`、Q3)、`sidecar_hello` と `sidecars/` のサイドカー socket への connect、run とプロセスの推定対応付け (run のプロセスは §4 の検証済み pid で確定)、名乗りの `takes_requests`。CLI の常駐 `ccmsg sidecar` は段 4、`ccmsg sidecar permit` は段 5 で削除済み。前の daemon が残した `http.sock` と `sidecars/` は、daemon が読み書きせず消しもしない
- セッションあたりの常駐子プロセス数は 1 つのまま (サイドカーが中継プロセスへ置換)。`permit` 呼び出しごとの CLI プロセス起動は段 5 で消滅した
- 段 5 以降、tool `permit` は daemon を起動しない。daemon 不在時は許可依頼を出していない旨を返す (`send` / `peers` と同じ、DR-0046 §6)。daemon の起動契機は `ccmsg sidecar begin` とユーザの CLI に統一される
- hello と依頼元照合の頻度がリクエストごとから接続ごと (および Q3 の名乗り直し時) に減る
- プロセスの終了時の `session.end` では、module は daemon に依頼を送れない。Claude Code がその約 100 ms 前に中継プロセスを中断し、`session.end` の中では `$.process.open` が拒否され、`sessions/<pid>.json` も既に削除されているため (Claude Code 2.1.339 で実測、issue `2026-12-01-event-samples-exit-not-taken`)。`$.process.run` は通るため、終了時に保存が必要な event 見本は module が自ら保存する ([DR-0070](./DR-0070-mods-event-samples.md) §5)
- daemon 不在時、module は再起動バックオフのたびに CLI プロセスを 1 つ起動する (Q5)
- daemon 再起動後、セッションが再名乗りするまでの待ち時間は module の再起動間隔に依存する (Q5)
- `-p` セッションは daemon へ事実も transcript 行も送らなくなる。daemon / webui には登録簿 (DR-0034 §5) 由来の行として残るが、module 事実 (model・context window・応答中状態)・Timeline の live 更新・event 見本は持たない (transcript 全体読み込み由来の値 ([DR-0053](./DR-0053-session-row-values-from-transcript.md)) と履歴閲覧は維持)
- 中継プロセスへの `send` は行ごとに `process.spawn` イベントとして他 plugin の hook を通る (Q2)
- transcript 行 push の内容と daemon 側の副作用 (DR-0045 §6) は変わらず、輸送経路のみが変わる
- hook 内で応答を待つ依頼は hook の 10 秒予算に計上されるようになるため、daemon は tool hook が待つ op へ `TOOL_REPLY_WAIT_MS` (8 秒) 以内に応答し、超過処理は非同期通知または `unconfirmed` で返す (Q12。DR-0018 §3.7・DR-0066 §6 の本文を更新済み)
- Claude Code 2.1.335 以前では中継プロセスを起動できない (§8、Q11)
- **置き換わる既存 DR の記述** (実装進捗に合わせて順次更新):
  - DR-0035 §3: サイドカー全体 (socket bind・名乗り接続と再接続・harness 終了検知・module 再起動・run/プロセス対応付け)、返事と事実の送信経路、「composer 無しセッション (`-p` / SDK) も送る」
  - DR-0046: 受け口 (§1・§2)、リクエストごとの依頼元決定 (§3)、module 側クライアント (§6)、移行対象外としていたもの (§7 の `sidecar permit` と daemon → module 方向)
  - DR-0039: §3 の待ち方 (`POST /op` の応答待ちと host の 30 秒)、§4 の module transport、§7 の `no_module` 判定材料 (「サイドカーが生存している run」)
  - DR-0045: §2 の push 経路、§3 の live 起点 (`sidecar_hello`)
  - DR-0002: §2 の「module が CLI を起こすのは 2 つ」とサイドカー再接続、§4・§5 のサイドカー再名乗りと daemon 起動契機
  - DR-0040: `permit` の CLI 経路
  - DR-0070: `-p` セッションでの見本収集
- **変更対象範囲**: hooks (中継プロセス管理・名乗り・対応付け・各依頼送信先・`-p` 判定)、CLI (中継サブコマンド、段 4・5 でサイドカーと `sidecar permit` 削除)、protocol (名乗り・daemon 依頼の行形式)、daemon (受け口・依頼元検証・run 帳簿・依頼届け先、段 6 で `http.sock` とサイドカー connect 削除)、README の最低バージョン (§8)

## 関連

- [findings 2026-12-05-process-open-stdio](../findings/2026-12-05-process-open-stdio.md) — `$.process.open` の実測
- [DR-0035](./DR-0035-user-input-via-composer-fill.md) §3 — サイドカー、依頼行、セッション事実
- [DR-0046](./DR-0046-module-op-over-http.md) — `http.sock` の `POST /op`、依頼元の検証
- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) §2〜§4・§7 — module event・tool・transport・`no_module`
- [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §2・§3・§6 — 行 push・live 起点・副作用
- [DR-0002](./DR-0002-daemon-supervision.md) §2・§4 — daemon 起動契機、バージョン・互換方針
- [DR-0034](./DR-0034-peer-socket-injection.md) §5 — `sessions/<pid>.json` 登録簿
- [DR-0028](./DR-0028-session-kill.md) — desktop アプリセッションの終了・再起動
- [DR-0070](./DR-0070-mods-event-samples.md) — event 見本
- issue `2026-11-27-http-op-peer-pid-reuse` — PID 再利用による依頼元取り違え
- issue `2026-12-01-event-samples-exit-not-taken` — プロセス終了際の照合失敗
