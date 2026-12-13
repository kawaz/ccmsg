# DR-0081: Timeline の dump は「チャットを dump」のダイアログで行い、調整プロンプトがあればモデルで書き直す

- Status: Accepted (2026-12-13、kawaz 指示) — ✅ 実装済み (protocol: `request-sessions.ts` の `SessionDumpAdjustRequestSchema`、`response-sessions.ts` の `SessionDumpAdjustResponseSchema`、`DumpAdjustModelSchema`、`ErrorCode.dump_adjust_failed` / `dump_adjust_timeout` / `agy_not_found`。daemon: `session-dump-adjust.ts`、`server.ts` の `session_dump_adjust` と `Daemon.dumpAdjustDeps`、`claude-update.ts` の `runCommandUntil`。webui: `timeline/actions.tsx` の `DumpDialog`、`timeline/bubbles.tsx` の `BubbleActionsMenu`、`session-dump-action.ts`、`ModalDialog.tsx` の閉じる transition の待ち、app.css の `.dump-dialog*`)
- Date: 2026-12-13

## Context

kawaz の指示 (2026-12-13):

> ここでごちゃごちゃやるのではなく「チャットをdump」のようなメニューのみにしてください。
> そしたらdumpダイアログが出て、
>
> - 除外: [ ]X [ ]Y
> - 範囲: すべて/ここまで/ここから
> - 調整プロンプト:  [textarea]
> [実行]
>
> プロンプトの入力がある場合 {sonnet/hydro}/low モデルを-pを実行
> ```
> input: /path/to/dump
> output: /path/to/dump
> inputを次のプロンプトに従ってoutputに書き出してください。
> --- プロンプト ---
> {調整プロンプト}
> ```
>
> でdumpと、調整後のパスを両表示してコピーできるようにする。

ダイアログの形 (kawaz):

> 「調整プロンプト」で1行使うのが邪魔。borderの上におけばいいだろ。何つったけよくあるパターン。
> textarea の下に (sonnet|hydrogen) の分割セレクトボタンを置く。
> textarea が空の場合はそれはdisabledで

除外は既定で両方入れる (kawaz)。

dump の本体 (transcript と agent の transcript から、todos / agents と会話をテキストにする) は `ccmsg dump` と同じ `dumpSession` で、op `session_dump_file` が daemon の `dumps/` に書き出す。

## 目的

Timeline を見ている人が、セッションの会話を、範囲と除外を選んでファイルに書き出し、そのパスを別のセッションに渡せるようにする。渡す前に、書き出した内容を指示どおりに書き直したファイルも作れるようにする。

増やしたくないもの:

- ☰ のメニューに並ぶ操作の部品 (メニューは操作の入口だけにする)
- daemon が読み書きする場所 (daemon の `dumps/` だけ。クライアントはパスを渡さない)
- 書き直しのモデルの実行が、セッションの環境を引き継ぐこと

## Decision

### 1. メニュー

- assistant の吹き出しの ☰ のメニューには「チャットを dump」の 1 項目だけを置く。押すとメニューを閉じて dump のダイアログを開く
- ☰ を開く操作は、その項目を Timeline の選択位置にする (選択していない項目の ☰ を開くと選択する)。エージェントの TL には ☰ を出さない ([DR-0073](./DR-0073-agent-timeline-links-and-scroll.md) §8)

### 2. ダイアログ

ダイアログは `ModalDialog` (`<dialog>` の `showModal()`) で開く。題は「チャットを dump」。

| 欄 | 中身 | 既定 |
|---|---|---|
| 除外 | チェック 2 つ: `thinking` (assistant の thinking を除く、`no_thinking`)、`agent 機構` (in-process の agent の仕組みを除く、`no_agent`) | どちらも入れる (両方を除く) |
| 範囲 | ラジオ 3 つ: すべて / ここまで (選択中の項目まで、その項目を含む、`until`) / ここから (選択中の項目から、その項目を含む、`since`) | すべて |
| 調整プロンプト | textarea。見出し「調整プロンプト」は枠線の上に重ねて置き (`fieldset` と `legend`、枠線が見出しの所で切れる)、見出しに 1 行を取らせない | 空 |
| 調整のモデル | textarea の下の分割ボタン (`joined-buttons`): `sonnet` / `hydrogen`。調整プロンプトが空白だけの間は押せない。選んだモデルはダイアログを開いている間だけ持ち、保存しない | `sonnet` |

- 選択中の項目が無い時は「すべて」だけを選べ、「ここまで」「ここから」は選べない
- 実行を押すと、まず `session_dump_file` で dump を書き出す。調整プロンプトが空白だけなら、ここで終わり dump のパスを出す
- 調整プロンプトがあれば、dump を書き出した後に、選んだモデルで `session_dump_adjust` (§3) を送り、終わったら dump のパスと調整後のパスの両方を出す。調整プロンプトは書いたとおりに送る (空かどうかだけを空白を除いて判定する)
- パスはそれぞれ「コピー」のボタンでクリップボードに写せる。パスは折り返して全体を出す
- 実行中はボタンを「dump 出力中…」「調整中…」にし、欄と実行のボタンを触れなくする。実行中はダイアログを閉じられない
- dump に失敗したら理由を出す。調整に失敗したら、dump のパスを出したまま理由を出す
- 出現と消滅は 150ms のフェードと小さな縦の移動。`prefers-reduced-motion: reduce` では動かさない。閉じる時 (Escape・×・戻る) は `ModalDialog` が `close()` してから、その要素の閉じる transition の終わりを待って外す。transition の無いダイアログはすぐ外す

