# DR-0003: Wire protocol & room semantics

- **Status**: Accepted (2026-07-03)。§4・§5 の room の開設・配送は [DR-0036](./DR-0036-retire-rooms-for-p2p.md) §2 で置き換わり、§2 の storage event と §6 の `read` / `rooms` は [DR-0076](./DR-0076-remove-room-code.md) で削除した (room のログのファイルは残すが、daemon は読み書きしない)
- **Date**: 2026-07-03
- **前提**: [DR-0001](./DR-0001-central-daemon-architecture.md) の room model を実装可能な粒度に確定する。一次資料は DR-0001 と同じ
- **記述規約**: DR-0001 と同じ ([kawaz] / [提案] / [保留])
- **補足**: セッションへの msg 配送は [DR-0034](./DR-0034-peer-socket-injection.md) の peer-inject に一本化されており、本 DR の subscribe stream 上の msg フレームに関する記述 (reply_via / msg_via / echo 等) は DR-0034 に置き換えられている。返信指示は封筒の返信行が担う

## Context

UDS 上のプロトコルと room イベントの詳細、および DR-0001 が本 DR に委譲した論点 (`to` の複数指定 / 重複排除の「直近」定義 / identity 判定 / self-notify 後継) を確定する。socket と将来の HTTP は、セキュリティ層越しに同一プロトコルを共有する [kawaz]。

## Decision

### 1. Frame: 双方向 jsonl [提案]

- client → daemon: request `{op: "...", ...}` (1 行 = 1 JSON)
- daemon → client: 対応する response `{ok: true, ...}` / `{ok: false, error: {code, msg}}` (`code` は `room_not_found` 等の文字列)、および subscribe stream のイベント行
- 呼称は storage / wire とも **jsonl** で統一する [kawaz]

```mermaid
sequenceDiagram
  participant C as Client (CLI / sidecar / webui)
  participant D as Daemon (UDS or WS)

  C->>D: {"op":"hello","role":"session","sid":"...","protocol":{"major":2,"minor":0},...}
  alt major 一致
    D-->>C: {"ok":true,"version":"...","protocol":{"major":2,"minor":0},...}
    C->>D: {"op":"peers","request_id":"1"}
    D-->>C: {"ok":true,"request_id":"1","peers":[...]}
    C->>D: {"op":"subscribe",...}
    D-->>C: {"ok":true,...}
    D-->>C: {"ev":"notify",...} (常駐 push stream)
  else major 不一致
    D-->>C: {"ok":false,"error":{"code":"bad_request","msg":"..."}}
    Note right of D: session なら PeerInfo.stale_client を付与
  end
```

### 2. Storage event schema (room jsonl の行) [kawaz スケッチ + 詳細確定]

```jsonl
{"type":"member","id":"a1","sid":"…","repo":"…","ws":"…","cwd":"…","joined_at":"…"}
{"type":"leave","id":"a2","ts":"…"}
{"type":"msg","mid":3,"from":"a1","to":["u1"],"ts":"…","msg":"…"}
{"type":"next","room":"<room-id>","ts":"…"}
{"type":"prev","room":"<room-id>","ts":"…"}
{"type":"title","title":"…","ts":"…"}
```

- フィールド名は `type` を採用する [kawaz 2026-07-03] (`t` は `ts` と紛らわしいため)。**`id` は room 内参加者 id** (型付き文字列 `u1` / `a1`…) であり、Unix の UID とは別物である (threat model 等で Unix 側を指す時は「UID (Unix)」と書き分ける)
- `u1` は **User (kawaz) の予約 id** [kawaz]。member 行は不要で **全 room に暗黙参加** しており、user はどの room にも post / read できる [提案]
- `from` / `to` は member id を指す。`to` は省略可 (全員宛) / 単一 / **配列による複数指定可** [保留→本 DR で確定] で、msg を宛てた member を記録する
- `mid` は `msg` 行のみの room 内連番 (daemon 採番)。イベント全体の順序はファイル行順を正とする
- `next` / `prev` は **スレッドリンク** [kawaz]: 会話が長くなったら次スレ (新 room) に分割する。daemon が旧 room に `next`、新 room に `prev` を対で書き込み、ユーザ UI からもリンクを辿れる。移行は強制ではなく **旧スレもそのまま使える**

