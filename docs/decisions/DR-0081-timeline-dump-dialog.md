# DR-0081: Timeline の dump は「チャットを dump」のダイアログで行い、調整プロンプトがあればモデルで書き直す

- Status: Accepted (2026-12-13、kawaz 指示) — ✅ 実装済み (protocol: `request-sessions.ts` の `SessionDumpAdjustRequestSchema`、`response-sessions.ts` の `SessionDumpAdjustResponseSchema`、`DumpAdjustModelSchema`、`SessionDumpFileResponseSchema`、`ErrorCode.dump_adjust_failed` / `dump_adjust_timeout` / `agy_not_found`。daemon: `session-dump-adjust.ts` (`dumpDirOf`・`runDumpAdjust`)、`server.ts` の `session_dump_file` / `session_dump_adjust` と `Daemon.dumpAdjustDeps` / `Daemon.sessionTmpdir` / `Daemon.writtenDumps`、`session-status.ts` の `grantWrittenFile` と `SessionStatusStore.writtenFiles`、`session-env.ts` の `sessionEnv`、`user-temp-dir.ts`、`claude-update.ts` の `runCommandUntil`。webui: `timeline/actions.tsx` の `DumpDialog`、`CopyButton.tsx` の `CopyButton`、`timeline/bubbles.tsx` の `BubbleActionsMenu`、`session-dump-action.ts`、`ModalDialog.tsx` の閉じる transition の待ち、app.css の `.dump-dialog*`)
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

置き場と結果の出し方 (kawaz):

> セッションプロセスの TMPDIR 内のほうがアクセス楽なんだが。無ければ適当な一時ディレクトリでもいいけどさ。
>
> あとは Files でそのまま開くリンクになってて確認できて、横(前)にはパスのコピーボタンを置いときゃ良いだろが
>
> あと件数とか意味わからんゴミ情報いらねーよ。(略) 単に bytes 表示するだけでよいだろ。

dump の本体 (transcript と agent の transcript から、todos / agents と会話をテキストにする) は `ccmsg dump` と同じ `dumpSession` で、op `session_dump_file` がファイルに書き出す。

## 目的

Timeline を見ている人が、セッションの会話を、範囲と除外を選んでファイルに書き出し、そのパスを別のセッションに渡せるようにする。渡す前に、書き出した内容を指示どおりに書き直したファイルも作れるようにする。

増やしたくないもの:

- ☰ のメニューに並ぶ操作の部品 (メニューは操作の入口だけにする)
- daemon が読み書きする場所 (書き出し先は daemon が決め、クライアントは名指さない。書き直しの入力は daemon が書いた dump だけ)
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
- 実行を押すと、まず `session_dump_file` (§3) で dump を書き出す。調整プロンプトが空白だけなら、ここで終わり dump を出す
- 調整プロンプトがあれば、dump を書き出した後に、選んだモデルで `session_dump_adjust` (§4) を送り、終わったら dump と調整後の両方を出す。調整プロンプトは書いたとおりに送る (空かどうかだけを空白を除いて判定する)
- 実行中もダイアログを塞がない。欄・モデルのボタン・実行のボタンは触れたままで、実行中でも Escape・×・戻るで閉じられる。欄を変えてもう一度「実行」を押すと、先の実行を待たずに次の実行を始める (モデルを変えての再実行)
- 実行のたびに dump を書き直す。セッションは開いている間も進むので、同じ除外・範囲でも先の dump が今の会話と同じとは限らない
- 結果は実行ごとに 1 つの箱で、新しい実行を上に並べる。後の実行は先の実行の箱を消さず、各実行の答えは自分の箱だけを変える
  - dump の出力中は「dump 出力中…」
  - 調整中は「<モデル> で調整中…」と dump の行
  - 終わったら dump の行と、調整した時は「調整後 (<モデル>)」の行
  - dump に失敗したら理由を出す。調整に失敗したら、dump の行を出したまま「<モデル> での調整に失敗しました」と理由を出す
