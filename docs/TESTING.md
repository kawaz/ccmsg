# テスト規約

このリポジトリでテストを書く・修正する・レビューする際の規約。一般的な規約（テスト改変で green を作らない、網羅観点、テストを仕様書として書く）は kawaz の共通規約を正本とし、本書にはこのリポジトリ固有のルールのみを記す。

- [test-integrity](https://github.com/kawaz/claude-rules-personal/blob/main/for-all/rules/test-integrity.md) — テストを緩めて green にしない
- [test-coverage-checklist](https://github.com/kawaz/claude-rules-personal/blob/main/reference/testing/test-coverage-checklist.md) — RED / GREEN / REFACTOR と網羅観点
- [test-as-spec-comments](https://github.com/kawaz/claude-rules-personal/blob/main/reference/testing/test-as-spec-comments.md) — 意図コメントの書き方
- [flaky-accountability](https://github.com/kawaz/claude-rules-personal/blob/main/reference/testing/flaky-accountability.md) — 失敗テストへの対処順と flaky 認定の説明責任

## 原則

- バグ修正は、まずそのバグで失敗するテストを書き、失敗することを確認してから修正する。再現できる基盤が無い層では、基盤の追加までが fix に含まれる。
- テストが失敗した際に入力・assert・timeout を緩めて green に戻さない（test-integrity）。仕様が変更された場合のみ、意図と assert を新仕様に合わせて書き換える。
- テストは仕様（外部から観測できる振る舞い）を固定し、実装の手順（呼び出し順、内部の中間状態、件数や index）を固定しない。

## テスト層の使い分け

| 層 | 使う場面 | 共通ヘルパー |
| --- | --- | --- |
| 単一 op の応答検証 | `handleRequest` を直接叩くテスト（本番と同じ `createDaemon` を使用） | `packages/daemon/test/drive-request.ts` の `stubDaemon` |
| wire / 接続状態が絡む op | `hello` 済み接続の状態が必要なテスト（同一プロセス内 daemon へ UDS 接続、本番と同じ `createDaemon` を使用） | `packages/daemon/test/helpers.ts` の `startInProcessDaemon` |
| プロセス境界の検証 | 環境変数切替、lock / pid / 再起動、HTTP、agents poll など | `packages/daemon/test/helpers.ts` の `startTestDaemon` |
| webui DOM / hook 配線 | コンポーネントや custom hook のマウント・effect・store 反映 | `withDom()`、`renderHook`、`timeline-harness.ts` |
| 実ブラウザ固有の挙動 | 入力イベント順、ブラウザ既定動作、CSS の実効結果（`just e2e`） | `packages/webui/e2e/harness.ts` |

## 構造

- daemon との通信は `packages/daemon/test/helpers.ts` の `TestClient` を使用する。daemon が書き込んだ行は wire スキーマで読み取り（`readStreamItem`）、スキーマ外のフィールドは失敗とする。
- `hello` 済み接続は同 `helpers.ts` の `sessionConn` / `userConn` で作成する。テストごとに connect と `hello` を書き直さない。fixture ディレクトリは `fixtureDir`、CLI の実行は `packages/cli/test/run-cli.ts` の `runCli` を使用する。
- JSON を文字列のまま assert しない。行はスキーマまたは `jsonObjectOf` で読み取ってから比較する。
- transcript の行は `packages/protocol/test/transcript-rows.ts` のビルダーで生成する。テストごとに行の構造を手書きしない。
- 送信フレームは `op` で引く。何番目か・何件目かで固定しない。
- daemon の子プロセス起動（`startTestDaemon`）は、プロセスとして検証するテストにのみ使用する（環境変数で切り替わる振る舞い、lock / pid / 再起動、HTTP、agents poll）。wire 越しに検証する op（`hello` 済み接続の状態が必要なもの）は、同一プロセス内に起動した daemon（`startInProcessDaemon`）へ UDS で接続する。単一 op の応答のみを確認するテストは `packages/daemon/test/drive-request.ts` の `stubDaemon` で `handleRequest` を直接呼び出す。いずれも本番と同じ `createDaemon` で daemon を組み立てる。

## 決定性

- 「起きないこと」は sleep で待機して主張しない。marker の round-trip（`readEventUntil` 等）で順序づけた後に、溜まったイベントやファイルを読み取って主張する。
- 時間に依存するコードは clock を注入する（`hooks/engine.ts` の `Engine.clock` と同型）。テストは実時間を待機しない。実時間の待機は外部プロセスの観測のみに使用し、deadline 付きの retry とする。
- ポートは `0` で取得する。固定ポートを書かない。
- timeout は preload（`packages/testkit/src/test-env.ts`）の `setDefaultTimeout` による全テスト共通の 1 つの値とする。bun は `bunfig.toml` の `[test]` の `timeout` を読まない。個別に延長するテストは理由をコメントに記載する。
- 一時ディレクトリは `os.tmpdir()` 配下に `mkdtemp` で作成し、そのテストの後で削除する。ファイル内の各テストが作成するものは `perTestTmpDir()`（`packages/testkit/src/tmp.ts`）で作成すれば、テスト終了時に削除される。preload は run ごとのディレクトリ（`/tmp/ccmsg-run-*`）を作成して `TMPDIR` をそこに向け、テストと、テストが起動するプロセス（CLI・daemon・スクリプト）の一時ファイルをすべてそこに置き、run 終了時に削除する（timeout・失敗時も削除される）。最後のテストの後にまだ残っているものは、削除しなかったテストのものとして run を失敗させる。UNIX socket 用に短いパスが必要なテストは `/tmp` を直書きせず `shortTmpDir` で作成する（run 終了時の検査と削除の対象になる）。
- 開発者の shell の `CCMSG_*` はテストに到達しない。preload（`packages/testkit/src/test-env.ts`）がテストプロセスの環境から `CCMSG_` で始まるものをすべて削除し、テスト用の値（`CCMSG_AGENTS_POLL=off`、`CCMSG_TEST_LIFELINE`）のみを設定する。テストが起動する CLI・daemon はこの環境を継承する。必要なテストは自身で渡す。
- daemon は設定をプロセスの環境変数から直接読まず、渡された環境（`DaemonHost.env`、`daemon.env`）から読む。プロセスの環境を渡すのは本番の組み立ての `startDaemon` のみ。テストの daemon の環境は `packages/daemon/test/helpers.ts` の `testProcessEnv()`（テストプロセスの `PATH`・`TMPDIR`・`CCMSG_TEST_LIFELINE` のみ）にテスト用の値を追加して組み立てる: `spawnDaemonProc`（および `startTestDaemon`）は dir と HOME と既定の `CCMSG_*` を、`startInProcessDaemon` は HOME・`CLAUDE_CONFIG_DIR` と `env` を、`stubDaemon` は存在しない base 配下の HOME・`CLAUDE_CONFIG_DIR` を追加する。テストプロセスの環境をそのまま渡さない。
- テストが起動する daemon と、テストが daemon に向けて起動する CLI の `HOME` と `CLAUDE_CONFIG_DIR` は、`packages/daemon/test/helpers.ts` の `testHomeEnv(dataDir)` で data dir 内（`<dataDir>/home` と `<dataDir>/claude-config`）に固定する。daemon は `$HOME/.claude*` と `hello` で通知された config dir の `projects/` を読むため、継承すると開発者のセッションの transcript を読み、テストの速度と結果が実行するユーザの HOME の内容で変化する。`spawnDaemonProc` と `startTestDaemon`（`DaemonCtx.env` にも含まれる）はこれを設定する。CLI に daemon を起動させるテストは、CLI に渡す env にこれを含める（CLI が起動する daemon は CLI の env を継承する）。`.claude*` を配置した HOME を自身で作成するテストは、その HOME を `extraEnv` で渡して上書きする。
- 同一プロセス内に起動する daemon には、環境変数ではなく `DaemonHost.home` で HOME を渡す。daemon は HOME を OS に問い合わせず（本番の組み立ての `startDaemon` のみが `os.homedir()` を渡し、`resolvePaths()` で state / config / data dir を決定する）、この home を使用する。使用箇所は `.claude*` の config dir の探索、既定の state dir の daemon かどうかの判定、`CLAUDE_CONFIG_DIR` 未設定時の既定の config dir（`<home>/.claude`）、config の `~/` の展開、fs の許可範囲の「HOME とその祖先は root にしない」、ping の `home` であり、`$HOME` を扱うテストは `ctx.daemon.home` を使用する。`startInProcessDaemon` は `testHomeEnv` の HOME を渡し、`stubDaemon` は存在しない base 配下の dir を渡す（config dir は 1 つも見つからない）。テストプロセスの `HOME` は使用できない: bun の `os.homedir()` はプロセス起動時の `HOME` を読み、`process.env.HOME` を後から書き換えても変化しない。同一プロセスの daemon に向けて起動する CLI にも `testHomeEnv` を渡す（`hello` で通知する config dir が開発者のものにならないようにするため）。
- 子プロセスに偽の HOME を渡す場合は、OS が特別扱いしない実在する一時ディレクトリにする（`/home/...` は macOS の autofs により、bun の子プロセスが秒単位で遅くなる。`docs/findings/2026-11-11-macos-autofs-home-slows-bun-child.md`）。`XDG_CACHE_HOME` 等で遅延のみを解消して済ませない。
- テストが「生存している別プロセス」の PID を必要とする場合は、テストが起動した子プロセスの PID を `perTestLivePid()`（`packages/testkit/src/live-pid.ts`）で取得する。`process.ppid`・`1`・固定値は起動方法や OS で生死が変わるため使用しない（bun の親が先に終了すると `process.ppid` は 1 になり、daemon は生存していないと判定する。`docs/findings/2026-11-11-tests-fail-when-bun-parent-exits.md`）。
- テストが起動した daemon は、そのテスト自身が停止する（`finally` で `stopTestDaemon` / `ccmsg daemon stop` / SIGTERM）。停止し忘れても run より長くは生存しない: preload が `CCMSG_TEST_LIFELINE` に UNIX socket を配置し、daemon はそこに接続して、切断されると（run の終了・失敗・Ctrl-C・SIGKILL のいずれでも）終了する（`packages/testkit/src/lifeline.ts`）。CLI が detach して起動した daemon のように bun が把握していない孫プロセスも同様。最後のテストの後にまだ接続しているものは、停止しなかったテストのものとして run を失敗させる（state dir を列挙する）。spawn する際の env は `...process.env` または `testProcessEnv()` を含め、`CCMSG_TEST_LIFELINE` を落とさない。`bun test` は `exit` / `beforeExit` を発火しないため、`process.on("exit")` による後始末は動作しない。
- グローバル（`WebSocket` 等）の差し替えは `packages/webui/test/helpers.ts` の `stubGlobal` で行い、`afterEach` で戻す。`bun test` は全ファイルを 1 プロセスで実行するため、戻し忘れは別ファイルのテストを壊す。
- bun の runtime に存在しない `localStorage` / `sessionStorage` は `helpers.ts` の `MemStorage` を `stubGlobal` で追加し、`afterEach` で戻す。代入で追加したままにすると、テストが書き込んだ値（`ccmsg.sidebarOpen` 等）が後に実行されるファイルの初期状態に含まれる。
- DOM の prototype（`HTMLElement.prototype` の `clientHeight` 等）の差し替えは同 `helpers.ts` の `stubProperty` で行い、元の descriptor に戻す。happy-dom の class は `withDom` の登録をまたいで同一であるため、`delete` で削除すると happy-dom 自身の定義まで削除され、後に実行されるファイルで値が `undefined` になる。ファイルの実行順は OS で異なる（Ubuntu と macOS で前後が入れ替わる）ため、戻し方の誤りは片方の OS でのみ失敗する。

## webui

- component / hook は DOM 基盤（happy-dom）でマウントし、effect の配線まで含めて検証する。pure 関数に切り出したテストは補助であり、マウントによる検証の代わりにはしない。
- DOM を使用するテストファイルは冒頭で `withDom()`（`packages/webui/test/dom.ts`）を 1 回呼ぶ。そのファイルの実行中のみ happy-dom の window / document が `globalThis` に載り、終了すると元に戻る。マウントは Preact の `render` を `act`（`preact/test-utils`）で包み、effect まで実行してから DOM と render 回数を確認する（例: `use-store-state.dom.test.ts`）。
- 配線の正しさは happy-dom でマウントして確認し、実ブラウザでのみ起きる振る舞いは `just e2e` のテスト（下記「実ブラウザテスト」）で固定し、見た目は Playwright（`/verify`）で確認する。
- custom hook は `packages/webui/test/render-hook.ts` の `renderHook` で単体マウントし、戻り値と DOM を確認する。hook に渡す ref の DOM は `extra` で同一 component 内に描画する。
- Timeline とその hook（`components/timeline/`）は `packages/webui/test/timeline-harness.ts` を使用する。`FakeTranscriptWs` が transcript 系のリクエスト（read / subscribe / fork_origin）を記録し、応答はテストが任意のタイミングで返す。store は本物を使用し、応答が reducer を経由して描画に到達するまでを検証する。
- Timeline をセッションの入力パネル（`SessionInputComposer`）と一緒にマウントするテスト（コメントを書く流れ）は `packages/webui/test/timeline-comment-input.ts` の `TimelineWithInput` を使用する。範囲選択が落ち着くまでの待ち（`useQuotableSelection` の `SELECTION_SETTLE_MS`）は実時間で待たず、同ファイルの `holdTimers`（全タイマーを手で進める）か `packages/webui/test/selection-settle.ts` の `holdSelectionSettle`（その長さのタイマーだけを手で進める）で進める。ほかの長さの待ちは `packages/webui/test/held-wait.ts` の `holdWait(ms)`（指定した長さのタイマーだけを手で進める）を使う。

## 実ブラウザテスト (`just e2e`)

happy-dom では再現しない振る舞い（実際の入力イベントの順序、ブラウザの既定動作、CSS の適用結果）を、Chromium と WebKit で固定する。

- 配置先は `packages/webui/e2e/*.e2e.ts`、実行は `just e2e`。bun test の書式であるため `bun:test` の describe / test / expect で書く。`just test`（引数なしの `bun test`）はこのファイル名を拾わないため、`just e2e` がファイルを名指しして実行する。`bunfig.toml` の preload（run ごとの `TMPDIR`、lifeline、`CCMSG_*` の除去）は同様に有効。CI と push のゲートには含まれていない
- 共通部品は `packages/webui/e2e/harness.ts`: 隔離 daemon（`startWebui`、`packages/daemon/test/helpers.ts` の test daemon に HTTP を ephemeral port で追加したもの）、ブラウザ一覧（`BROWSERS`）、一覧に表示するセッションの注入（`fixturePeers` / `routePeers`。daemon の `peers` の行に、ページへ到達する途中で追加する。daemon 自身はセッションを保持しないため、実セッションには何も到達しない）。`startWebui` は daemon の config（`config`。例: 偽の起動コマンドを配置した `session_launcher`）を受け取り、daemon のソケット（`sock`）と HOME（`home`）を返す。transcript を持つセッションが必要なテストは、`home` 配下の config dir に transcript を書き込み、`sock` にテスト自身がセッションとして `hello` する（`packages/webui/e2e/btw.e2e.ts`）
- UNIX socket のパス: daemon には run の一時ディレクトリ配下の state dir をそのまま渡し、daemon はそこに socket を bind する。パスが `sun_path` を超えても Bun は bind も connect も自身で扱うため（[findings](./findings/2026-10-18-unix-socket-long-path-bun.md)）、短縮する仕組みは持たない。Playwright 自身の socket（`PWTEST_SOCKETS_DIR`）は Playwright が深いディレクトリを拒否するため、`/tmp` 直下の短いディレクトリ（`shortTmpDir`）を向ける。起動したブラウザとは pipe で通信するため、通常は作成されない
- ブラウザ本体は依存する Playwright のバージョンのものを使用する。未導入の場合は `just e2e-install` で取得する
- macOS の画面ロック中は、WebKit の e2e にクリックやドラッグが到達しない（Playwright は「`<html>` intercepts pointer events」で待機し続けて timeout する。ボタン 1 つのみのページでも同様。2026-11-24 に、ロック中は失敗し、ロックを解除すると同じページのクリックが通ることを確認した。画面消灯中も同じ形で失敗する: [findings](./findings/2026-11-22-webkit-e2e-click-after-display-sleep.md)）。`just e2e` はテスト前に 1 回だけ画面状態を取得し（`packages/webui/e2e/screen-check.ts`）、消灯中またはロック中なら WebKit の describe を `describe.skipIf` で実行せず、終了コード 0 のまま最後に理由とスキップした組の数を 1 行出力する。Chromium は実行する。macOS 以外や状態を取得できない場合はすべて実行する。macOS ではテスト全体を `caffeinate -d` の下で実行し、実行中は画面を消灯させない（`-u` は使用しないため、消灯中の画面を点灯させはしない）。手動のロックは防げないため、実行中にロックすると WebKit のテストは失敗しうる。WebKit 分を確認するには、画面を点灯させロックを解除してから再実行する
- 要素は role・見出しや label のテキストで選択し、class 名に依存しない（DOM の構成が変わっても、振る舞いが同じなら通るようにするため）
- 1 つの test は `E2E_TIMEOUT_MS` まで待機する（ブラウザの起動と、daemon の serve-time build を含む初回読み込みが、preload の既定 timeout を超えるため）

## 命名と記述

- テスト名は保証内容を仕様の語彙で書く。
- 出典は DR 番号または `docs/findings/` のパスで書く。チャットのメッセージの番号や mid はリポジトリ外で解決できないため書かない。
- 過去の実装やバグの経緯はテストに書かない（commit log と DR に残す）。テストには現在の契約のみを書く。
- 非 ASCII の制御文字（NUL 等）をテストファイルに生で書かない。`"\0"` のようにエスケープで書く（生で書くと VCS がバイナリ扱いして diff が読めない）。

## lint

- テストファイルも本番と同じ規則で lint する。`.oxlintrc.json` にテスト向けの緩和（overrides / ignorePatterns）を置かない。
- `any`・型アサーション・非 null アサーションは使用せず、値は `defined` / `propsOf` / `jsonObjectOf`（各 package の `test/helpers.ts`）で読み取る。

## カバレッジ

- `just coverage` の package 別下限 (`justfile` の `coverage-thresholds`) を下回らない。
- 下限は上げる方向にのみ更新する。テストを追加して実測値が上がったら下限も上げる。
- 計測方法・基準値・daemon の数値の読み方は [テストカバレッジの基準値](findings/2026-10-14-test-coverage-baseline.md) を参照。

## flaky

- 「flaky」「たまに落ちる」で調査を打ち切らない。対処は test-integrity と flaky-accountability に従う。
- `just test` が 1 回目のみ 1 件 timeout した件の記録は [just test で 1 件が 5 秒 timeout した](issue/archive/2026-10-10-just-test-one-timeout-unidentified.md)（archive 済み）。
