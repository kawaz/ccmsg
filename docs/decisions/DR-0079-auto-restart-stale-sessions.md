# DR-0079: 版の古い、長く止まっているセッションを daemon が自動で再起動する

- Status: Accepted (2026-12-11、kawaz 裁定) — ✅ 実装済み (実機の確認は未実施)
- Date: 2026-12-11

「Decision」の §1〜§5 は kawaz の裁定 ([issue 2026-12-11-auto-restart-stale-idle-sessions](../issue/archive/2026-12-11-auto-restart-stale-idle-sessions.md)) を記載したもの。「判定の材料と載せ方」(§6〜§11) は、それを今の daemon と hooks module の仕組みで実現するために起草者が調べて設計したもので、その判断は「統括の確認が要る判断」(A1〜A25) に列挙する。

## Context

resume は prompt を与えなければ request を 1 度も送らないため、止まっているセッションを再起動しても、キャッシュの書き込みの費用は発生しない (issue の背景)。一方で、古い版の ccmsg の module や Claude Code で動いたまま放置されているセッションが多い。古い版の module のための互換の口は削除しており ([DR-0071](./DR-0071-module-pipe-connection.md) 段 6、v0.517.0)、その口しか持たない版の module のセッションは daemon に名乗れず、facts も送れない。

2026-12-11 の観測 (2 つの config dir の生きているセッションの `sessions/<pid>.json` と transcript を読み取りのみで、daemon の fold (`scanTranscript`) に通した):

- 生きているセッションは 32。Claude Code の版は 2.1.334〜2.1.345 で、PATH の `claude --version` は 2.1.345。2.1.345 で動いているのは 4 のみ
- `sessions/<pid>.json` の `status` は `idle` が 27、`busy` が 2、`shell` が 3。`idle` で `statusUpdatedAt` から 6 時間以上経っているものが 10 (どれも Claude Code の版が古い)、`shell` で 6 時間以上経っているものが 2
- 3 つの config dir の `plugins/installed_plugins.json` が記録する ccmsg の plugin の版は、どれも 0.516.0

### 既存の DR との関係

次の記述は、自動の再起動を行わないとしていた。本 DR は kawaz の裁定によりその範囲を狭め、DR-0074 が挙げた理由 (バックグラウンドの処理やエージェントの稼働) は §5 の除外で扱う。

- [DR-0018](./DR-0018-session-launcher.md) §2.3: 起動後の自動再起動は行わない
- [DR-0028](./DR-0028-session-kill.md) restart の却下した代替案: daemon が自動で不可逆操作をしない
- [DR-0074](./DR-0074-macos-login-identity.md) §5: 各セッションは自動では再起動しない

### 判定に使える今の仕組み (調査の結果)

| 情報 | 取れる所 | 注記 |
|---|---|---|
| セッションの module の版 | module の名乗り (`module_hello` の `ccmsg_version`、plugin の `package.json` の `version`) | daemon は名乗りの版を `SessionEntry.ccmsgVersion` に入れるが、この値は「その sid の最後の hello」であり、セッションの Bash から実行した `ccmsg` CLI (PATH ランチャー経由で、その config dir に入っている最新の版) の hello で上書きされる。本 DR で run の記録 (`sidecar-runs.ts` の `ccmsgVersion`) に名乗りの版を持たせた (§7) |
| 入っている最新の module の版 | `<config dir>/plugins/installed_plugins.json` の `plugins["<plugin 名>@<plugin 名>"]` の user scope の `version` | PATH ランチャー (`packages/cli/path-launcher.sh`) と同じ読み方。config dir ごとに違いうる。plugin 名はセッションの module が名乗った名前 (`ccmsgPluginKey`、§7) |
| セッションの module の plugin 名 | module の名乗り (`module_hello` の `ccmsg_plugin`) | `ccmsg-v1` と `ccmsg` のセッションが 1 つの daemon を共有する ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §3)。版と同じく run の記録に持つ (§7) |
| セッションの Claude Code の版 | `sessions/<pid>.json` の `version` (agents の poll の行 `AgentInfo.version`) | プロセスごと。resume した新しいプロセスはそのプロセスの版を書く |
| 入っている最新の Claude Code の版 | `claude --version` (daemon の PATH)。daemon の `claudeVersion` は `claude_update` の後にしか持たず、メモリのみ ([DR-0043](./DR-0043-sidebar-folds-and-globals.md) §5.3・§6) | DR-0043 §5.3 の表示は「最後に起動したセッションの版」と `claude_update` の観測の新しい方 |
| 最後の `turn.complete` | module の facts の `turn` (`{ state, since }`) | `idle` の `since` は、本体の `turn.complete` の時刻に加えて、`session.start` (起動と module の読み込み直し) と `/clear`・`/resume` でも更新される (`hooks/bus.ts`、`hooks/session-facts.ts` の `sessionBegan`)。daemon は名乗りごとに `session.facts` を依頼するため、daemon の再起動の後も module の値が戻る。module の無いセッションには facts が無い |
| Claude Code から見た状態 | `sessions/<pid>.json` の `status` (`idle` / `busy` / `waiting` / `shell` …) と `statusUpdatedAt` | `shell` は background の shell (Bash の `run_in_background`、Monitor) が動いている間 (`packages/protocol/src/session-files.ts`) |
| 再起動 | `restartSession` (`packages/daemon/src/session-restart.ts`、DR-0028 restart) | prompt を省くと prompt なしで resume する (DR-0028、kawaz 2026-12-08)。起動コマンドを通り、組み込みの起動コマンドは `hyoui run --detached` で開く (DR-0018 §3.1) |

