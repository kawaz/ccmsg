# DR-0082: daemon がログインごとにセッションの一覧を保存し、他のログインに居て今は居ないセッションをサイドバーの Show gones で見せる

- Status: Accepted (2026-12-14、kawaz 指示) — ✅ 実装済み (protocol: `gone-sessions.ts` の `SavedSessionsFileSchema` / `GoneSessionsRequestSchema` / `GoneSessionsResponseSchema` (`GoneSaveSchema`) / `GoneSessionRemoveRequestSchema`、`paths.ts` の `loginSessions`。daemon: `gone-sessions.ts` の `SessionSaver` / `goneSessions` / `removeOlderSaves` / `removeGoneSession`、`server.ts` の `Daemon.sessionSaver`・`maybeBroadcastPeers` からの `note`・op `gone_sessions` / `gone_session_remove`。webui: `components/GoneSessions.tsx`、`components/session-row-parts.tsx`、`hover-remove.ts`、`session-filter.ts` の `goneSessionFilterFields`、`ws.ts` の `goneSessions` / `goneSessionRemove`、app.css の `.session-gone-fold` / `.session-gone-remove` / `.hover-remove`)
- Date: 2026-12-14

## Context

kawaz の指示 (2026-12-14、手元のスクリプトの名前は伏せた):

