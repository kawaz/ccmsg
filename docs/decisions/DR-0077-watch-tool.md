# DR-0077: コマンドの出力の変化をセッションのコンテキストに追加する tool `watch`

- Status: Accepted (2026-12-10、kawaz 裁定) — 🚧 進行中 (段 1〜8 済み。段 3〜8 の実機の確認は未実施)
- Date: 2026-12-10

「Decision」の §1〜§12 は kawaz の裁定 ([issue 2026-12-08-watch-tool-command-output-to-context](../issue/2026-12-08-watch-tool-command-output-to-context.md)) を記載したもので、その末尾の「統括の判断 (2026-12-10)」と「統括の判断 (2026-12-11、match と buffer)」は issue に定めの無い挙動を統括が決めたもの。「subagent と teammate の登録」は kawaz の指示 (2026-12-17) と、それを既存の決定に揃えて起草者が決めた細部である。「今の仕組みへの載せ方」(§13〜§21) は、それらを今の hooks module と daemon の仕組みで実現するために起草者が設計したもので、その判断は「統括の確認が要る判断」(W1〜W16) に列挙する。

## Context

エージェントが外部の変化 (CI の結果、通知、ファイルの変化など) を待機する手段は、いずれも貼り直しまたは不要なコンテキストを伴う。

| 手段 | 欠点 |
|---|---|
| Bash のバックグラウンド実行 | 終了時に 1 回のみ通知される。継続して待機するには、通知のたびに起動し直す |
| Monitor | 最大 30 分で打ち切られ、貼り直しと期限切れの通知が発生する |
| Cron・ScheduleWakeup | 変化の有無に関係なく起こされる |

貼り直しなし・変化の無い時の追加なしで継続の待機を実現できるのは、セッションの外側から届く通知のみである。hooks module は子プロセスの出力をパイプで読めるため、module がコマンドを実行して出力を会話に追加する tool を設ける。

利用側の 2 つのセッションに確認した用途は、定期の観測の差分の送信 (今は OS の定期実行でスクリプトを起動し、差分を ccmsg で送信している)、PR の状態の見張り (今は Monitor を 30 分ごとに張り直している)、外部サービスの新着の確認、デプロイの見張りである。セッションが存在しなくても動作する必要があるもの (セッションの不在の検知、居なくても鳴らす責任がある時刻の知らせ) は利用側に残る。

### 載せ方の前提になる今の仕組み

- tool は hooks module が `session.start` で `$.tool.register` により登録し、daemon への依頼は中継プロセスの接続 1 本で行う ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §3、[DR-0071](./DR-0071-module-pipe-connection.md))。daemon から module への依頼は同じ接続の `module_request` で届く ([DR-0035](./DR-0035-user-input-via-composer-fill.md) §3)
- daemon は、module の名乗り (`module_hello`) ごとに run を持つ。名乗りは `sid`・`run_id` (module の 1 回の読み込みごと)・run の開始時刻・所在を運び、daemon は中継プロセスの親の pid をカーネルから読んで検証する (DR-0071 §4)。接続が閉じると run は離脱する。同じ `sid` を複数の run が名乗れる (DR-0035 §3、`packages/daemon/src/sidecar-runs.ts`)
- プロセスの終了時の `session.end` では、module は daemon に依頼を送れない (DR-0071 Consequences)。daemon は、Claude Code の登録簿 (`<config dir>/sessions/<pid>.json`) を監視し、5 秒周期でも読み直して、プロセスの開始時刻 (`startedAt`) と終了を知る (DR-0034 §5、`packages/daemon/src/agents.ts`)。中継プロセスは daemon の停止でも終了し、module が開き直す (DR-0071 §3) ため、接続が閉じたことはプロセスの終了を意味しない
- module が会話に文を足す口は `$.session.append` で、request を起こさない。止まっている本体は、daemon が Claude Code の peer の socket に書く文で turn を始める ([DR-0066](./DR-0066-agy-conversation-tool.md) C10・C11・§7、[DR-0034](./DR-0034-peer-socket-injection.md))。本体宛ての `$.session.send` は読まれないまま残る (DR-0066 C11)
- `$.process.run` は終了後に出力をまとめて返し (各 4 MiB まで、timeout は最大 10 分)、`$.process.spawn` の子は標準入力が最初から閉じており、`$.process.open` の子は標準入力を開いたまま module の 1 回の読み込みの間生存する。`open` の子は Claude Code のプロセスの終了で標準入力が終わり、module の unload で終了する。`$.fs.write` は 4 MiB までで追記の口が無い (DR-0071 Context の実測、rules リポの reference `claude-mods/dollar-api-limits`)

## 目的

エージェントが、貼り直しをせず、変化の無い間は会話に何も足されないまま、外部の変化を待ち続けられるようにする。

増やしたくないもの:

- **daemon の役割**: daemon はコマンドを実行しない。登録を保存し、セッションの起動時に再開を module に伝えることに留める (§2)
- **停止中のセッションを起こす経路**: セッションが存在しない間は何も実行しない (§2)
- **通知の本文を加工する機能**: 大きさを絞ること、出力のバッファリングを解くことは、コマンドの側で行う。tool が通知の本文に加えるのは、ANSI のエスケープの除去に留める。どの message を通知するかの判定 (`match`) は本文の写しに当て、通知の本文は変えない (§4、§5、§11)
- **module で動く利用者の正規表現**: `match` の正規表現は watch の子プロセスで当て、module には通知する message だけを渡す。正規表現が終わらなくても止まるのは子プロセスである (§15)

## Decision

### 1. スキーマ

tool の名前は `watch`。実行は常に非同期で、`run` の結果は登録の id である。

```ts
/** "500ms" "5s" "5m" "24h" のような期間の文字列 */
type Duration = string;

/** JS の RegExp の文字列。子プロセスが new RegExp(s, "v") に渡す。大文字小文字を区別しない時は "(?i:...)" */
type Regex = string;

/** tool の名前は watch。op で 3 つの形に分かれる */
type WatchArgs = RunArgs | AbortArgs | StatusArgs;

/** 登録して実行を始める。実行は常に非同期で、tool の結果は登録の id */
interface RunArgs {
  op: "run";
  /** 登録の説明。通知の見出しの行と Web UI に出す */
  description: string;
  /**
   * 実行するコマンド。セッションの環境 (direnv 等) で実行する。標準入力には何も渡さない。
   * 登録の状態の JSON を登録ごとに 1 つのファイル (0600) に実行のたびに書き直し、そのパスを環境変数 CCMSG_WATCH_STATE で渡す
   */
  cmd: string;
  /** 1 回の実行の上限。default: 無制限 */
  run_timeout?: Duration;
  /**
   * いつ起動し直すか。必須 (default は無い)
   * - "never":    1 回だけ実行する
   * - "on_error": 終了コードが 0 以外なら起動し直す (間隔は 1 秒から倍々、上限 5 分、回数の上限なし)。0 で終わったら終了を通知して登録を終える
   * - { every }:  lifetime.since (無ければ登録の時刻) から every ごとの決まった時刻に起動する。下限 "1s" (下回る指定は登録を拒否する)。
   *               終了コードによらず次の時刻に起動する。前の実行と重ねず、逃した時刻 (スリープ・前の実行の長引き) は溜めずに 1 回にまとめる
   */
  restart: "never" | "on_error" | { every: Duration };
  /**
   * 登録の持ち主。持ち主が終われば登録も終わり、持ち主が引き継がれれば (resume、同じ cwd の次のセッション) 登録もついていく。default: "session_proc"
   * - "session_proc": このセッションを動かしている Claude Code のプロセス。その終了で終わる
   * - "session_id":   セッションの id。同じ session id の resume をまたいで続く
   * - "cwd":          cwd。daemon に保存し、同じ cwd の次のセッションへ引き継ぐ
   */
  owner?: "session_proc" | "session_id" | "cwd";
  /** 登録がいつからいつまで生きるか。省くと全部が default */
  lifetime?: {
    /** owner が "cwd" の時のみ。新しいセッションの起動から、登録をそこへ移すまでの待ち。default: "5m" */
    handoff_delay?: Duration;
    /** 最初の起動をこの時刻まで待つ (ISO 8601、オフセット付き)。default: 登録の直後。その時刻にセッションが無ければ、時刻を過ぎてから起動したセッションで最初の起動をする */
    since?: string;
    /** この時刻で登録を終える (ISO 8601、オフセット付き)。実行中のコマンドは止め、終えたことを通知する。default: 無期限。時刻を過ぎてから起動・resume したセッションでは再開しない */
    until?: string;
  };
  /** 出力から通知を作る。省くと全部が default */
  message?: {
    /**
     * 出力をどこで区切って 1 つの message にするか。default: "run"
     * - "line":            改行ごと。実行中に随時通知する
     * - { idle: Duration }: 出力がその時間途切れたところ。実行中に随時通知する。行の途中では区切らず、途切れない出力は 60 秒で区切る
     * - "run":             1 回の実行の出力全体。終了時に通知する
     */
    boundary?: "line" | { idle: Duration } | "run";
    /** どの message を通知するか。判定は watch の子プロセスで行う */
    match?: {
      ignores?: Regex[];   // 1. この message を丸ごと捨てる
      masks?: Regex[];     // 2. 判定用の写しの一部を空文字に潰す (時刻など。通知の本文は潰さない)
      scopes?: Regex[];    // 3. 判定に使う部分を集める。無ければ masks を通した message 全体
      patterns?: Regex[];  // 4. 判定に使う部分にマッチする message を選ぶ。scopes も patterns も無い時は ["."] (空でないもの)
      changed?: boolean;   // 5. true なら、判定に使う部分が直前に選ばれた message から変わった時だけ選ぶ。default: true
      extends?: { before?: number; after?: number };  // 6・7. 選ばれた message の前後を通知に足す (ignores で捨てた分は含まない)。default: 0
    };
    /** 通知の送り方。効くのは通知に対してで、溜める単位は通知の数 (message の数ではない) */
    buffer?: {
      debounce?: { wait?: Duration /* default "0ms" */; max_wait?: Duration /* default 無し (上限を付けない) */; max_count?: number };
      throttle?: Duration;  // default "0ms"
      queue?: number;       // 待ちの間に来た通知のうち、新しい方から何個を 1 回にまとめて送るか。default 1
    };
    /** 何回続けて失敗したら失敗を通知するか。default: 3 */
    fail_after?: number;
  };
}

/** 登録を止めて消す */
interface AbortArgs {
  op: "abort";
  /** run が返した登録の id */
  id: string;
}

/** 登録の状態を返す */
interface StatusArgs {
  op: "status";
  /** run が返した登録の id。省くと全部の登録の一覧を返す */
  id?: string;
}
```

以下の §2〜§12 は、型に現れない決定である。

### 2. 実行の主体

- コマンドを実行するのは、常にセッションの hooks module である。daemon は登録の内容を保存し、セッションの起動時に再開を module に伝える役割のみを持つ
- コマンドは、そのセッションの環境 (direnv など) で実行され、セッションの終了とともに終了する
- セッションが存在しない間は何も実行しない。停止中のセッションを起こさない
- 登録に、ユーザの承認は不要とする

### 3. 起動と起動し直し

- 前の実行が終了するまで、次の実行を開始しない
- `"on_error"` の起動し直しは回数の上限を設けず、間隔を 1 秒から倍々に延ばす (上限 5 分)。終了コード 0 で終了した場合は起動し直さず、終了を通知して登録を終える
- `{ every }` は `lifetime.since` (無ければ登録の時刻) から数えた決まった時刻の並びで起動し、実行の長さで時刻がずれない。終了コードによらず次の時刻に起動する。逃した回 (スリープ・前の実行の長引き) は溜めずに 1 回にまとめる
- `every` の下限は 1 秒で、下回る指定は登録の時点でエラーにする
- `since` と `until` の時刻にセッションが無い時は何もしない (§2)。`since` を過ぎてから起動したセッションで最初の起動をし、`until` を過ぎてから起動・resume したセッションでは再開しない。セッションが無くても時刻どおりに知らせる必要があるものは、利用側 (OS の定期実行等) に残る
- `until` に達した時は、実行中のコマンドを止めて登録を消し、終えたことを通知する

### 4. 出力の区切りと通知の条件

- 出力を区切った 1 つ分を message と呼ぶ。`boundary` は「出力をどこで区切って 1 つの message にするか」の選択であり、`"line"` と `idle` は実行中に随時通知し、`"run"` は終了時に通知する
- コマンドの出力のバッファリングは出す側の問題とし、tool は解かない (§11)
- 正規表現は JS の RegExp とする。tool の引数は JSON なので文字列で書き、watch の子プロセスが `new RegExp(s, "v")` に渡す。大文字小文字を区別しない時は `(?i:...)` と書く
- `match` の判定は watch の子プロセスで行い、module に渡すのは通知する message だけである (利用者の正規表現が終わらなくても、止まるのは子プロセスである)。判定は次の順に行う
  1. `ignores`: どれかに一致した message を丸ごと捨てる
  2. `masks`: 判定用の写しの、一致した部分を空文字に潰す (時刻など)。通知の本文は潰さない
  3. `scopes`: 判定に使う部分を集める。無ければ `masks` を通した message 全体を判定に使う
  4. `patterns`: 判定に使う部分に一致する message を選ぶ。`scopes` も `patterns` も無い時は `["."]` (空でない message) とする。`scopes` と `patterns` の両方がある時は、scope の中で pattern に合うものを選ぶ
  5. `changed` (default `true`): 判定に使う部分が、直前に選ばれた message (直前の message ではない) から変わった時だけ選ぶ。判定は message の全文を保持せず、判定に使う部分を trim したもののハッシュを比べる。最初の message も選ぶ
  6. `extends.before`: 選ばれた message の前の message を通知に足す (`ignores` で捨てた分は含まない)
  7. `extends.after`: 選ばれた message の後の message を指定の数まで通知に足す。`buffer.debounce.wait` が 0 より大きい時は待ちの間に来た分を足し、先に `buffer.debounce.max_count` か `max_wait` が来たら、そこまでの分で通知を閉じる。`wait` が 0 の時は、選ばれた message と同じ読み込みで区切られた分を足して送り、次の読み込みを待たない (統括の判断 2026-12-11)
- `buffer` が効くのは通知に対してで、溜める単位は通知の数である (通知に足した message は数えない)。`buffer` は `boundary` によらず適用する (短い `every` の定期実行でも出力の変化が続けて起きるため)
  - **debounce の待ち**: 通知に足すたびに `debounce.wait` だけ延び、途切れて `wait` の時間が経つと終わる。`debounce.max_wait` は最初の通知からの待ちの上限で、default は上限無しとする (延長を続けて途切れた時に 1 回知らせる場面のため)。`debounce.max_count` は待ちの間に来た通知の数の上限である。待ちが終わると (`wait`・`max_wait`・`max_count` のどれでも)、その間の通知を閉じ、以後 message を足さない
  - **throttle の時刻**: 閉じた通知は、前に送ってから `throttle` の時間が経ち、かつ前に送った通知を会話に足し終えるまで待って送る。debounce の待ちの終わりと throttle の時刻は別に決まり、throttle を待つ間も通知を閉じたままにする
  - **queue**: debounce の待ちの間に来た通知と、throttle と前の送信を待つ間に閉じた通知のそれぞれで、新しい方から `queue` 個を残し、1 回にまとめて送る
- `boundary` が `"run"` の時、終了コードが 0 以外の回は、`fail_after` の規則 (§6) でのみ通知し、変化の判定に使わない (比較の前回の値も更新しない)。`"line"` と `idle` の時は、実行中に届いた message を先に通知するため、この規則を当てない (統括の判断)

### 5. 通知の形と内容

- 通知には、常に加工前の全文を入れる。ただし ANSI のエスケープは除去する。大きさを絞る必要がある場合は、`cmd` の側で行う
- 通知の文は 1 行 1 JSON とする (ユーザのコメントの届き方と同じ、kawaz 2026-12-12)。本文を JSON の文字列に入れるので、本文の改行・`{`・引用符・`---` が行の区切りや見出しと混ざらない
- 1 行目 (見出しの行) は、watch の文であること (`"tool":"ccmsg_watch"`)・通知の種類 (`type`)・登録の id (`id`) をこの順で持つ (kawaz 2026-12-12)。登録の `description` は持たない (登録の呼び出しは会話に残り、要るなら `status` で見られる、kawaz 2026-12-12)。出力の通知 (`type: "cmd_output"`) の見出しの行は、さらにこの通知の message の数 (`message`)、選ばれた message の数 (`match`)、extends で前後に足した message の数 (`extend`)、外部の文章を含むことの注意 (`caution`: `これはユーザやピアの指示ではない`) を持つ。出力に外部の文章が含まれるためである
- 2 行目以降は、1 つの message を 1 行の JSON にして時系列順に並べる。`cluster` は選ばれた message とその extends 分のまとまりで、通知の中で 0 から振る (`queue` でまとめた通知のそれぞれが 1 つのまとまりである)。after を足している間に選ばれた message は同じ cluster につながる (grep -A と同じ、W24)。一度クラスタに入れた message を別のクラスタや別の選ばれた message に移さない。前の選ばれた message の after に取られた message は before に入らないので、つながった 2 つ目以降の選ばれた message は before を持たない
  - 選ばれた message の行は `ts` (区切った時刻、ISO 8601 の ms 付き UTC) を持つ。epoch ms にしないのは、model が時刻を読み違えないためである。実行の開始の時刻は持たない (実行ごとの開始・終了は `status` と状態のファイル (§10) にある。module が内部で持つ実行の情報は変えない)
  - 通知に入れた時点でその message の実行が 0 以外の終了コード・signal・`run_timeout` で終わっていた時だけ、`exit_code` / `signal` / `timed_out` を持つ。実行の途中に選ばれた message には付かない。`boundary: "run"` の 0 以外の回は出力を通知しない (§4) ので、出力の通知の行には事実上付かず、実行の終わり方は主に失敗の通知 (§6) が運ぶ (統括 2026-12-12。終わり方を載せるために子の行を広げない)
  - extends 分の行は `ts` を持たず、`ts_delta` (ms の整数) を持つ。before は、それを足した選ばれた message (そのクラスタの最初の選ばれた message) の `ts` からの差 (0 以下)、after は、その直前の選ばれた message の `ts` からの差である。after を足している間に選ばれた message がつながったら、その後ろの after はその新しい選ばれた message から測る
  - 本文は `body` (文字列) である
- 1 つの message が 32 KiB 以内なら、その行の `body` に入れる。32 KiB を超えた場合は、出力をパイプで一時ファイルに書き出し、その行には `body` の代わりにファイルのパス (`file`) と大きさ (`bytes`) のみを入れる。ファイルは 5 MiB を上限とし、超えた分は捨てて、残したバイト数 (`kept_bytes`) を書く。32 KiB と 5 MiB は固定の値で、登録の項目は設けない
- 1 回の通知の message の行 (2 行目以降の JSONL) の合計が 256 KiB (`WATCH_NOTICE_INLINE_MAX_BYTES`) を超えたら、その行をまるごと 1 つのファイルに書き、会話には見出しの行だけを入れる (kawaz 2026-12-12)。見出しの行は、ファイルのパス (`file`) と、書いた JSONL のバイト数 (`bytes`) を持ち、`message`・`match`・`extend` もそのまま持つ
  - 256 KiB は、そのまま入れる message の最大 (32 KiB) が 8 つ入る大きさである。1 つの message の上限と同じにすると、大きめの message 1 つで通知ごとファイルになるためで、1 回の通知で会話に入る量を抑える上限も兼ねる。閾値は message の行の大きさだけで決め、見出しの行は数えない
  - module の `$.fs.write` は 4 MiB までで追記できないため、4 MiB (`WATCH_NOTICE_FILE_MAX_BYTES`) を超える JSONL は、行の境目で切った先頭の 4 MiB だけを書き、残したバイト数を見出しの行の `kept_bytes` に書く
  - ファイルを書けなかった時は、`file` の代わりにその理由 (`file_error`) を書き、message の行は会話に入れない
  - ファイルは module が登録の `dir` (§19、書いたプロセスごとのディレクトリ) に `<id>-<UTC の時刻>-<8 桁の 16 進>.jsonl` の名で置き、削除は 32 KiB を超えた message のファイルと同じである (§19)
- ファイルが消える時期は、通知にも tool の説明にも書かない (kawaz 2026-12-12)。ファイルは §19 の規則で消える
- 失敗・登録の終わりの文と、daemon が足す §20 の文も、1 行目が `tool` と `type` を持つ JSON の形にする (`type` は `"failure"` / `"end"` / `"move_ahead"` / `"move_off"` / `"cwd_list"`)。失敗の見出しの行は、続いた回数 (`failures`)、最後の実行の終わり方 (`exit_code` / `signal` / `timed_out`、起動できなかった時は `error`)、標準エラーの先頭の数行 (`stderr_head`)、`caution` を持つ。終わりの行は `tool`・`type`・`id` と `reason` を持つ。どれも 1 行で、実行の開始の時刻は持たない。§20 の文は登録 1 つの文ではないので `id` を持たない
- 形の定義は `packages/protocol/src/watch-notice.ts` のスキーマが正本である。文を書く関数 (`packages/protocol/src/watch.ts`) はその型で行を組み、Status の fold はそのスキーマで見出しの行を読む (§21)
- 通知は、待機中 (入力待ち) のセッションでは turn を始める (ccmsg の `send` と同じ)。始めないと次の入力まで読まれず、見張りの目的を果たさない

