# DR-0028: session_kill (完了セッションのプロセス停止)

- Status: Proposed
- Date: 2026-07-18

## Context

webui からセッションを起動できる (DR-0018) 一方で、完了済みセッションのプロセスを停止する手段が UI に無く、用済みの interactive / background `claude` プロセスが残留する。kawaz 要望 (2026-07-18):

- Status タブ内 (普段触らない場所) に危険色の終了ボタンを配置する
- 確認ダイアログを必ず表示する
- `claude` プロセスには終了確認プロンプトのガードがあり、**シグナル 1 発では止まらない場合があるため 2 連続送信が必要**
- `sessionId` → `pid` は `claude agents` 系で解決できる

観測済み事実: daemon はすでに `claude agents --json` を全 `~/.claude*` config dir に対して定期 poll しており (`agents.ts` / DR-0009 addendum)、`AgentInfo { pid, sessionId, cwd, kind, ... }` を webui に配信している。

## Decision

### daemon: 新 op `session_kill` (`user` role 限定)

- **認可**: `IDENTITY_OPS` に追加する。`conn.identity?.role !== "user"` は `bad_request` で拒否する (`session` role のエージェントが互いに終了させてはならない)。エージェントが止める・再起動するのは tool `session` の経路のみで、permission の判定を条件とする ([DR-0078](./DR-0078-session-tool.md) §10)
- **fresh な pid 解決**: リクエスト時に `claude agents --json --all` を fresh 実行して `sessionId` → `pid` を引く (`--all` で completed background も含む)。poller キャッシュ (最大 5 秒古い) は使わない (stale pid は即誤殺につながるため、数百 ms 級のレイテンシを払って fresh に解決する)。全 config dir を走査し、最初に一致した行を採用する。見つからなければ `not_found`
- **pid 実在・同一性検証 (pid 再利用ガード)**: 解決した pid の **`argv[0]` を空白分割せずにまるごと読み、basename が `claude` と完全一致すること**を確認してから kill する。`claude agents` 応答から kill 実行までの間 (および CLI 側 registry の stale entry) で pid が別プロセスに再利用されるのを防ぐ。不一致は `not_found` とする
  - `argv[0]` の取得方法: Linux は `/proc/<pid>/cmdline` の先頭要素 (NUL 区切りのため空白を含む `argv[0]` も 1 要素)、それ以外は `ps -p <pid> -o comm=` (macOS では引数なしの `argv[0]` 全体を返す)。Linux の `ps -o comm=` は 15 文字で切り詰められ `argv[0]` ではないため使わない
  - 空白を含むパスへの対応: デスクトップ版は `~/Library/Application Support/Claude/claude-code/<版>/<hash>/claude.app/Contents/MacOS/claude`、CLI は `claude`、VS Code 拡張は `~/.vscode/extensions/anthropic.claude-code-<版>/resources/native-binary/claude` で起動される。basename 以外 (途中ディレクトリ名・引数) は見ない
  - basename 完全一致とする理由: コマンドラインの部分一致では kawaz 環境で ccmsg daemon 自身 (`bun .../.claude-personal/plugins/cache/ccmsg/...`) や Claude Code 起動時の zsh (`source .../.claude-personal/shell-snapshots/...`) まで通過し、pid 再利用時に daemon 自殺の経路になり得る (実測確認済み)
  - `not_found` のメッセージは、pid が引けない場合 (`no process for session <sid>`) と claude プロセスと確認できない場合 (`the process of session <sid> (pid <N>) could not be confirmed to be claude`) を言い分ける (`session_kill` / `session_restart` / `session_env` で共通)
  - 実装追記 (2026-07-18): registry 行の pid は **整数かつ `> 1`** のみ採用する (`kill(0)` は自プロセスグループ全体、負数はプロセスグループ送信、1 は init であり、壊れた registry 行がこれらに到達してはならない)
  - 実装追記 (2026-07-18): シグナル送信・生存確認の errno は **`ESRCH` のみ「消滅」扱い**とする。`EPERM` (実在するが権限なし) を消滅扱いすると生存プロセスに「終了を確認」と虚偽報告するため、`internal` エラーとして表面化させる