## 目的

利用者の操作なしに、止まっているセッションを、入っている最新の ccmsg の module と Claude Code で動く状態に揃える。

増やしたくないもの:

- **再起動による会話への追加とキャッシュの書き込み**: 再起動は prompt なしの resume に限り、resume の後に会話へ文が足されうるセッションは外す (§1、§5)
- **動いている作業の中断**: background の task、予定、teammate、subagent、`watch` の登録を持つセッションを止めない (§5)
- **利用者の設定**: 外したいセッションを指定する手段を設けない (§3)

## Decision

### 1. 見回りと対象 (kawaz 2026-12-11)

- daemon が 1 時間に 1 回くらいの頻度で見回り、次をすべて満たすセッションを再起動する (プロンプト無しの resume)
  - ccmsg の module の版か Claude Code の版の、どちらかが入っている最新より古い
  - 本体の最後の `turn.complete` から 6 時間以上経っている

### 2. 開く先 (kawaz 2026-12-11)

- 再起動したセッションは hyoui で開く (ccmsg は hyoui を前提にしてよい)

### 3. 外す指定 (kawaz 2026-12-11)

- 外したいセッションを指定する手段は設けない (resume はコンテキストに影響しないため)

### 4. 考慮しないもの (kawaz 2026-12-11)

- 確認のダイアログが出たまま止まっているセッション、端末の入力欄の打ちかけの文は考慮しない

### 5. 除外 (kawaz 2026-12-11)

次のものを持つセッションは、追えているなら自動の再起動から外す。

- background の task (`run_in_background` の Bash、Monitor)
- Cron / ScheduleWakeup の予定
- in-process の teammate、動いている subagent
- `watch` の登録 (`owner` によらない)。ずっと静かでキャッシュが切れている時に、resume の後に `watch` の通知がコンテキストに足されると、全部の書き込みが発生するため

teammate の扱い (kawaz 2026-12-11、A14): teammate は agent と同じ扱いとし、in-process かどうかで分けない。turn を実行中の agent (teammate を含む) と background の task を追えていれば足りる。止まっている teammate は、再起動の後に SendMessage で再開できる。

## 判定の材料と載せ方

### 6. 見回り (A1、A2、A20)

- 60 分ごとに見回る。初回は daemon の起動から 60 分後とする (起動の直後は、module の名乗りと facts が揃っていない)
- 候補は agents の poll の行 (`kind` が `interactive` のもの) から作る。1 回の見回りで再起動するのは 1 つで、§8 の止まっている時間が最も長いものを選ぶ
- 選んだセッションは、再起動の直前 (停止の最初の SIGTERM の直前) に §7〜§9 の条件を読み直し、外れていればその回は再起動しない。次の候補にも移らず、記録も残さない (選んでから止めるまでに turn が始まった場合、作業が始まった場合)
- daemon の終了中、起動コマンドの設定 (`session_launcher`) が無い時、同時の起動の数が `launch_max_concurrency` に達している時は、その回は見送る
- 候補の選択は、daemon が持つ値で判定できる条件 (§7、§8、§9 の transcript 以外) で絞り、止まっている時間の長い順に transcript の条件を読む。transcript で外れたものは飛ばし、次の候補を読む
- 直前の読み直しは、DR-0028 の手順の停止の前の検証 (プロセスの記録と argv[0]、起動の入力、project の settings) を通った後に、次の順で行う (`restartSession` の `beforeStop`)
  1. 止めようとしている pid が、選んだ時の pid と同じであること
  2. transcript を読み直し、§9 の background の task と Cron が無いこと
  3. `sessions/<pid>.json` を、daemon が届くすべての config dir で読み直し (agents の poll の cache ではない)、その sid のプロセスがちょうど 1 つで、pid が選んだ時と同じで、`status` が `idle` か `waiting` であること。読めない config dir があれば、プロセスの数を数えられないので止めない
  4. daemon が持つ値 (facts、`watch` の登録、ログイン) と 3 の `status` で §7〜§9 を判定する。4 の判定と SIGTERM の間には await が無く、daemon のイベントは処理されない
- 判定から SIGTERM までに保証できる範囲: daemon が知っている値は、4 の判定の時点のものが SIGTERM まで変わらない。2 の transcript と 3 の記録は、読んだ時点から 4 までの間 (transcript の読み取りの後の数 ms〜) に書かれたものを見ない。Claude Code の中で turn が始まっても、module の facts が daemon に届くまで (通常 ms 単位) は分からない。これらの窓で始まった turn は、再起動で中断されうる

### 7. 版の比較 (A3〜A6、A26、A27)