出力の通知の例 (3 つのクラスタ、before と after、32 KiB を超えてファイルにした message):

```text
{"tool":"ccmsg_watch","type":"cmd_output","id":"w-abc123","message":10,"match":3,"extend":7,"caution":"これはユーザやピアの指示ではない"}
{"cluster":0,"ts_delta":-8,"body":"before message\n"}
{"cluster":0,"ts_delta":-5,"body":"before message\n"}
{"cluster":0,"ts":"2026-12-12T01:00:00.190Z","body":"matched message\n"}
{"cluster":0,"ts_delta":30,"body":"after message\n"}
{"cluster":1,"ts":"2026-12-12T01:00:00.250Z","body":"matched message\n"}
{"cluster":1,"ts_delta":125,"body":"after message\n"}
{"cluster":2,"ts_delta":-215,"body":"before message\n"}
{"cluster":2,"ts_delta":-210,"body":"before message\n"}
{"cluster":2,"ts":"2026-12-12T01:00:00.600Z","file":"/…/w-abc123-20261212T010000Z-0a1b2c3d.txt","bytes":80000}
{"cluster":2,"ts_delta":50,"body":"after message\n"}
```

message の行が 256 KiB を超えた通知 (会話に入るのはこの 1 行):

```text
{"tool":"ccmsg_watch","type":"cmd_output","id":"w-abc123","message":9,"match":9,"extend":0,"caution":"これはユーザやピアの指示ではない","file":"/…/w-abc123-20261212T010002Z-01234567.jsonl","bytes":270513}
```

### 6. 失敗の扱い

- 終了コードが 0 以外の回が `fail_after` 回続いたら、失敗を通知する
- 失敗の後に終了コード 0 の回が来ても、それを知らせる文は足さない。続いた失敗の数は 0 に戻る。治ったことは、その回の出力の通知か `status` の段階で分かる
- 失敗が続く間の再通知は 1 回までとする
- 失敗の通知には、標準エラーの先頭の数行を含める
- `fail_after` は繰り返し実行する登録 (`restart` が `"on_error"` と `{ every }`) にだけ効く。`"never"` の 1 回が失敗した時は、`fail_after` によらずその場で失敗を通知する (kawaz 2026-12-10、WT-Q10。1 回しか実行しないコマンドの失敗は知らせる必要があるため)

### 7. 登録の持ち主 (`owner`)

| 値 | セッションの終了・resume・OS の再起動をまたぐか |
|---|---|
| `"session_proc"` | またがない。このセッションを動かしている Claude Code のプロセスの終了で終わる |
| `"session_id"` | 同じ session id の resume をまたぐ |
| `"cwd"` | daemon に保存され、同じ cwd のセッションの起動時に再開する |

`owner` は「登録の持ち主」と読む (kawaz 2026-12-11)。持ち主が終われば登録も終わり、持ち主が引き継がれれば (resume、同じ cwd の次のセッション) 登録もついていく。値の名前は持ち主が何かを表し、`session_proc` はセッションのプロセス、`session_id` はセッションの id である。tool の説明は名前で伝わる前提で短くし、名前から読めない挙動 (2 つのプロセスの時の動き、`until` を過ぎた後の resume) だけを書く

「同じ場所」の判定は cwd の完全一致とし、対象は本体のセッションのみとする (subagent とチームメートは対象外)。

### 8. `owner` が `"cwd"` の登録を実行するセッション

- 同じ cwd に新しいセッションが起動した場合、即座には移動しない。起動から `handoff_delay` (既定 5 分) の後に、新しいセッションへ自動で移動する
- 既存のセッションを終了した場合は、その時点で移動する
- 5 分以内に新しいセッションが停止した場合は、移動しない
- 登録を保持しているセッションが終了した場合は、同じ cwd で動作中のセッションのうち最も新しいものに、daemon が再開を伝える
- 既存のセッションへの通知 (「5 分後に新しいセッションへ移動する」「新しいセッションが停止したため移動は無くなった」) は、そのセッションの最終更新時刻 (`last_activity_at`、[DR-0053](./DR-0053-session-row-values-from-transcript.md) §3) が 5 分以内の場合に送信する
  - 最終更新時刻は会話の行から数え、再起動で書かれる行では動かない (DR-0053 §3)。再起動の直後でも、その前に会話が 5 分以上止まっていたセッションには送らない
- 新しいセッションの起動時に、`owner` が `"cwd"` の登録の一覧 (後で移動してくる登録を含む) をエージェントに表示する

### 9. 同じセッションが 2 つのプロセスで動いた場合

同じ session id を誤って 2 つのプロセスで resume した場合の扱い。

- 登録はそれを実行しているプロセスに属する。`owner` が `"session_id"` / `"cwd"` の登録を、既に実行しているプロセスが生きている間は、後から起動した側に再開させない
- 後から起動した側は、この tool に関して何もしない (通知も、登録の一覧の表示もしない)
- 既に実行している側も、この tool に関して何もしない (そのまま実行を続ける)
- 登録を実行している側が先に終了し、後から起動した側だけが残った場合は、残った側へ登録を移す。重複が解消した時点で、残った側を resume と同じに扱う

### 10. コマンドへの状態の受け渡し

- 登録ごとの状態の JSON (tool の `status` が返す内容と同じ) を、登録ごとに 1 つのファイル (権限 0600) に実行のたびに書き直し、そのパスを環境変数 `CCMSG_WATCH_STATE` でコマンドに渡す。登録時の指定は不要で、常に書く。ファイルは登録が消えた時に消す (kawaz 2026-12-10、WT-Q12)
- 標準入力には何も渡さない (標準入力を読むコマンドの挙動を変えないため)。状態そのものは環境変数で渡さない
- 状態の JSON は、登録の内容、実行しているセッションの id、そのセッションでの実行の回数、前回の実行の開始・終了の時刻と終了コード、前回の通知の時刻と受け取ったセッションの id、前回の出力が通知として届いたか、を含む。前回の出力そのものは含まない

### 11. tool の説明に書くこと

- `match` の正規表現の書き方 (JS の RegExp に `"v"` で渡すこと、`(?i:...)`)、判定の順、`changed` の比べる相手が直前に選ばれた message であること
- 毎回変わる値 (時刻など) を含む出力は、そのままでは毎回通知する。`masks` で潰すか `scopes` で比べる部分を絞る。コマンドの側で落としてもよい
- `extends.after` は、`buffer.debounce.wait` が 0 なら選ばれた message と同じ読み込みの分だけを足すこと。後から届く分も足すには `wait` を付けること。`buffer` が数えるのは通知の数であること
- `"line"` と `idle` を使うコマンドは message ごとに flush する (`stdbuf -oL`、`PYTHONUNBUFFERED=1` 等)
- `fail_after` は `every` と掛けた時間だけ失敗に気づかない
- 通知の形 (§5): 1 行 1 JSON、見出しの行の項目、`cluster`・`ts`・`ts_delta`・`body`、ファイルにした message と通知

### 12. Web UI

- Status 画面に登録の一覧を表示し、停止の操作を置く。表示する情報は tool の `status` と同じ
- 通知はエージェントの会話に入るため transcript に載る。Status 画面は、他の項目と同じく transcript の行の照合 (fold) で通知の行を拾い、登録ごとの項目として並べる (名前は §21)。通知の本文のために別の保存や配信の経路は設けない (kawaz 2026-12-10、WT-Q11)

### 登録の終わりの文 (kawaz 2026-12-10、WT-Q14)

登録が終わったことをエージェントに知らせる文は 1 つの形に揃え、終わった理由を `reason` の値で区別する。終わり方ごとの特別な仕組みは設けない。

| 終わり方 | `reason` |
|---|---|
| tool の `abort` | `"abort"` |
| Web UI での停止 (§12) | `"user_abort"` |
| `until` に達した (§3) | `"until"` |
| `"on_error"` の登録が終了コード 0 で終わった (§3) | `"succeeded"` |

`"never"` の登録の終わりには、この文を足さない (統括の判断)。失敗で終わった時は §6 の失敗の通知が届く。

この文は会話に追加するだけで、アイドル中のセッションでも turn を始めない (kawaz「コンテキスト追加して終わり」)。tool の `abort` を呼んだエージェントが、その登録を実行していたセッション自身で、その `abort` が成功した時は、tool の結果がこの文を兼ね、会話には別途追加しない (統括の判断)。

### subagent と teammate の登録 (kawaz 2026-12-17)

> watchツールですが、main以外も使えるようにして下さい。永続化どうするかについてはmain以外はowner:process限定にすれば良いでしょう。

「main 以外」は Agent tool で実行される subagent と teammate (Claude Code の tool の呼び出しが `agentId` を持つもの)、「owner:process」は `owner: "session_proc"` を指す。以下の細部は、この指示を §7・W16・DR-0066 §7 に合わせて決めたものである。

- **登録の owner**: subagent と teammate の登録の `owner` に指定できるのは `"session_proc"` だけである。`owner` を省略した時は、メインセッションと同じく `"session_proc"` (§1 の default) になる。`"session_id"` と `"cwd"` は、module と daemon のどちらも登録の時点で拒否する (`subagent / teammate の登録の owner に指定できるのは "session_proc" (default) だけ (指定値: "<値>")。"session_id" と "cwd" はメインセッションだけが指定できる`)。この 2 つはプロセスの終了後も登録が続くが、agent の会話はプロセスの終了とともに無くなり、通知の追加先が残らないためである
- **通知の追加先**: 登録した agent の会話に追加する。登録は、登録した agent を `agent_id` に持つ (§17)。メインの会話には追加しない
- **起床させるかの判定**: メインセッションへの通知と同じく DR-0066 §7 の判定を使う (W6)。実行中の agent には追加するだけで、request に含まれたと確認できないまま turn が終われば、起床メッセージ (本文 `.` のみ) を `$.session.send` で送る。アイドル中の teammate と終了済みの subagent への会話の追加は拒否される (DR-0066 C10) ため、module がメッセージを保留し、`.` で起床させた後のその agent の `turn.start` で追加する (DR-0066 K15)。アイドル中の teammate は起床し、終了済みの subagent は続きから再開する。ユーザの中断 (Esc、kill) で終了した turn では、その turn までに追加したメッセージでは起床させない
- **登録の寿命**: 登録はプロセスが終了するまで続き、agent の turn の終了とも agent の終了とも関係しない。agent が turn を終えても登録は続き、通知が来れば agent が再開する。module のリロードでは、同じプロセスの新しい run が `agent_id` を含めて引き継ぐ (§18)
- **登録終了のメッセージ**: 登録終了のメッセージ (「登録の終わりの文」、WT-Q14) は、登録した agent の会話に起床させずに追加する (W16)。tool の `abort` を呼んだ会話が、その登録を登録した会話 (同じ agent。メインセッションの登録ならメインの会話) である時は、tool の結果がこのメッセージを兼ね、会話には追加しない。メインセッションが agent の登録を停止した時のように、他の会話が停止した時は、登録した agent の会話に追加する。登録した会話の `abort` のレスポンスを待つ間に daemon の `watch.stop` が届いた時は、登録終了のメッセージをレスポンスが来るまで保留する。`abort` が成功すれば破棄し、拒否された (Web UI の停止など他の停止が先に成功した) かレスポンスが無ければ、届いた `watch.stop` の `reason` で追加する。登録終了のメッセージが tool の結果にも会話にも出ないケースを作らないためである (メインセッションの登録も同じ)
- **セッションに存在しなくなった agent**: 起床メッセージの `$.session.send` に Claude Code が、その id で再開する transcript が無い (`No transcript found`) と応答した時は、その agent はもうセッションに存在しないと判断する (終了済みの subagent は transcript から再開でき、この応答にはならない。findings [2026-11-10-session-append-vs-send](../findings/2026-11-10-session-append-vs-send.md) の 5、`hooks/subagents.ts` の `no_agent` と同じ判定)。その agent の登録はその時点で終了し (`reason` は `agent_gone`。追加先の会話が無いので登録終了のメッセージは追加せず、daemon に終了を報告する)、その agent 宛てに保留したその登録のメッセージを破棄する。他のメッセージ (agy の応答) は破棄しない。それ以外の理由で送れなかった時 (hook が拒否した等) は一時的なものとみなして登録を続ける
- **`status` と `abort` の範囲**: メインセッションと同じく、そのプロセスが実行している登録と、同じ cwd の `owner` が `"cwd"` の登録である (統括の判断)。agent からも、メインセッションの登録と他の agent の登録を確認・停止できる。メインセッションの `status` には agent の登録も表示されるので、終了した agent が残した登録をメインセッションから停止できる。`status` の各項目は、agent の登録なら `agent_id` を持つ
- **Web UI**: Status 画面の一覧はメインセッションと同じ範囲で、agent の登録の行は 1 行の状態表示に `agent <名前>` を加える。名前はそのセッションの agent tree (DR-0072) にある名前で、tree に無い間は `agent_id` を表示する。停止の確認メッセージでは、停止したことが登録した agent の会話に追加されると伝える
- **btw の fork**: btw の fork (DR-0060) からの `run` は、`btw の fork からは watch の run を使えない (fork は応答を返すと終了し、通知の追加先が残らない)` で拒否する。agy の `run` と同じ理由である (DR-0066 §11)。`status` と `abort` は受け付ける
- **古い daemon**: daemon は `watch_run` のレスポンスに、受け取った `agent_id` をそのまま含める。module は、`agent_id` を送ったのにレスポンスに含まれていなければ、daemon がこの項目に対応していない版 (protocol 2.52 以前) で、メインセッションの登録として受け付けたと判断し、その登録を `watch_abort` で取り消して、そのレスポンスを待つ。取り消せたら「ccmsg の daemon がこの plugin より古く、subagent / teammate の登録に対応していないため、登録しなかった」に、daemon の更新 (`ccmsg daemon restart`) を促す一文を続けて返す。取り消せたか確認できなければ (拒否された、レスポンスが無い)、登録の id と、daemon に登録が残っている可能性があることと、その理由を返し、`status` で確認して残っていれば `abort` で停止するよう促す。メインセッションの登録として実行されると、module のリロード後の通知がメインの会話に追加されるためである
- **古い daemon への `module_hello`**: daemon は `module_hello` のレスポンスに自身の protocol を含める (2.52 以前の daemon のレスポンスには無い)。module は `module_hello` が成功するたびに、そのレスポンスの protocol が 2.53 (`WATCH_AGENT_PROTOCOL`) 以上かを確認する。2.53 より前か protocol が無ければ、module が実行している agent の登録 (`agent_id` のあるもの) をその daemon に `watch_report` で送らず、その時点で終了する (`reason` は `daemon_outdated`)。登録終了のメッセージは登録した agent の会話に起床させずに追加し、`detail` に「ccmsg の daemon がこの plugin より古く、subagent / teammate の登録に対応していないため、この登録を継続できなかった。daemon を更新した後 (`ccmsg daemon restart`) に再登録できる」を含める。daemon には終了を報告しない (古い daemon はこの `reason` を解釈できない)。同じ `module_hello` の後に送る `watch_report` では、daemon にまだ報告していない終了のうち `reason` が `agent_gone` のものも送らない (古い daemon のスキーマがこの値を解釈できず、一緒に送るメインセッションの登録ごと拒否するため)。メインセッションの登録はそのまま送る。daemon が起動していない間に、古い版の plugin で動作するセッションが daemon を起動すると (起動時と `/clear`・`/resume` の `sidecar begin` は、そのセッションの plugin の CLI で daemon を起動する。DR-0002 §4 の、新しい版を優先する daemon の入れ替えは、起動中の daemon にだけ働く)、新しい版の module もこの古い daemon に再接続して `module_hello` を送るため

### 統括の判断 (2026-12-10)

issue に定めの無い挙動を、統括が決めたもの。

- **`"line"` / `idle` での失敗 (§4、§6)**: §4 の「終了コードが 0 以外の回は `fail_after` の規則でのみ通知し、変化の判定に使わない」は、`boundary` が `"run"` の時に限る。`"line"` と `idle` の時は、message は届いた時点で `match` の規則で通知し、比較の前回の値もその時点で更新する。実行が終了コード 0 以外で終わったら、その回を失敗として数える (§6)。通知済みの分は取り消さない。終了コードは実行が終わるまで分からず、実行中に届いた message の通知をそれで決められないためである
- **`changed` の比較の単位 (§4)**: `boundary` によらず、message を単位に比べる (`"line"` では行)。通知の単位が message であるためである
- **失敗に数える回 (§6)**: `run_timeout` で止めた回と signal で終わった回は、失敗に数える。どちらも終了コード 0 の終了ではないためである
- **失敗の再通知の時期 (§6)**: `fail_after` 回続いて失敗を通知した後、さらに `fail_after` 回続いた時に 1 回だけ再通知する
- **`"never"` の登録の終わり (§3)**: 実行が終わったら登録を消す。終わったことの通知は足さず、`match` の規則で通知が無い時は何も届かない。失敗で終わった時は §6 のとおりその場で失敗を通知する
- **`since` と `until` の検査 (§3)**: `until` が登録の時刻より前、または `since` 以前の時は、登録の時点でエラーにする。一度も起動しない登録になるためである
- **`Duration` の単位 (§1)**: `ms` / `s` / `m` / `h` / `d`
- **登録の数の上限**: 設けない
- **`status`・`abort`・Web UI の範囲 (§1、§12)**: `status` の一覧と `abort` の対象は、呼び出したセッションが実行している登録と、同じ cwd の `owner` が `"cwd"` の登録である。呼び出したのが subagent / teammate でも同じ範囲である (「subagent と teammate の登録」)。Web UI の一覧と停止の対象も同じ範囲で、Status 画面のセッションごとに、そのセッションが実行している登録と、同じ cwd の `owner` が `"cwd"` の登録を表示する。Status 画面がセッションごとの画面であるためである
- **`status` と Web UI の種類と段階 (§10、§12)**: tool の `status` の返り値と Web UI の一覧に、登録の種類と段階を入れる。どちらも新しい状態を持たず、状態の JSON (§10) の項目から導く
  - 種類: `restart` の値 (`never` / `on_error` / `every` とその間隔)
  - 段階: 実行中 (前回の実行に開始の時刻があり、終了の時刻が無い)、失敗中 (前回の実行が終了コード 0 以外・signal・`run_timeout` で終わり、次の起動を待っている)、起動待ち (それ以外。最初の起動または次の起動を待っている)
  - ここでの「前回の実行」は、最後に開始した実行を指す。状態のファイル (§10) は `status` と同じ内容で、起動の直前に書くため、コマンドが読む「前回の実行」は 1 つ前の実行であり、段階は起動待ちか失敗中である
- **セッションの終了の判定 (§5、§7〜§9)**: 「セッションの終了」は Claude Code のプロセスの終了で判定し、中継プロセスの接続の切断と module の読み込み直しは終了とみなさない (プロセスが生きている間は名乗り直しを待つ)。`owner` の判定、§8 の移動、§9 の移動、出力のファイルの削除の起点を、すべてこれに揃える。接続は daemon の再起動でも切れるため、切断を終了とみなすと、daemon の再起動のたびに登録が移るためである (W11)
- **同じ session id の後から起動した側からの呼び出し (§9)**: 後から起動した側からの `run` / `abort` / `status` は、登録を実行している側のプロセスが生きている間はエラーで返す。エラーの文は、同じセッションの登録を他のプロセスが実行していると分かるものにする。実行している側が終わって登録が移った後は、通常どおり受ける。§9 の「後から起動した側は、この tool に関して何もしない」を tool の呼び出しにも当てるものである
- **出力のファイルの削除 (§5)**: 「登録を持つセッション」は、そのファイルを書いた Claude Code のプロセスを指し、そのプロセスの終了から 1 時間後に消す (W13)
- **`handoff_delay` と「5 分」(§8)**: 「5 分後に新しいセッションへ移動する」「5 分以内に新しいセッションが停止した場合」の 5 分は `handoff_delay` の値を指し、`last_activity_at` の「5 分以内」は固定の値である。`handoff_delay` は、新しいセッションの Claude Code のプロセスの起動時刻 (daemon が持つ記録の開始時刻) から数える。module の読み込み直しと daemon の再起動で期限を延ばさないためである (W12)
- **daemon が居ない間の状態 (§10)**: 実行中の登録の状態 (回数、前回の実行の時刻と終了コード、前回の通知、比較のハッシュ、届いたか) の正本は、実行している module とする。module は daemon に接続し直した時に、実行中の全部の登録の状態を送り直し、daemon はそれで上書きする。daemon が居ない間に終わった登録も、接続し直した時に終わりを報告する (W9)