### 3. Identity: hello 申告 + daemon 刻印

#### 接続ハンドシェイクと権限

- 接続直後に `{op:"hello", role:"session", sid, cwd, repo_root?, branch?}` または `{op:"hello", role:"user"}` を送る
- **CLI の sid 自動判定順** [kawaz 2026-07-12 裁定]: `--as-session <sid>` > `CCMSG_SID` > `CLAUDE_CODE_SESSION_ID` > (無ければ null)
- **write 系 op (`post` / `reply` / `notify`) の無名拒否** [kawaz 2026-07-12]: identity 無しなら CLI がエラー終了する。sid の無い CLI が `u1` (User) 名義で書き込めると受信側の「`from: "u1"` = ユーザ発言」判定が壊れるため、u1 発行経路は webui backend の `role: "user"` hello 一本に絞る
- **subscribe の例外**: `subscribe` のみ identity 無しでも許容し、CLI は stderr に警告を出しつつ `role: "user"` で hello する (kawaz が素のターミナルから u1 として観測するための経路)
- **daemon 側のゲート**: `IDENTITY_OPS` (`send_message` / … / `subscribe` / `notify`) が hello 必須ゲートを担う。`role: "user"` hello は webui backend の合法経路として受理し、CLI 経由の u1 化を防ぐ責任は CLI 側に置く (wire protocol の禁則ではなくクライアント側のポリシー)
- **protocol 版による振り分け**: `hello` は名乗る protocol 版 (`major.minor`、[DR-0002](./DR-0002-daemon-supervision.md) §4) で読み分ける。daemon と同じ major なら minor によらず受理し、異なる major (`protocol` 未指定・数値指定は major 1) にだけ「版が違う」として `bad_request` を返す (session の hello ならその sid に stale 印を付与)。`request_id` と `op` (文字列) が読めた依頼のうち、未知の op やフィールド型違いは `request_id` 付きで `invalid_args` を返し、`request_id` か `op` が読めない行は id なしの `bad_request` を返す ([DR-0029](./DR-0029-async-io-principle.md)「相関できない失敗」、[DR-0038](./DR-0038-json-is-parsed-by-schema.md) §6)
- **daemon による `from` 刻印**: daemon は connection → identity を保持し、**post の `from` は daemon が刻印する** (DR-0001 [提案]、自称 `from` は受け付けない)。自称 sid の真正性検証は行わない (同 UID trust、DR-0001 §5)

#### 所在 (cwd) の正本と daemon による導出欄