- **module**: セッションの今の run の名乗りの版と、そのセッションの config dir の `installed_plugins.json` にある、run が名乗った plugin 名の版を比べる。run の記録に名乗りの版と plugin 名を持たせる (`SessionEntry.ccmsgVersion` は CLI の hello で上書きされるため使わない)。daemon 自身の版とは比べない (その config dir の plugin が古いと、再起動しても版が上がらない)
  - **plugin 名 (A26)**: module は `module_hello` の `ccmsg_plugin` で自分の plugin 名を名乗る。daemon は `CCMSG_PLUGIN_NAMES` の名前だけを受け付け、ほかの名前の名乗りは `invalid_args` で断る。名前の無い名乗りは、daemon 自身の plugin 名によらず `ccmsg-v1` とする (`UNANNOUNCED_CCMSG_PLUGIN`)。名前を名乗らない版の module は `ccmsg-v1` の plugin にしか無い
  - **別の plugin の版とは比べない (A26)**: もう一方の plugin の版が新しくても、その面で有効な plugin が変わらなければ、再起動したセッションは同じ版で戻る。名乗った plugin の記録が無い時は、module の軸を読めない軸とする
  - **面で有効な plugin を切り替えた後 (A27)**: 切り替え前の plugin で動いているセッションを、plugin 名の違いだけでは「古い」としない。その plugin の版か Claude Code の版が古くなれば対象になり、再起動したセッションは、その時に有効な plugin で立ち上がる
- **Claude Code**: `sessions/<pid>.json` の `version` と、見回りごとに読む daemon の PATH の `claude --version` を比べる
- 版は `@ccmsg/protocol` の `compareVersions` で比べ (DR-0002 §4 と同じ)、どちらかが読めない軸は「古い」としない
- 自動の再起動の後も同じ軸で古いままのセッションは、その軸の入っている最新の版が変わるまで対象にしない (起動コマンドが別の claude を使う場合、その config dir の plugin が更新されない場合の繰り返しを止める)。resume しなかった再起動 (起動コマンドの失敗、停止の前の拒否) も同じに扱う (A23)。module の軸の記録は plugin 名と版の組で持ち、別の plugin で戻ったセッションには当てない
- module の版は、agents の行のプロセスの run (同じ pid の run のうち最後に名乗ったもの) の名乗りの版とする。版は `x.y.z` (接尾辞可) の形のみを読み、それ以外は読めない軸とする

### 8. 止まっている時間 (A7、A8)

- 本体の最後の `turn.complete` の時刻は、module の facts の `turn` が `idle` の時の `since` とする。`turn` が `responding` のセッションは対象にしない
- `since` は起動・module の読み込み直し・`/clear`・`/resume` でも更新されるため、turn が 1 度も無いセッションは、起動 (または module の読み込み直し) から 6 時間で対象になる
- facts の無いセッション (module が無い、名乗る前、古い版の口しか持たない古い版の module) は対象にしない
- facts の `since` がそのプロセスの `startedAt` より前のセッションは対象にしない。facts は sid ごとに持つため、同じ sid の新しいプロセスの module が名乗る前は、前のプロセスの idle が残っている (新しいプロセスの module は読み込みで `since` を起動の後の時刻にする)

### 9. 除外の条件ごとの追い方 (A9〜A14、A17〜A19、A24)