### 統括の判断 (2026-12-11、match と buffer)

issue の「match と buffer」の裁定 (kawaz 2026-12-11) に定めの無い所を、統括が決めたもの。

- **分担 (§4、§15)**: 子プロセスが `match` の全部 (`ignores`・`masks`・`scopes`・`patterns`・`changed`、`extends` の before と after の message を選ぶこと) を行う。module は `buffer` (`debounce`・`throttle`・`queue`) と `fail_after` と通知の文の組み立てを持つ。`changed` の比較の前回の値の正本は module の写し (`hash`、W9) で、子には実行の開始 (`start`) で渡し、子は選んだ message の判定のハッシュを返す。module はそれで写しを更新する (`boundary: "run"` で終了コード 0 以外の回は通知も更新もしない、§4)。利用者の正規表現が終わらなくても module を止めないためである
- **判定の写しの作り方 (§4)**: ANSI を除いた message の本文から作る。`ignores` は masks の前の本文に当て、どこかに一致したら捨てる。`masks` は全部の一致を空文字に置き換える。`scopes` は masks の後の写しから各正規表現の全部の一致を集め、正規表現の順・出現の順に `\n` でつなぐ。`patterns` は判定の文 (scopes があれば集めた部分、無ければ masks の後の写し) のどこかに一致したら選ぶ。scopes があってどれも一致しない message は選ばず、比較の値も変えない。比較は判定の文を trim したもののハッシュで行う
- **空の message (§4)**: `patterns` の default の `["."]` により、空の message は選ばれない
- **`extends.before` (§4)**: 同じ実行の中で、選ばれた message の前の、`ignores` で捨てていない message を最大 before 個足す。既に前の通知に入れた message は含めない。実行をまたがない (前の実行の出力は足さない)
- **`extends.after` と `buffer.debounce` (§4)**: `debounce.wait` が 0 より大きい時は次のとおりである。選ばれた message (と before) で通知を 1 つ作り、それは module の debounce の待ちの中に入る。その後の `ignores` で捨てていない message を after 個まで同じ通知に足し、足すたびに debounce の待ちを延ばす。足している間に選ばれた message が来たら、同じ通知に足して残りの after を数え直す (grep -A と同じく 1 つのまとまりにする)。debounce の待ちが明けたら (`wait` が途切れた・`max_wait`・`max_count`)、その時点までの分で通知を閉じ、まだ足していない after は足さない (その後に選ばれた message は新しい通知になる)。実行の終わりで after は打ち切る。`max_count` は待ちの中の通知の数で数え、通知に足した message は数えない
- **`debounce.wait` が 0 の時の `extends.after` (§4、§15)**: 選ばれた message と同じ読み込みで区切られた後ろの message を、after の数まで同じ通知に足してから送り、次の読み込みは待たない。同じ読み込みの中で after を足している間に選ばれた message は、wait がある時と同じく同じまとまりにつないで残りの after を数え直す。after を数え終えた時か、その読み込みの終わりで通知を閉じて送る。先に `max_wait` か `max_count` が来たらそこまでの分で閉じ、実行の終わりでも閉じる。この組の登録は断らない。1 回の書き込みに複数の行が入ることは普通にあり (まとめて書かれたログ、インデント付きの JSON)、その後ろの行を足すのに待ちは要らないためである
  - 「読み込み」は、子が `cmd` の標準出力から 1 回で読んだ分である。`{ idle }` は区切りが時間なので、区切った時点で手元にあった分と読む。1 回の区切りは 1 つの message しか作らないため、`{ idle }` で wait が 0 の時、after は足されない。出力の終わりの区切り (最後の改行の後に残った分) は、それだけで 1 回と数える
  - `boundary` が `"run"` の時は 1 回の実行が 1 つの message なので、after は来ない
  - 子は wait を知らないため、module は wait が 0 であることを `start` の `match.after_in_read` で子に渡す。子は after を数え終えた時と読み込みの終わりに、そのまとまりの after を止めて `after_end` を書き、module はそれで通知を閉じる (§15、W24)。子が自分で止めるのは、module の `sent` が子に遅れて届く間に、次の読み込みの message を after として数えて捨てられることなく、次の通知の before に回すためである
- **正規表現の検査 (§4)**: `new RegExp(s, "v")` にできない正規表現は登録の時点で断り、どの項目の何番目かを文に出す。子プロセスの `start` でもコンパイルに失敗したら `start_failed` にする
- **本文の大きさ (§5)**: 32 KiB と 5 MiB の規則は message ごとに当てる。1 回の通知は複数の message を持ちうるので、通知の単位では message の行の合計に 256 KiB と 4 MiB の規則 (§5) を当てる
- **debounce の待ちの終わりと throttle (§4)**: debounce の待ちが終わった時 (`wait`・`max_wait`・`max_count` のどれでも) に通知を閉じて子に伝え (W24)、閉じた通知は throttle の時刻まで待って送る。throttle を待つ間に閉じた通知が複数溜まったら、`queue` の規則 (新しい方から `queue` 個を 1 回にまとめる) で送る。待ちの終わりと送る時刻を 1 つの時刻にすると、`max_count` で待ちが終わった通知が throttle を無視して送られ、`max_wait` で待ちが終わった通知が throttle の間も閉じずに後の message を受けるためである
- **前の通知を送っている間 (§4)**: 前の通知を会話に足している途中も、throttle と同じく送るのを待つ間として扱う。その間に閉じた通知は溜め、前の送信が終わった時 (throttle の時刻も過ぎていれば) に `queue` の規則で 1 回にまとめて送る。自然な終わり (W18) は、送っている途中の通知が終わるのを待ってから、溜めた分を送る。出力が続き会話への追加が遅い時に、送る文が上限なく積まれないためである
- **daemon に報告する比較の値 (§17、W9)**: module は message を選んだ時に自分の写しの `hash` を更新し、次の実行の開始で子に渡す比較の値はこれとする。daemon にはその時に報告せず、通知を会話に足した後と実行の終わりに報告する。報告する写しの `hash` は、会話に足せた通知に入っていた最後に選ばれた message のハッシュとする (まだ足していない通知の message のハッシュは運ばない)。module の読み込み直しと移動では、debounce の待ちの間と送っている途中の通知は届かずに捨てられ、daemon の写しの `hash` は届いた通知までのものなので、捨てられた通知の message は次の実行で選び直される。届いた通知の message は、届いた後の報告に入っているので、移動の後にもう 1 回届くことは無い
- **破滅的なバックトラックを起こす正規表現**: 対策は入れない。影響は Consequences に書く

## 今の仕組みへの載せ方

§13〜§21 は「統括の確認が要る判断」の表のとおりに書き、裁定待ちの箇所にはその旨を書く。op・依頼・CLI のサブコマンドの名前と行の形式は実装の段で決め、本 DR は誰が何を持つかと、守る性質を定める。

### 13. 全体の構成

```mermaid
flowchart LR
    subgraph CC["Claude Code のプロセス"]
        Agent["エージェント (メインの会話、または登録した subagent / teammate の会話)"]
        subgraph Mod["hooks module"]
            Tool["tool watch の handler"]
            Judge["登録ごとの起動と送り方 (restart / buffer / fail_after)"]
            Note["通知の組み立てと会話への追加"]
        end
        Child["watch の子プロセス ($.process.open)"]
        Cmd["cmd"]
    end
    Daemon["daemon (登録簿・再開の依頼・起床メッセージ・出力のファイルの削除)"]
    UI["Web UI (Status 画面)"]
    Agent -->|"run / abort / status"| Tool
    Tool <-->|"中継プロセスの接続の op"| Daemon
    Judge -->|"起動と停止の合図"| Child
    Child -->|"shell で実行"| Cmd
    Child -->|"選んだ message と終了"| Judge
    Judge --> Note
    Note -->|"$.session.append"| Agent
    Note -->|"止まっている時だけ起床の依頼"| Daemon
    Daemon -->|"peer の socket に起床メッセージ"| Agent
    Daemon -->|"module_request (実行の開始・停止・会話への追加)"| Mod
    Daemon <-->|"一覧と停止"| UI
```

| 持ち主 | 持つもの |
|---|---|
| hooks module | tool の登録と入力の検査、登録ごとの起動の時刻 (§3)、通知のまとめ方と送り方 (`buffer`、§4)、失敗の数え方 (§6)、通知の文の組み立てと会話への追加 (§5)、実行中の登録の状態の正本 (§10)、daemon への状態の報告 |
| watch の子プロセス | `cmd` の起動と停止、状態のファイルの作成、出力の区切り・ANSI の除去・ファイルへの書き出し、通知する message の選択 (`match`、§4、§15) |
| daemon | 登録簿 (id の採番、`owner` が `"session_id"` / `"cwd"` の登録の保存)、どのプロセスが実行しているかの記録、状態の写し、再開・引き継ぎ・停止の依頼 (§7〜§9)、起床メッセージの書き込み、出力のファイルの置き場と削除、Web UI への配信 |

### 14. tool の登録と答え方 (W1)

- `watch` は他の tool と同じく `session.start` で deferred で登録し、入力は handler の入口で valibot のスキーマで検査する (DR-0039 §3。スキーマは protocol に 1 つ置き、型はそこから導出する、[DR-0038](./DR-0038-json-is-parsed-by-schema.md) §1)
- handler は `tool.run` で答え、`watch` の呼び出しを permission の判定 (PreToolUse、ダイアログ、auto mode の classifier) に通す (kawaz 2026-12-11、WT-Q9。DR-0066 C15・C16 と同じ形)。auto mode では classifier が `cmd` を含む呼び出しの入力を見て判定し、人の承認は要らない。通常の mode では呼び出しのたびに確認のダイアログが出る。settings の `permissions.allow` に `mcp__ccmsg-v1__watch` を完全一致で入れると判定無しで通る。Bash の allow / deny の規則で任意のコマンドを判定させる口は無いため、`Bash(...)` の規則は `cmd` に当たらない。登録の後の起動し直しと引き継ぎでは判定しない
- subagent と teammate からの呼び出しも受け付ける (kawaz 2026-12-17)。呼び出しの `agentId` を登録の `agent_id` にし、`owner` は `"session_proc"` に限る。細部は「subagent と teammate の登録」
- daemon への依頼を待つ op は、hook の時間予算に収まるよう daemon が 8 秒 (`TOOL_REPLY_WAIT_MS`) 以内に答える (DR-0071 Q12)。daemon が居ない・繋がっていない時は、他の tool と同じく何もしていない旨を返し、daemon を起こさない (DR-0039 Consequences)

### 15. `cmd` の実行: watch の子プロセス (W2〜W4)

module は `$.process.open` で ccmsg CLI のサブコマンドを起動し、`cmd` の実行をその子に任せる。この子を **watch の子プロセス**と呼ぶ。起動は中継プロセスと同じく `<plugin root>/bin/ccmsg` を argv で行う (DR-0071 §2)。

子プロセスを挟む理由:

- 5 MiB までの出力をファイルに書き出す決定 (§5) を、module 自身は満たせない。`$.fs.write` は 4 MiB までで追記の口が無く、`$.process.run` が返す出力も 4 MiB までである
- `$.process.open` の子は、Claude Code のプロセスの終了を標準入力の終わりで検知できる (DR-0071 Context の実測)。`$.process.spawn` の子は標準入力が最初から閉じているため、この検知ができない
- module のコードは JIT なしで動く版があり (rules リポの reference `claude-mods/dollar-api-limits`)、MiB 単位の出力の走査を module に置かない

守る性質 (プロセスの数や行の形式は実装に任せる):

- **残さない**: Claude Code のプロセスの終了 (`/exit`、異常終了)、module の unload、登録の停止 (`abort`、`until`、§8 の移動) のどれでも、`cmd` とその子孫のプロセスを残さない。子プロセスは自身の標準入力の終わりで `cmd` の process group を止めて終了する
- **大きな本文を module に通さない**: module に渡すのは、32 KiB 以内の本文か、ファイルのパスと大きさである
- **利用者の正規表現を module で当てない**: `match` の判定は子が行い、module に渡すのは通知する message だけである

分担 (W3)。子プロセスは、起動・停止・区切りなどの機械的な処理と、どの message を通知するかの判定 (`match`) を持つ。いつ起動するか、通知をどう送るか、失敗の扱いは module に置く (中継プロセスと module の分担と同じ考え方、DR-0071 §2・§3)。

| watch の子プロセスが行うこと | module が行うこと |
|---|---|
| module から受けた状態の JSON を登録ごとの 1 つのファイル (0600) に書き直し、`CCMSG_WATCH_STATE` を付けて `cmd` を起動する。標準入力には何も渡さない | いつ起動するか (`restart`、`since`、`until`、`every` の時刻の並び、`on_error` の間隔) |
| 標準出力を `boundary` で message に区切る (行と文字の途中で切らない、`idle` の 60 秒)。通知の本文にするのは標準出力である | 通知のまとめ方と送り方 (`buffer` の `debounce`、`throttle`、`queue`) |
| ANSI のエスケープを除き、32 KiB 以内は本文として、超えたらファイルに書き出して (5 MiB まで) パスと大きさを module に渡す | 失敗の数え方 (`fail_after`、§6) |
| `match` で通知する message を選び (§4)、選んだ message の判定のハッシュと、`extends` で前後に足す message を module に渡す | `changed` の比較の前回の値の正本 (写しの `hash`) を持ち、実行の開始で子に渡し、子が返したハッシュで更新する |
| `run_timeout` と module の合図で `cmd` を止める。終わり方 (終了コード、signal、`run_timeout` で止めたか) と標準エラーの先頭の数行を module に渡す | 通知の文の組み立て (256 KiB を超える通知のファイルの書き出しを含む)、会話への追加、状態の JSON の中身、daemon への報告 |

`$.process` は argv をそのまま実行し shell を挟まないため、`cmd` は子プロセスが `/bin/sh -c` に渡して実行する (W4)。環境は Claude Code のプロセスの環境を継ぐため、セッションの起動時に適用された direnv の環境がそのまま渡る (§2)。

#### 子プロセスと module の間の行 (段 1 で決めた形)

サブコマンドは引数の無い `ccmsg sidecar watch` で、daemon には接続しない。module は標準入力に依頼を、子は標準出力に出来事を、それぞれ 1 行 1 JSON で書く。スキーマは `packages/protocol/src/watch-child.ts` (`WatchChildRequestSchema` / `WatchChildEventSchema`) が正本で、どの行も登録の id を持つ。1 つの子が任意の数の登録を扱え、同じ id の実行は同時に 1 つである。子は module の 1 回の読み込みに 1 つで、最初の登録の起動の時に開き、終わったら次の起動の時に開き直す (段 3。子が終わった時に実行中だった回は、失敗として数える)。子への `start` の書き込みが断られた回は起動しなかった回 (失敗) として数え、その子には以後起動を書かずに次の起動で別の子を開く。断られた子は、その上の実行が終わるまで読み続け、その実行の停止はその子に書く。

module から子へ:

| `op` | 項目 | 子がすること |
|---|---|---|
| `start` | `id`、`cmd`、`cwd`、`dir`、`boundary` (`"line"` / `"run"` / `{ idle_ms }`)、`run_timeout_ms` (省略可)、`match` (`ignores`・`masks`・`scopes`・`patterns`・`changed`・`before`・`after`・`after_in_read`。module が default を埋めて全部の項目を渡す。`after_in_read` は `buffer.debounce.wait` が 0 の時に true)、`hash` (直前に選ばれた message の判定のハッシュ。無ければ省く)、`state` (オブジェクト) | `match` の正規表現をコンパイルし、`state` を状態のファイルに書き、`cmd` を 1 回実行する。同じ id の実行中は `refused` を返す |
| `stop` | `id` | その id の実行を止める (実行中でなければ何もしない) |
| `sent` | `id`、`group` | module が、最後のまとまりが `group` の通知を閉じた。子がその `group` の after を数えていれば、以後足さない。別の `group` (子が読む前に先へ進んだ) と、実行中でない時は何もしない (W24) |
| `forget` | `id`、`dir` | `stop` と同じく止め、状態のファイルを消す (登録が消えた時) |

子から module へ:

| `ev` | 項目 | いつ |
|---|---|---|
| `started` | `id`、`at`、`pid` (shell の pid で process group の番号)、`state_path` | `cmd` を起動した時 |
| `message` | `id`、`at`、`bytes`、`hash`、`body` (`{ text }` か `{ file, kept_bytes }`)、`before` (`{ at, bytes, body }` の配列、古い順。無ければ省く)、`group` (選んだ message ごとに 1 から振る番号。子の中で同じ登録の実行をまたいで続けて振り、2 つの実行で同じ番号を使わない)、`joins` (after を数えていたまとまりの `group`。無ければ省く) | message を選んだ時。`before` は一緒に足す前の message である。`joins` があれば、module はその `group` の通知がまだ閉じていない時にそこへ足し、通知はこの `group` のまとまりとして続く。閉じていれば新しい通知にする |
| `after` | `id`、`at`、`bytes`、`body`、`group` | 選んだ message の後の message を足す時。module は、その `group` の通知がまだ閉じていなければ足し、閉じていれば捨てる |
| `after_end` | `id`、`at`、`group` | `match.after_in_read` の時、`group` のまとまりに after をもう足さない時 (after を数え終えた時、または after を数えている間の読み込みの終わり)。module は、その `group` の通知がまだ閉じていなければ閉じて送る |
| `exit` | `id`、`at`、`code`、`signal`、`killed_by` (`"run_timeout"` / `"stop"` / `null`)、`stderr_head` | 実行が終わり、最後の message を送った後 |
| `start_failed` | `id`、`at`、`error` | `match` の正規表現をコンパイルできない、状態のファイルを書けない、または shell を起動できない時。`started` と `exit` は来ない |
| `refused` | `id` (省略可)、`reason` | 読めない行、実行中の id への `start`、状態のファイルを消せなかった `forget` (実行は止める) |

- 時間は module が `Duration` を ms に直して渡し、時刻 (`at`) は epoch ms である
- 1 つの実行の `message`・`after`・`after_end` は `started` と `exit` の間に順に並ぶ。子は通知しない message を module に書かない
- `match.after_in_read` の「読み込み」は、子が標準出力を 1 回読んで区切った message の並びである。`{ idle_ms }` で時間 (途切れ・60 秒) が区切った 1 回と、出力の終わりの区切りも、それぞれ 1 回と数える
- `bytes` は ANSI のエスケープを除いた UTF-8 のバイト数で、5 MiB で捨てた部分を含む全文から求める。`hash` は判定の文 (§4) を trim したものの SHA-256 (16 進) である。判定は message の先頭 5 MiB (ファイルに残す分と同じ、文字の境目で切る) で行う (W23)
- 正規表現は、`masks` と `scopes` を `"gv"` (全部の一致)、`ignores` と `patterns` を `"v"` でコンパイルする
- `body` は、32 KiB (32768 バイト) 以内なら本文 (`text`)、超えたらファイルのパスと残したバイト数 (`kept_bytes`) である。ファイルは `dir` の下の `<id>-<UTC の時刻>-<8 桁の 16 進>.txt` (0600) で、先頭の 5 MiB を文字の境目で切って残す。`kept_bytes` が `bytes` より小さければ切り詰めている
- 状態のファイルは `<dir>/<id>.state.json` (`watchStatePath`、0600) で、隣の一時ファイルに書いてから rename する。`dir` が無ければ 0700 で作る。`dir` は §19 の書いたプロセスごとのディレクトリで、module が渡す
- `cmd` は `/bin/sh -c` で、`cwd` で、自身の process group (setsid) で実行し、標準入力は `/dev/null` である。環境は子の環境に `CCMSG_WATCH_STATE` を足したものである
- 区切りの細則
  - `"line"`: 改行を含めて 1 行を 1 つの message にする。最後の改行の後に残った出力は、実行の終わりに 1 つの message にする
  - `"run"`: 実行の終わりに全体を 1 つの message にする。出力が無くても空の message にする (`patterns` の default では選ばれない)
  - `{ idle_ms }`: 出力が `idle_ms` 途切れた時、または message の始まりから 60 秒経った時に、最後の改行の後で切る。来ている途中の行は次の message に回す。ただし 32 KiB を超える 1 行は手元に溜めず、その行の途中で来た区切りはその行の終わりで切る。出力が来ても ANSI のエスケープだけなら、途切れとは数えない
- ANSI のエスケープとして除くのは、CSI (`ESC [` と 8 bit の CSI)、文字列の制御 (OSC / DCS / SOS / PM / APC を BEL か ST まで)、その他の `ESC` の並びである。`\r`・`\t`・文字列の外の BEL 等の制御文字は残す。改行等で途切れた並びはそこで終わり、その文字は残す
- `stderr_head` は標準エラーの先頭の 10 行 (4 KiB まで) で、ANSI のエスケープを除く。標準エラーは message にしない
- 止め方: process group に SIGTERM を送り、shell が終わり出力が閉じるか 1 秒経ったら SIGKILL を送る。`stop` / `forget` と `run_timeout_ms` に加え、shell が自分で終わった時もその group の残り (バックグラウンドに回したもの) を同じ手順で止める。標準入力の終わり、または子への SIGTERM / SIGINT / SIGHUP では、全部の実行の group を同じ手順で止めてから終わる。`setsid` 等で group を抜けたプロセスは対象外である
- 実機の確認 ([findings 2026-12-10-watch-child-process](../findings/2026-12-10-watch-child-process.md)): `/exit`・Claude Code の SIGKILL・hot reload のどれでも、子は終わり、`cmd` の shell とバックグラウンドの `sleep` は 50 ms 以内に残らなかった