- **所在の正本** [kawaz 2026-09-15、[docs/issue/archive/2026-09-15-room-member-cwd-takes-bash-temporary-cwd.md](../issue/archive/2026-09-15-room-member-cwd-takes-bash-temporary-cwd.md)]: hello が名乗る `cwd` (および対になる `repo_root` / `branch`) の出所は**固定値 3 つに限定**する — (1) `CCMSG_CWD` の明示指定、(2) `CLAUDE_PROJECT_DIR` (ハーネスがセッション起動時に固定)、(3) SessionStart hook の event cwd (セッションが何も実行する前の初期位置)。`process.cwd()` は使わない: CLI は Bash ツールの子プロセスとして動くため直前の `cd` 先になり、名乗ると `peers` 上でセッションが一時ディレクトリへ移動してしまう。SessionStart 以外の hook (`UserPromptSubmit` 等) も同じ理由で所在を名乗らない
- **空 `cwd` の保持規則**: 所在を名乗れない hello は `cwd` を空で送り、**daemon は登録済みの所在を保持する** (`cwd` / `repo_root` / `branch` と daemon 導出欄は 1 組で動く)。空でない `cwd` を名乗る hello はこの組を丸ごと置き換える (組の内側での preserve-on-omit は行わない — workspace 層の無い checkout へ移ったセッションに古い `repo_root` が残ると fs-access の containment が広がったままになるため)。所在はセッション (`sid`) ごとに 1 つで、どの接続の hello が名乗ったかによらず最後に名乗られたものになる。セッションの所在を使う処理 (`peers`、Status、`watch` の `owner: "cwd"` ([DR-0077](./DR-0077-watch-tool.md) §18)) はこの登録済みの所在を読み、個々の接続が名乗った値は読まない
- **`vcs` / `repository` の導出** (`packages/daemon/src/repo-derive.ts`): hello には含めず、daemon が所在の `cwd` から checkout 内のファイルを読んで導出する (子プロセスは起動しない)。所在の組と一緒に更新され、`cwd` が空の hello では登録済みの値を保持する。hello にこれらが送られても未知フィールドとして捨てる
  - **`vcs`** (`{ type, workspace?, branch?, remotes }`): `type` は cwd から親方向へ探して最初に見つかった印 (`.jj` と `.git` が同階層なら `jj`)。`workspace` は jj workspace / git linked worktree のディレクトリ名のみで、jj の default workspace や git の main worktree には付かない (branch で埋めず、webui が表示側で代替する、[DR-0020](./DR-0020-session-status-tab.md))。`branch` は hello が名乗った値、無ければ git の `HEAD` が指す branch (jj の bookmark は hello からのみ取得可能)。peers 行の branch はこの `vcs.branch` のみ (checkout 外のセッションが名乗った branch は載らない)。`remotes` は git 設定 (jj は背後の git store 設定) の全 remote を設定順に `{ name, url }` で並べる。checkout 外のセッションには `vcs` が付かない
  - **remote URL の認証情報除去**: scheme 付き URL は userinfo を丸ごと落とす (`https://user:token@host/…` → `https://host/…`)。`ssh://` 等の ssh scheme のみ login 用の user 名 (秘密ではない) を残して password を落とす。scp 形式 (`git@host:owner/repo`) の `git@` も同様に残す
  - **`repository`** (`{ host, owner, name, url }`): `origin` remote (無ければ唯一の remote) から生成し、決まらなければ checkout 配置 `repos/<host>/<owner>/<name>` から生成する。リポパスの末尾 1 段を `name`、それより前を `owner` (例: GitLab の `group/sub/demo` → owner `group/sub`、name `demo`) とする。`host` は remote 記載の host (ssh config の別名はそのまま)。`url` は web ページ URL (`https://<host>/<path>`。http(s) remote は scheme と port を残し、ssh / git / scp remote は host のみ残す。認証情報・末尾の `.git` と `/` は除去)。どちらからも決まらなければ省略する

#### agents / facts 由来の付加欄

- **`name`**: セッション名 (`/rename` で付与)。daemon が agents の行 (Claude Code の記録) から sid で引いて載せる (hello には無い)。変更時は `ev:"peers"` を配信する
- **`kind` / `status` / `status_updated_at`** [kawaz 2026-12-04]: `name` と同じく agents の行 (Claude Code の `sessions/<pid>.json`、agents poll が取得) から載せる。`kind` (`interactive` / `background` …) と `status` (`idle` / `busy` / `waiting` / `shell` …) は Claude Code の値を文字列のまま載せ、enum で固定しない (バージョンで増えるため)。`status_updated_at` は `statusUpdatedAt` (epoch ms) の ISO 8601 表記。同一セッションが複数プロセスで動く場合は `statusUpdatedAt` が最新の行を採用する。agents 行が無い (poll 停止・config dir 読取失敗・記録不在) 場合は 3 欄とも載せず、記録に無い欄も省略する
- **`context_used`** [kawaz 2026-12-04]: hooks module の facts (`SessionFacts.context`) の `tokens / window` を小数 2 桁に丸めた値 (`0.53` = 53%)。1 を超えても丸め切らない。`tokens` 不在時 (module なし、初回応答前、compaction 直後) は省略する
- **push 差分キーからの除外**: `context_used` / `kind` / `status` / `status_updated_at` は `ev:"peers"` 発火の比較キーに含めない。いずれもターンごとに変化するため、含めると全セッションのターンごとに一覧全体が全タブへ流れてしまう。`peers` 応答時はその時点の値を読み、push 発火時はその時点の値を同乗させる (`status` を追うクライアントは `ev:"agents"` を購読する)

### 4. Room 開設と重複排除 [kawaz 2026-07-03 + 詳細確定]