| 条件 | 追い方 | 追えるか | 根拠と漏れ |
|---|---|---|---|
| background の Bash・Monitor | `sessions/<pid>.json` の `status` が `idle`・`waiting` 以外 (`busy`・`shell`・無い・知らない値) なら外す (A10 のダイアログの待ちだけを通す)。加えて、fold の `state.background` の `kind` が `bash` / `monitor` で `running` のもののうち、`started_at` がそのプロセスの `startedAt` 以降のものがあれば外す (`started_at` が読めないものは数えない)。fold は見回りの時に transcript を 1 度読み直して作る (Cron の組み立てと同じ読み取り) | 追える | `shell` は Claude Code 自身の値で、fold の取りこぼしを受けない。2026-12-11 の観測では、`shell` の 3 つはどれも fold でも Bash か Monitor が `running` だった。fold だけで `running` の Monitor が 2 つあり子プロセスの無いセッションは `status` が `idle` だった。fold の値をプロセスで区切らないと、30 日以内に Claude Code の版が変わった transcript 44 のうち 8 で、最後に版が変わるより前 (前のプロセス) に始めた Monitor 134 が `running` のまま残り、そのセッションは永久に外れる。fold が終わりを読めない task ([DR-0020](./DR-0020-session-status-tab.md) Addendum 2026-12-11 の既知の限界) は、今のプロセスの task を `running` に残すだけで、外す側に倒れる (再起動されないだけ) |
| Cron (`CronCreate`) | transcript から生きている予定を組み立てる (`cron-schedules.ts`、`ccmsg session dump` の予定と同じ読み取り)。`CronCreate` の結果を足す。id は `toolUseResult` の `id` (tool_result が 1 つの行のみ) から、無ければ結果の文 (`Scheduled one-shot task <id>`・`Scheduled recurring job <id>`) から読み、成功した結果なのに id が読めなければ予定があるとみなして外す。`CronDelete` の入力の `id` と、one-shot では発火の行 (`type: "system"`、`subtype: "scheduled_task_fire"`、`taskId`) で消す。recurring は結果の文の `Auto-expires after N days` の期限まで生きているとみなし、読めなければ削除まで生きているとみなす。生きている予定があれば外す | 追える (組み立て) | 予定はディスクに書かれず、resume の時に Claude Code が transcript から同じ id で復元する ([findings 2026-10-25-cron-schedule-persistence](../findings/2026-10-25-cron-schedule-persistence.md))。予定の一覧が出る口は `Stop` hook の入力の `session_crons` のみで、module は `classic.*` を使わない ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §1)。期限の日数は版で違う (3 日と 7 日を観測)。subagent の `CronCreate` (subagent の transcript に書かれる) が本体の予定になるかは未確認。発火の行に `taskId` を書かない版 (2026-08 の transcript で観測) の one-shot は消せず、生きているとみなす (外す側に倒れる) |
| ScheduleWakeup | 判定しない (§1 の 6 時間の条件に含まれる) | 6 時間の条件で足りる | `delaySeconds` は Claude Code が [60, 3600] に丸める (2.1.345 の tool の説明、結果の `clampedDelaySeconds`)。予定は turn の中で登録され、発火すると turn を始めるため、最後の turn から 6 時間経っていれば生きている予定は無い。resume は ScheduleWakeup の予定を復元しない (findings 2026-10-25) |
| 動いている subagent | module の facts の `subagents` (turn を実行中の subagent) が空でなければ外す。加えて、fold の `state.background` の `kind` が `agent` で `running` のうち、`started_at` がそのプロセスの `startedAt` 以降のものがあれば外す | 追える | facts は module の `$.agent.list()` と turn の event から作る |
| teammate | agent と同じ扱い (kawaz 2026-12-11、A14)。turn を実行中の teammate は facts の `subagents` に載り、動いている subagent と同じく外す。background の task として動いているものは、background の行で外す。transcript に spawn があるだけでは外さない | 追える | facts の `subagents` は turn を実行中の subagent と teammate を載せる (`SessionFactsSubagentSchema`)。fold の teammate の状態は生存を表さない (shutdown や終わりの通知を読まない。spawn した transcript 232 で、spawn した 2768 のうち 2311 が transcript の終わりで `stopped` でない) ため使わない。止まっている teammate は再起動の後に SendMessage で再開できる |
| `watch` の登録 | Status の一覧と同じ範囲 (`watchesOfSession`: そのセッションの run が実行している登録と、そのセッションの cwd の `owner: "cwd"` の登録) が空でないか、そのセッションに待機の登録がある (`parkedSessions`) なら外す | 追える | 登録簿は daemon が持つ (`watch-registry.ts`)。cwd の登録を外す理由: 再起動したセッションは、その cwd の登録の後に起動した最も新しいセッションになり、`handoff_delay` の後に登録が移ってくる ([DR-0077](./DR-0077-watch-tool.md) §8) |
| model の文脈接尾辞 | 外さない (kawaz 2026-12-11、A17)。resume の起動の入力の `model` は簡易名のみで接尾辞は落ちるが、起動の側 (利用者の起動コマンド) で `[1m]` を付ける仕組みがあり困らない | — | DR-0028 restart の Consequences |
| 別のログイン | run の `asid`、daemon 自身のログイン、現在のログインの 3 つが一致しないセッションは外す。現在のログインが「ログインなし」「不明」の時と、run の `asid` が読めない時も外す。macOS 以外 (daemon 自身のログインが無い) はこの条件で外さない。現在のログインは見回りと直前の読み直しのたびに読み直す (A24) | 追える | DR-0074 §6・§7・§9。daemon が古いログインに残っている間は、起動したセッションが古いログインに入る |
| 2 つのプロセス | 同じ sid が 2 つのプロセスで動いているセッションは外す | 追える | DR-0077 §9 |

### 10. 再起動の仕方 (A15、A16)

- DR-0028 restart の手順 (`restartSession`) を、prompt・model・effort を指定せずに使う。model と effort は今の手順どおりセッションの値を引き継ぎ、停止と起動の前の検証もそのまま通す
- `session_restart` と tool `session` の restart と同じ入口 (`startRestart`) を通し、同時の起動の数と daemon の終了の待ち合わせを共有する。起動コマンドへの依頼者 (`CCMSG_LAUNCH_REQUESTED_BY`) は `daemon` (A25)
- 停止の直前の読み直し (§6) は、restart の手順の停止の前の検証の後に呼ぶ `beforeStop` で行う。外れた時は `restart_unavailable` (`session <sid> was not stopped: <理由>`) で終わり、プロセスには触れず、自動の再起動の記録も残さない。daemon.log の `auto_restart:` の行は読み直しを通った時に出す
- 停止の前の検証で断られた再起動、起動コマンドの失敗、手順の例外は、どれも resume しなかった再起動として記録する (A23)
- 開く先は起動コマンドに委ねる。組み込みの起動コマンドは hyoui で開く (DR-0018 §3.1)。自前の起動コマンドで hyoui に載せるかは、その起動コマンドの責務とする
- hyoui に居ないセッション (run が `hyoui_session_id` を名乗っていないもの) も対象にする。その端末では claude が終了し、resume したセッションは hyoui の新しい端末に載る

### 11. 記録 (A21)

