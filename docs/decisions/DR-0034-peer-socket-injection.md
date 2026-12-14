# DR-0034: v1 daemon による room msg の peer messaging socket 直接注入

Status: Accepted / 実装済 (2026-09-28)
Date: 2026-09-28
関連: [DR-0027](./DR-0027-tl-ccmsg-canonical-lookup.md) §6 Addendum 2026-09-26 (単体 ccmsg 経由の受信封筒仕様、本 DR が同じ封筒形を daemon 自身の配送にも適用する)、[DR-0036](./DR-0036-retire-rooms-for-p2p.md) §1 (直送と返信行)、`docs/journal/2026-09-26-direct-delivery-migration.md`

## 1. 背景

Claude Code の Monitor tool から `persistent` オプションが廃止され、`ccmsg subscribe` を Monitor で常駐させて受け手に配送する経路が使えなくなった。単体 ccmsg (別リポ) は Claude Code の peer messaging socket へ直接書き込む経路へ切替済み (DR-0027 §6 Addendum) だったが、v1 daemon 自身の room 配送は subscribe 配信のみに依存したままだった。subscribe 配信は受け手の常駐プロセスを要求するため、常駐がない受け手にはメッセージが届かない。

Claude Code は非公式プロトコルとして `<config home>/sessions/<pid>.json` (`sessionId` / `pid` / `messagingSocketPath` / `peerProtocol`) と同ディレクトリの `<pid>.<hex>.key` (`peerToken`) による peer messaging を持つ。これに NDJSON で `auth` フレームと `user` フレームを送ると、受け手側で常駐プロセスがなくても transcript に直接メッセージが載る (実機は Claude Code 2.1.263 / 2.1.282 で確認済み)。

## 2. 決定

daemon が room の msg イベントを配送する際 (`deliver` / `deliverNewRoom`)、各 member セッションへ peer messaging socket 経由で直接注入する (`packages/daemon/src/peer-inject.ts` の `PeerInjector`)。セッションへの msg 配送経路はこの注入のみとし、`session` role の subscribe stream には msg イベントを一切流さない (ライブ配信・cursor replay・recent-replay・自投稿 echo・新 room snapshot のすべて)。subscribe の msg イベントは `user` role 購読者 (webui) のみに配信する。

```mermaid
sequenceDiagram
  participant D as daemon (PeerInjector)
  participant FS as configDir/sessions/
  participant Sock as 受け手 peer messaging socket

  D->>FS: sessions/pid.json を走査 (上限 1s)
  Note over D: sessionId 一致・peerProtocol=1・pid.hex.key から peerToken 取得
  D->>Sock: 接続し拒否イベントの監視を開始
  D->>Sock: auth フレーム -> user フレーム (cross-session-message 封筒) 書き込み (上限 2s)
  Sock-->>D: 250ms 待機 (peer_message_status 拒否を監視)
  Note over D: 結果を daemon.log に記録 (delivered / unavailable / refused / unconfirmed)
```

- **配送対象**: msg イベントのみ。member のうち投稿者本人以外、かつ `to` で絞られていれば絞り込み後の宛先とする。`daemon.sessions` にその `sid` の `configDir` が無い (= 一度も `CLAUDE_CONFIG_DIR` を申告していない) 場合はスキップする
- **注入手順**: `<configDir>/sessions/<pid>.json` を走査して `sessionId` 一致行から `pid` / `messagingSocketPath` を取得し、`peerProtocol` が本 daemon 対応世代 (`PEER_PROTOCOL = 1`) と一致することを確認する。続けて同 `sessions/` の `<pid>.<hex>.key` から `peerToken` を読み、両方揃って初めてソケットへ `auth` → `user` フレームの順に書き込む
- **封筒**: DR-0027 §6 Addendum と同じ `<cross-session-message>` タグを使い、属性は `from="ccmsg"` `from-name="<表示名>"` `from-mode="prompting"` `ccmsg-mid="<room.id>m<mid>"` `ccmsg-from="user"` (User 発) または `ccmsg-from="<送信元 sid>"` (session 発) とする。本文末尾の返信行は次のとおり分岐する
  - archived な room: 返信行なし (`No reply needed` と同扱い)
  - 1on1 room で User 発の msg: 通常応答で返してよい旨の指示文 (`computeReplyVia` の `Reply in your normal assistant response`)
  - それ以外: `Reply with: <launcher> reply <room.id>m<mid> <text>` (`<launcher>` は `resolveLauncher()` が解決する本 daemon ツリーの `bin/ccmsg` 絶対パス、無ければ `ccmsg`)