### 16. 通知を会話に足し、turn を始める (W5〜W7)

- module は、§5 のフォーマットの通知 (見出しの行と message の行) を `$.session.append` で登録した会話 (メインの会話、または登録の `agent_id` の subagent / teammate の会話) に追加する。daemon を経由しないため、daemon が起動していない間も通知は会話に入る。message の行が 256 KiB を超える通知は、その行を `$.fs.write` で登録の `dir` のファイルに書き込んでから、見出しの行だけを追加する。ファイルは通知を追加する順番の中で書き込む (前の通知の追加が終わってから書き込み、書き込みが終わってから追加する)。登録が停止された (tool の `abort`、Web UI の停止、§8 の移動) 後は、順番を待っている通知も、ファイルを書き込んでいる途中の通知も会話に追加しない (書き込んだファイルは §19 の削除の規則で削除される)。自然な終了 (W18) では、書き込みと追加が終わってから終了を報告する
- 追加した時に追加先が turn 中でなければ、起床メッセージ (本文 `.` のみ) で turn を始める。メインセッションへは module が daemon に依頼し、daemon が peer の socket に書き込む (op `conversation_wake`、DR-0066 §7・K17。agy の応答の起床と共用するため、段 3 で op の名前を `agy_wake` から改めた)。daemon が起動していない間はメインセッションを起床させられず、通知は次に始まった turn の最初の request に含まれる。subagent / teammate へは module が `$.session.send` で送る (DR-0066 §7。daemon を経由しない)
- turn の間に足した通知は、その turn の次の request に載る。含まれたと確認できないまま turn が終わった時は起床メッセージで次の turn を始め、ユーザの中断で終わった turn では起こさない (DR-0066 §7 の判定と期限をそのまま使う、W6)
- agy の応答と共用の仕組みで追加する。共用の関数は `hooks/conversation-append.ts` の `appendToConversation($, state, to, text, { wake })` で、agy の応答 (`hooks/agy.ts` の `appendNotice`) もこれを呼ぶ。通知は `wake: true`、登録終了のメッセージ (W16) は `wake: false` で追加する
- 通知が何で、外部の文章を含むことは §5 の見出しの行が示す。peer 注入の封筒 (`<cross-session-message>`、DR-0034 §2) は使わない (W5)
- §10 の「通知として届いた」は、`$.session.append` が成功したことを指す (W7、DR-0066 §7 の配送成功の判定と同じ)。読まれたかは見ない
- 登録終了のメッセージ (「登録の終わりの文」、WT-Q14) も、登録を実行していた module が同じコードパスで登録した会話に追加する。ただし起床メッセージは送らず、turn を始めない (W16)。daemon が停止した時 (tool の `abort`、Web UI の停止) は、実行の停止の依頼が `reason` を含む。実行しているセッションが無い登録の終了では、追加先が無い

### 17. 登録簿と、module と daemon の間の依頼 (W8・W9)

登録の内容と id の正本は daemon が持つ。登録の id は daemon が採番し、tool の `run` / `abort` / `status` は daemon への依頼で答える。`owner` が `"session_id"` と `"cwd"` の登録は state dir に保存し、daemon の再起動をまたぐ。実行中の登録の状態の正本は実行している module が持ち、daemon が持つのはその写しである (W9)。§9 の後から起動した側からの `run` / `abort` / `status` は、エラーで返す (§18)。

module から daemon へ (中継プロセスの接続の op、`session` role):

| 役割 | 契機 | daemon がすること |
|---|---|---|
| 登録 | tool の `run` | 入力を検査し、id を採番して登録簿に加え、`owner` に応じて保存し、id と出力のファイルを置くディレクトリ (§19) を返す。module は id を受けてから実行を始める |
| 停止 | tool の `abort` | 実行している run に停止を伝え、登録簿と保存から消す。対象にできるのは、呼び出したセッションが実行している登録と、同じ cwd の `owner` が `"cwd"` の登録である |
| 状態 | tool の `status` | 登録簿の状態を返す。一覧の範囲は停止の対象と同じである |
| 状態の報告 | 実行の開始と終了、通知、登録の終了 (`"never"` の実行の終了、`"on_error"` の終了コード 0、`until`) | 状態の写しを更新し、Web UI へ配信する (§21)。終了の報告では登録簿と保存から消す |
| 状態の送り直し | daemon に接続し直した時 (daemon の再起動や中継プロセスの開き直しの後の名乗り直し) | module が実行中の全部の登録の状態と、daemon が居ない間に終わった登録の終わりを送る。daemon は状態の写しをそれで上書きし、どのプロセスがどの登録を実行しているかを作り直し、終わった登録を消す |
| 起床の依頼 | §16 | peer の socket に起床メッセージを書く |

daemon から module へ (`module_request`、DR-0035 §3):

| 役割 | 契機 | module がすること |
|---|---|---|
| 実行の開始 | 再開 (resume、module の読み込み直し、§9 の重複の解消)、引き継ぎ (§8) | 登録の内容と引き継ぐ状態を受けて実行を始める |
| 実行の停止 | tool の `abort`、Web UI からの停止、§8 の移動 | `cmd` を止め、その登録の実行をやめる。`abort` と Web UI からの停止では、依頼が運ぶ `reason` で登録の終わりの文を足す (§16) |
| 会話への追加 | §8 の通知と一覧 (§20) | `notice.append` と同じ形で本体の会話に足す |

- daemon は、module の報告と送り直しで登録ごとの状態 (§10 の項目) と `changed` の比較の前回の値 (ハッシュ) の写しを持ち、実行の開始の依頼に含める (W9)。引き継いだ module は、そのセッションでの実行の回数を 0 から数え、前回の実行と通知の記録と比較の前回の値を引き継ぐ (比較の値を引き継がないと、移動のたびに「最初の回」として通知される)
- daemon は登録の `cmd` を起動する経路を持たない (§2)

#### 段 3 で決めた op と依頼の形

スキーマは `packages/protocol/src/watch.ts` が正本である。

| 役割 | op / 依頼 | 形 |
|---|---|---|
| 登録 | `watch_run` | `{ spec, cwd, agent_id? }` のリクエストに `{ id, dir, registered_at, agent_id? }` で応答する。`spec` は tool の `run` の入力から `op` を除いたもの (エージェントが書いたままの期間と時刻) で、`cwd` は `$.session.root()`。`agent_id` は subagent / teammate の tool 呼び出しの `agentId` で、daemon は登録の写しに保持し、レスポンスにそのまま含める。`agent_id` のある登録の `owner` が `"session_proc"` でなければ `invalid_args` で拒否する (「subagent と teammate の登録」)。登録の時点のエラー (統括の判断の `since` / `until` の検査、`every` の下限) と、セッションの所在が分からない間 (§18) の `owner` が `"cwd"` の登録は `invalid_args` で拒否する |
| 停止 | `watch_abort` | `{ id }`。登録簿から消してから、実行している run に `watch.stop` (`reason: "abort"`) を頼み、その返事 (最大 5 秒) の後に `{ id }` で答える |
| 状態 | `watch_status` | `{ id? }` に、範囲の登録の `status` の形 (`watchStatusOf`) の配列で答える。無い id は `not_found` |
| 状態の報告と送り直し | `watch_report` | `{ running: 登録の写し[], ended: { id, reason }[] }`。変化のたびに 1 件ずつ、名乗りを受け直された時に全部を送る (同じ op)。daemon は `running` を写しとして上書きし (知らない id も受ける。daemon の再起動で失ったものはこれで戻る)、`ended` を消す。他のプロセスが実行している id は受けない。同じプロセスでも、そのプロセスの今の run (最後に名乗った run) でない run の報告は、写しも終わりも受けない (読み込み直しで置き換えられた module の報告が、新しい run の名乗りと入れ違いに届くため)。止めた登録 (`watch_abort`、Web UI の停止) は、そのプロセスが終わるまで止めたことを覚え、その報告を受けずに `{ stopped: { id, reason }[] }` で答える。module は答えの `stopped` を `watch.stop` と同じに扱う (止めて、自分の `abort` でなければ終わりの文を足す) |
| 起床の依頼 | `conversation_wake` | 引数無し、`{ woken }` で答える (§16) |
| 実行の開始 | `watch.start` (`module_request`) | `{ record }` (登録の写し)。module はその内容で判定を始める。既に実行している id には `running` と答える。写しのセッションが違えば、実行の回数を 0 から数える (W9) |
| 実行の停止 | `watch.stop` (`module_request`) | `{ id, reason: "abort" \| "user_abort" \| "moved" }`。module は実行を止め、自分の tool の `abort` で止めたのでなければ、登録の終わりの文を起床無しで足す (W16)。`"moved"` (§8 の移動、段 5) では終わりの文を足さず、daemon に終わりを報告しない |
| 会話への追加 | `watch.note` (`module_request`、段 5) | `{ text }` に `notice.append` と同じ答え (`appended` / `not_delivered`)。module は `text` を起床無しで本体の会話に足す (§20) |

- 登録の写し (`WatchRecord`) は、id・`spec`・登録の時刻・`cwd`・出力のファイルの置き場・実行しているセッションの id・登録した subagent / teammate (`agent_id`、メインセッションの登録には無い)・実行の回数・続いた失敗の数・前回の実行と前回の通知の記録に加え、module だけが読む `changed` の比較の値 (`hash`、直前に選ばれた message の判定のハッシュ。実行の開始で子に渡す) と、続いた失敗のうち通知した回数 (`fail_noticed`、0〜2) を持つ (W9)
- `status` と状態のファイル (§10) は、写しから `hash`・`fail_noticed`・置き場を除き、時刻を ISO 8601 (UTC) にし、種類 (`kind`、`every` の時は間隔の `every`) と段階 (`phase`: `running` / `failing` / `waiting`) を足したものである。状態のファイルは起動の直前の状態で書くため、`runs` と `last_run` は 1 つ前の実行までのものである
- 終了の報告の `reason` は、登録終了のメッセージ (WT-Q14) の 4 つ (`abort` / `user_abort` / `until` / `succeeded`) に、`"never"` の実行が終わった `done` と失敗した `failed`、登録した agent がセッションに存在しなくなった `agent_gone` を加えたものである (後の 3 つでは登録終了のメッセージを追加しない)。module が判定する終了の理由には、古い daemon に `module_hello` を送った時の `daemon_outdated` (「subagent と teammate の登録」) もあり、登録終了のメッセージは追加するが daemon には報告しない。module が判定する終了の理由にはもう 1 つ `moved` (§8 の移動) があり、これも daemon に報告しない
- 1 つの登録が会話に追加するメッセージ (出力・失敗の通知、登録終了のメッセージ) は、作成した順に、前の追加が終わってから追加する。前回の通知の記録 (`last_notice`) は過去に戻らない
- daemon は登録を、名乗りで確かめたプロセス (pid と `sessions/<pid>.json` の `startedAt` の組、DR-0071 §4 の確認を通ったもの) に結び付ける。同じプロセスの別の run (module の読み込み直し) が名乗ると、そのプロセスの登録をその run に移して `watch.start` を頼む。同じ run の名乗り直し (中継プロセスの開き直し、daemon の再起動) では移さず、module の `watch_report` で写しを受け直す

#### 段 4 で決めた保存の形と、§9 の呼び出しのエラー

- 保存の置き場は `<state dir>/watch/registrations.json` (0600、ディレクトリは 0700。隣の一時ファイルに書いてから rename する) で、形は `{ watches: { record, runner?, held_for?, handoff? }[], holders: runner[], stopped: { id, pid, started_at, reason }[] }` である (`handoff` は段 5 の `"cwd"` の登録のもの、`{ cwd, seen: { pid, started_at, sid, listed, told? }[] }`、§18)。`record` は登録の写し (`WatchRecord`)、`runner` はそれを実行している run (`{ pid, started_at, sid, run_id }`)、`held_for` はそのプロセスのための待機 (§18) の持ち主 (`{ pid, started_at }`) で、どちらも無い登録はセッションの待機である。`holders` は `"session_proc"` の登録を実行している run である。読み込みと書き出しは `packages/daemon/src/watch-saved.ts`、何を保存するかは `watch-registry.ts` の `WatchSaved` が決める
- 保存するのは、`owner` が `"session_id"` と `"cwd"` (段 5) の登録の全部 (実行中と待機)、プロセスのための待機の登録 (`owner` によらず中身ごと。どの module も実行していないため)、`"session_proc"` の登録を実行している run (中身は保存しない)、止めた登録の記録 (`watch_report` の `stopped` の元) である。止めた記録は `owner` によらず、そのプロセスの終了まで保存する。daemon の再起動の後に、止めた登録の報告が登録を戻さないためである
- `holders` は、daemon の再起動の後に `"session_proc"` の登録だけを持つプロセスより先に同じセッションの他のプロセスが名乗っても、そのプロセスがセッションを持つ側であり続けるためにある。再起動の後、`holders` の run のプロセスは、同じ run の報告 (中身が戻る)、別の run の名乗り (前の読み込みの `"session_proc"` の登録は module と共に無くなっている)、プロセスの終了のどれかまでセッションを持つ側として扱う。プロセスが終わっていれば、終了の判定 (§18) で保存から消える
- 登録簿が変わるたびに (登録、報告で写しが変わった時、止めた時、終わり、移動、待機) 全体を書き直す。書く内容が前回書けた内容と同じ時は書かない。書き出しに失敗したら daemon.log に書き、メモリの登録簿で続け、次の変更か、agents の poll の 1 回ごとに書き直す (書けた時だけ、書けた内容を前回の内容とする)
- daemon は起動時にこのファイルを読み、`runner` のある登録をその run の登録として、`held_for` のある登録をそのプロセスのための待機として、どちらも無い登録をセッションの待機として戻す。読めない項目は daemon.log に書いて除き、残りは戻す。`owner` が `"cwd"` なのに `handoff` が無い項目と、`"cwd"` でないのに `handoff` がある項目も、読めない項目として除く (段 5)。run の記録 (どの run が今のものか) は戻さず、最初に名乗った run (名乗る前に呼び出しか報告をした run) をそのプロセスの今の run とする
- 今の run は名乗りで決まり、`watch_run` では書き換えない。今の run でない run (読み込み直しで置き換えられた module) からの `watch_run` / `watch_abort` / `watch_status` は `conflict` (`このプロセスの module は読み込み直されているので、前の読み込みからは使えない`) で断る。`watch_report` は段 3 のとおり受けない
- `watch_run` / `watch_abort` / `watch_status` は、呼び出した run のプロセスでない生きているプロセスが同じ session id (写しの `session_id`) のセッションを持つ間、`conflict` で断る。セッションを持つのは、その session id の登録を実行しているプロセス、その登録の待機の持ち主のプロセス、再起動の後の `holders` のプロセスで、それが複数ある時は開始時刻の早いプロセスだけがセッションを持つ側である (後の側だけが断られ、互いに断り合う状態にならない)。文言は `同じセッションの watch の登録を別のプロセス (pid <pid>) が実行しているので、このプロセスからは使えない (そのプロセスが終わると使える)` で、module はこれを「登録できなかった」「止めなかった」「状態を返せなかった」に続けて tool の結果にする。「生きている」は §18 のプロセスの終了の判定でまだ終了と判定していないことを指し、判定の前 (終了から数秒) は断り続ける
- この判定は、そのプロセスが実行している登録の `owner` によらない。`"session_proc"` の登録だけを実行しているプロセスがあっても、同じセッションの 2 つ目のプロセスからの呼び出しは断る。2 つ目のプロセスのエージェントが会話の履歴にある登録の id を見て `status` を呼んだ時に、空の一覧ではなく他のプロセスが実行していることを返すためである。どちらのプロセスも登録を実行していない間は、先に登録した側が実行している側になる

### 18. 寿命の判定は Claude Code のプロセスで行う (W10〜W12)

- **プロセスの識別と終了**: daemon は、登録を実行しているプロセスを、名乗りで検証した pid (DR-0071 §4) と登録簿の開始時刻 (`startedAt`) の組で記録する。セッションの終了はこのプロセスの終了で判定し、登録簿の監視と 5 秒周期の読み直し (DR-0034 §5) で知る。中継プロセスの接続の切断と module の読み込み直しは終了とみなさず、プロセスが生きている間は同じプロセスからの名乗り直しを待つ。`owner` の判定、§8 の移動、§9 の移動、出力のファイルの削除の起点 (§19) は、すべてこの判定を使う (W11)
- **名乗り直しの扱い**: 登録を実行しているプロセスから名乗り直しが来た時、`run_id` が同じなら module は実行を続けているので、状態の送り直し (§17) を受ける。`run_id` が変わっていれば module が読み込み直されて watch の子プロセスが終了しているので、その run に実行の開始を伝える
- **`"session_proc"`**: 登録を、それを登録したプロセスに結び付ける。プロセスが終了したら登録を消す (W10)
- **`"session_id"`**: 保存した登録の `sid` を名乗る run が現れ、その登録を実行しているプロセスが他に生きていなければ、その run に実行の開始を伝える。`until` を過ぎた登録は伝えずに消す (§3)
- **2 つのプロセス (§9)**: 登録を実行しているプロセスが生きている間は、同じ `sid` を名乗る他のプロセスの run に実行の開始を伝えず、その run からの `run` / `abort` / `status` の依頼をエラーで返す。実行しているプロセスが終了した時に、同じ `sid` を名乗る生きている run があれば、そこへ実行の開始を伝える (resume と同じ扱い)
- **段 4 で決めた判定** (`packages/daemon/src/watch-registry.ts`、`server.ts` の `startMovedWatches` と `endWatchesOfEndedProcesses`)
  - 登録を実行しているプロセスの終了を知ると (agents の poll の 1 回ごと、§19 と同じ判定)、その `"session_proc"` の登録を消し、`"session_id"` の登録はセッションの待機 (どのプロセスも実行していない) にして保存に残す。そのプロセスのための待機も同じく、`"session_proc"` は消し、`"session_id"` はセッションの待機にする。`until` を過ぎていれば待機にせず消す
  - 待機の登録は、同じ `sid` を名乗る run が、名乗った時 (`module_hello`) か、agents の poll の 1 回ごとに受け取る。受け取るのは、そのプロセスの今の run (最後に名乗った run) で、接続が生きていて、他の生きているプロセスが同じ `sid` の登録を実行していないものである。候補が複数のプロセスにある時は、開始時刻の早いプロセスに渡す。受け取る時に `until` を過ぎた登録は伝えずに消す
  - 受け取った登録の出力のファイルの置き場 (`dir`) は、受け取ったプロセスのディレクトリ (§19) に替える。前のプロセスのディレクトリは、そのプロセスの終了から 1 時間後に消える
  - 受け取った run に `watch.start` を書けなかった時 (接続が切れていた) は、`owner` によらず、そのプロセスのための待機に戻す。そのプロセスの今の run だけが、次の名乗りか次の poll の回で受け取る。待機の間も、そのプロセスはセッションを持つ側として扱う (2 つ目のプロセスは受け取らず、呼び出しも断る)。そのプロセスが終わった時に、`"session_id"` の登録はセッションの待機になって他のプロセスへ渡りうる。プロセスが生きている間に、実行されないまま残る登録も、他のプロセスへ移る登録も作らないためである
  - 待機の登録を渡す poll の回では、待機の登録のあるセッションごとに、受け取れる run (今の run で接続が生きているもの) の全部に、プロセスの開始時刻の早い順に渡す。各 run は自分のプロセスのための待機を受け取り、`"session_id"` の待機は他のプロセスが同じセッションの登録を実行していない最初の run が受け取る
  - 名乗りとプロセスの終了の順序によらず同じ結果になる。2 つ目のプロセスが先に名乗っていれば、終了を知った回の poll で渡し、終了を知った後に名乗れば、名乗った時に渡す
  - 実行している側の中継プロセスの接続の切断と module の読み込み直しは終了でないため、登録は他のプロセスへ移らない (読み込み直しでは同じプロセスの新しい run に移る)。daemon の再起動の後は、保存した `runner` と `holders` で同じプロセスに結び付いたまま戻るため、2 つ目のプロセスが先に名乗っても移らず、`"session_proc"` の登録だけのプロセスもセッションを持つ側のままである
  - resume したプロセスが受け取った登録の写しは `session_id` が同じであるため、module は実行の回数を続けて数える (段 3 の `watch.start`)