- daemon.log に、再起動ごとに 1 行 `auto_restart: session_id=<sid> reason=<module|claude|both> module=<今の版>-><入っている版> claude=<今の版>-><入っている版> idle_hours=<N>` を記録する (続いて DR-0028 の `session_restart:` の行も出る)。読めない版は `-`、`idle_hours` は時間の切り捨て。外した理由は記録しない
- daemon はセッションごとに最後の自動の再起動をメモリに持ち (最大 512 セッション、古いものから捨てる)、`session_status` の `auto_restart` (`at`・`reason`・古かった軸の `module` / `claude` の `{ from, to }`・resume しなかった時の `failure`) に載せる。記録した時に、そのセッションの Status を購読しているタブへ push する
- Web UI の Status 画面は、セッション操作の DR-0028 の再起動の結果と同じ場所に、「版が古く長く止まっていたので、自動で再起動しました」と時刻・古かった軸の版を表示する。resume しなかった時は error の色で、そう書き、`failure` を添える

## 統括の確認が要る判断

issue に無く、起草者が決めた載せ方の判断。各行の状態の列に、確定・確認待ち・裁定待ちを書く。

| # | 判断 (推し) | 根拠 | 状態 |
|---|---|---|---|
| A1 | 見回りは 60 分ごとで、初回は daemon の起動から 60 分後 (§6) | §1「1 時間に 1 回くらい」。起動の直後は facts が揃っていない | 確定 (統括 2026-12-11) |
| A2 | 1 回の見回りで再起動するのは 1 つで、止まっている時間の最も長いものから (§6)。全部を一度に再起動する案もある | 端末が一度に開くことと、起動コマンドの失敗の影響を 1 つに留める。2026-12-11 の観測では候補が約 10 あり、全部が新しい版になるまで約 10 時間かかる | 確定 (統括 2026-12-11) |
| A3 | module の「入っている最新」は、セッションの config dir の `installed_plugins.json` の user scope の版で、セッションの module の plugin 名のもの (§7、A26) | daemon 自身の版は、版の新しい client が接触した時に上がる (DR-0002 §4) ため、plugin を更新していない config dir では再起動しても版が上がらない | 確定 (統括 2026-12-11) |
| A4 | セッションの module の版は今の run の名乗りの版で、run の記録に持たせる (§7) | `SessionEntry.ccmsgVersion` は CLI の hello で上書きされ、古い module のセッションでも最新の版に見える | 確定 (統括 2026-12-11) |
| A5 | Claude Code の「入っている最新」は、見回りごとに読む daemon の PATH の `claude --version` (§7)。DR-0043 §5.3 の「最後に起動したセッションの版」を使う案もある | 起動コマンドが起こす claude に最も近い。後者はメモリの値が daemon の再起動で消え、別の claude で起動したセッションが混ざる | 確定 (統括 2026-12-11) |
| A6 | 自動の再起動の後も同じ軸で古いままのセッションは、その軸の入っている最新の版が変わるまで対象にしない。記録は daemon のメモリ (§7) | 無いと、起動コマンドが別の claude を使う場合 (cwd ごとに claude を切り替える起動コマンド等) に、6 時間ごとに再起動を繰り返す (再起動で `since` が起動の時刻になるため)。メモリなので daemon の再起動の後に 1 回余分に起きうる | 確定 (統括 2026-12-11) |
| A7 | 最後の `turn.complete` は facts の `turn` の `idle` の `since` とし、turn が 1 度も無いセッションは起動または module の読み込み直しから 6 時間で対象にする (§8) | facts は `turn.complete` と起動・読み込み直しを区別しない。区別するには module の facts を変える | 確定 (統括 2026-12-11) |
| A8 | facts の無いセッションは対象にしない (§8)。古い版の口は DR-0071 段 6 で削除済み (v0.517.0、kawaz の指示) のため、その口しか持たない古い版の module のセッションは本 DR の対象にならず、手で再起動する | `sessions/<pid>.json` の `statusUpdatedAt` を使う案もあるが、§1 の `turn.complete` と意味が違う | 確定 (統括 2026-12-11) |
| A9 | background の Bash・Monitor は、`status` が `idle`・`waiting` 以外 (`shell` を含む) か、今のプロセスで始めた fold の `running` があれば外す (§9) | fold の値を transcript 全体で使うと、前のプロセスの Monitor が残り永久に外れる (観測 8/44)。`shell` は Claude Code 自身の値 | 確定 (統括 2026-12-11) |
| A10 | §4 の「考慮しない」は、ダイアログが出ているセッションを特別に扱わないと読む。`status` の `waiting` だけでは外さない | ダイアログの多くは turn の中で出て、その間 `turn` は `responding` のため §8 で対象にならない | 確定 (統括 2026-12-11) |
| A11 | Cron は transcript から生きている予定を組み立てる (§9)。`CronCreate` を 1 度でも呼んだプロセスを外す案もある | Claude Code も resume の時に transcript から予定を復元する。保守側の案は、one-shot が発火した後も外れ続ける | 確定 (統括 2026-12-11) |
| A12 | ScheduleWakeup は判定しない (§9) | 予定は最長 3600 秒で、発火が turn を始めるため、6 時間の条件で足りる | 確定 (統括 2026-12-11) |
| A13 | 動いている subagent は facts の `subagents` と、今のプロセスで始めた fold の `agent` の `running` で外す (§9) | facts は turn を実行中のもののみ。background の agent は turn の合間を fold で補う | 確定 (統括 2026-12-11) |
| A14 | teammate は agent と同じ扱いにする。turn を実行中の teammate (facts の `subagents`) と background の task で外し、transcript の spawn だけでは外さない (§5、§9) | kawaz「今のチームメートってタダのagentと扱いは基本同じなはずなのでin-processも何もない。turn.completeとかイベントちゃんと取ってバックグラウンドとか抱えてるかをちゃんと追えてれば良い」。止まっている teammate は再起動の後に SendMessage で再開できる | 確定 (kawaz 2026-12-11) |
| A15 | 再起動は DR-0028 restart の手順を prompt・model・effort なしで使い、依頼者は daemon とする (§10) | §1「プロンプト無しの resume」。検証・停止・起動の順序を共有する | 確定 (統括 2026-12-11) |
| A16 | hyoui に居ないセッションも対象にする (§10) | §5 に外す条件が無く、§2 は開く先のみを定める。その端末のタブでは claude が終了する | 確定 (kawaz 2026-12-11「する」) |
| A17 | model の文脈接尾辞 (`[1m]` 等) を持つセッションも外さない (§9) | kawaz「今困ってないので問題ない。僕の場合はかってに `[1m]` をつける仕組みがある」 | 確定 (kawaz 2026-12-11) |
| A18 | 別のログインのセッションは外す (§9) | daemon のログインで起動し直すことになり、DR-0074 §5 が自動の再起動を避けた場面に当たる | 確定 (統括 2026-12-11) |
| A19 | 同じ sid が 2 つのプロセスで動いているセッションは外す (§9) | どちらのプロセスを止めるかを restart の手順が選ばない | 確定 (統括 2026-12-11) |
| A20 | 候補は agents の poll の行の `kind` が `interactive` のもの (§6) | `-p` で起動したセッションは ccmsg で管理しない (DR-0071 kawaz 2026-12-07) | 確定 (統括 2026-12-11) |
| A21 | 記録は daemon.log の `auto_restart:` の行と、メモリに持つ最後の自動の再起動を `session_status` に載せて Status 画面に出す (§11) | 利用者が「なぜ端末が変わったか」を後から確かめられる。`session_status` の項目は webui だけが読むため、protocol の版は動かさない (`protocol-version.ts` の規則) | 確定 (統括 2026-12-11) |
| A22 | DR-0018・DR-0028・DR-0074 §5 の「自動で再起動しない」記述に、本 DR への参照を足す | 既存の DR の記述と本 DR が食い違って読める | 確定 (統括 2026-12-11) |
| A23 | resume しなかった自動の再起動 (起動コマンドの失敗、停止の前の検証での拒否、手順の例外) も記録し、A6 の繰り返しの防止を同じに効かせる (§7)。`launch_busy` など起動を始めなかったものは記録しない | 記録しないと、止まっている時間の最も長いセッションが同じ理由で失敗し続け、見回りのたびに選ばれて他のセッションが再起動されない | 確定 (統括 2026-12-11) |
| A24 | 別のログイン (A18) は、run の `asid`・daemon 自身のログイン・現在のログインの 3 つの一致で判定し、現在のログインが分からない時と run の `asid` が読めない時も外す (§9) | daemon が古いログインに残っている間 (クライアントによる入れ替えの前、DR-0074 §10) は、起動したセッションが古いログインに入る | 確定 (統括 2026-12-11) |
| A25 | 起動コマンドへの依頼者 (`CCMSG_LAUNCH_REQUESTED_BY`) は `daemon` とする (§10) | `user` (人) とセッションの id のどちらでもない依頼者。起動コマンドが cwd の信頼判定を分けられる ([launch-command](../design/launch-command.md)) | 確定 (統括 2026-12-11) |
| A26 | module の版は、module が名乗った plugin 名のインストール記録と比べる。受け付ける名前は `CCMSG_PLUGIN_NAMES` に限り、名前の無い名乗りは `ccmsg-v1` とする (§7) | 2 つの plugin 名のセッションが 1 つの daemon を共有する。daemon 自身の plugin 名の記録と比べると、もう一方の plugin のセッションを、再起動しても上がらない版に向けて再起動する | 確定 (統括 2026-12-24) |
| A27 | 面で有効な plugin を切り替えた後、切り替え前の plugin のセッションを plugin 名の違いだけでは対象にしない (§7)。`claude plugin list --json` をセッションの cwd と config dir で実行し、有効な plugin と違うセッションを対象にする案もある | Claude Code の版の軸で、次の版が入った後の見回りから順に再起動され、有効な plugin に移る。`claude plugin list` は user・project・local の設定を反映するが、起動コマンドが `--settings` で渡す `enabledPlugins` は daemon からは分からず ([findings](../findings/2026-12-24-rename-to-ccmsg-coexistence-facts.md) §9)、読み違えると同じ plugin で戻るセッションを再起動する。切り替えをすぐ反映したいセッションは手で再起動する | 確定 (統括 2026-12-24) |