- **kill 手順**: **SIGTERM → 1s 待機 → 生存していれば SIGTERM 再送 → 最大 3s 消滅確認 → 結果返却**
  - 2 発目が必要な理由: `claude` TUI は 1 発目の SIGTERM で終了確認プロンプトへ遷移するガードがあり、2 発目で確定する (kawaz 観測)
  - 1 発目後の待機は 1s 固定: 短すぎるとプロンプト遷移前に 2 発目が届いて 1 発扱いになるリスクがあり、長すぎると UI 応答が鈍い。ガード遷移は外部から観測不能なため、200ms 間隔の `kill(pid, 0)` ポーリングを正当な例外とする (sloppy-ai-patterns の「polling しか無い外部対象」)
  - 1 発目の待機中に消滅した場合は 2 発目を送らない (background プロセスなどガード無し状態は 1 発で終了する)
  - 応答は `{ ok: true, terminated: boolean }`: 3s 以内に消滅を確認できたら `terminated: true`、2 発送信後も猶予内に消滅を確認できなければ `terminated: false` (シグナル送達自体は成功)。SIGKILL への自動エスカレーションは行わない (transcript flush 等の graceful shutdown を破壊し得る不可逆操作を daemon が自動判断しない。必要ならユーザが手動で判断する)
- **応答方式 (2-phase 採用)**: 当初は通常の即時 reply を検討したが、実装追記 (2026-07-18) により **2-phase を採用**した。通常 reply は「同期 dispatch + 到着順ペアリング」契約であり、非同期 op (fresh agents 実行 + 最大 3s 猶予) の遅延応答が同一接続の後続 reply をすべて desync させるため (`translate` / `session_launch` と同理由)。(後に DR-0029 追補で相関 id 付き 1 応答 RPC へ移行)

### webui: Status タブ最下部に危険ゾーン

- `StatusPanel` 最下部に危険ゾーンを配置する。セッション操作 (後述の restart) と同じ 1 行 1 操作の形式 (名称「セッションを終了」、1 行説明、右端の「終了」ボタン) とする。右端ボタン (起動 / 再起動 / 終了) は 3 つとも同一幅 (`min-width`: 最長文言「終了処理中…」が入る幅) に揃え、文言末尾に「…」は付けない (実行中の「起動中…」等のみ付ける)。終了を発火するのはボタンのみで、行の他箇所クリックでは反応しない。枠・名称・ボタンは `--danger` 色 (`app.css` 既存変数)
- 確認には既存パターンと同じ `window.confirm()` (`MemberChip.tsx` の kick と同型) を使い、カスタムダイアログは新設しない (誤爆防止が目的であり、kick と同水準で十分)
- 実行中はボタンを disabled とし、結果を近傍に表示する (`terminated` / `not_found` / エラー)。`not_found` とエラーは restart と同じ書式「終了できなかった (`<code>`): `<msg>`」で daemon の `msg` をそのまま表示する

## Alternatives Considered

- **poller キャッシュから pid を引く**: 実行コストゼロだが最大 5s 古い。kill は誤対象が致命的なため不採用 (fresh 実行 + `argv[0]` 検証の二重ガードを採用)
- **SIGKILL エスカレーション付き 3 段 kill**: 確実に停止するが、`claude` の graceful shutdown (transcript / state flush) を破壊するリスクがある。daemon が自動で不可逆操作へ踏み込むべきでないため不採用とし、`terminated: false` を返してユーザに委ねる
- **webui から `pid` をリクエストに含める**: クライアント申告の pid を殺すのは権限モデル上危険 (`user` role 限定でも daemon 側解決より検証根拠が弱い)。リクエストは `session_id` のみ受け付ける
- **kick 同様に Sidebar / SessionList へボタン設置**: 目立つ場所は誤爆リスクが高い。kawaz 指定の「普段触らない Status タブ内」を採用
- **確認ダイアログをカスタム UI で新設**: 新規パターン導入コストに見合わないため、既存の `window.confirm` 慣習 (`MemberChip`) に合わせる