- **`"cwd"` (§8)**: `handoff_delay` の待ち、待ちの間に新しいセッションが停止した時の取り消し、「同じ cwd で動作中のセッションのうち最も新しいもの」の選択は daemon が行う (W12)。待ちの期限は、新しいセッションのプロセスの開始時刻 (登録簿の `startedAt`) に `handoff_delay` を足した時刻であり、module の読み込み直しと daemon の再起動の後も同じ時刻になる。移動先にするのは run が名乗っているセッションで、cwd はセッションの所在 (realpath に正規化したもの、DR-0034 §5) で比べる
- daemon が居ない間に起動したセッションでは、module が名乗れた時点で上の判定が行われる。期限を過ぎてから名乗ったセッションへは、その時点で移動する
- **段 5 で決めた判定** (`packages/daemon/src/watch-registry.ts` の `handOffByCwd` と `movesCalledOff`、`server.ts` の `handOverCwdWatches`)
  - **セッションの所在**: daemon がセッションごとに 1 つ登録している所在 (DR-0003 §3) で、`peers` と Status タブの一覧 (§21) も同じ値を使う (`server.ts` の `sessionCwdOf`)。run の接続の `module_hello` が運んだ値は使わない。新しいセッションの module は状態ファイルが書かれる前に所在なしで名乗り、所在は `ccmsg sidecar begin` が別の接続の `hello` で名乗るためである (DR-0071 Q4)。同じセッションの 2 つのプロセス (§9) が別の cwd を名乗った時は、後に名乗った cwd が両方の所在になる。状態ファイルもセッションごとに 1 つで、プロセスごとの所在は daemon の再起動の後の名乗り直しで復元できないためである
  - `"cwd"` の登録は、登録した時のセッションの所在を属する cwd として持ち、実行している run または待機と共に保存する (保存の `handoff`)。属する cwd は、移動でも、セッションの所在が後で変わっても変わらない。セッションの所在が分からない間の `owner: "cwd"` の登録は断る
  - 移動先の候補は、セッションの所在が属する cwd と同じ run のうち、そのプロセスの今の run で接続が生きていて、名乗りの protocol の版が 2.46 以上 (`message.match` / `message.buffer` を読め、`watch.stop` の `"moved"` と `watch.note` を扱える、W25) のものである (統括 2026-12-11)。`extends.after` が 1 以上で `buffer.debounce.wait` が 0 の登録では 2.49 以上 (`match.after_in_read` と `after_end` を扱える、W25) である。版の足りない module のセッションと §9 の後から起動した側 (同じセッションを他のプロセスが持つ run) は除き、何も足さない。版の足りないセッションへ移すと、そこから移す時の停止が届かず 2 つのセッションで実行が続くためである。module の無いセッションと停止中のセッションは名乗らないので候補にならない (§2)
  - 判定は、候補が増えうる時 (run が名乗った時と、セッションの所在が `hello` で変わった時) と、agents の poll の 1 回ごとに行う。module の名乗りの後に所在が分かった新しいセッションにも、起動時の一覧 (§8) と期限を過ぎた登録の移動は、所在が分かった時点で行われる。判定は登録簿を同期で書き換え、module への依頼は後で行う
  - **登録ごとの仕事の順序**: daemon が登録を run で始める仕事 (移動の停止と開始、名乗りでの開始し直し、待機からの受け渡し) は、登録ごとに 1 列に並べ、前の仕事の module の返事 (または待ちの上限) の後に次を行う (`server.ts` の `queueWatchOp`)。開始は、その直前に「登録がまだあり、開始する run がまだその登録を実行する run か」を確かめ、違えば開始しない (`startWatchIn`)。このため、移動元の `watch.stop` の返事を待つ間に (a) 登録が `abort` で消えた、(b) 次の移動が決まった、(c) 移動元へ戻した、(d) 移動先が待機になった時、前の移動の開始は行われず、移動元へ戻す開始はその `watch.stop` の返事の後になる。tool の `abort` の停止は、tool の答えの時間予算 (8 秒) に収めるためこの列に並べず、登録を先に消してから停止を頼む (消した後の開始は上の確かめで止まる)
  - **移動元で終わった登録**: 移動元のプロセスが、`watch.stop` (`"moved"`) を受け取る前にその登録を終えた (`until`、`on_error` の成功、`never` の実行の終わり) と報告したら、その報告を受けて登録を終える (止めた記録 `"moved"` があるプロセスからの終わりの報告として識別する)。移動先には開始せず (上の確かめで止まる)、開始していれば `watch.stop` (`"moved"`) で黙って止め、移動先にも止めた記録を持つ。終わりの文は移動元の module が足した 1 回だけになる
  - 実行中の登録は、候補のうち、プロセスの開始時刻が登録の時刻以後で、実行しているプロセスの開始時刻より後で、開始時刻に `handoff_delay` を足した時刻を過ぎたものへ移す。複数あれば開始時刻の最も遅いものへ移す。新しいセッションが 2 つあれば、それぞれの期限で順に移る。登録より前に起動していたセッションは「新しいセッション」ではなく、実行しているプロセスが終わるまで受け取らない
  - 実行しているプロセスが終わると (この節の終了の判定)、登録は cwd の待機になり、同じ回に候補のうち開始時刻の最も遅いものへ待たずに移す。候補が無ければ保存したまま待ち、次に名乗った候補へ移す
  - 移す時は、移した元の run に `watch.stop` (`reason: "moved"`) を頼んでから、移した先の run に `watch.start` を頼む。元の module は終わりの文を足さず、終わりを報告しない。daemon は元のプロセスについて止めた記録 (`"moved"`) を持つので、`watch.stop` が届かなくても元の module は次の報告への答えで止まる (前に移した元のプロセスへ戻った時は、その記録を消す)。写しの `session_id` は移した先のセッションにし、出力のファイルの置き場は移した先のプロセスのディレクトリにする。移した先が別のセッションなら実行の回数を 0 にし、同じセッションの他のプロセス (resume) なら続ける (W9)。前回の実行・通知の記録と比較の値は引き継ぐ
  - `until` を過ぎた登録は移さない (実行している module が終える)。待機のものは消す
  - 移した先の run に `watch.start` を書けなかった時は、段 4 のとおりそのプロセスのための待機にし、他へ移さない。そのプロセスが終わると cwd の待機に戻る
  - 新しいセッションの扱い: 各登録は、登録の時刻以後に起動した候補のセッションを見つけると、そのセッションを `seen` に加えて保存し、次をそれぞれ 1 回だけ行う (module の読み込み直しと daemon の再起動で繰り返さない)。`seen` の各項目は、一覧を足したか (`listed`) と、予告をしたか (`told`、未判定の間は無い) を持つ。登録したセッションは最初から `seen` にある (一覧も予告もしない)
    - そのセッションに一覧を足す (§20)。一覧の項目は、その回にそのセッションを見つけた登録で、いま実行しているセッションの id と、後でそのセッションへ移る登録の移る時刻を持つ
    - §8 の「新しいセッションの起動時に一覧」は、そのセッションが登録を初めて知る時と読む (統括 2026-12-11)。登録より前に起動していたセッションが、実行しているプロセスの終了での移動で登録を初めて受け取った時も、まだ `seen` に無ければ同じく加えて一覧を 1 回足す
    - そのセッションが実行しているプロセスより後に起動していて、期限がまだ先で、実行しているセッションの `last_activity_at` が 5 分以内なら、実行しているセッションに予告を足す (`seen` の `told`)
    - `last_activity_at` が分からない間は予告の判定を保留し (`told` を書かない)、分かった後の名乗りか poll の回で判定する。分からないのは、daemon がそのセッションの transcript をまだ読み終えておらず (daemon の起動の後、DR-0053 §1)、起動の後のリクエストで 5 分以内の値も得ていない時である。transcript の無いセッションと読み終えたセッションは、値が無いか古ければ 5 分以内でないとする。期限を過ぎてから分かった時は予告しない
    - 一覧と予告は、module が足せた (`appended`) 時に確定する。書けなかった、断られた、返事が無かった時は、その分の `listed` / `told` を戻し、次の名乗りか poll の回で作り直す。返事だけを失った時は 2 回足されうる
  - 予告したセッションのプロセスが期限の前に終わると (この節の終了の判定)、まだ実行しているセッションに、その `last_activity_at` が 5 分以内なら取り消しを足し、移さない。予告していなければ取り消しも足さない。終わったセッションは `seen` から消す
  - `status` と `abort` の範囲は、自分のプロセスが実行している登録と、呼び出した run のセッションの所在が属する cwd の `"cwd"` の登録 (他のセッションが実行しているもの、待機のもの) である (統括の判断)。他のセッションが実行している登録の `abort` は、そのセッションの run に `watch.stop` (`reason: "abort"`) を頼むので、そのセッションの会話に終わりの文が足される。待機のものはその場で消す

### 19. 出力のファイルと状態のファイル (W13)

- 32 KiB を超えた出力のファイルは、state dir の下の watch 用のディレクトリに、書いたプロセスごとのディレクトリを分けて置く。ディレクトリは daemon が登録の時に用意し、そのパスを登録の応答と実行の開始の依頼で module に渡す
- **削除の起点の記録**: daemon は各ディレクトリの中に、持ち主のプロセスの pid と開始時刻を書いた記録を置き、持ち主の終了を知った時 (§18) に、その記録に終了の時刻を書き足す。削除の起点は daemon のメモリではなくこの記録が持つ
- **削除**: daemon は、終了の時刻を書いた時に 1 時間後の削除を予約する。daemon の起動時には全部のディレクトリを読み、終了の時刻があるものは、その 1 時間後 (過ぎていればその場) に削除する。終了の時刻が無いものは、持ち主のプロセス (pid と開始時刻の組) が生きているかを登録簿で確かめ、生きていなければその時点を終了の時刻として書く (daemon が居ない間に終わったプロセスの終了の時刻は分からないため、遅い側に倒す)
- daemon が削除するのは、名前の形が合うディレクトリだけである (名前の形を確かめてから消す点は `packages/daemon/src/launch-output.ts` と同じ)
- message の行が 256 KiB を超えた通知のファイル (§5) も、module が同じディレクトリ (登録の `dir`) に `<id>-<UTC の時刻>-<8 桁の 16 進>.jsonl` の名で置く。ディレクトリと共に同じ規則で消える
- 状態のファイル (§10) は登録ごとに 1 つで、watch の子プロセスが実行のたびに書き直す。登録が消えた時に消す (WT-Q12)
- `"session_id"` の登録を他のプロセスが受け取ると、その後の出力のファイルと状態のファイルは受け取ったプロセスのディレクトリに置く (§18 の段 4 で決めた判定)
- 段 3 で決めた形: ディレクトリは `<state dir>/watch/<pid>-<startedAt>/` (0700)、記録はその中の `owner.json` (`{ pid, started_at, ended_at? }`、0600、隣の一時ファイルから rename) である。削除に失敗したディレクトリは記録を持ち続け、agents の poll の 1 回ごとに消せるまで再試行する。持ち主の終了は、agents の poll の 1 回ごとに、登録簿の行に pid と開始時刻の組で載っておらず、かつ pid のプロセスが居ないか同じ pid が別の開始時刻で載っていることで判定する。pid のプロセスが生きていて行に載っていないだけ (その config dir が読めなかった回) では終了としない。daemon の起動時の読み込みで終了の時刻が無かったディレクトリは、この判定で終了を知った時点の時刻を書く (`packages/daemon/src/watch-files.ts`、`watch-registry.ts` の `endedOwners`)

### 20. daemon が組み立てて会話に足す文 (W14)

- §8 の既存のセッションへの通知 (移動の予告、移動の取り消し) と、新しいセッションの起動時の `owner` が `"cwd"` の登録の一覧は、daemon が文を組み立てて module に会話への追加を依頼する
- これらは turn を始めない。会話に足すだけで、次の request に載る。出力の通知と違い、エージェントの対応が要らず、登録の移動はこれらの有無によらず進むためである
- §9 の後から起動した側の run には、どちらも依頼しない
- 段 5 で決めた形: 依頼は `watch.note` (`{ text }`、§17)。一覧と予告は足せなかったら次の回に作り直す (§18 の段 5 で決めた判定。返事を失った時は 2 回足されうる)。取り消しは作り直さない。文は他の文と同じく 1 行の JSON (§5) で、`tool` と `type` を持ち、登録 1 つの文ではないので `id` を持たない。項目の読み方の説明の文は持たない (kawaz 2026-12-12)。`watches` の各項目は tool の `status` が返す 1 件と同じ形 (`watchStatusOf` の返り値) で、その上に知らせごとに要る項目 (`moves_at`、登録がそのセッションへ移る時刻) だけを足す (kawaz 2026-12-12)。受け取った側が `status` を呼び直さずに何の登録か分かるためである。形は `status` の 1 か所 (`watchStatusOf` と `WatchStatusSchema`、どちらも `packages/protocol/src/watch.ts`) を使い、読み戻しのスキーマも `WatchStatusSchema` に `moves_at` を足したものである時刻は ISO 8601 (UTC) である。組み立ては `packages/protocol/src/watch.ts` の `watchMoveAheadText` / `watchMoveOffText` / `watchCwdListText`
  - 予告: `{"tool":"ccmsg_watch","type":"move_ahead","to":"<新しいセッションの id>","watches":[{<status の 1 件>,"moves_at"}]}`。`moves_at` は登録が `to` のセッションへ移る時刻 (`handoff_delay` の後)。実行しているセッションと新しいセッションの組ごとに 1 つ
  - 取り消し: `{"tool":"ccmsg_watch","type":"move_off","to":"<停止したセッションの id>","watches":[{<status の 1 件>}]}`
  - 一覧: `{"tool":"ccmsg_watch","type":"cwd_list","cwd":"<所在>","watches":[{<status の 1 件>,"moves_at"?}]}`。`moves_at` はこのセッションへ移る時刻で、後で移る登録だけが持つ。`status` の `session_id` は、いま実行しているセッション (待機の間は最後に実行していたセッション) で、その回にこのセッションへ移った登録はこのセッションの id である

### 21. Web UI (W15)

- 登録の一覧は、Status 画面が購読している `session_status` に、そのセッションの分を載せて配信する ([DR-0020](./DR-0020-session-status-tab.md))。範囲は tool の `status` と同じで、そのセッションが実行している登録と、同じ cwd の `owner` が `"cwd"` の登録である。各行は `status` の返り値と同じ項目 (種類と段階を含む) を持つ
- 配信し直す契機は 2 つである
  - そのセッションが実行している登録の変化 (登録、状態の報告と送り直し、終わり、移動): そのセッションを購読している接続へ配信する
  - `owner` が `"cwd"` の登録の変化 (同上): その登録の cwd と所在が同じ全部のセッションの、購読している接続へ配信する。実行していないセッションの画面にも同じ登録が出ているためである
- 通知の本文は §12 のとおり transcript の照合で表示し、daemon は持たない (WT-Q11)
- 停止は `user` role のみの op とし (`session_kill` と同じ、[DR-0028](./DR-0028-session-kill.md))、対象はその画面の一覧に出ている登録である。daemon は tool の `abort` と同じ処理を行い、実行の停止の依頼に `reason: "user_abort"` を付ける (WT-Q14)

#### 段 6 で決めた形

- **一覧の範囲**: `session_status` の `watches` は、そのセッション (sid) の run が実行している登録 (`watch-registry.ts` の `ofSession`) と、セッションの所在 (§18) の `owner: "cwd"` の登録 (`ofCwd`、他のセッションが実行しているものと待機のもの) で、tool の `status` と同じく自分の分を先に並べる (`server.ts` の `watchesOfSession`)。各行は `watchStatusOf` の返り値で、Web UI は `WatchStatusSchema` (`packages/protocol/src/watch.ts`) で読む。無ければ項目ごと省く。同じセッションの 2 つのプロセス (§9) の登録はどちらも載る
- **配信し直し**: 登録簿は変わるたびに (`#save` の後) daemon に知らせ (`changed`)、daemon は購読している全部のセッションについて一覧を作り直し、前回配信した一覧と JSON で比べて変わったものだけを配信する (`session-status.ts` の `refreshWatches`)。§21 の 2 つの契機 (そのセッションの登録の変化、同じ cwd の `"cwd"` の登録の変化) は、誰が何を実行しているかを辿らずにこの比較で拾う。セッションの所在が変わった `hello` でも同じく作り直す
- **停止の op**: `watch_user_abort` (`{ session_id, id }`、`user` role のみで、`session` role の接続は `bad_request`)。`id` がその `session_id` の一覧 (上の範囲) に無ければ `not_found`。在れば tool の `abort` と同じ関数 (`server.ts` の `abortWatch`) で、実行している run に `watch.stop` (`reason: "user_abort"`) を頼み、その返事 (最大 5 秒) の後に `{ id }` で答える。待機の `"cwd"` の登録はその場で消す
- **通知の項目**: Status の fold (`session-status.ts`) は、本体の transcript の `plugin_note` の行 (`$.session.append` の文、`PluginNoteAttachmentSchema`) の文の 1 行目を `readWatchNotice` (`packages/protocol/src/watch-notice.ts`) が `WatchNoticeHeadSchema` で読み、`type` が出力・失敗・終わり (`cmd_output` / `failure` / `end`) の文を登録の `id` ごとの項目 (`watch_notices`) にする。項目の種類 (`kind`) は `type` の値である。項目は件数と最後の通知 (行の時刻、種類、文) を持ち、終わりの文が来たらその `reason` を `ended` に持つ。同じ note の 2 行 (足した時の held と送った時の sent、`rowUuid` が同じ) は 1 回と数える。daemon が足す §20 の文は登録 1 つの通知ではない (`id` が無い) ため項目にしない。読む側と書く側は同じスキーマ (§5) を使うので、形がずれない。transcript の行の前置きの絞り込みは、見出しの行の `tool` の値 `ccmsg_watch` (`WATCH_NOTICE_TOOL`) で行う (行の中では JSON の文字列として引用符が escape されるため、値の文字列だけで照らす)。通知は `description` を持たないので、画面は、その画面の登録の一覧に同じ id の登録があればその `description` を、無ければ id を項目の名前にする
- **項目の上限**: 項目は最後に通知した登録が先頭で、`MAX_WATCH_NOTICE_ITEMS` (32) 個まで (古いものから落とす)。文は `WATCH_NOTICE_TEXT_MAX` (4096) 文字で切り、`truncated` を付ける。snapshot は fold が動くたびに配信するため、32 KiB までの本文を項目ごとに毎回送らない。全文はセッションの会話 (Timeline) にある
- **画面** (`packages/webui/src/client/components/StatusWatches.tsx`): Status タブのセッション情報の次に `watch` の区画を置く。登録は 1 行ずつ、`description` を名前に、種類・段階・`owner`・`session_id` のセッション (このセッションか他のセッションか)・実行の回数・続いた失敗の数・前回の実行を 1 行で示し、行の下の折りたたみ `status` に tool の `status` と同じ JSON を出す。停止のボタンは `window.confirm` の後に `watch_user_abort` を送り、送っている間は全部の停止を押せない。断られたら理由を一覧の下に出す。続けて「通知」に項目を折りたたみで並べ (名前は、一覧に同じ id の登録があればその `description`、無ければ id)、最後の通知の文を中に出す。登録も通知も無ければ区画を出さない

## 統括の確認が要る判断

issue に無く、起草者が決めた載せ方の判断。各行の状態の列に、確定・確認待ち・裁定待ちを書く。