- **成否の扱い**: 注入成否は待たず、結果を `daemon.log` に `peer-inject <mid> -> <sid>: <outcome>` (`delivered` / `unavailable` / `refused`) として記録するのみで、呼び出し元のレスポンスには影響しない (注: 後の DR-0036 §1 の p2p 直送では呼び出し元へ結果を返す)
- **タイムアウト期限**:
  - `sessions/` 走査 (`readdir` + 各 JSON 読み取り) 全体: 1 秒 (`INJECT_SCAN_MS`)
  - ソケット接続とフレーム書き込み flush 完了: 2 秒 (`INJECT_WRITE_MS`)
  - 受け手からの拒否 (`peer_message_status`: `refused` / `denied` / `dropped` / `expired` / `held`) 待ち: 250ms (`INJECT_STATUS_MS`)。監視は書き込み前から開始し、250ms は書き込み完了後から計測する (書き込み中の拒否も拾う)
  - 超過時は `unavailable` 扱いとして次へ進む。ただし書き込み途中でのタイムアウトは到達不明のため `unconfirmed` とする (DR-0036 §1)
- **順序保証**: 同一セッション宛ての注入は 1 通ずつ依頼順に直列実行する (1 通ごとに別接続を張るため、並行書き込みすると小さい後続メッセージが大きい先行メッセージを追い越し得る。前通の 250ms 待ちを含めて完了後に次を書くことで受け手の読み込み猶予も確保する)。別セッション宛ては並行実行する。`send_message` は宛先照合から注入依頼登録までを受信順に直列化し、照合 IO 時間による順序逆転を防ぐ (配送自体は並行進行)
- **config dir の限定**: 注入先は daemon が `configDir` を把握している member に限定する (`hello` の自己申告、または §5 の harness 登録簿由来)。推測による config dir 組み立ては行わない
- **daemon が受け持つセッション (`sessionScope`)**: daemon が列挙・登録・配送するのは、受け持つ config dir 配下の全セッションと、`hello` で config dir を自己申告したセッション (その dir 内の申告セッションのみ) に限る
  - 受け持つ config dir は `CCMSG_CLAUDE_CONFIG_DIRS` (絶対パスの `:` 区切り) で決まる。未設定の場合、既定 state dir の daemon は `$HOME/.claude*` のうちセッションの印 (`sessions/` または `projects/` ディレクトリ) を持つ全ディレクトリ (`agents.ts` の `detectConfigDirs`) とし、それ以外の state dir の daemon (試験・`/verify` 用) は空 (`servedConfigDirs`) とする
  - 印で選別する理由: Claude Code は `CLAUDE_CONFIG_DIR` 配下に必ず `.claude.json` と `backups/` を置くため、ロック残骸等の非 config dir にもそれらが残り得るが、daemon が実際に読む対象ではない ([findings](../findings/2026-11-19-config-dir-markers.md))
  - この分離により、テスト用 daemon が実セッションへ誤配信するのを防ぐ (なお `hello` が名乗る `sid` と `configDir` の真偽は daemon から検証不能なため、`/verify` 手順では架空の `sid` を使用する)

## 3. Alternatives Considered

- **案 a: subscribe を Monitor の別モードで常駐させ続ける**: 不採用。Monitor tool から `persistent` が消えたことで前提が崩れている。daemon 外に常駐機構を作る案は受け手ごとの追加セットアップを要し、無常駐配送の目的に反する
- **案 b: 単体 ccmsg (別リポ) の CLI を子プロセス起動する**: 不採用。単体 ccmsg の mid 体系・封筒生成は別リポの内部実装であり、daemon 側の room / msg モデル (`room.id` + `ev.mid`、`computeReplyVia`) と食い違うと返信が繋がらない。daemon 自前実装の方が返信経路との整合を機械的に保証できる

## 4. Consequences

- daemon が受け手の `configDir` を知らない場合 (`hello` 未申告かつ harness 登録簿にも不在)、msg はそのセッションに届かない
- subscribe msg フレーム専用の付加情報 (`reply_via` / `msg_via` / `echo`) は不要になり、返信方法は封筒内の返信行が伝える
- 注入成否はログ記録のみで、届かなかったことを daemon から利用者へ能動通知する仕組みはない (受け手の明示的拒否のみ 250ms 以内に拾える)
- webui 側表示は本 DR の対象外であり、DR-0027 §6 の封筒表示ロジックがそのまま使われる

## 5. セッションの登録は harness の登録簿から導出する

注入宛先となる `daemon.sessions` は、セッションが v1 CLI で `hello` したか否かではなく、harness 自身の登録簿から導出する。これにより、ccmsg を一度も実行していない稼働中セッションも生存セッションとして扱える。