> room は読み取り専用で ([DR-0036](./DR-0036-retire-rooms-for-p2p.md) §2)、この節の op は無い (`peers` を除く)。残るのは既存の room のログを webui で読むことだけ。

- `{op:"peers"}`: daemon が把握しているセッション一覧を返す (`PeerInfoSchema`: sid / name / cwd / vcs / repository / repo_root 等、付加欄は §3)。CLI の `ccmsg peers` と webui の Sessions 一覧が使用する。エージェント用 tool の `peers` (op `peer_list`) は別応答であり、これらの欄は載せない
- `{op:"create_room", members:[sid,…], msg?, title?}`: **daemon が room ID を発行**し、指定 member 全員の接続に開設イベントを配信する [kawaz]
- **room ID 形式**: `r<N>` (N は daemon 採番の連番、既存の最大 N + 1)。ID 自体は不透明値として扱うが、**先頭の `r` と `r<N>m<M>` ロケータ**は CLI (`ccmsg read r12m3`、`ccmsg reply r12m3`) と webui (URL の room / session 判別) が共通解釈するため、仕様として固定する [提案、実装済みの事実を明文化]
- **時間ウィンドウによる重複排除** [kawaz 2026-07-03]: 同一 member set の room が **直近 T 以内**に作成されていれば新規作成せず再利用し、後発 create の初期 `msg` は既存 room への post として追記する。T の既定値は **60 秒** (`DEFAULT_DEDUP_WINDOW_MS`)。[提案: 根拠の言語化] 同時開設 race (数秒〜数十秒の差) を吸収する用途のため、これより長いと「同じ相手と改めて別話題を始める」正当な create まで再利用に吸われてしまう
- `{op:"next_room", room, msg?, title?}`: **次スレ発行** [kawaz]。daemon が新 room を発行して旧 room の member を引き継ぎ、旧→新 `next` / 新→旧 `prev` リンクを対で書き込み、**全 member に次スレ開設を通知する**。`msg` は新 room の最初の post になる。重複排除の対象外 (同じ相手との新部屋を leave せず作れる)
- `{op:"leave", room}`: 退出。`member` イベントと対になる `leave` イベントを追記する [提案]。CLI は `leave` サブコマンドとして提供する

### 5. subscribe と配送 [kawaz]

> room は読み取り専用で ([DR-0036](./DR-0036-retire-rooms-for-p2p.md) §2)、この節の room の配送は無い。subscribe は notify / net_online と webui 向けの push だけを流す。

- `{op:"subscribe", since?: {"<room-id>": <mid>, …}}` — コネクションを常駐 stream 化する
- 配送は **本文込み・room 全メンバー宛**とし、イベント行に `"r": "<room-id>"` を付与して flatten する
- **自 post の軽量エコー** (session role subscriber): 自分の post は `msg` を落として `msg_via` (`ccmsg read r<N>m<M>` 参照) に差し替え、`echo: true` を付け、`reply_via` は付けない (`seq` は残し、CLI の cursor が追い越せるようにする)。storage は不変で、変換は配信時のみ (`reply_via` と同じ方式)。live deliver / cursor replay / recent-replay / 新 room snapshot の全経路に一様適用する。user role (webui) には全文を配信する (自送信は composer 側で描画済みであり、observation surface として全文が必要なため)
  - 目的は 2 つ: (1) AI が自分の post を開封して「自分のでした」と報告する無駄を防ぐ (`echo: true` で開封不要を機械判定)、(2) **session log にルーム発言の記録を残す** (webui の TL が自 post を daemon 原本から復元できる)
- **join 時初期配信**: room 参加時に開設 / join イベント + 現 member 状態 + **直近 N=50 msg** を配信する。それより前は `read` で遡る (kawaz「全部または直近N件、その前が気になるなら遡れば良い」)。N は AI セッションの context コストを抑える上限で、user role には全件を配信する
- **since 指定 replay**: 各 room の cursor より後の行を全件配信する。cursor 座標は全イベント型横断の `seq`。連番のため抜け検出・再取得はクライアント側で自明に行える (BBS モデル、DR-0001 §6)
- user (`u1`) の subscribe は **全 room のイベント** を受信する (kawaz UI 用) [提案]