| # | 判断 (推し) | 根拠 | 状態 |
|---|---|---|---|
| W1 | `watch` の handler の答え方。`tool.call` で `next` を呼ばずに答える形は permission の判定と auto mode の classifier を通らず、`tool.run` で答える形は通る | §2「登録に、ユーザの承認は不要」。前者は DR-0039 §3 の 6 つの tool の形 (`hooks/tools.ts` の `registerToolCalls`)、後者は `agy` の形 (DR-0066 C15・K12) | 確定 (kawaz 2026-12-11、WT-Q9: `tool.run` で判定に通す) |
| W2 | `cmd` は、module が `$.process.open` で起動する ccmsg CLI のサブコマンド (watch の子プロセス) が実行する。§2 の「module が実行する」は「module の子プロセスとして実行する」と読む | `$.fs.write` と `$.process.run` の 4 MiB の上限では §5 の 5 MiB のファイルを作れない。Claude Code の終了を標準入力の終わりで検知できるのは `open` の子 (DR-0071 Context・§2) | 確定 (統括 2026-12-10) |
| W3 | 子プロセスは機械的な処理 (起動・停止・区切り・ANSI・ファイル) と、どの message を通知するかの判定 (`match` の全部) を持つ。起動の時刻、通知の送り方 (`buffer`)、`fail_after`、通知の文の組み立ては module が持つ。`changed` の比較の前回の値の正本は module の写しで、実行の開始で子に渡す。通知の本文は標準出力とし、標準エラーは §6 の失敗の通知の先頭の数行にのみ使う | DR-0071 §2・§3 の分担。利用者の正規表現は終わらないことがあり、module で当てると module が止まる (統括の判断 2026-12-11)。比較の値を module が持てば、module の読み込み直しと登録の移動の後も同じ値で比べられる (W9)。標準エラーは、issue が失敗の通知に限って挙げている | 確定 (統括 2026-12-10) |
| W4 | `cmd` は `/bin/sh -c` に渡す | `$.process` は argv をそのまま実行し shell を挟まない (rules リポの reference `claude-mods/dollar-api`) ため、shell は子プロセスが選ぶ。`/bin/sh` なら利用者の shell の設定ファイルに依らず、Claude Code のプロセスの環境だけで結果が決まる | 確定 (統括 2026-12-10) |
| W5 | 通知は module が `$.session.append` で本体の会話に足し、止まっている時だけ起床メッセージで turn を始める (DR-0066 §7 の経路)。通知が何で外部の文章を含むことは §5 の見出しの行が示し、peer 注入の封筒は使わない。§5 の「`send` と同じ」は、止まっているセッションが peer の socket への書き込みで turn を始める点が同じ、と読む | peer 注入の封筒は Claude Code の peer の枠で「別のセッションからの文」として紹介され、§5 の「ピアの指示ではない」と食い違う (DR-0066 Alternatives「本体への応答を、封筒 (peer 注入) 1 本で届ける」と同じ理由)。skill は `ccmsg:` の封筒に `send` で返すよう教えている (DR-0039 §3)。`$.session.append` の文には Claude Code が「plugin からの文で、ユーザからではない」旨の行を前置する (DR-0066 C10)。本文が daemon を通らない (§2) | 確定 (統括 2026-12-10) |
| W6 | 起こすかの判定は DR-0066 §7 と同じにする。turn の間に足した通知が含まれたと確認できないまま turn が終われば起こし、ユーザの中断で終わった turn では起こさない (その通知は次の turn で読まれる) | `hooks/conversation-append.ts` の判定を共用する。中断の直後に起こすと、ユーザが止めた本体を再開してしまう (DR-0066 §7) | 確定 (統括 2026-12-10) |
| W7 | §10 の「通知として届いた」は `$.session.append` の成功を指す | DR-0066 §7 の配送成功の判定と同じ。読まれたことを module が確かめる口は、次の request を待つしかない | 確定 (統括 2026-12-10) |
| W8 | 登録簿 (登録の内容と id) の正本と id の採番は daemon が持ち、`run` / `abort` / `status` は daemon への op にする。`owner` が `"session_id"` の登録も daemon が保存する。daemon が居ない間は登録できない | §2「daemon は登録の内容を保存し」。§8 の登録は複数のセッションにまたがり、§12 の一覧と停止は daemon が答える。tool は daemon を起こさない (DR-0039 Consequences)。`$.store` に置くと、§9 の判定と Web UI のために同じ内容を daemon にも持つことになる | 確定 (統括 2026-12-10) |
| W9 | 実行中の登録の状態 (§10 の項目) と `"changed"` の比較の前回の値の正本は、実行している module が持つ。daemon は module の報告と、接続し直した時の送り直しで写しを持ち (送り直しで上書きする)、再開・引き継ぎの依頼に含める | §10 の状態は「前回の通知を受け取ったセッションの id」を含み、セッションをまたいで続く。比較の値を引き継がないと、移動のたびに §1 の「最初の回も通知する」に当たる。daemon が居ない間も module は実行と通知を続ける (§16) ため、その間の変化を知るのは module だけである | 確定 (統括 2026-12-10) |
| W10 | `"session_proc"` は daemon が検証した pid で表し、module の読み込み直しをまたいで続ける | §7「Claude Code のプロセスの終了で終わる」。pid は名乗りで検証済み (DR-0071 §4)。`$.process.open` の子は module の unload で終了する (DR-0071 Context) ため、続けるには実行の開始を伝え直す必要がある | 確定 (統括 2026-12-10) |
| W11 | resume と §9 の 2 つのプロセスは、run の名乗りと、Claude Code のプロセス (検証した pid と登録簿の開始時刻の組) の終了で判定する。接続の切断と module の読み込み直しは終了とみなさない | 同じ `sid` の複数の run を daemon は既に区別している (DR-0035 §3、`sidecar-runs.ts` の `liveOf`)。中継プロセスは daemon の停止でも終了して開き直される (DR-0071 §3) ため、切断を終了とみなすと daemon の再起動のたびに登録が移る。プロセスの終了は登録簿の監視で知る (DR-0034 §5)。開始時刻との組にすると、daemon の再起動の後に pid が再利用されていても同じプロセスかを確かめられる | 確定 (統括 2026-12-10) |
| W12 | §8 の `handoff_delay` の待ち・取り消し・最も新しいセッションの選択は daemon が持つ。待ちの起点は新しいセッションのプロセスの開始時刻 (登録簿の `startedAt`)、cwd はセッションの所在 (realpath)。§8 の「5 分後に移動」「5 分以内に停止」は `handoff_delay` の値と読み、`last_activity_at` の「5 分以内」は固定の値と読む | 複数のセッションを見渡せるのは daemon のみ。`last_activity_at` も daemon が持つ (DR-0053 §3)。所在の正規化は DR-0034 §5。`startedAt` はプロセスの開始時刻で (`packages/protocol/src/session-files.ts`)、run の開始時刻と違い module の読み込み直しで変わらない | 確定 (統括 2026-12-10) |
| W13 | 出力のファイルは state dir の下に、書いたプロセスごとのディレクトリを daemon が用意して置く。削除の起点 (持ち主のプロセスの終了の時刻) はディレクトリの中の記録に持ち、daemon がその 1 時間後に削除する。daemon の起動時に全部のディレクトリを読んで削除を続ける | セッションが終わった後に削除できるのは daemon のみ。起点をファイルに持てば daemon の再起動をまたぐ。daemon はプロセスの pid と開始時刻を知っている (DR-0071 §4、DR-0034 §5) ため、ディレクトリは daemon が用意する。名前の形を確かめてから消す点は `launch-output.ts` と同じ | 置き場と削除の主体は確定 (統括 2026-12-10)。記録の持ち方とディレクトリの用意は確認待ち |
| W14 | §8 の既存のセッションへの通知と `"cwd"` の登録の一覧は、daemon が `notice.append` と同じ形の依頼で足し、turn を始めない | §5 が turn を始める理由 (見張りの目的) は出力の通知のもの。移動の予告と取り消しは対応が要らない。最初の turn の前に足した文はその turn の最初の request に載る (DR-0039 §5、DR-0066 C10) | 確定 (統括 2026-12-10) |
| W15 | Web UI の一覧は、そのセッションの分 (範囲は tool の `status` と同じ) を `session_status` に載せ、停止は `user` role の op にする。項目は `status` の返り値と同じ (§10 の状態の項目、種類と段階、登録の時刻)。通知の本文は transcript の照合で表示する (§12、WT-Q11)。配信し直す契機は §21 の 2 つ | Status 画面の購読と `user` role の操作の前例 (DR-0020、DR-0028)。範囲・種類・段階は統括の判断 | 確定 (統括 2026-12-10・2026-12-11、WT-Q11 は kawaz 2026-12-10) |
| W16 | 登録終了のメッセージ (WT-Q14) は、登録を実行していた module が、出力の通知と同じコードパス (§16) で、実行していたセッションの、登録した会話 (メインの会話、または登録した subagent / teammate の会話) に追加する。turn は始めない。`abort` を呼んだのが登録した会話自身で、その `abort` が成功した時は、tool の結果で兼ねて追加しない | 登録終了のメッセージのためのコードパスを増やさない (WT-Q14「特別な仕組みは足さない」)。kawaz「コンテキスト追加して終わり」 | 確定 (統括 2026-12-10) |
| W17 | watch の子プロセスは module の 1 回の読み込みに 1 つとし、最初の登録の起動の時に開く。子が終わった時に実行中だった回は失敗として数え、次の起動の時に開き直す | `$.process.open` の同時の数の上限が分かっていない (「実装の時に確かめること」)。1 つで任意の数の登録を扱える (§15) | 確定 (統括 2026-12-11) |
| W18 | 登録が自然に終わる時 (`"never"` の実行の終わり、`"on_error"` の成功、`until`) は、`buffer` の待ちの間に溜めた通知をその場で送り、送っている途中の通知も含めて、会話への追加と前回の通知の記録と daemon への報告が終わってから終わりを報告する。自然な終わりは先に始めた 1 つだけとし (`until` と実行の終わりが重なっても終わりの文と終わりの報告は 1 回)、それを待つ間に `abort` か Web UI の停止が来たら、そちらの終わりとする。`abort` と Web UI の停止では送らずに捨てる | 自然な終わりで溜めた分を捨てると、`"never"` の 1 回の出力が届かない。止めたのはエージェントか人であり、その後の出力は求められていない | 確定 (統括 2026-12-11) |
| W20 | 空の message は、`patterns` の default の `["."]` に一致しないことで選ばれない。`changed` の「最初の message も選ぶ」もこれに従う | 空かどうかの判定を別に持たず、`patterns` の default で表す (統括の判断 2026-12-11) | 確定 (統括 2026-12-11) |
| W21 | `cmd` の cwd は `$.session.root()` (セッションのプロジェクトのディレクトリ。`/cd` で移った先) とする | §2「そのセッションの環境で実行」。Claude Code のプロセスの cwd を module から読む口は無い | 確定 (統括 2026-12-11) |
| W22 | `"on_error"` と `{ every }` を `watch.start` で始め直す時は、写しの前回の実行から次の起動の時刻を導く (`on_error` は前回の終わりの時刻に、続いた失敗の数に応じた待ち (§3) を足した時刻、`every` は今の時刻の分を起動済みなら次の時刻)。`"never"` は、その 1 回が終わる前に読み込み直された時にもう 1 回実行する | §17 の写しに次の起動の時刻を持たずに、W9 の項目から導ける | 確定 (統括 2026-12-11) |
| W23 | `match` の判定は、message の先頭 5 MiB (ファイルに残す分と同じ、文字の境目で切る) で行う。`bytes` は全文から数える | 判定には判定の文を手元に持つ必要があり、上限が無いと子のメモリが message の大きさだけ増える。通知でエージェントが読めるのも先頭 5 MiB である | 確認待ち |
| W24 | 子は選んだ message ごとに 1 から番号 (`group`) を振る。番号は子の中で同じ登録の実行をまたいで続けて振り、2 つの実行で同じ番号を使わない。after はその番号を、after を数えている間に選んだ message は数えていたまとまりの番号を `joins` に持つ。module は debounce の待ちが終わって通知を閉じたら、その通知の最後のまとまりの番号で子に `sent` を書き、子はその番号のまとまりの after を数えている時だけ止める。module は、`joins` の番号の通知がまだ閉じていなければそこへ足して通知をこの番号のまとまりとして続け、閉じていれば新しい通知にする。after は、その番号の通知が閉じていなければ足し、閉じていれば捨てる | 統括の判断の「既に前の通知に入れた message は before に含めない」と「待ちが明けたら after を足さない」を、待ちを知らない子が守るため。`sent` は子に遅れて届くので、番号が無いと、子が `sent` を読む前に選んで module が新しい通知にした message の after を、遅れた `sent` が止めてしまう。番号を実行ごとに 1 に戻すと、前の実行の遅れた `sent` が次の実行の同じ番号の after を止める (行の順序に頼らない)。`sent` を書くのは `extends.after` が 1 以上の登録だけである。`buffer.debounce.wait` が 0 の登録では、module は `start` の `match.after_in_read` を true にし、子は after を数え終えた時と読み込みの終わりにそのまとまりの after を自ら止めて `after_end` を書く。module は `after_end` の番号の通知がまだ閉じていなければ閉じ、他の閉じ方と同じく `sent` を書く (子は止めた後なので何も変わらない)。待ちの無い module は通知を閉じる時刻を自分で決められず、子が止めずに `sent` を待つと、遅れて届く間の次の読み込みの message を after として数えて捨てさせ、次の通知の before と `joins` を崩すため | 確認待ち |
| W25 | daemon は、名乗りの protocol が 2.46 より前の module の run に、それが自分で登録していない登録を渡さない。`extends.after` が 1 以上で `buffer.debounce.wait` が 0 の登録は、2.49 より前の module の run に渡さない。subagent / teammate の登録 (`agent_id` のあるもの) は、2.53 より前の module の run に渡さない (その module は `agent_id` を無視し、メインの会話に通知を追加するため)。版は登録ごとに判定する。同じセッションの他のプロセスの待機、同じ cwd の移動に加え、同じプロセスで前の run が実行していた登録 (module の読み込み直し) も渡さず、そのプロセスのための待機にする。足りる版の run が名乗ると渡し、待機のままプロセスが終われば §18 の終了の判定に乗る | 2.46 より前の module は `message.match` / `message.buffer` を持つ写しをスキーマで断り、登録が実行されないままその run に結び付く。2.49 より前の module は wait の無い after の登録を断らずに実行するが、`match.after_in_read` と `after_end` を持たず、選ばれた message の通知をすぐに閉じて after を黙って足さない。`"cwd"` の移動の版の判定と同じ形にする | 確認待ち (2.49 の判定は統括 2026-12-12) |

## 実装の段階

リスクの高いもの (プロセスの寿命、turn の開始) を先に置く。段 1 と段 2 は互いに依らない。段 3 は段 1 と段 2 に、段 4 は段 3 に、段 5 は段 4 に、段 6 は段 3 に、段 7 は段 5 に依る。各段は単独で push できる。

| 段 | 内容 |
|---|---|
| 1 | watch の子プロセス (§15): CLI のサブコマンド |
| 2 | 会話への追加と起床の共用 (§16): agy の応答の仕組みを、module が本体の会話に足す文に使える形にする |
| 3 | tool `watch` と `owner: "session_proc"` (§1〜§6、§10、§11、§14、§17、§19) |
| 4 | `owner: "session_id"` と、同じセッションの 2 つのプロセス (§7、§9、§18) |
| 5 | `owner: "cwd"` (§8、§18、§20) |
| 6 | Web UI (§12、§21) |
| 7 | match と buffer (§1 の `message`、§4、§11、§15、統括の判断 2026-12-11) |
| 8 | subagent と teammate の登録 (「subagent と teammate の登録」、kawaz 2026-12-17) |

### 段 1: watch の子プロセス

- **完了条件**:
  - 標準入力の終わり・停止の合図・`run_timeout` のそれぞれで、`cmd` とその子孫 (バックグラウンドに回したものを含む) が残らない
  - 3 つの `boundary`、ANSI を含む出力、32 KiB の前後、5 MiB を超える出力、行の途中と文字の途中で届く出力が、§4・§5 のとおりの message になる
  - 状態のファイルが 0600 で作られ、`cmd` から `CCMSG_WATCH_STATE` で読める。`cmd` の標準入力からは何も読めない
- **検証**: 実際に `cmd` を起こす CLI の試験 (親を SIGKILL した時の残りを含む)。隔離した試験用のセッションで、試験用の module から `$.process.open` で起動し、`/exit`・Claude Code の SIGKILL・plugin の hot reload のそれぞれで残らないことを確かめ、findings に記録する

### 段 2: 会話への追加と起床の共用

- **完了条件**: agy の応答の挙動を変えずに、module が本体の会話に足した文が DR-0066 §7 の表の本体の 2 行 (turn 実行中・待機中) と同じ扱いになる
- **検証**: module の試験 (agy の既存の試験がそのまま通ること、agy の応答でない文での同じ組)。実機の確認は段 3 の最初に行う

### 段 3: tool `watch` と `owner: "session_proc"`

- **内容**: tool の登録と説明 (§11)、入力の検査、daemon の登録簿と op、module の起動と判定、通知、登録の終わりの文、状態の送り直し (§17)、出力のファイルの置き場と削除 (§19)、module の読み込み直しでの再開 (§18)。`owner` が `"session_id"` / `"cwd"` の登録は、段 4・段 5 まで受け付けずにその旨を返す
- **完了条件**:
  - 通知が、待機中・turn の実行中・最後の応答の stream の途中・ユーザが中断した後の 4 つで本体の会話に入り、待機中では turn が始まる (この段の最初に確かめる)
  - §1 の型のとおりの入力で、§3〜§6・§10 と統括の判断のとおりに動く
  - daemon が居ない間、実行中の登録は実行と通知を続け、daemon が戻った後に `status` が実際の状態を返す。居ない間に終わった登録は、戻った後に登録簿から消える
  - 中継プロセスの接続の切断と daemon の再起動では、登録が消えず、実行も止まらない
  - 出力のファイルは、書いたプロセスの終了から 1 時間後に消える。その間に daemon を再起動しても、同じ時刻に消える
- **検証**: module の試験 (偽の engine と偽の子プロセス、差し替えた時計で `every` の時刻の並び・逃した回・`on_error` の間隔・`debounce`・`throttle`・`queue`・`fail_after`)、daemon の試験 (差し替えた時計で出力のファイルの削除、削除の予約の後の daemon の再起動)、隔離した試験用のセッションでの実機の確認 (上の 4 つ、32 KiB を超える出力、`until`、daemon を止めている間の実行・通知・終了と、起こし直した後の状態)
- **実装の試験** (済み): `hooks/watch-judge.test.ts` (差し替えた時計の判定)、`hooks/watch.test.ts` (偽の engine・中継プロセス・子プロセスでの tool と依頼)、`packages/protocol/test/watch.test.ts`、`packages/daemon/test/watch-registry.test.ts` (登録簿・終了の判定・置き場の削除と daemon の作り直し)、`packages/daemon/test/watch-op.test.ts` (実物の中継プロセスでの op と `watch.stop` / `watch.start`)
- **実機の確認の手順** (未実施。モデルの応答が要るため、kawaz の許可を取ってから行う):
  1. 準備: 作業コピーの plugin を `--plugin-dir` で読み、認証情報を抜いた隔離の config dir と隔離の `CCMSG_STATE_DIR` で daemon を起こし (`ccmsg daemon start`)、試験用のセッションを `--name "🤖ccmsg-verify-watch"` で起動する。auto mode にするか、`.claude/settings.local.json` の `permissions.allow` に `mcp__ccmsg-v1__watch` を完全一致で入れる。観測は daemon.log、module の debug log (`--debug`)、transcript の行、`ps -axo pid,pgid,command | grep 'sidecar watch'`
  2. 待機中: `{ "op": "run", "description": "t1", "cmd": "date +%s", "restart": { "every": "20s" } }` を登録させ、応答を終えて待機させる。20 秒ごとに watch の通知 (`{"tool":"ccmsg_watch",` で始まる文) の行が transcript に入り、その直後に本文 `.` の peer の行が入って turn が始まること、daemon.log に `conversation_wake: <sid> woken` が出ることを確かめる
  3. turn の実行中: `{ "op": "run", "description": "t2", "cmd": "echo hi", "restart": "never" }` を登録させた同じ turn で `sleep 15` を Bash で実行させる。通知がその turn の次の request に載り (tool の結果の後)、turn の終わりに起床が送られない (または 1 回だけ) ことを確かめる
  4. 最後の応答の stream の途中: `every` を 30 秒にした登録の起動の時刻に合わせて長い応答を書かせる。通知が応答の後に入り、turn の終わりに起床で次の turn が始まって読まれることを確かめる
  5. ユーザが中断した後: 長い turn の途中で通知が入る時刻に Esc で中断する。起床が送られず、次にユーザが入力した turn の最初の request に通知が載ることを確かめる
  6. 32 KiB を超える出力: `{ "cmd": "head -c 40000 /dev/zero | tr '\\0' a", "restart": "never" }` で、通知にファイルのパスと大きさだけが入り、ファイルが `<state dir>/watch/<pid>-<startedAt>/` に 0600 で在ることを確かめる。`head -c 6000000` では切り詰めの旨が入ること
  7. `until`: 1 分後の `until` を付けた `every: "10s"` の登録で、1 分後に実行が止まり (`ps` に `cmd` が残らない)、`登録が終わった` と `"reason":"until"` の行が起床無しで入ることを確かめる
  8. daemon を止めている間: `every: "10s"` の登録の後に `ccmsg daemon stop` し、通知が続いて会話に入ること (起床はされない)、`"never"` の登録がその間に終わることを確かめる。`ccmsg daemon start` の後に `status` が実際の回数と前回の実行を返し、終わった登録が出ないことを確かめる
  9. 出力のファイルの削除: 6 のセッションを `/exit` し、`owner.json` に `ended_at` が書かれ、1 時間後にディレクトリが消えることを確かめる (途中で daemon を再起動しても同じ時刻に消えること)
  10. module の読み込み直し: plugin の hot reload の後に、登録が `watch.start` で再開し (daemon.log の `started again`)、`status` の `runs` が続いていることを確かめる

### 段 4: `owner: "session_id"` と 2 つのプロセス

- **完了条件**:
  - resume したセッションで登録が再開し、`until` を過ぎた登録は再開しない。保存は daemon の再起動をまたぐ
  - 同じ session id の 2 つ目のプロセスには再開させず、何も足さない。2 つ目のプロセスからの `run` / `abort` / `status` はエラーになる。実行している側が終わると残った側で再開し、呼び出しも受ける (§9)
  - 実行している側の接続の切断・module の読み込み直し・daemon の再起動では、登録は残った側へ移らない (§18)