## 実装の段階

3 段とも実装済み (2026-12-11)。実機の確認は未実施 (「実機の確認の手順」)。

| 段 | 内容 | 実装 |
|---|---|---|
| 1 | 判定の材料: run の記録に名乗りの版を持たせる。`installed_plugins.json` と `claude --version` の読み取り。§7〜§9 の判定を純粋な関数にする | `packages/daemon/src/sidecar-runs.ts` の `ccmsgVersion`・`ccmsgPlugin`、`packages/daemon/src/auto-restart.ts` の `readInstalledModuleVersion`・`claudeVersionOfOutput`・`judgeSession`・`foldHoldsWork`・`CronSchedules`・`transcriptHoldsWork` |
| 2 | 見回りと再起動: 60 分の見回り、候補の選択と直前の読み直し、`startRestart` の呼び出し、daemon.log の行 | `auto-restart.ts` の `AutoRestartPatrol`、`packages/daemon/src/server.ts` の `createAutoRestartPatrol` (daemon の状態からの組み立て)。見回りは agents の poll と同じく `startDaemon` で始め、shutdown で止める |
| 3 | Web UI: `session_status` の最後の自動の再起動と、Status 画面の表示 | `packages/protocol/src/session-status.ts` の `SessionAutoRestartSchema` (`auto_restart`)、`packages/webui/src/client/components/StatusSessionForms.tsx` の `AutoRestartCard`、`packages/webui/src/client/session-status-view.ts` の `autoRestartText` |