- モデルは実行を押した時の値で箱に固定し、後で欄を変えても書き換えない
- ダイアログを閉じた後に終わった実行の答えは捨てる (閉じても daemon 側の実行は止めない)
- 書き出したファイル (dump と調整後) は 1 つ 1 行で、見出し、パスのコピーのボタン、パスの字の Files タブでそのファイルを開くリンク (`fileHref(sid, <絶対パス>)`)、大きさ (`bytes` を `formatBytes` で) をこの順に並べる。パスは折り返して全体を出す。件数は出さない
- コピーのボタンは他のコピーのボタンと同じ部品 (`CopyButton`): 小さな四角のアイコンで、押して書けた時だけアイコンの上に ✓ を短く重ね、ボタンの幅も字も変えない。クリップボードへ書くのはこのボタンを押した時だけ
- リンクを押すと Files タブへ移り、ダイアログを閉じる。dump の行は調整中もリンクにする。セッションの root の外に書いた dump と調整後のファイルも、daemon がその sid の外部ファイルの読み取りを許可するので開ける ([DR-0024](./DR-0024-out-of-project-files.md) §4.3)
- 出現と消滅は 150ms のフェードと小さな縦の移動。`prefers-reduced-motion: reduce` では動かさない。閉じる時 (Escape・×・戻る) は `ModalDialog` が `close()` してから、その要素の閉じる transition の終わりを待って外す。transition の無いダイアログはすぐ外す

### 3. 書き出し (`session_dump_file`)

- user role だけの op。書き出し先のディレクトリは、そのセッションのプロセスの環境の `TMPDIR` (絶対パスの時)。daemon は `session_env` と同じ読み方 (`sessionEnv`: 生きているセッションのプロセスを確かめ、macOS では `ps eww`、Linux では `/proc/<pid>/environ` で環境を読む) でその `TMPDIR` を読む。プロセスが無い・`TMPDIR` が無い・読めない時は、ユーザーの一時ディレクトリ (macOS の `DARWIN_USER_TEMP_DIR`、無ければ OS の一時ディレクトリ) に書く
- ファイル名は `<sid>-<YYYYMMDD-HHmmss>.txt`。答えは `path` (絶対パス) と `bytes` (ファイルの大きさ)
- daemon は書いた dump のパスを、dump した sid と組で覚える (`Daemon.writtenDumps`、daemon のプロセスの間だけ)。これが §4 の入力として受ける唯一のもの
- 書いた dump は、その sid の外部ファイルの読み取りの許可に加える ([DR-0024](./DR-0024-out-of-project-files.md) §4.3)

### 4. 書き直し (`session_dump_adjust`)

- user role だけの op。`path` は `session_dump_file` が答えたパス、`prompt` は調整プロンプト、`model` は `sonnet` か `hydrogen` (`DumpAdjustModelSchema`)。`prompt` が空白だけなら `bad_request`、`path` が daemon の書いた dump でない時と、その dump がもう無い時は `not_found`
- 出力先は dump と同じディレクトリの `<dump の名前>-adjusted-<YYYYMMDD-HHmmss>.<拡張子>` (時刻は書き直しを始めた時のローカル時刻)
- daemon は `model` で決まる命令を daemon の PATH から探し、dump のディレクトリを cwd にして 1 回実行する。命令と文面の渡し方は `session-dump-adjust.ts` の `dumpAdjustInvocation` の 1 か所で決める

  | `model` | 探す命令 (無い時) | 実行する命令 | 文面 |
  |---|---|---|---|
  | `sonnet` | `claude` (`claude_not_found`) | `claude -p --model sonnet --effort low --permission-mode acceptEdits --no-session-persistence` | stdin に書いて閉じる |
  | `hydrogen` | `agy` (`agy_not_found`) | `agy -p <文面> --model gemini-4-hydrogen-low --mode accept-edits` | `-p` の引数 (stdin は閉じる) |

- 文面は stdin で渡し、プロセスの一覧に載せない。agy の `-p` は文面を引数でしか受けない (`-p` を空にして stdin に書くと空のプロンプトとして断る) ので、agy だけ引数で渡す

- `agy` は普通の 1 回の `-p` 実行で、daemon の agy の常駐経路 ([DR-0066](./DR-0066-agy-conversation-tool.md)) の会話の記録や追跡には載せない。agy は effort をモデル名の強さで受ける

- 文面は次のとおり。input と output は絶対パス

  ```text
  input: <dump の絶対パス>
  output: <出力先の絶対パス>
  inputを次のプロンプトに従ってoutputに書き出してください。
  --- プロンプト ---
  <調整プロンプト>
  ```