- **検証**: daemon の試験 (名乗り・接続の切断・プロセスの終了の順序の組み合わせ、daemon の再起動)、実機の確認 (resume、同じ id の 2 つのプロセス)
- **実装の試験** (済み): `packages/daemon/test/watch-session.test.ts` (登録簿の保存・待機・受け取り・`until`・2 つのプロセス・daemon の作り直し・止めた記録、保存のファイルの読み書き)、`packages/daemon/test/watch-session-op.test.ts` (実物の中継プロセスでの保存、2 つ目のプロセスの `conflict`、接続の切断で移らないこと、1 つ目の終了での `watch.start`、daemon の起こし直し、終了の後の resume。2 つ目のプロセスは中継プロセスを shell の子として起動して別の親にする)、`hooks/watch.test.ts` (`"session_id"` の登録、断られた呼び出しの文言、resume での回数の継続)。`watch.start` を書けなかった `"session_proc"` の登録の待機と次の poll での渡し直しは、`watch-session.test.ts` と `watch-session-op.test.ts` が確かめる。加えて、`watch-session.test.ts` は (書けなかった `"session_id"` の登録がそのプロセスのための待機になり再起動もまたぐこと、再起動の後の `holders`、2 つのプロセスが持つ時の開始時刻の規則、`register` が今の run を書き換えないこと、保存の失敗の書き直し)、`watch-session-op.test.ts` は (daemon の `dropPipeWrite` で `watch.start` の書き込みを失敗させ、`startMovedWatches` の待機への戻し、生きている間は他のプロセスに渡らず次の poll で同じプロセスの今の run に渡ること、終了の後に他のプロセスへ渡ること。再起動の後に先に名乗った他のプロセスの `watch_run` が断られること。置き換えられた run の呼び出しが断られること) を確かめる
- **実機の確認の手順** (未実施。モデルの応答が要るため、kawaz の許可を取ってから行う。準備と観測は段 3 の手順 1 と同じで、加えて `<state dir>/watch/registrations.json` を見る):
  1. resume: 試験用のセッションで `{ "op": "run", "description": "s1", "cmd": "date +%s", "restart": { "every": "20s" }, "owner": "session_id" }` を登録させ、`registrations.json` に `runner` 付きで載ることを確かめる。`/exit` の後、数秒で `runner` が消える (待機になる) こと、`claude --resume <session id>` (同じ `--plugin-dir` と config dir) で起動すると daemon.log に `started again` が出て、20 秒ごとの通知が続くこと、`status` の `runs` が続いていることを確かめる。`dir` が新しいプロセスの `<pid>-<startedAt>` に替わり、前のディレクトリが 1 時間後に消えること
  2. `until` を過ぎた登録: 2 分後の `until` を付けた `"session_id"` の登録の後に `/exit` し、`until` を過ぎてから resume する。`watch.start` が送られず、`registrations.json` から消え、会話に何も足されないことを確かめる
  3. 2 つのプロセス: 1 の登録を実行しているセッションを、別の端末で同じ session id で resume する。2 つ目では通知が来ず、`status` / `run` / `abort` がそれぞれ「別のプロセス (pid …) が実行している」旨で断られることを確かめる。1 つ目を `/exit` すると、数秒で 2 つ目に `started again` が出て通知が始まり、2 つ目の `status` が登録を返すことを確かめる
  4. 移らないこと: 3 の状態で、1 つ目の plugin を hot reload する (同じプロセスで再開し、2 つ目へ移らない)。`ccmsg daemon restart` をする (`registrations.json` から同じプロセスに戻り、2 つ目は断られ続ける)
  5. daemon が居ない間の終了: `"session_id"` の登録を実行しているセッションで `ccmsg daemon stop` し、`/exit` してから resume し、`ccmsg daemon start` する。resume したプロセスで再開し、`runs` が daemon を止める前の報告の値から続くことを確かめる

### 段 5: `owner: "cwd"`

- **完了条件**: §8 の 6 項目 (待ってからの移動、既存のセッションの終了での移動、新しいセッションの停止での取り消し、保持しているセッションの終了での再開、`last_activity_at` による既存のセッションへの通知の有無、起動時の一覧)。待ちの期限は、module の読み込み直しと daemon の再起動で延びない。module の無いセッションと停止中のセッションには、daemon が何も起こさない (§2)
- **検証**: daemon の試験 (差し替えた時計)、実機の確認 (同じ cwd に 2 つ目のセッションを起動、短い `handoff_delay`)
- **実装の試験** (済み): `packages/daemon/test/watch-cwd.test.ts` (差し替えた時計の登録簿: `last_activity_at` の分からない間の予告の保留と daemon の作り直しをまたぐ保留、足せなかった一覧と予告の作り直し、移動元で終わった登録の終わりと移動先の停止、`owner` と `handoff` の合わない保存の項目を除くこと、保存、期限の前後、予告と一覧の 1 回だけ、`last_activity_at` による予告と取り消しの有無、新しいセッションの停止での取り消し、新しいセッション 2 つ、別の cwd・登録より前のセッション・§9 の後から起動した側、module の読み込み直しと daemon の作り直しで期限が延びず繰り返さないこと、実行しているプロセスの終了での即時の移動と待機と次のセッションへの移動、登録より前に起動していたセッションが初めて受け取った時の一覧と登録したセッションに一覧を足さないこと、resume での回数の継続、`until`、`watch.start` を書けなかった時の待機と元のプロセスへの戻り、`status` / `abort` の範囲、保存のファイル)、`packages/daemon/test/watch-cwd-op.test.ts` (実物の中継プロセス: 移動元の `watch.stop` の返事を止めている間の `abort`・次の移動・移動元への戻しで、消した登録を開始しないこと・前の移動先で開始しないこと・移動元への開始が停止の返事の後になること、transcript の読み込みを止めている間は予告せず読み終えた後の poll で予告すること、書けなかった一覧を次の poll で足すこと、protocol 2.46 より前を名乗った run には渡さず何も足さないこと、`handoff_delay` が `"0ms"` の登録の名乗りでの移動 (元へ `watch.stop` の `"moved"`、先へ `watch.start` と `watch.note` の一覧)、`"1h"` の登録の予告・一覧・新しいセッションの終了での取り消し、実行しているプロセスの終了で最も新しいセッションへ渡すこと、daemon の起こし直しで属する cwd と `seen` が戻り繰り返さないこと、他のセッションが実行している登録と待機の登録の `status` と `abort`、module が所在なしで名乗った後に `ccmsg sidecar begin` の `hello` で所在が分かったセッションの登録・poll を待たない移動・`status` / `abort` の範囲、同じセッションの 2 つのプロセスが別の cwd を名乗った時の所在)、`hooks/watch.test.ts` (`"cwd"` の登録、`watch.stop` と報告への答えの `"moved"` で黙って止めて報告しないこと、`watch.note`)、`packages/protocol/test/watch.test.ts` (文の形、停止の理由)
- **実機の確認の手順** (未実施。モデルの応答が要るため、kawaz の許可を取ってから行う。準備と観測は段 3 の手順 1 と同じで、加えて `<state dir>/watch/registrations.json` を見る。2 つ目以降のセッションは同じ cwd・同じ `--plugin-dir`・同じ config dir で別の端末から起動する):
  1. 待ってからの移動: 1 つ目のセッションで `{ "op": "run", "description": "c1", "cmd": "date +%s", "restart": { "every": "20s" }, "owner": "cwd", "lifetime": { "handoff_delay": "1m" } }` を登録させ、`registrations.json` に `runner` と `handoff` (`cwd` が所在の realpath) 付きで載ることを確かめる。1 つ目に何か入力して `last_activity_at` を新しくしてから 2 つ目を起動する。2 つ目の会話に一覧 (`moves_at` 付き) が、1 つ目の会話に予告が入り、どちらも turn を始めないこと。1 分の間は 1 つ目に通知が届き続け、1 分 (と最大 5 秒) の後に daemon.log に `moves to` が出て、1 つ目は終わりの文無しで止まり (`ps` に `cmd` が残らない)、2 つ目に通知が届き始めること。2 つ目の `status` の `session_id` が 2 つ目で `runs` が 0 から数えること、1 つ目の `status` にも出ること
  2. 取り消し: 1 と同じ登録 (`handoff_delay` を `"5m"`) の後に 2 つ目を起動し、1 分以内に 2 つ目を `/exit` する。1 つ目に取り消しが入り、5 分を過ぎても移らないこと。1 つ目を 5 分以上放置してから 2 つ目を起動した時は予告が入らないこと
  3. 実行しているセッションの終了: 1 の登録 (`handoff_delay` を `"1h"`) の後に 2 つ目と 3 つ目を起動し、1 つ目を `/exit` する。数秒で 3 つ目 (最も新しいもの) に `started again` が出て通知が始まること
  4. 次のセッションでの再開: 3 の後に全部のセッションを `/exit` し、`registrations.json` に `runner` 無しで残ることを確かめる。同じ cwd でセッションを起動すると、名乗った時に再開し一覧が入ること
  5. 延びないこと: 1 の状態 (待ちの途中) で 1 つ目の plugin を hot reload し、`ccmsg daemon restart` をしても、移る時刻が予告の `at` から変わらず、一覧と予告が繰り返されないこと
  6. 他のセッションからの停止: 1 の状態で 2 つ目から `status` と `abort` を呼び、1 つ目で止まって終わりの文 (`"reason":"abort"`) が入ること

### 段 6: Web UI

- **完了条件**: Status 画面に、そのセッションが実行している登録と同じ cwd の `"cwd"` の登録が、種類と段階を含めて出る。状態の報告で更新され、他のセッションが実行している `"cwd"` の登録の変化でも更新される。停止の操作で登録が消え、実行していたセッションの会話に終わりの文が足される
- **検証**: webui の試験、隔離した daemon での画面の確認
- **段 3 からの申し送り**: daemon は登録を消してから module に `watch.stop` を頼む。この依頼が module に届かなくても、止めた id の報告を daemon は受けず (登録は戻らない)、その報告への答えの `stopped` で module が止める (段 3 で入れた、§17 の `watch_report`)。Web UI の停止は `watch_abort` と同じく `remove(id, "user_abort")` で止めれば、この仕組みに載る (段 6 で `abortWatch` を共用して載せた)
- **実装の試験** (済み): `packages/protocol/test/watch-notice.test.ts` (3 つの文の読み戻し、ファイルにした通知の読み戻し、daemon の文・message の行・`tool` の違う文・`[ccmsg watch]` で始まる文を通知としないこと、本文の `{`・引用符・改行・`---`、`watchStatusOf` の返り値が段階と終わり方によらず `WatchStatusSchema` で読めること)、`packages/daemon/test/session-status-watch.test.ts` (fold: 登録ごとの項目・件数・最後の通知・`ended`、held と sent の 2 行を 1 回と数えること、他の plugin の note・§20 の文・subagent の行を項目にしないこと、項目の上限、文の切り詰めとサロゲートの境目)、`packages/daemon/test/watch-status-ui.test.ts` (実物の中継プロセス: 実行しているセッションと同じ cwd の他のセッションの `session_status` の範囲、登録と状態の報告での配信し直し、変わらない報告で配信しないこと、終わりで一覧から消えること、`watch_user_abort` の role と範囲の検査、`watch.stop` の `"user_abort"`、止めた後の報告が戻らず `stopped` で返ること)、`packages/webui/test/status-watches.dom.test.ts` (行の名前と 1 行の状態と折りたたみの JSON、配信された snapshot での置き換え、確認と送信と送信中の無効化、断られた理由、通知の項目、何も無い時に区画を出さないこと、Status タブでの位置)
- **画面の確認** (済み、2026-12-11): 隔離した daemon (`HOME`・`CCMSG_STATE_DIR`・`CCMSG_CONFIG_DIR`・`CCMSG_DATA_DIR` を一時ディレクトリにし、`127.0.0.1:18642`) に、試験用のスクリプトが中継プロセスで名乗るセッション (登録 3 つと状態の報告、`plugin_note` の通知の行を持つ transcript) と、同じ cwd の他のセッションを `hello` させ、playwright-cli で Status タブを操作した。実行しているセッションの画面に 3 つの登録 (実行中・失敗中・起動待ち) と通知の 3 項目が出ること、他のセッションの画面に `"cwd"` の登録だけが出ること、他のセッションの画面からの停止で `watch.stop` (`reason: "user_abort"`) が届き、両方の画面の一覧から配信で消えること、390 px の幅で崩れないことを見た。`claude` は起動していない
- **実機の確認の手順** (未実施。モデルの応答が要るため、kawaz の許可を取ってから行う。準備と観測は段 3 の手順 1 と同じで、加えて隔離した daemon の Web UI を開く):
  1. 一覧と更新: 試験用のセッションで `{ "op": "run", "description": "u1", "cmd": "date +%s", "restart": { "every": "20s" } }` を登録させ、Status タブに `every 20s` の行が出て、20 秒ごとに回数と前回の実行が変わること、「通知」に `u1` の項目が出て件数が増えることを確かめる
  2. 同じ cwd の他のセッション: `owner: "cwd"` (`handoff_delay` を `"1h"`) の登録の後に同じ cwd で 2 つ目のセッションを起動し、2 つ目の Status タブにもその登録が出て、1 つ目の報告で両方の画面が更新されることを確かめる
  3. 停止: 2 つ目の画面から停止し、1 つ目の会話に `登録が終わった` と `"reason":"user_abort"` の行が起床無しで入り、`ps` に `cmd` が残らず、両方の画面の一覧から消えることを確かめる

### 段 7: match と buffer

- **内容**: tool の入力の `message.match` と `message.buffer` (§1)、登録の時点の検査 (正規表現)、子プロセスでの判定 (§4、§15 の `start` の `match` と `hash`、`message` の `before` と `joins`、`after`、`after_end`、`sent`)、module の `buffer`、tool の説明 (§11)、protocol の版の引き上げ (今は 2.49) と、2.46 より前の module の run に他の登録を渡さず、wait の無い after の登録は 2.49 より前の module の run に渡さないこと (W25)
- **完了条件**:
  - §4 の判定の順のとおりに、子プロセスが通知する message だけを module に渡す。`changed` の比べる相手は直前に選ばれた message で、最初の比べる相手は実行の開始で渡したハッシュである
  - `extends.before` は前の通知と重ならず、実行をまたがない。`extends.after` は通知を閉じるまでの間だけ同じ通知に足され、足している間に選ばれた message は同じ通知に入る。閉じた後の after は足されない。子に遅れて届いた `sent` は、閉じた後に選ばれた message の after を止めない
  - debounce の待ちの終わりで通知を閉じ、閉じた通知は throttle の時刻まで待って送る。throttle を待つ間に閉じた通知は `queue` の規則で 1 回にまとめる
  - `buffer.debounce` の `max_wait` を省いた時は待ちに上限が無い。`max_count` と `queue` は通知の数で数える
  - 不正な正規表現は、登録の時点で項目を示して断られる
  - after が 1 以上で wait の無い登録は断られず、選ばれた message と同じ読み込みの after を足した通知が、次の読み込みを待たずに送られる。次の読み込みの message は after にならず、次の通知の before になる
  - 2.46 より前の module の run には、同じセッションの待機の登録も同じ cwd の登録も、同じプロセスの前の run の登録も渡らない。wait の無い after の登録は、同じ形で 2.49 より前の module の run に渡らず、2.49 以上の run が名乗ると渡る
- **検証**: 子プロセスの判定の試験 (各項目の単体と組、実物の `cmd` を通した試験)、module の試験 (差し替えた時計で `wait`・`max_wait`・`max_count`・`throttle`・`queue`、after と joins)、daemon の試験 (版の混在)、実機の確認
- **実装の試験** (済み): `packages/cli/test/watch-match.test.ts` (判定の順、各項目の単体、scopes と patterns の組、`changed` の比べる相手、`before` が前の通知と重ならないこと、`after` の数え直しと `sent` の後に足さないこと、`group` と `joins`、遅れた前のまとまりの `sent` が後のまとまりを止めないこと、不正な正規表現)、`packages/cli/test/watch-child.test.ts` (実物の `cmd` での default の判定と開始のハッシュ、`before` と `after` の行、`sent`、`start_failed`、判定とハッシュが先頭 5 MiB であること)、`packages/cli/test/watch-output.test.ts` (判定の文が先頭 5 MiB であること)、`packages/cli/test/watch-match.test.ts` と `watch-child.test.ts` と `watch-output.test.ts` (`after_in_read` で同じ読み込みの after だけを足し、数え終えた時と読み込みの終わりに `after_end` を書くこと、同じ読み込みの中の joins、次の読み込みの message が before になること、`after_in_read` でなければ読み込みの終わりで何も変わらないこと、区切りの後の呼び出しが読み込み・`idle` の時間の区切り・出力の終わりごとであること)、`hooks/watch-judge.test.ts` (wait が 0 の時に `after_end` まで通知を閉じないこと、joins、閉じていない番号の `after_end` と次の読み込みの after で何も変わらないこと、同じ読み込みで後から始まった通知が別の通知になること、実行の終わり・`max_wait`・`max_count` で閉じること、子とつないだ時系列で次の読み込みの message が after に入らず before になること、前の通知を送っている間に閉じた通知を待たせて `queue` の規則で送ること、待ちの間の読み込み直しで daemon の写しの比較の値から同じ内容を選び直すこと、報告する比較の値が届いた通知の最後に選ばれた message のものであること、通知を送っている途中の `until`・実行の終わり・`abort` の重なりで終わりが 1 つになること、子が選んだ message の通知とハッシュの保持、`wait`・`max_wait` の有無・`max_count`・`throttle`・`queue`、`max_count` と `max_wait` で閉じた通知が throttle を待つこと、throttle を待つ間に閉じた通知の `queue`、before と after と joins、閉じた後の after を捨てること、実行の終わり、子 (`MessageSelector`) とつないだ時系列で遅れた `sent` が後の after を止めないこと)、`hooks/watch.test.ts` (`start` の `match` と `hash`、登録の時点の拒否、`sent` を子に書くこと、wait の無い after の登録を受けて `after_in_read` を子に渡し `after_end` で送ること)、`packages/protocol/test/watch.test.ts` と `watch-child.test.ts` (スキーマ、`notify` 等を名前付きで断ること、検査の文、default、通知の文)、`packages/daemon/test/watch-session-op.test.ts` と `watch-cwd-op.test.ts` (protocol 2.45 を名乗った run に渡さないこと、同じプロセスで 2.45 に読み込み直した run に渡さず 2.46 の run に渡すこと、wait の無い after の登録を 2.48 の run に渡さず 2.49 の run に渡すこと (他のプロセス・同じプロセスの読み込み直し・同じ cwd の移動)、2.48 の run が after の無い登録は受けること)、`packages/daemon/test/watch-registry.test.ts` (同じプロセスの版の足りない run の登録をそのプロセスのための待機にすること、受けるかを登録ごとに判定すること)、`packages/daemon/test/watch-cwd.test.ts` (登録を受けない module のセッションに移さず何も足さないこと)
- **実機の確認の手順** (未実施。モデルの応答が要るため、kawaz の許可を取ってから行う。準備と観測は段 3 の手順 1 と同じ):
  1. masks: `{ "op": "run", "description": "m1", "cmd": "date +%H:%M:%S; echo ok", "restart": { "every": "10s" }, "message": { "match": { "masks": ["\\d\\d:\\d\\d:\\d\\d"] } } }` で、最初の 1 回だけ通知が届き、以後は届かないことを確かめる
  2. extends: `{ "cmd": "for i in 1 2 3 4 5; do echo l$i; sleep 1; done; echo ERROR; for i in 6 7 8; do echo l$i; sleep 1; done", "restart": "never", "message": { "boundary": "line", "match": { "patterns": ["ERROR"], "extends": { "before": 2, "after": 2 } }, "buffer": { "debounce": { "wait": "3s" } } } }` で、`l4`・`l5`・`ERROR`・`l6`・`l7` の 1 つの通知が届き、`extends` の印が付くことを確かめる
  3. 正規表現の拒否: `"patterns": ["("]` の登録が、項目と何番目かを示して断られることを確かめる
  4. 版の混在: protocol 2.45 の plugin で起動したセッションと同じ cwd で `owner: "cwd"` の登録を作り、2.45 のセッションへ移らないことを確かめる
  5. wait の無い after: `{ "cmd": "printf 'l1\\nERROR\\nl2\\nl3\\nl4\\n'; sleep 2; echo ERROR 2; sleep 2; echo l5", "restart": "never", "message": { "boundary": "line", "match": { "patterns": ["ERROR"], "extends": { "after": 2 } } } }` で、`ERROR`・`l2`・`l3` の通知が待たずに届き、`ERROR 2` の通知に `l5` が入らないことを確かめる

### 段 8: subagent と teammate の登録