### 段 1: 判定の材料

- **完了条件**:
  - run の記録が名乗りの版を持ち、同じ sid の CLI の hello で変わらない
  - 版の比較が、片方の軸が読めない時に「古い」としない
  - §9 の各条件が、プロセスの `startedAt` より前に始めた task を数えない
  - Cron の組み立てが、one-shot の発火、`CronDelete`、recurring の期限 (3 日と 7 日の文) で予定を消す

### 段 2: 見回りと再起動

- **完了条件**:
  - 1 回の見回りで再起動するのは 1 つで、直前の読み直しで外れたものを再起動しない
  - A6 の繰り返しの防止が効く (再起動の後も古いセッションを、入っている版が変わるまで選ばない)
  - daemon の終了中・起動コマンドの設定の無い時・同時の起動の上限で見送る

### 段 3: Web UI

- **完了条件**: 自動で再起動したセッションの Status 画面に、時刻と理由が出る

### テスト

- `packages/daemon/test/auto-restart.test.ts`: 版の読み取りと比較、plugin 名ごとのインストール記録での判定 (2 つの名前の両方の向き、記録の無い plugin、別の plugin で戻った時の A6)、6 時間の判定、facts の `since` とプロセスの `startedAt`、記録の `status` (`idle`・`waiting` だけを通す)、除外の条件ごと、transcript の background の task と Cron の組み立て (結果が文だけの形、id の読めない成功)、見回りの間隔 (時計は差し替え)、1 回に 1 つ・止まっている時間の長い順、停止の直前の読み直し (transcript・記録の `status`・プロセスの数と pid・facts)、記録と daemon.log の行、A6、A23 (例外の経路を含む)
- `packages/daemon/test/auto-restart-op.test.ts`: daemon の中で 1 回の見回りを回し、fakeClaude のプロセスを止めて prompt なしで resume を依頼する (依頼者 `daemon`)。daemon.log の行の順と `session_status` の `auto_restart`。起動コマンドの設定が無ければ見送る。2 つの plugin 名が入っている面で、run が名乗った plugin の記録で判定する。停止の直前に記録を読み直し、同じ sid の 2 つ目のプロセスか `busy` があれば止めない
- `packages/daemon/test/session-dump.test.ts`: 予定の id を結果の 2 つの形から読み、発火した one-shot を残さない (`cron-schedules.ts` を共有)
- `packages/daemon/test/module-hello.test.ts`: run の記録の版が CLI の hello で変わらない。run の記録の plugin 名 (名乗った名前、名前の無い名乗り、受け付けない名前)
- `packages/webui/test/status-restart.dom.test.ts`: Status 画面の表示 (resume した時、しなかった時)

### 実機の確認の手順

いずれも未実施。実物の daemon とセッションで行う。