## Consequences

- daemon に初めて他プロセスへのシグナル送信能力が入る。誤殺ガードは (1) `user` role 限定 (2) daemon 側 fresh pid 解決 (3) `argv[0]` 検証の 3 層。理論上の TOCTOU 窓 (`argv[0]` 検証〜kill 間の数 ms) は残るが、pid 再利用確率は実用上無視できると判断する
- 将来の CLI 変更等で 2 発の SIGTERM を突破できない場合、`terminated: false` が返り得る。UI は失敗ではなく「シグナル送信済み・未確認」として表示する
- テストで実プロセスを終了させる必要がある。state file 読み取りと `argv[0]` 読み取りを injectable にし、`sleep` 子プロセスで kill 経路を実テストする

## 関連

- [DR-0018](./DR-0018-session-launcher.md) — セッション起動 (停止と対になる操作)
- [DR-0009](./DR-0009-session-transcript-access.md) — agents poll の出自

## Addendum: opt-in SIGKILL エスカレーション (kawaz)

現行の SIGTERM 2 連発では TUI が確認ガードから動かないケースが実運用で発生する (kawaz: 「セッション終了が効かないことが結構ある」)。当初却下した `SIGKILL` 経路を、**daemon が自動選択せずユーザが明示的に opt-in する形**で解禁する。

### 追加分の契約

- `SessionKillRequest.force?: boolean` を追加し、`true` の時のみ SIGKILL 経路を使う。fresh `sid` → `pid` 解決と `argv[0]` 検証 (pid 再利用ガード) は `force` でも省略しない
- 経路: `killSessionForce(pid, deps)` — SIGKILL を 1 発送り、以降は通常経路と同じ生存ポーリングを行う。終了したら `terminated: true`、SIGKILL 後も残存する場合 (uninterruptible sleep 等) は `terminated: false` を正直に返す
- webui: 「セッションを終了」で `terminated: false` を観測すると、行名を「強制終了 (-KILL)」、ボタンを「強制終了」(danger 反転背景 + 太字) へ切り替える。再押下時は「不可逆 / transcript flush が途中で切れる可能性」を明記した `window.confirm` を挟んで SIGKILL を実行する

### 却下した代替案 (再検討)

- **原案どおり SIGKILL を認めない**: 2 発の SIGTERM に耐える TUI 挙動が実運用で起きており、UI が未確認表示だけで終わるとユーザは shell から `kill -9` を打つしかなくなる。opt-in 明示 + 2 段確認 (通常押下 → force ボタン化 → confirm) により、「daemon が自動で不可逆操作をしない」原則を保ちつつ最終手段を提供する
- **daemon 側で自動エスカレーション (SIGTERM 失敗後に SIGKILL)**: 原案の却下理由 (graceful shutdown 破壊の自動化は不可) がそのまま有効なため引き続き不採用

## Addendum: restart (止めて同じ id で resume する)

kawaz 裁定 (2026-10-25): webui の Status タブにセッションの restart ボタンを置き、そのセッションを停止 (本 DR の `session_kill` と同手順) してから同じ `sid` で resume (DR-0018 の `session_launch`、`resume: <sid>`) する。主な用途は plugin 更新や `claude` 本体更新のワンタッチ反映。background プロセスや teammate が終了する点はユーザが理解した上で押すため、daemon / webui 側で特別に保護しない。