> (手元のスクリプト) save みたいなのを定期的に daemon 側で勝手にやっといて。
> で、SESSIONS に、▶Show gones みたいなのを置いて見れると良いかも。(接続時に乗じ送ったりする必要なくて、リロード時は ▶Show gones は閉じてて、それを開くときに瞬間に取得して出せば十分。普段は見ないし。場所は通常のセッションリストのツリーの下GLOBALSの上。

続けて、一覧の行について (2026-12-14):

> セッションIDのURLさえ開けばStatus に移動すりゃ起動打の再起動だのはできるからな。

所有者の手元のスクリプトは次のことをしている。

- `save`: `ccmsg peers` の各セッションの `last_activity_at`・context の使用率・`sid`・`kind`・`status`・`model`・`effort`・`cwd` を、macOS のログイン (`kern.bootsessionuuid` と `asid` の組、[DR-0074](./DR-0074-macos-login-identity.md)) ごとの 1 つのファイルに上書きする。90 日より古いファイルは消す
- `show-gone`: 今のログイン以外で最後に書かれたファイルのセッションのうち、`cwd` が今のセッションのどれにも無いもの

スクリプトは手で (または定期的に) 実行しないと保存されず、ログアウトや再起動の前の一覧が残っている保証が無い。

## 目的

ログアウト・ログインや再起動の後に、前のログインで動いていたが今は居ないセッションを webui で見つけ、そのセッションの画面を開けるようにする。

増やしたくないもの:

- 普段の webui の通信 (接続時の push や購読には載せない)
- ログアウトやシャットダウンの途中の一覧で、前のログインの一覧を上書きすること
- 一覧の行の操作は、一覧から消すことだけ (起動し直す等はセッションの画面の Status タブが持つ)
- 過去のログインの記録を溜めること (残すのは 3 日以内のもの、無ければ一番新しい 1 つだけ)
- daemon の時間の契機 (時計の間隔で動く処理) の追加

## Decision

### 1. 保存の契機

- daemon は peers の行が変わった時 (`maybeBroadcastPeers` が変化を見た時) に、知っているセッションの sid を `SessionSaver.note` に渡す
- **セッションの出入り** (sid の集合の変化) は、`SAVE_SETTLE_MS` (5 分) 後に保存を予約し、待っている予約は取り消して予約し直す。出入りが 5 分止まった時の一覧が保存される
- **出入り以外の変化** (活動による `last_activity_at` の動き等) は、待っている予約があればそのままにし、無ければ 5 分後の保存を予約する。働き続けるセッションがあっても、保存は 5 分に高々 1 回で、いつまでも後ろへずれない
- 予約した保存は、その時点の peers の行を書く
- daemon の終了 (`shutdownDaemon`) は待っている予約を取り消す
- 5 分の根拠:
  - ログアウトやシャットダウンでは、セッションのプロセスが数秒のうちに 1 つずつ終わり、daemon は agents poll の回でそれを忘れる。その出入りが予約を後ろへずらし続けるので、途中の一覧は保存されない
  - daemon の現在のログインの読み取り ([DR-0074](./DR-0074-macos-login-identity.md) §9) は 60 秒ごとなので、ログアウトの後に daemon が生き残っても、保存より先にログアウトに気付く (§2)
  - 保存した `last_activity_at` などが今より遅れるのは最大 5 分で、セッションを見分ける用途には足りる
- 保存の契機にセッションの出入りを使い、時計の間隔だけの保存はしない: 変化の無い間に書く必要が無く、出入りの直後の保存は上の理由で避けたいため

### 2. 保存しない時

- daemon 自身のログインが無い (macOS 以外): ファイル名を決められないので保存しない (予約もしない)
- 現在のログインが daemon 自身のログインでないと分かっている (「ログインなし」か、別のログイン): ログアウトでセッションが終わった後の一覧で、ログイン中の一覧を上書きしないため。daemon が現在のログインを読めていない (「不明」) 間は、違うと分かっていないので保存する
- まだファイルの無いログインで、セッションが 1 つも無い: 空のファイルを作ると、次のログインから見て一番新しい保存が空になり、初めから開く保存に何も出なくなる (さらに他に残るものが無い場合、3 日を過ぎると残るのが空の 1 つだけになる) ため。ファイルが既にあれば空でも書く (全部を終えたことも記録する)

### 3. 保存先と形

- `<stateDir>/login-sessions/<bootsessionuuid>.<asid>.json` (`Paths.loginSessions`)。ログインは daemon 自身のログイン ([DR-0074](./DR-0074-macos-login-identity.md) §8)。daemon は新しいログインで起動し直される (同 §10) ので、daemon 自身のログインは利用者のログインと一致する。同じログインの間の daemon の起動し直し (版の更新) では同じファイルに書く
- state dir に置く: bookmarks.json など daemon が書いて持ち続ける記録と同じ置き場。data dir は利用者に渡すために書くもの (dump) の置き場
- 中身は `{ login, saved_at, sessions }` の 1 つの JSON (`SavedSessionsFileSchema`)。`sessions` の各要素は、daemon が持っている peers の行 (`PeerInfo`、`ccmsg peers` が返す各セッションの行) をそのまま書いたもので、削る・加工する処理は無い。スキーマは `PeerInfoSchema` をそのまま使い、保存用に二重に定義しない。人が見るものではなく daemon が保存して読み返すだけなので、`ccmsg peers` の表示用に削った形に合わせない
- 書き方は一時ファイルに書いて rename する (bookmarks.json と同じ)。保存は 1 つずつ順に行う
- 読む時は `SavedSessionsFileSchema` に通す。読めないファイルはログに書いて飛ばす。`PeerInfoSchema` の必須項目は `sid` と `cwd` だけなので、peers の行の一部の項目だけを書いたファイルも同じ読み取りで読める (緩める箇所は無い)

### 4. 古いファイルの消し方

- 保存のたびに、daemon 自身のログイン以外のファイルのうち、最後の書き込み (mtime) が 3 日 (`SAVED_KEEP_MS`、定数 1 か所) 以内のものを全部残す。3 日以内のものが 1 つも無い時だけ、読めるもののうち一番新しい 1 つを残す。それ以外は消す。自分以外のファイルが 1 つでもあれば、必ず少なくとも 1 つは残る
- daemon 自身のログインのファイルは消さない
- 再起動やログアウト・ログインを数回繰り返しても、その前の状態が一気に消えないための 3 日。何日も起動しない時期を挟んでも直前の 1 つは残り、それより古いものは溜まらない
- 読めないファイルは「一番新しい」の候補にしない (一覧にも入れない)。残す方より古い読めないファイルは消し、新しいものには触れない
- 消すのはログインのファイルの名前 (`<UUID>.<数>.json`) のものだけ

### 5. gone の定義と op `gone_sessions`

- 一覧に出る「保存」は、daemon 自身のログイン以外の、読めるログインのファイル。最後の書き込みが新しい順に並べる (`otherSaves`。§4 の残し方も同じ読み取りを使う)
- 各保存の gone は、その保存のセッションのうち、daemon が今知っているセッションのどれとも `cwd` が一致しないもの。sid ではなく cwd で比べる (同じ場所で始め直したセッションは居なくなったものに数えない。所有者のスクリプトと同じ)
- op `gone_sessions` (user role のみ) は 1 回の問い合わせで全部の保存とその中身を返す: `{ ok, saves: [{ login, saved_at, sessions }] }`。`sessions` は gone のセッションの peers の行に、cwd を `repos/<host>/<owner>/<name>/<workspace>` の形で読んだ `repo` / `ws` (Session Search の hit と同じ読み方、`deriveRepoLocation`) を足したもので、`last_activity_at` の新しい順 (無いものは最後)。`saved_at` は保存の時刻、`login` はそのファイルのログイン。保存が 1 つも無い時と macOS 以外は `saves` が空
- webui のみが読む op なので protocol の版は動かさない (`protocol-version.ts`)

### 6. webui の Show gones

- SESSIONS の、生きているセッションの一覧 (`#session-list`。通常のセッションの木と Non-interactive が最後にある) のすぐ下、GLOBALS の上に、開閉できる「Show gones」(`<details>`) を置く。一覧の中には入れない。行の幅と横スクロールは一覧と同じにする
- 読み込みのたびに閉じている (開閉の状態を保存しない)
- 開いた時に `gone_sessions` を 1 回聞き、答えを出す。閉じても聞かない。開き直すたびに聞き直し、答えを待つ間は前の答えを出したままにする (初回は「読み込み中…」)。閉じて開き直した後に届いた前の問い合わせの答えは出さない。接続時の push や購読には載せない
- 中は保存ごとの開閉 (`<details>`) を新しい順に並べる。見出しは、保存した時刻 (他の所の msg 時刻と同じ `formatMsgTime`)・その保存の居なくなったセッションの件数・ログインの短い ID (`bootsessionuuid` の先頭 8 桁と `asid`) を `·` で区切って出す。一番新しい保存だけ初めから開き、他は閉じている
- 各行は通常のセッションの木の行と同じ部品で描く: 1 行目に `repo@ws` (無ければ、名前があれば名前、無ければ cwd の最後の段)、`repo@ws` がありセッションに名前 (`name`) があれば 2 行目にその名前、3 行目に最後の活動からの時間・model/effort・sid の先頭、repo も ws も無い行は 4 行目に cwd。`kind` が background のセッションには木の行と同じ `bg` の印。context の使用率と `status` は出さない (見分けるのに要らない)
- 各行はそのセッションの画面 (`/s/<sid>`、木の行と同じ行き先) へのリンクで、行のどこを押しても開く (§7 の × と長押しを除く)。起動し直す・resume する等は、その画面の Status タブで行う
- 保存が 1 つも無い時は「前のログインの記録はありません」、どの保存にも居なくなったセッションが無い時は「居なくなったセッションはありません」、問い合わせが断られた・届かなかった時はその理由を出す
- 開閉は中身の高さを 0 と auto の間で 180ms ease-out で補間する (`::details-content` と `interpolate-size`、Show gones の外側の開閉だけ)。対応しないブラウザと、動きを減らす設定では即時に切り替わる

### 7. 行を手で消す

- op `gone_session_remove` `{ login, sid }` (user role のみ)。daemon はそのログインの保存のファイルから、その `sid` の行を取り除いて書き直す。書き方は §3 と同じ (一時ファイルに書いて rename)。印を付けて残す形ではなく、行そのものを消す。行が 1 つも残らなくなった保存は、ファイルごと消して一覧からも消す
- 答えは `gone_sessions` と同じ形で、消した後の一覧。ファイルに無い `sid`、無いログイン、daemon 自身のログイン、macOS 以外の時は、何も書き換えずその時の一覧を返す。書き込みに失敗したら `state_not_writable` を返し、行は残る
- 同じ daemon の中の消す処理は 1 つずつ順に行う (読んで書き直すので、同時だと片方の書き直しがもう片方を元に戻す)
- webui は答えの一覧に差し替える。消す前に聞いた一覧の答えがその後に届いても出さない。失敗は、その行の下にエラーの文を出して行を残す
- 行の × は 1 行目の右端に、セッションの画面へのリンクの兄弟として置く (リンクの中には入れない)。出し分けは、サイドバーの絞り込みの欄の「保存した語」の × と同じ CSS の規則 (`.hover-remove`、[DR-0043](./DR-0043-sidebar-folds-and-globals.md) §9・§13) を使う
  - hover できる端末: 普段は `display: none` で場所も取らず、`:root` の `data-mod-meta` / `data-mod-shift` / `data-mod-ctrl` のどれかが付いている間だけ出る。出入りでピルや行の幅は変わる。フォーカスでは出さない (キーボードでは modifier を押して出す)
  - hover できない端末: × は出さない。行の長押し (`contextmenu`) で `window.confirm` を出し、承諾したら消す (`hover-remove.ts` の `confirmRemoveOnLongTouch`、保存した語と共通)。長押しの呼び出しメニューと文字選択は CSS だけで抑える
  - 押し間違えで消えないようにするため。document / window のリスナーや `preventDefault` / `stopPropagation` は使わない

### 8. クイックフィルタ

- サイドバーの SESSIONS のクイックフィルタ ([DR-0043](./DR-0043-sidebar-folds-and-globals.md) §9) は Show gones の全部の保存の行にも効く。照合は木の行と同じ関数 (`sessionMatchesFilter`) で、項目は行が出しているもの (名前、無ければ cwd の最後の段、`repo`、`ws`、repo も ws も無い行の cwd、sid の先頭。`goneSessionFilterFields`)
- 絞った結果、行が 0 件になった保存は見出しごと隠す。見出しの件数は `絞った件数/全件 件` になる
- 欄の語の変更では聞き直さず、開いた時に取った答えを絞る。閉じている間は何もしない
- 絞って全部の保存で 0 件の時は「絞り込みに合うセッションはありません」と出し、取った答えに居なくなったセッションが無い時の「居なくなったセッションはありません」と区別する

## Alternatives Considered

- **時計の間隔で保存する (所有者のスクリプトを定期実行するのと同じ)**: 保存の瞬間がログアウトやシャットダウンの途中に当たると、終わりかけの一覧で上書きされる。出入りが落ち着くのを待つ形 (§1) なら、その途中は保存されない
- **出入りのたびに即座に保存する**: シャットダウンでセッションが 1 つずつ終わるたびに保存され、最後は空に近い一覧が残る
- **「起動の単位」に現在のログイン (`gui asid` の読み取り) を使う**: daemon が新しいログインまで生き残った場合に、前のログインのセッションを新しいログインのファイルに書いてしまう。daemon 自身のログインを使い、現在のログインと違う間は保存しない形 (§2) にした
- **一覧を接続時に push する、または購読で追う**: 普段は見ないものなので、開いた時に 1 回聞けば足りる (kawaz 指示)
- **行に resume などの操作を置く (Session Search の結果の行と同じ形)**: セッションの画面の Status タブで起動し直せるので、一覧には置かない (kawaz 2026-12-14)

## Consequences

- 一覧に出るのは、daemon が保存した最後の時点に居たセッション。ログインの最後の 5 分に始めたセッションや、出入りが落ち着く前にログアウトした場合のその出入りは反映されない
- ログインの最後の保存の後、ログアウトの前に意図して終えたセッションも、保存の前なら一覧に出る
- daemon の state dir の `login-sessions/` に残るのは、daemon 自身のログインのファイルと、他のログインの 3 日以内のファイル (無ければ一番新しい 1 つ)

## 関連

- [DR-0074](./DR-0074-macos-login-identity.md) — daemon 自身のログインと現在のログイン
- [DR-0043](./DR-0043-sidebar-folds-and-globals.md) — サイドバーの区画と一覧の木
- [DR-0021](./DR-0021-session-search.md) — 終わったセッションの画面を開く経路 (sid の URL から transcript を探す)