- **登録簿の読み取り**: 受け持つ config dir (§2) ごとの `sessions/<pid>.json` のうち、記録が指すプロセスが今も動いていて受け持ち対象に該当するものを集約する (`packages/daemon/src/agents.ts`、`session-runs.ts` の `readSessionsDir`。`send_message` / `peer_list` / `session_kill` 等と同じ読み元)。`claude agents --json` と行単位で一致することを確認済み (2026-10-18、2 config dir) のため子プロセスを起こさず直接読む。各 `sessions/` を watch して変化時に再読し、さらに 5 秒周期でも再読する (プロセスがファイルを残して異常終了した場合や後から config dir が増えた場合への対応)。daemon 起動〜停止まで常時監視する
- **記録が指すプロセスの確認**: pid とプロセスの起動時刻の組で確かめる。pid が存在しない記録は除く。記録の `procStart` (Claude Code が書く、C ロケール・UTC の `ps -o lstart=` と同じ書式の起動時刻) を、`ps` が今その pid について返す起動時刻 (`LC_ALL=C TZ=UTC ps -o pid=,lstart=`) と秒単位で比べ、一致しない記録、および `ps` がその pid を返さない記録は、終了したプロセスの残骸 (pid が別プロセスに再利用された) として除く (`packages/daemon/src/process-start.ts`)
  - 比べる値: `procStart` は動いているプロセスでは `ps` の起動時刻と秒まで一致する (2026-12-14、2 config dir の全記録で確認)。もう一方の時刻 `startedAt` (epoch ms) は Claude Code 自身が起動後に時計を読んだ値で、同じ記録群で起動時刻より 0.3〜1.9 秒遅れていたため、誤差の幅を決められず比較に使わない。両者とも同じ OS の起動時刻を秒単位に切り捨てた値なので、誤差を許さず一致で判定する
  - 確認できない場合は載せる: `procStart` が無い記録、起動時刻として読めない記録、`ps` を実行できない・失敗した回は、記録が指すプロセスかどうかを確かめられないだけなので、pid の生存だけで判定する
  - 費用: config dir 1 つの読み取りにつき、`procStart` を持つ生存記録の pid をまとめた `ps` を 1 回だけ実行する (記録が 3 件で約 10 ms)。結果は使い回さない (pid の再利用はプロセスの終了後に起こり、前回の確認結果からは分からないため)
- **登録**: 登録簿にあり registry に未登録の `sid` を登録する (`state === "done"` の終了済み行は除外)。`cwd` は realpath 正規化し、`vcs` / `repository` を `cwd` から導出する (`repo-derive.ts`、[DR-0003](./DR-0003-wire-protocol.md) §3)。`transcript` は該当 config dir の `projects/` から `<sid>.jsonl` を引けた場合のみ設定し、未作成のセッションは次回以降のポーリングで再解決して見つかり次第 `peers` を push する
- **`hello` との関係**: 既に registry にある `sid` は登録簿の値で上書きしない (`hello` の方が `branch`・`repo_root`・申告 transcript など詳しい)。登録簿経由で登録した後に届いた `hello` は通常どおり registry を更新する
- **忘却 (`forgetSession` / `forgetUnlistedHellos`)**:
  - 登録簿に載ったことのある `sid` が、その config dir の走査結果から消えたら終了とみなして registry から外す (`forgetSession`、broadcast room に leave を記録)。ただし走査に失敗した config dir (一覧不能・読み取り不能・不正ファイルあり) は書き込み途中による誤判定を防ぐため忘却対象にしない
  - `hello` のみで登録された (登録簿に一度も載っていない) `sid` は、`hello` 後に開始した走査で該当 config dir (未申告ならいずれか 1 つ) が応答し一覧に含まれなければ外す (`forgetUnlistedHellos`。`hello` 開始前の走査は除外し、未応答 dir も除外)
- **プロセスの停止**: 最新の回が丸ごと読めた config dir に transcript があり、一覧にプロセスが無いセッションを停止として、TL を開いている webui に `session_status` で知らせる ([DR-0080](./DR-0080-timeline-process-ended-notice.md) §1)
- **常時読む理由**: room member への注入 (§2) や 1on1 room 作成は webui の接続有無にかかわらず registry が最新であることを前提とするため
- **テスト環境**: テスト起動 daemon は `CCMSG_AGENTS_POLL=off` で監視を止める (`bunfig.toml` の preload で既定設定。止めないと `hello` だけのテストセッションが状態ファイル不在で次の回に忘却される)。監視自体を検証するテストでは偽 `$HOME` に生存 pid の状態ファイルを配置し、既定 state dir で `on` に戻して検証する

この導出方式により、daemon 再起動後も生存中セッションは次のポーリングで自動的に registry へ復帰するため、daemon 側で稼働中セッションを別途永続化する必要がない。