```mermaid
sequenceDiagram
  participant UI as webui (Status タブ)
  participant D as daemon (session_restart)
  participant Old as 旧 claude プロセス
  participant New as 起動コマンド (claude --resume)

  UI->>D: session_restart (session_id, prompt?, model?, effort?)
  Note over D: 停止前チェック: role / launcher / concurrency / pid & argv0 / cwd / LaunchInputSchema
  D->>Old: SIGTERM (1 発目 -> 1s 待機 -> 生存なら 2 発目)
  D->>Old: 最大 3s 消滅確認 (kill 0)
  alt 猶予内に消滅せず
    D-->>UI: error: restart_timeout (起動しない)
  else 消滅確認
    Note over D: sid 登録解除・peers 配信・通し上書きの該当 field 削除
    D->>New: session_launch (resume=sid, cwd, model, effort, prompt)
    New-->>D: exit_code, stdout, stderr
    D-->>UI: ok: true, restarted: true, exit_code, ...
  end
```

### op `session_restart` (`user` role)

- **request**: `{ op: "session_restart", session_id, prompt?, model?, effort? }`
  - `prompt`: resume 後の初回プロンプト (空文字不可、`session_launch` の `prompt` と同規則)。省略時は prompt なしで resume し、セッションは最初の入力を待つ (kawaz 2026-12-08)
  - `model` / `effort`: resume 後の model / effort (`session_launch` と同じ picklist 値)。省略した欄は現在のセッション実行値を使う (手順 3)
- **response**: `{ ok: true, restarted: true, session_id, exit_code, stdout, stderr }`。`exit_code` / `stdout` / `stderr` は `session_launch` と同一 (DR-0018 §3.4)。`exit_code !== 0` の場合、旧プロセスは停止済みだが resume 起動は失敗している
- **error** (いずれもエラー時はプロセスを停止していない。`internal` のみ停止後の可能性あり):
  - `bad_request`: `user` role 以外
  - `launcher_not_configured` / `launch_busy`: `session_launch` と同一 (DR-0018 §3.4)。restart 実行中も同時起動枠の 1 つとして計上し、daemon 終了時の待機 (DR-0018 §3.5) に含める
  - `not_found`: 該当 `sid` のプロセス不在 (pid 解決または `argv[0]` 検証に失敗。`msg` で原因を区別)
  - `restart_unavailable`: プロセス record に `cwd` が無く resume 先ディレクトリが不明
  - `restart_timeout`: 停止猶予内にプロセス消滅を確認できなかった (起動コマンドは実行しない。シグナル送達済みのため後から終了することはある)
  - `invalid_args` / `launch_command_unavailable`: `session_launch` と同一。前者は停止前のスキーマ検証失敗、後者は停止後の起動コマンド実行失敗
- 応答は停止猶予 (最長 3s) + 起動コマンド待ち (`launch_timeout_seconds` + 猶予) まで遅延し得るが、同一接続の他リクエストはブロックしない (2-phase / 相関 RPC)

### daemon の手順

停止後に事前検証可能な理由で起動失敗しないよう、拒否条件はすべて停止前に確認する。

1. `user` role、launcher 設定有無、daemon 終了中でないこと、同時起動数 (`launch_max_concurrency`) を検証する (不合格なら `bad_request` / `launcher_not_configured` / `launch_busy`)
2. `session_kill` と同じく `sessions/<pid>.json` を再読込して `sid` → `pid` を引き、`argv[0]` で `claude` プロセスであることを検証する (不合格なら `not_found`)
3. 起動入力を組み立てて `LaunchInputSchema` で検証する。`cwd` は手順 2 の record の `cwd` (realpath。無ければ `restart_unavailable`。未検証: `EnterWorktree` で cwd が変わったセッションで record の cwd から resume が transcript を引けるか)
   - `resume`: 当該 `sid`
   - `model` / `effort`: request の指定値をそのまま採用する。未指定の欄は停止前に取得した現在値 (protocol の `launchRunsAs`: 通し上書き > hooks module の facts > transcript 末尾の main context assistant 行、[DR-0018](./DR-0018-session-launcher.md) §3.2) を起動入力の選択肢へマッピングする (`claude-fable-5[1m]` → `fable`)。通し上書きには module の facts 値を使うため、daemon 再起動後でも実際に走っていた model で resume できる。request の `model` が現在 model と異なる場合は未指定の `effort` を引き継がない (起動コマンドに委ねる)。マッピング不能または値なしの欄は省略し、`daemon.log` に `resume-runs-as:` 行を記録する
   - `name`: 手順 2 の record の `name` (無ければ省略)
   - `prompt`: request の `prompt` (無ければ付けない)