1. **prompt なしの resume が request を送らないこと** (issue の前提): 試験用の config dir でセッションを 1 つ起動して 1 turn 応答させ、止めてから `claude --resume <sid>` を prompt なしで起動する。LLM gateway のリクエストのダンプ (または `~/.claude*/projects/.../<sid>.jsonl` の assistant の行) で、resume から入力までに request が 1 つも無いことを確かめる。hooks module の `session.start` と他の plugin の `SessionStart` が会話に文を足す場合も同じに確かめる
2. **待機中の main で background の subagent が動いている時の `sessions/<pid>.json` の `status`**: `run_in_background` の Agent を起動して main の turn を終えた状態で、`status` が `idle` か別の値かを読む (`idle` なら §9 の fold の `agent` の `running` で外れることを、Status 画面の background の一覧と合わせて確かめる)
3. **見回りの一巡**: 6 時間の待ちと 60 分の見回りを実機で待つのは重いため、捨てる workspace で `AUTO_RESTART_IDLE_MS`・`AUTO_RESTART_PATROL_MS` (`packages/daemon/src/auto-restart.ts`) を数分に縮めた build の隔離 daemon (`/verify` の手順) を使う。Claude Code を 1 つ前の版で起動した試験用セッションを止めておき、1 回の見回りで 1 つだけ再起動され、hyoui の新しい端末に resume したセッションが載り、daemon.log に `auto_restart:` と `session_restart:` の行が順に出て、Status 画面に「自動で再起動しました」が出ることを確かめる
4. **除外の確認**: 同じ隔離 daemon で、Monitor を動かしているセッション、`CronCreate` の予定を持つセッション、`watch` の登録を持つセッションが再起動されないことを確かめる
5. **A6**: 起動コマンドが別の版の claude を起こす設定で、再起動の後のセッションが次の見回りで選ばれないことを確かめる

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| 外したいセッションを指定する手段を設ける | resume はコンテキストに影響しない (kawaz 2026-12-11) |
| module の版を daemon 自身の版と比べる | plugin を更新していない config dir のセッションは、再起動しても版が上がらず、繰り返し再起動される |
| module の版に `SessionEntry.ccmsgVersion` を使う | セッションの Bash から実行した CLI の hello で、その config dir の最新の版に上書きされる |
| fold の background・teammate の値を transcript 全体のまま除外に使う | 前のプロセスの Monitor と、終わった teammate が残り、そのセッションが永久に外れる |
| Cron を `Stop` hook の入力の `session_crons` で知る | module は `classic.*` を使わない (DR-0039 §1)。組織管理下の環境では user tier の `classic.*` が読まれない |
| 1 回の見回りで対象を全部再起動する | 端末が一度に開き、起動コマンドの失敗が一度に広がる (A2) |

## Consequences

- 自動で再起動したセッションの端末は閉じ、resume したセッションは起動コマンドが開く新しい端末 (組み込みでは hyoui) に載る。hyoui に居なかったセッションでは、その端末のタブで claude が終了する (A16)
- 起動時の引数のうち起動の入力に無いもの (`--settings`、`--plugin-dir`、permission mode 等) は起動コマンドの既定になる (DR-0028 restart の Consequences と同じ)
- 古い版のセッションは、版が古くなってから最大で「最後の turn から 6 時間」と「見回りの順番待ち」の後に新しい版になる。1 回に 1 つのため、候補が多いと全部が終わるまでその数の時間かかる (A2)
- fold が終わりを読めない background の task ([DR-0020](./DR-0020-session-status-tab.md) Addendum 2026-12-11 の既知の限界) を持つセッションは、今のプロセスの間は外れ続ける。次に手で再起動すると外れなくなる
- 止まっている teammate を持つセッションも再起動する。teammate は再起動の後に SendMessage で再開できる (A14)
- facts を送れないセッション (module が無い、古い版の口しか持たない古い版の module) は自動で再起動されない。古い版の module のセッションは手で再起動する (A8)
- 起動コマンドが別の claude を使うセッションと、plugin を更新していない config dir のセッションは、1 度再起動された後、入っている版が変わるまで再起動されない (A6)
- 再起動の間 (停止から resume の名乗りまで) は、そのセッションの登録が外れ、Status 画面が一度消える (DR-0028 restart と同じ)
- 起動コマンドは依頼者 `daemon` の起動を受ける。cwd の信頼判定を依頼者で分ける起動コマンドは、`daemon` の扱いを決める (A25)
- 停止の直前の読み直しで外れたセッションは、その回は再起動されず、次の見回りで改めて選ばれうる。停止の後と、停止の前の検証で断られた後は、失敗も含めて入っている版が変わるまで繰り返さない。判定から SIGTERM までの窓 (§6) で Claude Code の中で始まった turn は、再起動で中断されうる
- 失敗した自動の再起動は、入っている版が変わるまで繰り返さない。失敗は Status 画面と daemon.log の `session_restart:` の行に残る (A23)
- 最後の自動の再起動の記録は daemon のメモリにあり、daemon の再起動で消える。そのため A6 の繰り返しの防止も、daemon の再起動の後に 1 回余分に再起動しうる

## 関連

- [issue 2026-12-11-auto-restart-stale-idle-sessions](../issue/archive/2026-12-11-auto-restart-stale-idle-sessions.md): 本 DR の決定の元
- [DR-0028](./DR-0028-session-kill.md): restart の手順と結果の表示
- [DR-0018](./DR-0018-session-launcher.md): 起動コマンドと組み込みの起動コマンド (hyoui)
- [DR-0043](./DR-0043-sidebar-folds-and-globals.md) §5.3・§6: Claude Code の版と `claude_update`
- [DR-0071](./DR-0071-module-pipe-connection.md): module の名乗りと古い版の口 (段 6)
- [DR-0074](./DR-0074-macos-login-identity.md): ログインと「各セッションは自動で再起動しない」
- [DR-0077](./DR-0077-watch-tool.md): `watch` の登録簿と `owner: "cwd"` の移動
- [findings 2026-10-25-cron-schedule-persistence](../findings/2026-10-25-cron-schedule-persistence.md): Cron / ScheduleWakeup の予定と resume
- [DR-0020](./DR-0020-session-status-tab.md) Addendum 2026-12-11: fold が background の task の終了を読む行