- 環境は起動コマンドと同じく、session_launcher の `clean_env` / `keep_env` (無ければ既定) で、セッションの変数を除き config dir だけを残す ([DR-0063](./DR-0063-project-auto-mode.md) §7 の `claude auto-mode defaults` と同じ)。自分のプロセスグループで動かす
- どちらも普通の `-p` として実行する。編集のモード (claude の `acceptEdits`、agy の `accept-edits`) と cwd の dump のディレクトリで、出力先への書き込みを確認なしで通す
- 終了コード 0 で出力先のファイルがあれば、そのパスと大きさ (`bytes`) を答え、出力先を dump の sid の外部ファイルの読み取りの許可に加える ([DR-0024](./DR-0024-out-of-project-files.md) §4.3)。終了コードが 0 でない時と、0 でも出力先が無い時は `dump_adjust_failed` (命令の名前、終了コード、出力の末尾を msg に載せる)。`DUMP_ADJUST_TIMEOUT_MS` (15 分) を過ぎたらプロセスグループごと止めて `dump_adjust_timeout`
- 遅い op だが、他の op と同じく 1 つの相関応答で返す ([DR-0029](./DR-0029-async-io-principle.md))

## Alternatives Considered

| 案 | 採らない理由 |
|---|---|
| `session_dump_file` に調整プロンプトを足し、1 つの op で dump と書き直しを済ませる | 書き直しが終わるまで dump のパスを出せず、書き直しに失敗した時に dump のパスを出す形が応答の形に混ざる |
| `session_dump_adjust` がクライアントの渡すパスを、ディレクトリやファイル名の形だけで受ける | セッションの `TMPDIR` にはセッション自身が書いたファイルもあり、形では daemon の書いた dump と区別できない。daemon が書いたパスを覚え、それだけを受ける |
| daemon の data dir の `dumps/` に書く | 渡す相手のセッションから遠く、Files タブで開けない。セッションの `TMPDIR` に書く |
| 同じ除外・範囲なら、先に書いた dump を次の実行の調整の入力に使い回す | セッションは開いている間も進むので、同じ除外・範囲でも先の dump が今の会話と同じとは限らない。使い回すかの判定と、そのための状態がダイアログに増える |
| 実行中は欄と実行のボタンを触れなくし、ダイアログを閉じられなくする | 調整は数分かかり、その間モデルを変えての再実行も、閉じることもできない |
| daemon が dump を読んで本文を `claude -p` の stdin に流し、stdout を出力先に書く | kawaz の指示の文面 (input と output のパスを渡して書き出させる) と違う |

## Consequences

- 書き直しの実行は普通の `claude -p` / `agy -p` で、人の設定 (claude の plugins・hooks・CLAUDE.md、agy の設定) がそのまま効く
- 書き直しの実行 (数分かかりうる) の間もダイアログを閉じられ、閉じると結果は見えなくなる (daemon 側の実行は終わるまで続き、ファイルは書かれる)
- セッションの `TMPDIR` (またはユーザーの一時ディレクトリ) に dump と書き直したファイルが増える。daemon は消さない
- daemon を再起動すると、それまでに書いた dump は書き直しの入力に使えない (dump からやり直す)
- daemon が書いた dump と調整後のファイルは、root の外 (一時ディレクトリへ書いた時など) でも Files タブのリンクで開ける。許可は daemon のプロセスの間だけで、daemon を再起動すると root の外のものは開けなくなる
- dump の範囲の基準は、☰ を開いた項目 (選択位置) に限られる。選択位置の無い入口から開くと「すべて」だけになる

## 関連

- [DR-0073](./DR-0073-agent-timeline-links-and-scroll.md) §8 — エージェントの TL に dump のメニューを出さない
- [DR-0024](./DR-0024-out-of-project-files.md) §4.3 — daemon が書いたファイルを外部ファイルの読み取りの許可に加える
- [DR-0063](./DR-0063-project-auto-mode.md) §7 — daemon が `claude` を起動する時の環境
- [DR-0029](./DR-0029-async-io-principle.md) — 遅い op も 1 つの相関応答
- [DR-0066](./DR-0066-agy-conversation-tool.md) — daemon の agy の常駐経路 (書き直しの `agy -p` は載せない)
- [DR-0002](./DR-0002-daemon-supervision.md) — `dumps/` の置き場