4. 2 連の SIGTERM で停止し、猶予 (3s) 内にプロセス消滅を確認するまで待つ (未検証: turn 実行中など停止に 3s 超かかる場合に `restart_timeout` になるか)。未確認なら `restart_timeout` を返して終了し、起動しない (旧・新プロセスが同一 transcript を同時オープンしないための順序であり、DR-0018 §2.3 の方針も守る)。SIGKILL への自動エスカレーションは行わない
5. 消滅確認後、`session_kill` と同様に `sid` 登録を解除して `peers` を配信する (resume したセッションは hello または agents poll で復帰する。この登録解除は手順 6 の起動コマンドより前に行うので、組み込み起動コマンドの稼働中セッションの resume 拒否 ([launch-command](../design/launch-command.md)) は `peers` に載らない旧セッションに当たらない。`server.ts` の `startRestart` の `stopped` と `restartSession`。停止の時刻を `restartedAt` に記録し、それ以前に始まった agents poll の一覧では `syncSessionsFromAgents` が再登録しない)。また通し上書き ([DR-0041](./DR-0041-request-model-effort-override.md) §3) から手順 3 で起動入力へ入れた `model` / `effort` フィールドを削除する (resume したセッションは自身の値として引き継ぐため)
6. DR-0018 §3.5 の手順 4〜11 で起動コマンドを実行する (依頼者は `user`。`daemon.log` には `session_launch: …` も記録される)
7. `daemon.log` に `session_restart: session_id=<sid> pid=<pid> terminated=<true|false> [exit_code=<N>] [error=<code>]` を 1 行記録する

### resume する config dir

`claude` はセッション transcript を稼働していた config dir (`CLAUDE_CONFIG_DIR`) 配下にのみ保持する。どの config dir (面) で resume するかは起動コマンドの責務 (cwd の `.envrc` 等で決定、[launch-command](../design/launch-command.md)) とし、daemon は面を比較せず起動コマンドへ委ね、webui も面を見ずに再起動ボタンを表示する (kawaz 2026-11-06)。

### resume の prompt

既定文 (protocol の `RESTART_PROMPT`。webui 再起動フォームの初期値。daemon は request に `prompt` が無い時に既定文を補わない):

```
プロセス再起動 (resume) しました。teammate/subagentはSendMessage(agentId)で再開可能。workflow等もIDで再開可能。backgroundやcron/scheduleがあれば貼り直し。
```

- 停止前に cron / schedule の有無を調べて文面を出し分けることはしない (kawaz 2026-10-25)。予定の再登録は resume 後のセッションに委ねる (resume 後の永続化観測は [findings 2026-10-25-cron-schedule-persistence](../findings/2026-10-25-cron-schedule-persistence.md))
- 会話内容には触れず、コンテキストは継続する
- daemon が既定文を補わないのは、フォームで文を空にしたユーザの意図 (prompt なしで resume する) を保つため (kawaz 2026-12-08 の「プロンプトの必須制限が不要」の適用)。既定文はフォームの初期値として表示されるため、送信前に確認・変更できる

### webui

#### セッション操作一覧