### 6. read / rooms (補完コマンド) [kawaz]

> `read` / `rooms` と、room の全 event を返す `room_history` は、既存の room のログを要求のたびに読み、webui (user role) だけに答える ([DR-0036](./DR-0036-retire-rooms-for-p2p.md) §2)。

- `{op:"read", room, mids:"10-15" | [10,11,15]}`: mid 指定の取得。**非メンバーからも取得可** (同 UID trust の BBS モデル。「C に mid10-15 辺り読んでと言えば良い」)
- `{op:"rooms"}`: room 一覧 (`id` / `title` / `members` / `last_mid` / `last_ts`)

### 7. notify — self-notify の後継 (room 外 primitive) [提案]

- `{op:"notify", sid?, text}`: 指定セッション (省略時は自分) の subscribe stream に一時イベント `{ev:"notify", text, from}` を流す。**storage には書き込まない** (fire-and-forget)。`from` は daemon が接続 identity から刻印する (`{role:"user"}` または `{role:"session", sid}`) — 受信側が **self notify (実行可) と peer notify (自動実行禁止)** を判別するための必須フィールド [提案]
- 用途は push-workflow の `cmux-msg notify --self` 後継 (justfile → 自セッションの AI へのシグナル)。会話ではなく通知であるため、room model の外に置く

### 8. ping [提案]

- `{op:"ping"}` → `{ok:true, pong:true, version, uptime, pid, rooms, clients}`。[DR-0002](./DR-0002-daemon-supervision.md) の health check / version mismatch 検出 / `ccmsg status` 表示に使用する

## Alternatives considered

| 案 | 判定・理由 |
|---|---|
| CLI に `--as-user` フラグを残しターミナルから u1 post を許可 | 不採用 [kawaz 2026-07-12]。kawaz は webui からしか write しない運用と決まり、CLI から u1 発行できる経路を消すことで「sid 未設定 sidecar が u1 に化ける」事故を根絶する。write は webui backend (`role: "user"` hello) に一本化 |
| write 系で identity 無しを warning に留めて通す | 不採用 [kawaz 2026-07-12、[docs/issue/archive/2026-07-12-prevent-u1-masquerade-on-missing-sid.md](../issue/archive/2026-07-12-prevent-u1-masquerade-on-missing-sid.md)]。stderr 警告は Monitor 経由の AI 側が気づけず誤配信が起きたため、hard error にして確実に気づかせる |
| 自分の post を一切配信しない (echo back なし) | 不採用 [kawaz 2026-07-29、[docs/issue/archive/2026-07-29-self-ccmsg-post-bubbles-missing.md](../issue/archive/2026-07-29-self-ccmsg-post-bubbles-missing.md)]。session log にルーム発言が残らず、webui TL が Bash tool result のパターンマッチで復元する hack が必要になった。本文なしエコー (§5) が両立解 |
| self-notify を self room (1 人 room) で表現 | 不採用。シグナル用途に永続ログは過剰であり、自 post のエコー規則 (§5) とも噛み合わない |
| `to` を可視性フィルタにする | 不採用 [kawaz 2026-07-03]。storage / `read` からは隠さない (DR-0001 §5) |
| room 状態 (`open` / `moved` / `left`) による重複排除 | 不採用 [kawaz 2026-07-03]。leave しないと新 room を作れず次スレ運用と噛み合わない。時間ウィンドウ + `next_room` の方が柔軟 |
| `move` (引越し) 語彙 | 不採用 [kawaz 2026-07-03]。daemon 発行の room では「次スレ / 前スレリンク」(`next` / `prev`) の方が自然 |
| binary frame (msgpack 等) | 不採用。jsonl の方が jq や目視での dogfood 効率が高い |
| `CLAUDE_SESSION_ID` env を sid 判定順に含める | 不採用。Claude Code 実環境に存在しない |

## Open questions

- HTTP transport への同一プロトコルの載せ方 (WebSocket / SSE の選定) — webui phase の DR

## Next steps

1. MVP 実装 (`packages/daemon` + `packages/cli`) で本 DR を実装
2. SKILL (AI 向け使い方ガイド) に短文文化・mention 運用を書き起こす (実装後)