### 3. 書き直し (`session_dump_adjust`)

- user role だけの op。`file` は `dumps/` の中の dump のファイル名 (`session_dump_file` が答えたパスの最後の部分)、`prompt` は調整プロンプト、`model` は `sonnet` か `hydrogen` (`DumpAdjustModelSchema`)。`file` がディレクトリを含む・`.` で始まる時は `bad_request`、`dumps/` に無い時は `not_found`、`prompt` が空白だけなら `bad_request`
- 出力先は同じ `dumps/` の `<dump の名前>-adjusted-<YYYYMMDD-HHmmss>.<拡張子>` (時刻は書き直しを始めた時のローカル時刻)
- daemon は `model` で決まる命令を daemon の PATH から探し、`dumps/` を cwd にして 1 回実行する。命令は `session-dump-adjust.ts` の `dumpAdjustArgv` の 1 か所で決める

  | `model` | 探す命令 (無い時) | 実行する命令 |
  |---|---|---|
  | `sonnet` | `claude` (`claude_not_found`) | `claude -p <文面> --model sonnet --effort low --permission-mode acceptEdits` |
  | `hydrogen` | `agy` (`agy_not_found`) | `agy -p <文面> --model gemini-4-hydrogen-low --mode accept-edits` |

- `agy` は普通の 1 回の `-p` 実行で、daemon の agy の常駐経路 ([DR-0066](./DR-0066-agy-conversation-tool.md)) の会話の記録や追跡には載せない。agy は effort をモデル名の強さで受ける

- 文面は次のとおり。input と output は絶対パス

  ```text
  input: <dump の絶対パス>
  output: <出力先の絶対パス>
  inputを次のプロンプトに従ってoutputに書き出してください。
  --- プロンプト ---
  <調整プロンプト>
  ```

- 環境は起動コマンドと同じく、session_launcher の `clean_env` / `keep_env` (無ければ既定) で、セッションの変数を除き config dir だけを残す ([DR-0063](./DR-0063-project-auto-mode.md) §7 の `claude auto-mode defaults` と同じ)。stdin は閉じ、自分のプロセスグループで動かす
- どちらも普通の `-p` として実行する。編集のモード (claude の `acceptEdits`、agy の `accept-edits`) と cwd の `dumps/` で、出力先への書き込みを確認なしで通す
- 終了コード 0 で出力先のファイルがあれば、そのパスを答える。終了コードが 0 でない時と、0 でも出力先が無い時は `dump_adjust_failed` (命令の名前、終了コード、出力の末尾を msg に載せる)。`DUMP_ADJUST_TIMEOUT_MS` (15 分) を過ぎたらプロセスグループごと止めて `dump_adjust_timeout`
- 遅い op だが、他の op と同じく 1 つの相関応答で返す ([DR-0029](./DR-0029-async-io-principle.md))

## Alternatives Considered

| 案 | 採らない理由 |
|---|---|
| `session_dump_file` に調整プロンプトを足し、1 つの op で dump と書き直しを済ませる | 書き直しが終わるまで dump のパスを出せず、書き直しに失敗した時に dump のパスを出す形が応答の形に混ざる |
| クライアントが dump の絶対パスを `session_dump_adjust` に渡す | daemon が読み書きする場所をクライアントが名指せる形になる。名前だけを受け、`dumps/` の中に限る |
| daemon が dump を読んで本文を `claude -p` の stdin に流し、stdout を出力先に書く | kawaz の指示の文面 (input と output のパスを渡して書き出させる) と違う |

## Consequences

- 書き直しの実行は普通の `claude -p` / `agy -p` で、人の設定 (claude の plugins・hooks・CLAUDE.md、agy の設定) がそのまま効く
- 書き直しの実行中 (数分かかりうる) はダイアログを閉じられない
- `dumps/` に書き直したファイルが増える。daemon は消さない
- dump の範囲の基準は、☰ を開いた項目 (選択位置) に限られる。選択位置の無い入口から開くと「すべて」だけになる

## 関連

- [DR-0073](./DR-0073-agent-timeline-links-and-scroll.md) §8 — エージェントの TL に dump のメニューを出さない
- [DR-0063](./DR-0063-project-auto-mode.md) §7 — daemon が `claude` を起動する時の環境
- [DR-0029](./DR-0029-async-io-principle.md) — 遅い op も 1 つの相関応答
- [DR-0066](./DR-0066-agy-conversation-tool.md) — daemon の agy の常駐経路 (書き直しの `agy -p` は載せない)
- [DR-0002](./DR-0002-daemon-supervision.md) — `dumps/` の置き場