- 「再起動」は危険ゾーンの上にある「セッション操作」セクションに「新セッションを起動」「fork」と並べて配置する (kawaz 2026-11-09。並び順は「新セッションを起動」「再起動」「fork」、その下に危険ゾーン「セッションを終了」、[DR-0020](./DR-0020-session-status-tab.md) Addendum 2026-11-09)。停止不要な操作を誤爆リスクのある終了ボタンから分離し、同一 cwd での起動操作を集約する
- 1 行 1 操作 (名前・1 行説明・右端ボタン) とし、行のどこをクリックしても該当操作の modal dialog (`ModalDialog`、`showModal()`) が開く。dialog は広幅で画面中央ボックス、600px 以下で全画面となり、右上の × の代わりに「← 戻る」を表示する。いずれも `launch_available` が真の時のみ表示する (セッションの config dir は問わない)
- 「新セッションを起動」は現在セッションの cwd で `session_launch` を呼ぶフォーム (`--model` / `--effort` select と prompt のみ。初期値は現在実行値、[DR-0018](./DR-0018-session-launcher.md) §3.9)。「再起動」は agents 行がある (生存中) セッションなら停止+resume、終了済み (peers にも agents にも不在) なら後述の「終了済みセッションの再起動」として動作する
- 「再起動」の dialog は、TL の末尾の「プロセスは停止済み」の横の「再起動」からも開く。そのセッションの Status タブへ移り、行を押した時と同じ dialog を開いた状態にする (どちらのフォームを開くか・押せる条件も行と同じ。[DR-0080](./DR-0080-timeline-process-ended-notice.md) §3)
- いずれか 1 つが実行中 (起動・再起動・fork・終了) の間は、全フォームの送信ボタンと「セッションを終了」を disabled にし、実行中の dialog は閉じられない (Escape / × / ← 戻る 無効)

#### 再起動・起動フォームの UI と動作

- 確認ダイアログは出さず、再起動 dialog を直接開く (kawaz 2026-11-02)。構成は textarea 1 つ、その直下に composer と同じ操作行 (`.session-input-actions`: 左端に `[デフォルトに保存]`、右端に `--model` / `--effort` select と `[再起動]`)、その下に結果欄とする (kawaz 2026-11-11: prompt を書いて送るフォームのため FAB の見た目に揃える。狭幅全画面で入力欄と離れないよう下端固定バーにはしない)。起動フォームも同型で、textarea の上に cwd を 1 行表示する ([DR-0018](./DR-0018-session-launcher.md) §3.9)。FAB のドラッグ・添付・キャッシュリング・上端つまみは持たない
- **textarea**: composer の `.session-input-textarea` を使い、高さを中身に自動追従させる (7rem〜画面の 6 割)。初期値は既定文 (全選択なし、caret は末尾)。空白のみでも `[再起動]` で送信でき、その場合は request に `prompt` を付けない (kawaz 2026-12-08: hooks module は起動時に名乗るため、prompt は必須ではない)。placeholder に目的と送信キー (⌘+Enter) を記し、⌘+Enter (Ctrl+Enter) で送信できる (`shouldSendOnKeyDown` と同判定、kawaz 2026-11-06)。Escape / × / ← 戻る で閉じ、次回開くと初期値に戻る
- **色の差別化**: FAB (無彩色枠 + `--accent` 塗り送信ボタン) との取り違えを防ぐため、textarea 枠・送信ボタン・起動の cwd 行には success 色 (`--success-surface` / `--success-border` / `--fg-success`) を使う (kawaz 2026-11-11)。危険ゾーンの赤は使わない
- **`--model` / `--effort` select**: FAB の effort と同じ `OverrideSelect` ([DR-0041](./DR-0041-request-model-effort-override.md) §6) を使い、選択肢は picklist の値とする (kawaz 2026-11-11)
  - 初期値は dialog を開いた時に daemon の `session_runs_as` ([DR-0018](./DR-0018-session-launcher.md) §3.4) で取得した現在実行値 (DR-0041 通し上書き > hooks module 名乗り > transcript) とし、model 変更による thinking 欠落やキャッシュ全破棄を避ける (kawaz 2026-11-15)。タブ内キャッシュや保存値・設定既定値は見ない (kawaz 2026-11-17)
  - 値が未取得または picklist にマッピング不能な欄は「元の model」「元の effort」で始まる。model を選び直すと effort はその model の既定表の値に追従し ([DR-0018](./DR-0018-session-launcher.md) §3.9)、effort 単独の変更は自由。変更値は dialog を閉じるまで保持される
  - request にはフォーム表示中の値 (「元の model」「元の effort」の欄のみ省略) をそのまま渡す。開いてから送信までの間に端末の `/model` で値が変わっても、ユーザが見た値で resume する。通し上書き中のセッションは上書き値で resume し、daemon が該当 field の通し上書きを消す ([DR-0041](./DR-0041-request-model-effort-override.md) §3) ため、resume 後の端末 `/model` 変更も正常に効く