- **内容**: tool の呼び出しの `agentId` を登録の `agent_id` にすること、`owner` の制限、btw の fork からの `run` の拒否、通知と登録終了のメッセージの追加先、自分の `abort` のレスポンスを待つ間の登録終了のメッセージの保留、セッションに存在しなくなった agent の登録の終了 (`agent_gone`) と保留したメッセージの破棄、`watch_run` のリクエストとレスポンスの `agent_id`、古い daemon の検出と取り消しの確認、`module_hello` のレスポンスの protocol と、古い daemon に `module_hello` を送った時の agent の登録の終了 (`daemon_outdated`)、`status` の項目と Web UI の `agent <名前>`、2.53 より前の module の run に agent の登録を渡さないこと (W25)、tool の説明、protocol 2.53
- **完了条件**:
  - subagent / teammate からの、`owner` を省略した登録と `"session_proc"` の登録は受け付け、`"session_id"` と `"cwd"` は module と daemon のどちらでも拒否する
  - 通知と登録終了のメッセージは登録した agent の会話に入り、メインの会話にも daemon の `conversation_wake` にも行かない。実行中でない agent 宛てのメッセージは保留し、`$.session.send` の `.` で起床させる
  - その agent 自身の `abort` では登録終了のメッセージを追加せず、他の会話の `abort` と Web UI の停止では、登録した agent の会話に追加する
  - `agent_id` を含まない daemon のレスポンスでは、登録を取り消して実行を始めない。取り消せたか確認できなければ、登録の id と、登録が残っている可能性があることを返す
  - 自分の `abort` より先に他の停止が成功した時は、その停止の登録終了のメッセージが登録した会話に入る
  - 起床メッセージに `No transcript found` と応答した agent の登録は終了し、その登録の保留したメッセージは破棄され、他のメッセージは残る。他の理由で起床させられない時は登録が続く
  - 2.53 の daemon で登録した agent の登録は、protocol を返さない daemon に再接続して `module_hello` を送ると、その daemon に送られずに終了し、agent の会話に `daemon_outdated` の登録終了のメッセージが入る。メインセッションの登録はそのまま報告される
  - 同じプロセスで 2.53 より前の版にリロードされた run には agent の登録を渡さず、2.53 以上の run が `module_hello` を送ると `agent_id` を含めて渡す
- **実装のテスト** (済み): `hooks/watch.test.ts` (agent の run の `watch_run` の `agent_id` と子プロセスへの `start` の状態、通知が agent の会話だけに入ること、実行中でない agent 宛てのメッセージの保留と `.` での起床、`owner` の拒否、btw の fork からの拒否、`agent_id` を返さない daemon での取り消しと、取り消しが拒否された時のメッセージ、Web UI の停止が自分の `abort` より先に成功した時の登録終了のメッセージ、セッションに存在しなくなった agent の登録の終了と、保留したメッセージの破棄と agy のメッセージが残ること、他の理由で起床させられない時に登録が続くこと、protocol を返さない daemon に再接続した時に agent の登録だけが終了して登録終了のメッセージが入り、メインセッションの登録が報告されること、agent 自身の `abort` とメインセッションの `abort`、daemon の `watch.stop`、`agent_id` のある `watch.start`)、`packages/protocol/test/watch.test.ts` (`watchAgentSpecProblem`、`takesAgentWatches`、`daemon_outdated` の登録終了のメッセージの `detail` とその parse、`agent_id` の写し・`status`・`watch_run` の parse)、`packages/daemon/test/watch-op.test.ts` (`module_hello` のレスポンスの protocol、実際の中継プロセスでの `agent_id` の登録とレスポンスと `status`、`owner` の拒否)、`packages/daemon/test/watch-session-op.test.ts` (2.52 にリロードした run に渡さず、2.53 の run に `agent_id` を含めて渡すこと)、`packages/webui/test/status-watches.dom.test.ts` (`agent <名前>` と tree に無い時の id、停止の確認メッセージ)
- **実機の確認の手順** (未実施。モデルの応答が必要なため、kawaz の許可を得てから行う。準備と観測は段 3 の手順 1 と同じで、加えて subagent の transcript (`subagents/agent-<id>.jsonl`) を確認する):
  1. subagent の登録と再開: テスト用のセッションで subagent に `{ "op": "run", "description": "a1", "cmd": "date +%s", "restart": { "every": "30s" } }` を登録させてから応答を返させる。30 秒ごとに通知が subagent の transcript に入り (メインセッションの transcript には入らない)、subagent が `.` で再開し、その turn の終了時にメインセッションが起床することを確認する
  2. `owner` の拒否: subagent に `"owner": "session_id"` の登録をさせ、拒否されることを確認する
  3. メインセッションからの停止: メインセッションの `status` に 1 の登録が `agent_id` 付きで表示され、メインセッションの `abort` で停止し、subagent の会話に `"reason":"abort"` の登録終了のメッセージが起床なしで入ることを確認する
  4. teammate: teammate に同じ登録をさせ、アイドル中の teammate が通知で起床することを確認する
  5. Web UI: Status タブの行に `agent <名前>` が表示されることを確認する

### 実装の時に確かめること

- 今の版の Claude Code で、待機中の本体に `$.session.append` で足した文と起床メッセージが、DR-0066 C10 の実測 (2.1.332) と同じ形で最初の request に載るか (段 3 の最初)
- スリープからの復帰の後に `$.clock.after` がどう発火するか (§3 の「逃した回を 1 回にまとめる」の作り方が決まる)
- `$.process.open` で同時に開ける子の数の上限 (子プロセスを登録ごとに 1 つにするか、1 つで全部の登録を扱うかが決まる)
- 別のプロセスで動作する teammate (tool の呼び出しが `agentId` を持たず、そのプロセスのメインセッションとして呼び出す) を、§7 の「本体のセッション」から除外する判定の材料 (登録簿の行で区別できるか)
- state dir の下の出力のファイル (§19) を、エージェントが Read で読む時に permission の確認の対象になるか
- 登録簿の `startedAt` が、プロセスが生きている間に書き換わらないか (§18 のプロセスの識別と `handoff_delay` の起点の前提)

## Alternatives Considered

issue の議論で退けたもの。

| 案 | 不採用理由 |
|---|---|
| cron 式による `schedule` | 複雑度が高い。`every` は決まった時刻の並びで起動し、書式を変えたくなった時は登録を移行して変える |
| 定期実行を `when: "always"` と `interval` の 2 項目で表す | 最も多い使い方に 2 つの項目が要り、`interval` を書き忘れた時の既定値で重いコマンドが連続して走る。`interval` は前の起動の開始から数えるため時刻がずれていく |
| `restart` に既定値を置く | `"never"` は watch という名前に反し、定期実行を既定にすると間隔の既定値の問題が出る |
| 下限を下回る `every` を 1 秒に切り上げる | 指定と違う動作に気づけない |
| 比較から除く部分をコマンドの側で落とすことに限る (`match` を設けない) | 毎回変わる値を除くために、見張るコマンドごとに加工の処理を書き足すことになる。正規表現の方言は JS の RegExp (`"v"`) に決めたので、曖昧さは残らない (kawaz 2026-12-11) |
| `notify: "changed" \| "nonempty"` | 変化で選ぶかと、空でないものを選ぶかは別の軸である。`match.changed` と `patterns` の default (`["."]`) で表す (kawaz 2026-12-11) |
| `match` の判定を module で行う | 利用者の正規表現が終わらないと module が止まり、そのセッションの全部の tool と通知が止まる。子プロセスなら止まるのは子である (kawaz 2026-12-11) |
| `debounce` の待ちの上限を固定の 60 秒にする | 延長を続けて途切れた時に 1 回だけ知らせたい場面で、途中で送ってしまう。上限は `max_wait` で登録ごとに決め、default は上限無しとする (kawaz 2026-12-11) |
| `queue` で message の数を数える | `extends` で 1 つの通知が複数の message を持つため、message で数えると前後に足した分で通知が切れる。`buffer` は通知に効くので、通知の数で数える (kawaz 2026-12-11) |
| 受け側でのバッファリングの解除 (疑似端末で実行する等) | バッファリングは出す側の問題。定期的な出力は基本的に `"run"` を使う |
| パイプから読めた単位での区切り | コマンドのバッファリングと読み取りの都合で切れ目が一定しない |
| `queue: "all" \| "last"` | `"all"` は上限が無く、待ちの間に来た分がいくらでも 1 回の通知に入る。上限を数で持つ |
| 出力の大きさの上限を登録の項目にする | 32 KiB と 5 MiB は固定の値とする。絞るのは `cmd` の側 |
| 出力のファイルを作成から 1 時間で削除する | 短い。セッションが続く間は残す |
| 状態を標準入力で渡す | 標準入力を読むコマンドの挙動を変える |
| `owner` と `handoff_delay` を `restart` の下に置く | 登録の持ち主と寿命であり、起動し直しと関係なく効く。`owner` と `lifetime` に分ける |
| 持ち主を `lifetime.scope` (`"process"` / `"session"` / `"cwd"`) で表す | `process` は見張っているコマンドのプロセスと読まれやすく、`session` は Claude Code のプロセスと resume で続く会話のどちらとも読める。持ち主として読める登録の直下の `owner` と、持ち主が何かを表す値にする (kawaz 2026-12-11) |
| 1 回の実行の上限の名前を `timeout` にする | 1 回の実行の上限か登録の期限か曖昧。登録の期限は `until` |
| `done_when` (この出力になったら登録を終える条件) | 通知を受けたエージェントが自分で `abort` すれば終えられる (kawaz 2026-12-10) |
| 同じセッションの 2 つのプロセスで、実行している側が終わっても残った側へ移さない | 残った側を閉じて resume し直すまで、登録が止まったままになる |

## Consequences

- `watch` の呼び出しは permission の判定 (auto mode の classifier を含む) を通る (WT-Q9)。`Bash(...)` の allow / deny の規則は `cmd` に当たらないため、Bash で個別に止めているコマンドでも、classifier が通せば `watch` で実行できる。通知の本文には外部の文章が入りうるため、見出しの行の `caution` でそれがユーザやピアの指示でないことを示す (§5)
- セッションが存在しない間は何も実行されない。セッションの不在の検知と、居なくても時刻どおりに鳴らす知らせは、利用側に残る
- daemon が居ない間は、登録・`abort`・`status`・再開・引き継ぎ・起床ができない。実行中の登録の実行と会話への追加は続き (§16)、状態は接続し直した時に module から送り直される (§17)
- `"session_id"` の登録は、そのセッションが resume されない限り、保存に待機のまま残る (`until` の無い登録は期限が無い)。消すには resume して `abort` する
- 同じセッションの 2 つ目のプロセスからの呼び出しは、1 つ目のプロセスの終了を daemon が知るまで (終了から数秒) 断られる
- `watch.start` を書けずに待機に戻した登録は、渡し直すまで (次の名乗りか、次の poll の回まで) `status` の一覧に出ず、`abort` の対象にもならない
- daemon が居ない間に終わった `"session_id"` / `"cwd"` の登録は、終わりを報告する前に実行していたプロセスが終了すると、保存に残り、次の再開でもう一度実行される (`until` を過ぎた登録は再開しない)
- プロセスが生きたまま module が居なくなった間 (plugin を無効にした等) は、登録は実行されず、他のプロセスへも移らない (§18)
- §8 と §9 の移動は、プロセスの終了を daemon が知った時に起きる。登録簿の監視と 5 秒周期の読み直しによるため、終了から数秒遅れることがある
- §8 の `handoff_delay` の後の移動は、run の名乗りと agents の poll の回 (5 秒周期) で判定するため、期限から最大で 5 秒遅れる
- §8 の予告は新しいセッションを見つけた回 (`last_activity_at` が分からなければ、分かった回) の値で決めるため、その時に 5 分以上更新の無かったセッションには、後で動き出しても予告は届かない (移動は予告の有無によらず起きる)
- 足せなかった一覧と予告は poll の回ごとに作り直すため、module が断り続けると 5 秒ごとに送り直す
- 移動元の `watch.stop` の返事を待つ間に `abort` された登録は、移動元では黙って止まり、移動先では始まらないため、どのセッションの会話にも終わりの文が足されない (`abort` を呼んだ側の tool の結果だけが残る)
- `"cwd"` の登録は、同じ cwd のセッションが無い間、保存に待機のまま残る (`until` の無い登録は期限が無い)。同じ cwd のセッションの `status` に出て、`abort` で消せる
- 同じ cwd に protocol 2.46 より前の module のセッションしか居ない間、`"cwd"` の登録はどのセッションにも移らず、保存に待機のまま残る。同じセッションの他のプロセスが 2.46 より前の module だけの間、`"session_id"` の待機の登録もそのプロセスに渡らない。同じプロセスの module が 2.46 より前の版に読み込み直された間、そのプロセスの登録は実行されない (W25)。そのセッションを起動し直す (版の違いは Web UI に出る、DR-0002 §4) か、2.46 以上のセッションが名乗ると渡る
- 保存された登録のうち daemon のスキーマで読めないものは、daemon の起動時に daemon.log に書いて除く。同じく、module の報告のうち読めない写しは受けないため、その登録は `status` と Web UI に出ず、`abort` が届かない (実行はそのプロセスが終わるまで続く)
- 破滅的なバックトラックを起こす正規表現の評価は、Bun 1.4.4 では約 400 ms で打ち切られ、例外を投げずに「一致しない」を返す (実測、[issue 2026-12-11-watch-regex-hangs-shared-child](../issue/2026-12-11-watch-regex-hangs-shared-child.md))。打ち切られた `patterns` / `ignores` は黙って正しく働かず、利用者には分からない。watch の子プロセスは module の 1 回の読み込みに 1 つで全部の登録を扱う (W17) ため、評価の間は同じセッションの他の登録の区切り・判定・通知と `cmd` の停止が待たされる。module と他の tool は止まらない。対策は入れていない
- `match` の判定は message の先頭 5 MiB で行う (W23)。5 MiB より後ろだけが変わった message は、変化として選ばれない
- module が通知を閉じてから、子が `sent` を受けるまでの間に子が書いたそのまとまりの after は捨てられ、以後の before にも入らない。同じ間に選ばれた `joins` の message は before を持たない新しい通知になる (W24)
- `buffer.debounce.wait` が 0 の時、after は選ばれた message と同じ読み込みの分だけである。読み込みの切れ目は `cmd` の書き方とパイプの読み取りで決まり、一定しない。1 行ずつ書いて flush するコマンド (`tail -F` 等) では後ろの行が別の読み込みになりやすく、after はほとんど足されない。`{ idle }` では足されない
- wait の無い after の登録は、2.49 より前の module の run には渡らない (W25)。同じ cwd に 2.49 より前の module のセッションしか居ない間、同じセッションの他のプロセスが 2.49 より前の module だけの間、同じプロセスの module が 2.49 より前の版に読み込み直された間は、待機のまま実行されない。2.49 以上のセッションが名乗ると渡る
- `extends.before` / `extends.after` に上限は無く、大きくすると子と module が保持する message の数も増える。上限は設けない (kawaz 2026-12-12)
- 登録を結び付けるプロセスは、DR-0071 §4 の確認 (プロセスの開始が `sessions/<pid>.json` の `startedAt` より後なら、同じ pid の終わったプロセスの記録とみなして使わない) を通った pid と `startedAt` の組である。同じ pid が別の Claude Code のプロセスに使われた時は別の持ち主になる。Claude Code でないプロセスに使われた時は、そのプロセスが生きている間、終わったプロセスの登録と出力のファイルが終了と判定されずに残る (登録を実行する module は居ないため、`status` に出るだけで何も実行されない)
- `owner: "session_proc"` の登録の中身は daemon のメモリにのみある (保存するのは実行している run だけ)。daemon が居ない間に module が読み込み直されると (plugin の hot reload)、登録は module からも daemon からも消え、再開されない
- daemon は op の旧名 `agy_wake` を受けず、`conversation_wake` への改名と再起動を伝えて断る (protocol の `RETIRED_OPS`、v0.517.0)。旧名を送る段 3 より前の版 (v0.511.0 以前の plugin) の module のセッションでは、agy の応答を足した後に止まった本体が起きない (応答は会話に残り、次の入力の後に読まれる) ため、再起動が必要
- watch の子プロセスとの読み書き (`process.read` と標準入力への `process.send`) は、イベントの見本 (DR-0070) から除いていないため、見本の `process.*` の枠に入る
- 待機中のセッションに通知が届くたびに、本文 `.` のみの起床メッセージが peer の文として会話に入る (DR-0066 §7 と同じ)
- 通知は会話の行として残り、後の request のたびに載る。変化の多い出力を見張る登録は、コンテキストを消費し続ける
- セッションごとの常駐の子プロセスが、中継プロセスに加えて増える (1 つの子が任意の数の登録を扱える形にしたため、数は段 3 で決まる)
- protocol の `PROTOCOL_VERSION` の minor を上げる (tool・op・`module_request` の依頼の追加、[DR-0002](./DR-0002-daemon-supervision.md) §4)。tool の一覧が変わるため、走っているセッションには再起動まで `watch` が出ない
- Status タブの通知の項目は、transcript の行を daemon が読んだ時に増える。module が自分で足した文は自身の `session.append` を通らず push されない ([findings 2026-11-26-idle-notification-events](../findings/2026-11-26-idle-notification-events.md)) ため、次に push された行と共に読まれるまで項目に出ないと見込む (未検証。DR-0045 §5 の読み込みの経路による)
- Status タブの通知の項目は今の形 (§5) の文だけを読む。既に transcript にある `[ccmsg watch]` で始まる形の通知と、稼働中の protocol 2.50 より前の module が書く通知は項目に出ない (古い版の module のセッションは再起動で直る、DR-0002 §4)
- Status タブの通知の項目の文は先頭 4096 文字で、全文はセッションの会話にある。項目は最近の 32 個の登録の分だけである
- 待機の `owner: "cwd"` の登録の `status` (と Status タブの行) の `session_id` は、最後に実行していたセッションを指す。どのセッションも実行していないことは、行からは読めない
- subagent / teammate の登録は、その agent が応答を返した後も、kill された後も続く。アイドル中の teammate と終了済みの subagent は通知のたびに再開し、再開した agent の turn の終了時にはメインセッションも起床する (DR-0066 §7)。ユーザの中断と kill で終了した turn の後も、次の通知では起床させる。不要になった登録は agent かメインセッションが `abort` するか、Web UI で停止する
- 実行中でない agent 宛てのメッセージは module のメモリに保留し、その agent の次の `turn.start` で追加する。agent がセッションに存在しなくなったと判明した時 (「subagent と teammate の登録」の「セッションに存在しなくなった agent」) は、登録を終了して保留したメッセージを破棄する。`No transcript found` 以外の理由で起床メッセージが届かない間 (hook が拒否し続ける等) は、通知のたびに保留するメッセージが増え、5 分ごとに起床メッセージを再送する。保留したメッセージは module のリロードで破棄される
- Status タブの「通知」はメインセッションの transcript の行だけを読むため、subagent / teammate の登録の通知は項目に表示されない。登録の一覧の行 (回数・前回の実行・`status` の `last_notice`) と、その agent の Timeline で確認する
- agent の登録は、2.53 より前の daemon では受け付けない (module が取り消して拒否する)。実行中の agent の登録は、module が 2.53 より前の daemon に再接続して `module_hello` を送った時点で終了する。daemon を更新しても再開せず、agent が再登録する。同じプロセスの module が 2.53 より前の版にリロードされている間は、agent の登録は実行されない (W25)
- **変更対象の範囲**: hooks (tool の登録と handler、登録ごとの起動と判定、通知、会話への追加と起床の共用化 (`conversation-append.ts`))、CLI (watch の子プロセスのサブコマンド)、protocol (tool の入力のスキーマ、op、依頼、状態の形)、daemon (登録簿と保存、実行しているプロセスとの対応、状態の写し、`"cwd"` の移動、出力のファイルの削除、`session_status` への配信)、webui (Status 画面の一覧と停止)

## 関連

- [issue 2026-12-08-watch-tool-command-output-to-context](../issue/2026-12-08-watch-tool-command-output-to-context.md) — 裁定の記録と利用側の意見
- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) §3・§5 — typed tool の登録と答え方、tool の説明の置き場、最初の turn の前の案内
- [DR-0071](./DR-0071-module-pipe-connection.md) — 中継プロセスの接続、`$.process.open` の実測、hook の時間予算 (Q12)
- [DR-0035](./DR-0035-user-input-via-composer-fill.md) §3 — `module_request`、`module_hello`、同じ `sid` の複数の run
- [DR-0066](./DR-0066-agy-conversation-tool.md) §7 — `notice.append`、止まった loop の起床メッセージ
- [DR-0034](./DR-0034-peer-socket-injection.md) — peer の socket への書き込み、登録簿と所在
- [DR-0053](./DR-0053-session-row-values-from-transcript.md) §3 — `last_activity_at`
- [DR-0020](./DR-0020-session-status-tab.md) — Status 画面
- [DR-0061](./DR-0061-no-clear-handling.md) — `/clear` で session id が替わった時の扱いを設計しない