- **送信中・完了後**: 送信中は textarea を読み取り専用・ボタンを disabled・「再起動中…」表示にする。起動コマンドが exit 0 で終われば dialog を閉じ、それ以外 (exit 0 以外、`restart_timeout`、その他エラー) は dialog を開いたまま中にも結果を表示し、書いた文を残して修正・再送できるようにする (kawaz 2026-11-09。新セッション起動も同様)

#### 既定文の保存

- `[デフォルトに保存]` はそのフォームの `prompt` のみを webui の `localStorage` に**全体共通で 1 つ** (cwd やセッションに依存しない)、フォーム別キー (`launch` / `restart` / `fork`) で保存する (`ccmsg.statusForms`、valibot スキーマで検証し不正値は丸ごと無視)。保存値があれば次回オープン時の初期値となり、未保存なら再起動は `RESTART_PROMPT`、fork は `FORK_PROMPT`、新セッションは「準備して待て」を使う
- `model` / `effort` はどのフォームでも保存しない (kawaz 2026-11-15: 保存対象は prompt のみ。旧データに残っていても無視し次回保存で消す)。daemon 側は独自保存を持たない
- フォーム内容が保存済み値と一致する間、ボタンは「保存済み」(disabled) となり保存完了のフィードバックを兼ねる

#### fork (kawaz 2026-11-15)

- 「再起動」の下に配置する (名前「fork」、説明「このセッションを続けたまま、同じ履歴の新しいセッションを起動する」、ボタン「fork」)。押すと再起動と同型のフォーム (textarea、`[デフォルトに保存]`、`--model`、`--effort`、`[fork]`) を modal dialog で開く
- 送信先は `session_launch` (`cwd`、`resume: <sid>`、`fork_session: true`、`prompt` (空白のみなら省略)、`name` (不明なら省略。fork 印と日時は起動コマンドが付与)、フォームの `model` / `effort`)。元セッションは停止しない (`session_restart` / `session_kill` は送らない)。`--model` / `--effort` の初期値・送信規則は再起動と同一 (kawaz 2026-11-18)
- 既定文 `FORK_PROMPT` (元セッションが継続稼働するため、teammate / subagent / workflow / background / cron / schedule の重複起動を防ぐ):

  ```
  fork (--fork-session) しました。元のセッションは動いたまま。teammate/subagent・workflow・background・cron/schedule は元のセッションのものなので、再開・貼り直しはしない。
  ```

- 表示・押下条件: `launch_available` かつ当該セッションの `cwd` が判明している時 (不明時は理由を説明に出しボタン無効)。プロセス生存は不要であり、停止済みセッションでもブックマーク等から `cwd` が分かれば実行できる
- 実行中・完了後の挙動と結果枠 (`.status-op-result`、見出し「fork」、`LaunchResultPanel`) は新セッション起動と同一

#### 終了済みセッションの再起動 (kawaz 2026-11-24)

- 行名・ボタンは「再起動」のまま、説明を「同じ session_id で resume する」とする。dialog は再起動フォームから `--model` / `--effort` select を省いた形 (textarea、`[デフォルトに保存]`、`[再起動]`) とする
- 送信先は `session_launch` (`cwd`、`resume: <sid>`、`prompt` (空白のみなら省略)、`name`)。停止処理は行わず、`continue` も使わない (同 cwd に他生存セッションがあると二重起動や別セッション再開になるため)。`model` / `effort` も送らない (起動コマンドが元セッションの値を使う)
- 押下条件は `launch_available` かつ `cwd` が判明している時 ([DR-0020](./DR-0020-session-status-tab.md) Addendum 2026-11-09 の sid 引き直し)。実行中・完了後の挙動は新セッション起動と同じで、復帰したセッションは同一 `sid` のため開いている Status / Timeline がそのまま生存表示に戻る。なお、生存中セッションの再起動処理中 (停止〜resume の間) は終了済みとして扱わない

#### 結果表示

- restart 中は一時的にセッション登録が外れて Status パネル (および dialog) が消えるため、押下状態と結果はセッション view 側で保持し、復帰後のパネルに表示する ([findings 2026-10-25-session-restart-verify](../findings/2026-10-25-session-restart-verify.md))
- 結果はセッション操作一覧の下 (dialog 外) に表示し、dialog を閉じても残す。枠左端の色で成否 (success / danger) を示す
  - exit 0: 「再起動しました」を 5 秒 (`RESTART_DONE_NOTE_MS`) 表示して自動消去
  - exit 0 以外: 「停止したが、起動コマンドが `<N>` で終わった (resume していない)」と `stdout` / `stderr` を次回再起動まで残す
  - error: `restart_timeout` は「停止を確認できなかったので起動していない」、それ以外は `code` と `msg` を次回再起動まで残す

### 却下した代替案

- **webui が `session_kill` → 待機 → `session_launch` を 3 往復する**: 停止観測と起動の順序制御が webui 側に寄り、途中切断で停止しっぱなしになる。停止前の事前検証も webui からは完結できない (record の `cwd` は daemon が読む)
- **停止前に cron / schedule の有無を調べて文面を出し分ける**: 不採用 (kawaz 2026-10-25)。正確な一覧は `Stop` hook 入力の `session_crons` にしか出ず、[DR-0039](./DR-0039-all-mods-and-typed-tools.md) §1 で廃止した `classic.*` hook が必要になる
- **猶予超過時に SIGKILL へ自動昇格して起動する**: 本 DR の原則 (daemon が自動で不可逆操作をしない) を維持。止まらなければ `restart_timeout` を返し、ユーザが危険ゾーンの強制終了を選択する。版の古い、長く止まっているセッションに限り、daemon が restart の手順 (SIGKILL なし) を自分で依頼する ([DR-0079](./DR-0079-auto-restart-stale-sessions.md))

### Consequences

- 旧プロセスが載っていた端末 (hyoui 等) はプロセス終了とともに閉じ、resume されたセッションは起動コマンドが起こす新端末に載る
- 起動時の引数のうち起動入力に無いもの (`--settings`、`--plugin-dir`、permission mode 等) は起動コマンドの既定値になる。model の文脈接尾辞 (`[1m]` 等) も起動入力の選択肢に無いため落ちる (接尾辞の付与は起動コマンドの責務であり組み込みコマンドは付けない、[launch-command](../design/launch-command.md))
- resume 後のセッションが同じ model を維持するのは、起動コマンドが入力の `model` / `effort` を `claude` に渡す場合のみ (`--model` なしの `claude --resume` は元セッションではなく settings の model で走る、実測 2026-11-15、[launch-command](../design/launch-command.md))
- `restart_timeout` 後もプロセスがシグナルを受けて遅れて終了することがある。終了すると agents 行が消え再起動ボタンが終了済み扱い (または Session Search からの resume 対象) になる
