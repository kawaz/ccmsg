# DR-0043: サイドバーを開閉区画 (SESSIONS / GLOBALS) に再編し、GLOBALS に接続先切替・バージョン・Claude Code 更新を置く

- Status: Accepted (2026-10-28、kawaz 裁定) — ✅ 実装済み (§1〜§5 のサイドバーの区画の列 (`SidebarFold`) と GLOBALS、§6 の op `claude_update`、§7 の `webuiUrlsOf`、§8 の `ping` の `webui_urls` / `claude_version` と `ev: "claude_version"`、§9 の SESSIONS のクイックフィルタ、§10 の SESSIONS の owner → 組の木、§11 のセッションのブックマーク、§12 の Errors / Waiting)
- Date: 2026-10-28

## Context

webui の画面全体に効く情報と操作の置き場が無い。スマホではグローバルヘッダに追加する余地が無く、daemon のバージョンはセッションごとの Status タブの最下部に置かれている。セッションに属さない情報が、セッションを開かないと見えない状態になっていた。

もう 1 つの要求は端末ごとの接続先の切り替えである。iPhone / iPad は IPv6 専用ドメイン (`ccmsg.v6-kawaz-mbp.kawaz.jp`) で接続し、Mac は従来の IPv4 ドメインで接続する運用をしている ([runbook device-access-path](../runbooks/device-access-path.md))。エージェントが生成するリンク (`ccmsg_url`) は IPv4 側を指すため、iPhone で開くと IPv4 経路に戻り、そこから IPv6 側へ切り替える手段が webui に無かった。

### 既存コードの前提

- サイドバーは `Sidebar.tsx` の `#sidebar-lists` に `#sessions-panel` (`<h2>` に Sessions と +New・🔍・並び順・↻ のボタン) と `#rooms-panel` が縦に並び、`#sidebar-lists` 全体が 1 つの縦スクロールを持つ (`app.css` の `#sidebar-lists, #sidebar-form`)
- ROOMS は初期状態で閉じた `Fold` (`<details>`) で、開いた時に room 一覧を取得する (`RoomList.tsx`)。`Fold.tsx` は開閉 UI の共通部品で、`<details>` / `<summary>` の挙動をブラウザに委ねる。SessionList 内の Errors / Waiting / Bookmarks の区分 (`.session-section`) も `Fold` を使用する
- Status タブに表示されるバージョンは最下部の `daemon v<version>` の 1 行のみ (`StatusPanel.tsx` の `.status-daemon-version`)。値は webui が接続ごとに送る `ping` 応答の `version` (`ws.ts` の handshake 末尾、store の `daemonInfo`)
- Claude Code のバージョンはセッションごとのプロセス版 (`agents` 行の optional な `version`、[DR-0020](./DR-0020-session-status-tab.md) Addendum 2026-10-25) として保持される。TL 下ミニパネルの ctx 行末尾に出力し (`utils.ts` の `sessionRuntimeParts`)、Status タブには出さない。`agents` 行はプロセス起動時刻 `startedAt` も持つ
- この Mac の `claude` は native installer 構成 (`~/.local/bin/claude` が `~/.local/share/claude/versions/<version>` への symlink、バイナリは 264 MB)。`claude --version` は `2.1.312 (Claude Code)` の 1 行を出力する (2026-10-28 観測)
- `webui_url` は `hello` ではなく `ping` 応答に含まれる (`response-host.ts` の `PingResponseSchema`)。daemon の `webuiUrlOf` (`http.ts`) が `CCMSG_HTTP_ALLOW_ORIGIN` → tailscale serve 自動許可 → `allowed-origins.json` (`ccmsg origins add`) の順に並べた Origin から、正当な http(s) origin かつ loopback でない先頭 1 件を返す。hooks module はこれを `ccmsg status` で取得し、初回 turn 前の案内の `ccmsg_url: <url>` に使う ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §5)
- env の Origin と tailscale 自動許可は同じ `Set` (`httpAllowOrigin`) に入り、tailscale 分は起動後に非同期で追加される。file の Origin は mtime で再読込される (`origins-file.ts`)
- user role 購読者へホスト全体の値を配信する push の前例として `ev: "llm_status"` がある (`stream-event.ts`)
- セッション操作 (終了・再起動) は Status タブの危険ゾーンに置く ([DR-0028](./DR-0028-session-kill.md))。本 DR の GLOBALS はセッションに属さない情報 (daemon、ホストの Claude Code、webui の origin) のみを扱い、セッション操作は移さない

## Decision

```mermaid
flowchart TD
  SB["#sidebar-lists (flex column)"] --> S["#sidebar-sessions (SESSIONS / 既定: 開)"]
  SB --> R["#sidebar-rooms (ROOMS / 既定: 閉)"]
  SB --> G["#sidebar-globals (GLOBALS / margin-top: auto / 既定: 閉)"]
  S --> SF["クイックフィルタ (.session-filter / sticky)"]
  S --> SL["#session-list"]
  SL --> ERR["Errors (n) — 0件非表示 / 開閉非保存"]
  SL --> WAIT["Waiting (n) — 0件非表示 / 開閉非保存"]
  SL --> BM["Bookmarks (n) — 既定: 閉 / localStorage"]
  SL --> TREE["owner fold (n) — 既定: 開 / localStorage"]
  SL --> OTH["others fold (n) — 末尾固定 / localStorage"]
  TREE --> GRP["接頭辞の組 or repo の組 (開閉なし)"]
  GRP --> ROW["セッション行"]
  G --> G1["endpoint 切替 (select)"]
  G --> G2["daemon バージョン (CHANGELOG リンク)"]
  G --> G3["claude バージョン + 更新ボタン (claude_update)"]
  G --> G4["userscript 状態 + edit (DR-0057)"]
```

### 1. サイドバーは開閉できる区画の列にする

- サイドバーの一覧段を開閉可能な区画の列とし、SESSIONS・GLOBALS の区画を並べる
- 各区画は見出し (1 行) と本体 (展開時のみ表示) からなり、見出しクリックで開閉を切り替える
- 各区画は独立して開閉でき、複数同時に開いてよい (排他にしない)
- 初期表示は一番上の SESSIONS のみ開き、GLOBALS は閉じる
- GLOBALS の開閉状態は `sessionStorage` (`ccmsg.sidebarFold.sidebar-globals`、値は `open` / `closed`) に保存し、同一ウィンドウの再読み込みでは直前の状態を維持する (kawaz 2026-11-10: この程度の高さなら PC では開いたままにしたく、スマホでは閉じておくことが多い)。ウィンドウ単位の状態のため `localStorage` には保存せず、未操作のウィンドウは初期表示 (閉じる) から始まる
- SESSIONS の開閉状態は保存せず、新規ウィンドウ・再読み込みのたびに初期表示へ戻す。Status タブの ENV fold ([DR-0020](./DR-0020-session-status-tab.md) Addendum 2026-11-09) と同様であり、URL 文法にも fold 開閉は載せない ([webui-url-grammar](../design/webui-url-grammar.md))
- グローバルヘッダには何も追加しない (スマホ幅で余裕が無いため)

### 2. 見出しのボタンは開閉を動かさない (構造で保証する)

- SESSIONS の見出しには +New (`hello` の `launch_available` 時)・🔍・並び順・↻ を置く。これらを押しても区画は開閉しない
- これを DOM 構造で保証する。見出し内で開閉トリガとボタン群を兄弟要素にし、ボタン群を開閉要素の子孫にしない。これによりボタンの click が開閉要素へ伝播せず `stopPropagation` が不要になり、対話要素の入れ子も防げる
- 開閉要素は見出しのうちボタン群を除いた全幅を占め、ボタン以外のどこを押しても開閉する
- 区画名は見出し (`h2`) として残し、支援技術で見出しナビゲーションできるようにする

### 3. 区画の部品 `SidebarFold`

- コンポーネント名は `SidebarFold` (`components/SidebarFold.tsx`)。見出し (`head`) と本体 (`body`) からなり、props は `title`・`tools` (見出しボタン群)・`defaultOpen`・`children`
- DOM 構造:
  - 全体は `<section class="sidebar-fold">`
  - 見出し行 `<div class="sidebar-fold-head">` (flex) の中に、`<h2><button class="sidebar-fold-toggle" aria-expanded aria-controls>Sessions</button></h2>` とボタン群 `<div class="sidebar-fold-tools">` を兄弟で並べる。`h2` と button が残り幅を占める
  - 本体は `<div class="sidebar-fold-body" role="region" aria-labelledby>` とし、閉じている間は `hidden`
- 開閉状態はコンポーネントの state (boolean 1 つ、初期値 `defaultOpen`) で管理し、見出し button の click ハンドラで切り替える。Effect は使わない
- ページ内検索で閉じた本体内の語がヒットした際に自動で開くよう、`hidden="until-found"` と `beforematch` を使う。Safari での動作は未検証だが、未対応環境でも通常の `hidden` と同じく隠れる
- 区画 id は `#sidebar-sessions` / `#sidebar-globals` とする。従来の `#sessions-panel` はサイドバーフォームの `panel` (`state.sidebarPanel`) と語が衝突するため改める
- 見出しテキストは Sessions / Globals とし、従来どおり CSS で大文字表示する
- 命名根拠: 本 UI では開閉区画を一貫して fold と呼ぶ (`Fold.tsx`、`fold-open-store.ts`、Status タブの ENV fold)。WAI-ARIA APG では、サイドバーの列全体が Accordion (複数同時展開可)、各区画が Disclosure に相当する
- 開閉部品は `Fold` (`<details>`、見出しボタンなし) と `SidebarFold` (見出しボタン群あり) の 2 種類とし、使い分けをそれぞれの doc comment に明記する

### 4. 上に付く区画と下に付く区画はサイドバーのレイアウトで決める

- 上寄せ・下寄せは `SidebarFold` の prop にせず、サイドバーの CSS で決める。一覧段を `display: flex; flex-direction: column` とし、SESSIONS を上に置き、GLOBALS は `margin-top: auto` で下端に固定する
- 開いている区画の本体が見出し以外の残り高さを分け合い、各本体が独自の縦スクロールを持つ (`min-height: 0` + `overflow-y: auto`)。段全体の 1 本スクロールにはせず、長い SESSIONS が GLOBALS を画面外へ押し出さないようにする
- 高さを取るのは一覧区画 (SESSIONS) のみとし、GLOBALS の本体は中身の高さだけを取る。GLOBALS は数行しか無いため、一覧行を圧迫しないよう CSS で区画 id を名指して指定する

### 5. GLOBALS に置くもの

#### 5.1 接続先 (endpoint) の表示と切り替え

- `endpoint: [ccmsg.v6-kawaz-mbp.kawaz.jp ▾]` の 1 行で現在の origin を表示し、選択で別の origin へ遷移する
- 候補は §7 の一覧。現在の origin が候補に無い場合 (daemon bind への loopback 直アクセス等) も、現在の origin を選択中項目として表示する
- UI 部品は素の `<select>` とし、スマホでは OS 標準のピッカーを使う。表示テキストは `URL.host` (`https:` 以外の候補のみ scheme を付与)。現在の origin 以外に候補が無ければ select にせずテキストのみ表示する
- 切り替え時は現在の URL の origin だけを差し替えて遷移する (`location.assign`)。path・query・hash はそのまま引き継ぐ。URL が画面状態の正本 ([webui-url-grammar](../design/webui-url-grammar.md)、フォームの中身の `sb.*` 含む) であるため、遷移先でも同じ画面が再現される
- origin ごとの `localStorage` / `sessionStorage` (下書き・ブックマーク・並び順・ペイン寸法) は引き継がない。origin 単位で閉じる設計が妥当である
- 現在の origin と同じ候補を選んでも遷移しない

#### 5.2 daemon のバージョン

- `daemon v<version>` の 1 行を表示する。値は従来と同じく `ping` 応答の `version` (store の `daemonInfo`)
- バージョン部分は ccmsg の CHANGELOG 該当節を新しいタブで開くリンクにする ([DR-0048](./DR-0048-changelog-and-version-links.md) §5)
- Status タブから移設し、Status タブ最下部の行は削除して 2 重表示しない

#### 5.3 Claude Code のバージョンと更新

- `claude v<version> [↻]` の 1 行を表示する。表示バージョンは **最後に起動したセッションのプロセスのバージョン** (`agents` 行のうち `startedAt` が最も新しく `version` を持つ行) とする。最大値は取らない。自動更新が有効なら新規セッション起動時に最新へ上がるため、最後に起動したセッションのバージョンがこのホストの現在版を表す
- バージョン部分は Claude Code の CHANGELOG 該当節を新しいタブで開くリンクにする ([DR-0048](./DR-0048-changelog-and-version-links.md) §5)
- 横にリロードアイコンボタンを置き、押すと daemon が PATH 上の `claude` で `claude update` を実行する (§6)。更新結果は `claude --version` の実測で確認する。バイナリは更新されるが、稼働中プロセスへは再起動 ([DR-0028](./DR-0028-session-kill.md) の restart) まで反映されない
- `claude update` 完了後、daemon は `claude --version` を再実行してバージョンと観測時刻を記録し直す。`claude update` の出力はパースしない (kawaz 実測)。`claude --version` 出力は先頭のバージョントークンのみ読む (`2.1.312 (Claude Code)` → `2.1.312`)
- 2 つの情報源は「後に観測した方が勝つ」規則で統合する。最後に起動したセッションの `startedAt` と、daemon が再取得した時刻 (§8 の `observed_at`) を比較し、新しい方を表示する。どちらも無ければ `claude —` とボタンのみ表示する
- 失敗時は `claude update` (または `claude --version`) の stderr 要点 (空でない末尾 1〜2 行、長ければ切り詰め) を GLOBALS のバージョン行の下に短く表示し、次の成功で消す。webui の state にのみ持ち保存しない
- 実行中はボタンを disabled にして「更新中…」を表示する。稼働中プロセスに影響しない操作のため、確認ダイアログは出さない

#### 5.4 userscript

- `userscript: none | enabled | disabled [edit]` の 1 行を置く。`none` は保存なし、`enabled` / `disabled` はこのブラウザでの有効・無効。仕様と op は [DR-0057](./DR-0057-webui-userscript.md) §3 を参照

### 6. op `claude_update` (user role)

- request: `{ op: "claude_update" }`
- response: `{ ok: true, version, exit_code: 0 }` (`version` は再取得した `claude --version` の先頭語)
- error:
  - `bad_request`: user role でない (session role のエージェントにホストバイナリを更新させない)
  - `claude_not_found`: daemon の PATH に `claude` が無い
  - `claude_update_failed`: `claude update` が 0 以外で終了。msg に終了コードと stderr 要点
  - `claude_version_unreadable`: `claude update` は 0 で終了したが、`claude --version` が 0 以外で終了したか先頭語がバージョン形式でない。msg に stderr 要点または出力先頭
  - `claude_update_busy`: 前の `claude_update` が実行中 (同時実行しない)
  - `claude_update_timeout`: `claude update` と `claude --version` の合計が 300 秒 (`CLAUDE_UPDATE_TIMEOUT_MS`) を超過。プロセスグループごと終了する。根拠: native バイナリは 264 MB あり、2 MB/s 回線でも取得に約 130 秒かかるため倍強の余裕を見た。実測 (2026-10-28、この Mac の PATH の `claude`、隔離 daemon から) では最新済み (2.1.312) で取得なしの回が 1.6 秒。取得発生時の実測は新版未配信のため未計測で、300 秒の見積もりを維持する
- 更新所要時間まで応答が遅れるため 2-phase (非同期相関 RPC) にし、同一接続の他リクエストをブロックしない ([DR-0028](./DR-0028-session-kill.md) の `session_kill` と同理由)
- `daemon.log` に 1 行記録する: `claude_update: exit_code=<N> version=<v> [error=<code>]`
- 再取得したバージョンと時刻は daemon メモリにのみ保持する (daemon 再起動で消え、表示は最終起動セッションのバージョンに戻る)

### 7. 接続先候補とリンクに使う名前の規則

既存の `webuiUrlOf` が暗黙に持っていた「先頭をリンク URL に使う」規則を明文化する。新しい config キーは追加しない。

- **候補一覧**: daemon が信頼する Origin から daemon 自身の bind を除き、正当な origin 形式 (`new URL(o).origin === o`) かつ http(s) かつ非 loopback (`localhost`・`127.x.x.x`・`[::1]` 以外) を抽出する。並び順は `CCMSG_HTTP_ALLOW_ORIGIN` → tailscale serve 自動許可 (発見順) → `allowed-origins.json` とし、重複は先出位置を残す
- **リンクに使う名前**: 候補一覧の先頭。`webui_url` と `ccmsg_url` ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §5) にこれを使う。リンク先ドメインを変えたい場合はその Origin を先頭に配置する
- 候補一覧とリンク名は daemon の単一関数から導出する (`webui_url` は一覧の先頭要素)。絞り込みロジックを重複実装しない
- 一覧は起動後にも変化しうる (tailscale 自動許可は非同期、file は書き換え後の次回読込で反映)。webui は接続時の値を受け取る (§8)
- **描画リンクの現在 origin への書き換え**: webui は描画する `<a href>` の origin が候補一覧に含まれる別 origin の場合、origin だけを現在の origin に差し替える (path・query・hash と表示テキストは不変)。エージェントが書く `ccmsg_url` は一覧先頭を指すが、別ドメインで開く端末からは先頭に到達できない場合があるため ([device-access-path](../runbooks/device-access-path.md))。候補外の origin には触れず、`ping` 応答の到着前は何もしない

### 8. daemon から webui への渡し方

- **`ping` 応答に `webui_urls: string[]` (optional) を追加**: 中身は §7 の候補一覧で、`webui_url` はその先頭と一致する。命名は `webui_url` との対応を明示するためで、値は同じく origin (`scheme://host[:port]`)。webui は handshake 末尾で既に `ping` を呼んでいるため往復は増えず、`ccmsg status` でも CLI から確認できる
- **`ping` 応答に `claude_version: { version, observed_at }` (optional) を追加**: daemon が再取得したバージョンと観測時刻 (daemon 時計の epoch ms、`agents` 行の `startedAt` と同単位)。未取得時は省略する
- **更新時の全タブ push**: バージョン再取得時に `ev: "claude_version"` (`{ ev, version, observed_at }`) を `ev: "llm_status"` と同じく user role 購読者へ配信する。操作したタブ・他タブ・他端末の表示が揃って更新される (操作タブは `claude_update` 応答でも同値を受け取る)
- `ping` は user role 以外 (CLI・session role) にも応答する。既存の `httpAllow` 等と同様、ホスト設定・状態の情報であるため返して問題ない
- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) の tool 規約は MCP tool 向けであり、webui の wire には直接該当しない

### 9. SESSIONS のクイックフィルタ

セッション増加に伴い一覧から目的の行を探す負荷が高まった (kawaz 2026-11-21: Files タブにあるようなクイックフィルタが欲しい)。Files タブのファイル名検索と同じ操作感・一致規則で SESSIONS 行を絞り込む。

- **配置**: SESSIONS 本体最上部 (`.session-filter`、`#session-list` の前の兄弟要素)。見出し行は +New・🔍・並び順・↻ で埋まっているため追加しない。本体縦スクロールに対して上端固定 (`position: sticky`) とし、`#session-list` の外に置くことで横スクロールの影響を受けない
- **入力欄**: 全幅 1 行の `type="search"`。placeholder は `Filter sessions by name`、aria-label は「セッションを名前で絞り込む (空白区切りで AND、| で OR、-語 で除外)」。🔍 の Session Search ([DR-0021](./DR-0021-session-search.md)、transcript 中身検索) との区別を placeholder で明示する
- **一致文法**: Files 検索と共通のパーサ (`parseFileSearchQuery`、daemon の `fs_find` でも使用) を使う。空白区切りの組の AND、各組内は `|` 区切りの語の OR (kawaz 2026-11-24)。全組についていずれか 1 語を含めば一致する。各語は大文字小文字を区別しない部分一致
  - `|` 前後の空白は詰めて分割する (`a | b` は `a|b` と同義)。語が残らない組 (`|` のみ等) は無視し、全組が空なら絞り込み無しとみなす
  - `-` は組の先頭に 1 つだけ効き、組全体を否定する (`-a|b` は a または b を含む行を除外)。2 語目以降の先頭 `-` (`a|-b`) は通常文字として扱う
  - `+語` は残りをそのまま 1 語として探す (`+-a` は `-a`、`+a|b` は `a|b`)。`-` / `+` / `|` をリテラル検索するためのエスケープ手段
  - Files 側の「2 文字未満は検索しない」規則は問い合わせ全体 (前後空白除く) の grapheme 数で判定し、語単位には見ない (`a|b` は 3 文字のため有効)
- **一致対象**: 行が表示する識別情報。セッション名 (2 行目、無ければ cwd 末尾・sid 先頭)、repository (`owner/name`)、workspace、branch、cwd、sid 先頭 8 文字のいずれかに語が含まれれば一致する。1 語はフィールドを跨がないが、複数語が別フィールドに一致するのは許容する
  - sid と cwd は画面に出ている範囲のみ対象とする。sid は先頭 8 文字、cwd は repo も ws も無い行 (4 行目に cwd を出す行) に限る。画面に見えない部分で一致すると理由が分からず、また cwd は `…/repos/github.com/<owner>/` のような共通接頭辞で全行一致してしまうため
  - branch は workspace 表示行でも対象に含める。ws 表示は workspace が無ければ branch にフォールバックする (`peerWorkspaceLabel`) ため、具体性も同等である
  - Bookmarks 行は表示する repo/ws (`sessionBookmarkLabel`、接続中は live 値) と、接続中の branch を対象とする
- **除外のみの入力**: `-語` のみで「その語を含まない全行」を残す。Files 検索はリポジトリ全列挙を避けるため除外のみを空にするが、SESSIONS 行は全件手元にあるため制約が不要
- **絞り込み中の区画表示**: Errors・Waiting・Bookmarks・owner ツリーのすべてで一致行のみ表示し、見出し件数も一致件数とする (Bookmarks 件数は一致行が残るディレクトリ数)。一致 0 件の区画と fold は非表示とし、全体で 0 件なら「該当なし」の 1 行を出す
- **キー操作と反映**: Esc で入力欄を空にする (blur しない)。手元照合のため debounce せず入力のたびに即座に絞り込む
- **状態**: 入力文字列は SessionList のコンポーネント state とし、URL・storage には保存しない。リロードで消えるが、別セッションへ遷移しても保持する
- **語の保存** (kawaz 2026-11-24): 頻出クエリを保存しワンクリックで入力欄へ入れられる。SESSIONS クイックフィルタと Files ファイル名検索で共通部品 (`FilterField`) を使う
  - **保存操作**: ⌘Enter (Ctrl+Enter も可、入力送信キーと同じ判定) または入力欄内の `save` ピルで保存する。前後空白を除いた文字列を保存し、空文字列・重複は追加しない。IME 変換中の Enter は無視する
  - **`save` ピル**: 入力があり未保存の語の場合のみ、入力欄枠内の × (クリア) の左に表示する
  - **入力欄の ×**: `type="search"` のままブラウザ標準の × を CSS で非表示にし、自前の × を描く (ブラウザごとの幅差を無くし、`save` ピルを左隣に揃えるため)。空時は非表示で、押すと入力を空にしてフォーカスを維持する。当たり判定は枠高さいっぱい、タッチ端末では横 44px。外枠・高さ・角丸・フォーカス色は標準時と同一に保つ
  - **保存済みピル一覧**: 入力欄の下に保存順で小さいピルを折り返し表示する。各ピルは語ボタンと × ボタンで構成する。語を押すと全文が入力欄に入って即絞り込み、現在入力と同じ語のピルを再度押すと入力を空にする (kawaz 2026-11-24)。× は入力欄を変えず一覧から削除する。誤って消さないよう × は普段隠し、削除の経路は端末で分ける (kawaz 2026-12-14)。現在入力 (前後空白除く) と一致するピルはアクセント背景 (`aria-current`) で強調する
    - **hover できる端末** (`@media (hover: hover)`): × は `opacity: 0` と `pointer-events: none` で隠し、幅は保つ (隣のピルが動かない)。§13 の modifier の属性のどれかが付いている間、または × にフォーカスが当たっている間 (`:focus-visible`) だけ出して押せるようにする。隠れていても Tab では届き、届いたら出る
    - **hover できない端末** (スマホ): × は出さない (`display: none`)。語ボタンを長押しすると (ブラウザが `contextmenu` として報せる) `保存した語「<語>」を消しますか?` を `window.confirm` で尋ね、承諾したら一覧から削除する。hover できる端末の右クリックでは何も起きない。ブラウザの長押しメニューと文字選択は CSS (`user-select: none`、`-webkit-touch-callout: none`) だけで抑える
  - **ピル表示文字数** (kawaz 2026-11-24): 5 文字以下はそのまま、6 文字以上は先頭 5 文字 + `…` (`frontend` → `front…`)。`Intl.Segmenter` の grapheme 単位で数えて JS で切り詰め、絵文字や結合文字を壊さない。全文は `title` とアクセシブルネームに設定する
  - **支援技術とキーボード**: 語と × は別ボタンとし、ラベルは「<語> で絞り込む」(Files は「<語> で検索する」)、「<語> を保存から消す」、`save` は「<語> を保存」、入力欄の × は「入力を消す」(すべて全文を使用)。Tab / Enter / Space で操作でき、押下後に消えるボタン (`save` と ×) の後はフォーカスを入力欄へ戻す
  - **フォーカス維持**: 入力欄にフォーカスがある状態で `save`・×・保存済み語を押しても、既定のフォーカス移動を抑止して入力欄にフォーカスを残す (入力欄のピルと同じ設計、DR-0062 §3)。スマホのソフトキーボードが閉じない
  - **一覧の単位** (kawaz 2026-11-24): SESSIONS は全体で 1 つ。Files はプロジェクト単位で、`repository` があれば `host/owner/name` (別 host の同名 repo と分離)、無ければ cwd で分ける。同じ repository の別 workspace / 別セッションは共有する。cwd はトップバーと同じ解決経路 (`resolveSessionTopbar`: peer → ブックマーク → 検索ヒット → agents 行) を使う。repository も cwd も不明なセッションでは保存 UI を出さない
  - **保存先**: `localStorage` (`storage.ts` の「内容」分類)。SESSIONS は `ccmsg.sessionList.savedFilters` に文字列配列 JSON、Files は `ccmsg.fileSearch.savedFilters` に単一 JSON オブジェクト (`repo:<host>/<owner>/<name>` または `cwd:<cwd>` → 文字列配列) を保存し、最後の語を消したプロジェクトキーは削除する (未使用プロジェクトの自動掃除は行わない)。読込は valibot スキーマで検証し、不正値は空扱い・重複と空語を除去する。同一ページ内の同じ一覧を見る入力欄へは即時同期する。保存・削除は `localStorage` の最新値を読み直してから書き戻し、他タブでの追加を消さない (`storage` event 監視は行わない)

### 10. SESSIONS のセッションを owner → 組 (接頭辞 / repo) → セッションの 1 本の木にする

同一 owner・同一 repo のセッションが分散すると目的の行を探しにくい (kawaz 2026-11-21: owner/repo でフォルディングしたい)。

- **木の構造**: 全セッションを Bookmarks (§11) の下の 1 本の木に、`owner fold → 組 → セッション行` の 3 段で並べる。折りたたみ対象は `owner` と `others` のみで、組は開閉しない。応答中・待機・module 有無・transcript 有無などの状態別区画は廃止する (kawaz 2026-11-21: Active じゃないセッションも claude agents --json に出てくれば補足できるので、Active の段の意味が無い)。ユーザ対応が必要なものだけを木の上の Errors / Waiting に重複表示する (§12)。owner と repo 名は `owner/name` を最後の `/` で分割して得る (GitLab の入れ子 group もそのまま owner になる)
- **組 (owner の直下)**: 「接頭辞の組」または「repo の組」の 2 種。いずれもセッション行をフラットに並べ常時展開する (kawaz 2026-11-21、2026-11-23)
  - repo 名の接頭辞は `^(\w+)(-|$)` の第 1 グループ (`\w` は ASCII 英数字と `_`)。最初の `-` の手前、`-` が無ければ名前全体。該当しない名前 (`.github`、`foo.bar`) は接頭辞なしとする
  - 同一 owner 内に同じ接頭辞を持つ repo が 2 つ以上あれば、それらを接頭辞名の「接頭辞の組」にまとめる。接頭辞の組は repo の組に優先し、その中に repo ごとの子組は作らない
  - それ以外の repo は repo 名の「repo の組」とする
  - 例: `sockat` / `sockat-go` / `sockat-py` / `sockat-rs` → 組 `sockat`。`claude-ccmsg` と `claude-rules-personal` → 組 `claude`。`hyoui` のみ → repo の組 `hyoui`。`ab` と `abc` → 接頭辞が異なるため別々の repo の組。`sockat-go` のみ (セッション複数でも) → repo の組 `sockat-go`。別 owner の `claude-x` と `claude-y` → 組にならない
  - 接頭辞の組内の行は 1 行目の `repo@ws` で repo を示す。repo の組内の行は見出しに repo 名があるため 1 行目から repo を省く
  - クイックフィルタ (§9) 適用中は一致行のみで組を再構築する。一致 repo が 1 つだけになった接頭辞は、その間 repo の組として表示される
- **見出し**:
  - owner 見出しは `kawaz (12)` のようにセッション件数を併記する。組見出しは名前のみ (kawaz 2026-11-21: owner にはカウント、repo 単位は不要)
  - ただしセッションが 1 つだけの repo の組で ws がある場合は、見出しを `claude-ccmsg @main` 形式にし、`@ws` を行 1 行目の ws と同じ配色で出す (kawaz 2026-11-21: 1 個だと行の 1 行目が main ばかりになる)。ws が無ければ名前のみ
  - owner・組・`others` の見出しは通常の文字色とし、サイズと太さを行 1 行目の repo 名に揃える (kawaz 2026-11-21: 見た目の強さは元の owner/repo と同じ)。Errors (danger)・Waiting (warn)・Bookmarks (弱色) とは異なり区分ではなく実体名のため弱色にしない。階層差は字下げと開閉印で表す
- **組見出しのクリック挙動 (開閉しない)**: 組見出しには ▶ / ▼ を付けず開閉状態も持たない (kawaz 2026-11-23: repo 層のグルーピングは fold できなくする、repo の子が 1 つならグループのクリックは子に伝える)
  - **子が 1 つの組**: 見出しをそのセッション行の `<a>` と同じ `sessionHref` のリンクにし、修飾キー・中クリックを含め行と同じ遷移にする。Tab 停止点の重複を避けるため見出しリンクは `tabindex="-1"` とし (支援技術上は `repo @ws` のリンクとして残る)、`cursor: pointer` と hover 背景 (`--surface-hover`) で押下可能と示す
  - **子が 2 つ以上の組**: クリックしても何もしない通常行とし、pointer カーソルも hover 色も付けない
- **選択中セッションの親見出し強調**: 選択中セッション (`currentSid`) を含む owner・組・`others` の見出しに淡いアクセント背景 (`--accent-surface`) を敷く (kawaz 2026-11-21: 選択セッションの親の repo と owner のグループは少しだけ目立つように)。行の選択塗りより弱く文字色は変えない (`@ws` のアクセント文字色と区別するため)。閉じた owner・`others` にも付くため選択先の所在が分かる。Errors・Waiting・Bookmarks には付けない。描画ごとに `currentSid` から導出し、fold 開閉は変更しない
- **閉じた見出しの 🔔🔐 バッジ**: owner・`others` の fold が閉じている間、見出し右に内包セッションの未読 say (🔔) と許可依頼 (🔐) の合計を行と同じ部品・規則 (`rowBadgeKinds`、0 件の種類は非表示) で表示する。見出しは開閉ボタンのためバッジはリンクにしない。絞り込み中は一致行のみ合計する。DOM には常時配置し、展開中は CSS (`details[open] > summary > .session-tree-badges`) で隠すことで開閉時の再描画を避ける
- **repository の無いセッション**: `others` にまとめ、並び替えに関わらず owner 層の最下部に固定する (kawaz 2026-11-21: owner が無いケースは 1 番下に others で)。見出しに件数を出し、中は組を挟まずセッション行を並べる
- **木の中の行表示**: 見出しと重複する情報を 1 行目から省く (kawaz 2026-11-21: ツリーにした場合、owner 表示は無しにして良さそう / repo 表示もなくて良いな、owner と同じで)
  - owner は常に省略する。接頭辞の組内の行は `claude-ccmsg@main` 形式 (repo 名を維持)
  - 子が 2 つ以上の repo の組内の行は repo 名も省き、ws のみ `@` なしで出す (`main`)
  - 子が 1 つだけの repo の組 (ws あり) の行は見出しが `repo @ws` を担うため repo/ws 行を持たず、1 行目要素 (アイコン・prompt cache リング・🔔🔐・旧クライアント印・bg 札・状態札) をタイトル行の先頭へ移し、「アイコン + バッジ + タイトル」と「経過時間・model/effort・sid」の構成にする (kawaz 2026-11-21: アイコンは消さない)
  - repo の組で ws の無い行も空の 1 行目を作らずタイトルを 1 行目へ上げる (場所は見出しで分かるため project path 行は足さない)
  - `others` 内の行は元来 repo を持たない
  - 木の外のフラット一覧 (Errors・Waiting・Bookmarks) は見出しに owner/repo が無いため `owner/repo@ws` を維持する。クイックフィルタ (§9) の照合対象は従来どおり `owner/name` 全体とする
- **行の段組み**: アイコン (・バージョン印) と 🔔🔐 バッジは 1 行目先頭の通常インライン要素とし、2 行目 (タイトル)・エラー文・3 行目 (経過時間・model/effort・sid)・4 行目 (project path) はすべて行左端から開始する。アイコン専用カラムを作って 2 行目以降を字下げしない (kawaz 2026-11-21: セッションアイコンだけ飛び出てるデザインも意味わからん)。Errors・Waiting・Bookmarks も同様
- **Bookmarks は木にしない**: 更新日時順のユーザ管理リストのため、フラット一覧を維持する
- **層ごとの並び替え**: 見出しの並び順 (`prompt` / `name` / `created` / `recent`) はセッション行の基準のまま適用する。組は内包セッションの先頭位置、owner は内包組の先頭位置に並ぶ。実装は並び替え済みセッション行を先頭から走査して初出順に owner・組を配置するだけとし、層ごとの再ソートは行わない (`others` のみ末尾固定)
- **開閉の既定値と保存**: owner・`others` の fold は初期状態で開く。ユーザの開閉操作は `localStorage` (`ccmsg.sessionList.folds`、`storage.ts` の「内容」分類、§11) に保存し、別ウィンドウや再読み込みでも維持する (kawaz 指定)。キー形式は `owner:<owner>` / `others` で、形式外の旧キーは読まずに放置する (削除・書き換えしない)。owner を閉じても待機中・エラー行は上部の Waiting / Errors に表示される (§12)
- **開閉状態は DOM 要素が持つ**: fold は mount 時に 1 度だけ保存値 (無ければ既定値) を `<details>` に渡し、以降は DOM 要素自身が開閉を保持する。一覧の state と同期しないため、開閉クリック (Enter / Space 含む) で再描画が起きず 1 回の操作で確実に開閉する。ユーザ操作は `toggle` イベントで `localStorage` に保存する (初期表示時の同値 `toggle` は書かない)
- **派生値のメモ化**: ツリー構造 (`sessionTree`)・件数・各 fold の 🔔🔐 合計は行データと未読数の変化時のみ再計算し、開閉操作では再構築しない
- **時刻 tick の局所化**: 行 3 行目の経過時間は全行共有の単一 10 秒 interval で表示のみ更新し、一覧・行・木自体は再描画しない (prompt cache リングのみ自身の期限・延命切替時に自要素を更新する)
- **クイックフィルタ (§9) との連携**: 絞り込み中は一致した owner・`others` をすべて強制展開し、絞り込み中の開閉操作は保存しない。入力を空にすると、木と Bookmarks の fold を再生成して保存済みの開閉状態へ戻す。絞り込み中の件数は一致行数を表示する
- **字下げ**: 木のネストは 1 段ごとに行の左右余白と同量 (`--space-8`) 字下げする。390px 幅で崩れないことを確認し、追加の詰め方は実運用後に判断する (kawaz 2026-11-21)

### 11. セッションのブックマーク (SESSIONS の Bookmarks)

ディレクトリ単位でセッションを記録する機能 ([DR-0021](./DR-0021-session-search.md) §2.4 / §3.2) の名称を「ブックマーク」に統一し、SESSIONS の `Bookmarks` 区画 (Errors / Waiting の下、owner ツリーの上) に配置する (kawaz 2026-11-21: pin がここだけ bookmark じゃないの意味ないので bookmark に)。

- **用途**: 終了済みセッションを後から再開するための控え場所。issue ごとに調査したセッションを置いておき、数日後に返信が来たら調査時のコンテキストごと再開する (kawaz 2026-11-21)
- **区画表示**: 見出し `Bookmarks (N)` (N はブックマークしたディレクトリ数) の fold。0 件でも見出しを残し中身を空にする (kawaz 2026-11-21: 横の (0) と ▶︎▼ で空だと分かる)。並び順と行形式 (`owner/repo@ws` のフラット一覧) は維持し、稼働中のブックマークセッションは下の木にも重複表示する
- **既定で閉じる**: 常時展開すると稼働中セッション探索の邪魔になるため既定は閉じる (kawaz: 常時出てると邪魔)。開閉状態は §10 と同じ `localStorage` にキー `bookmarks` で保存する
- **閉じた見出しの 🔔🔐**: §10 と同じ部品で内包セッションの未読合計を表示する
- **クイックフィルタ (§9)**: 絞り込み中は一致があれば展開し、0 件なら区画ごと非表示とする (保存済み開閉状態は書き換えない)
- **用語と識別子**: UI 語彙は「ブックマーク」(TL 項目の ⭐ と統一、見出し `Bookmarks`、☆⭐ の aria-label は「ブックマーク」「ブックマーク解除」)。コードではセッション側へ `session` を冠し (`SessionBookmark`、`sessionBookmarkRows`、`session-bookmarks.ts`、`.session-bookmarks-section`、store の `sessionBookmarks` と action `session-bookmarks/*`)、TL 項目のブックマーク ([DR-0058](./DR-0058-timeline-bookmarks.md)) は既存の無印名 (`bookmark`、`BookmarkRow`、`listed-bookmarks.ts`) を維持する。protocol の 1 セッション分の項目ブックマーク型は紛らわしさを避けるため `SessionItemBookmarks` に改める (型名のみで wire 変更なし)
- **保存キー移行**: 保存先は webui の `localStorage` のみ (daemon・wire に持たない)。キーを `ccmsg.pinnedSessions` (`{ v: 1, pins }` または検索ヒット配列) から `ccmsg.sessionBookmarks` (`{ v: 1, bookmarks }`) へ移行する。起動時に 1 回だけ旧キーを読んで新キーへ書き旧キーを削除する。新キーが既存なら旧キーのみ削除する。旧キーがどの形式でも読めない場合は削除せず console に記録する
- **fold 開閉の保存**: §10 のツリー fold と本区画の開閉は `localStorage` の `ccmsg.sessionList.folds` (fold キー → boolean) にまとめて保存する。未操作の fold は既定値 (木は開、Bookmarks は閉) に従う

### 12. ユーザ対応が必要なセッションを木の上の Errors / Waiting に重ねて出す

状態別区画を廃止した (§10) 後も、ユーザの対応待ちで停止しているセッションが木の中に埋もれないよう最上部に強調表示する (kawaz 2026-11-21)。

- **区画順**: SESSIONS 本体の上から `Errors (n)` → `Waiting (n)` → `Bookmarks (n)` (§11) → owner ツリー (§10) → `others`
- **対象と表示**: `Errors` は harness の API エラーで turn 停止中のセッション、`Waiting` は Claude Code がユーザ操作待ちダイアログを出しているセッション (`sessionStatus` の `error` / `waiting`)。木にせず現在の並び順でフラットに並べ、行形式は Bookmarks と同じく `owner/repo@ws` とする
- **重複表示**: 対象行は下の木にも残す。Errors / Waiting は木からの抜き出し写しであり、木の配置を揺らさない
- **開閉挙動**: 0 件なら見出しごと非表示。1 件以上になって現れるたびに開いた状態で出す。表示中にユーザが手動で閉じることはできるが、その状態は保存しない (`localStorage` に書かない)。次回 0 件から再出現したら再び開いて出す。以前閉じたことで新規の要対応セッションを見落とさないためである
- **行の強調**: 待機中の行は間欠的な跳ねアニメーション (`prefers-reduced-motion` で停止)、エラー行は停止理由テキスト (danger 色) を出す。いずれも Errors / Waiting 内でも木の中でも同じ見た目とする。見出し色は Errors が danger、Waiting が warn。同時発生時に動きで区別できるよう、エラー行には跳ねアニメーションを付けない
- **選択中の行**: 同一セッションが上部区画 (Errors / Waiting / Bookmarks) と木の両方に出る場合、選択塗り (accent 面) は木の本来の行だけに付け、上部区画の行は accent 枠線のみ (文字色不変) とする
- **クイックフィルタ (§9)**: 絞り込み中は一致行のみで件数を数え、0 件なら非表示とする

### 13. 押している modifier を `:root` の属性で示す

- Cmd (Meta)・Shift・Ctrl を押している間、`document.documentElement` に `data-mod-meta` / `data-mod-shift` / `data-mod-ctrl` が付く。部品は CSS の属性セレクタ (`:root[data-mod-meta] .x`) だけで「modifier を押している間」の見た目を書く。属性は継承プロパティを変えないので、セレクタが当たる要素だけが変わる
- 実装は `modifier-attrs.ts` の `watchModifiers`。アプリの起動時 (`main.tsx`) に 1 回だけ呼ぶ。window の `keydown` / `keyup` のイベントの `metaKey` / `shiftKey` / `ctrlKey` を読んで属性を合わせ、キーの押下を自前で数えない
- 押したまま別のウィンドウへ移ると `keyup` が来ないため、window の `blur` と `visibilitychange` (ページが隠れた時) で全部外す
- 入力欄 (`input`・`textarea`・`select`・contenteditable) にフォーカスがある間は付けない (文字入力中の Shift でちらつかせない)。フォーカスが入力欄に入った時 (`focusin`) も外す
- 使っている部品: §9 の保存した語の ×

## Alternatives Considered

| 案 | 不採用理由 |
|---|---|
| グローバルヘッダに endpoint とバージョンを置く | スマホでヘッダ幅が不足する (kawaz) |
| 区画部品に「上寄せ / 下寄せ」prop を持たせる | 配置はサイドバーレイアウトの責務であり部品の責務ではない (kawaz) |
| 見出しボタンの click を `stopPropagation` で止める | ボタンごとの止め忘れリスクが残る。兄弟要素にすれば構造上不要になる (kawaz) |
| 1 区画を開くと他が閉じる排他アコーディオン (`<details name>` 等) | SESSIONS を見ながら GLOBALS を開くなど同時展開が必要 (kawaz) |
| 区画を `<details>` / `<summary>` にしボタン群を summary 外に重ねる | 閉じた `<details>` は summary 以外を描かないため重ね配置が必要になり DOM 順と視覚順がずれる。summary 内に入れると対話要素の入れ子になる (§2) |
| 全区画の開閉状態を `sessionStorage` / `localStorage` に保存する | §1 の初期表示規定が効かなくなる。`localStorage` はウィンドウ間にも伝播する |
| 区画名を Folder / Section / Panel にする | Folder は Files/workspace ([DR-0026](./DR-0026-vscode-workspace-section.md))、Section は `.session-section`、Panel はサイドバーフォームと衝突する |
| 接続先候補を新しい config キー (`webui_endpoints` 等) で持つ | 信頼 Origin 一覧と二重管理になり、未信頼 Origin が混入しうる (kawaz: キーを足さない) |
| 候補一覧を `hello` 応答や新規 op で渡す | `hello` は user capability の置き場であり、`webui_url` (`ping`) と一覧が分断される。新規 op は往復が増える |
| Origin 切替時に `localStorage` 等を引き継ぐ | origin で閉じるのが自然であり、origin 間受け渡し機構は不要 (kawaz) |
| 稼働セッションのプロセス版最大値を Claude Code 版として出す | 自動更新下では新規セッションが最新で起動するため、最終起動セッションの版で足りる (kawaz 2026-10-28) |
| 配布最新版を daemon が外部問い合わせする | §5.3 の update ボタンと `claude --version` で完結でき、外部問い合わせ・失敗・キャッシュ管理を持たずに済む (kawaz 2026-10-28) |
| `claude update` の出力をパースしてバージョンを得る | 出力は人間向け表示用であり、`claude --version` で直接取得できる (kawaz 実測) |
| 更新版を `claude_update` 応答と `ping` のみで返し push しない | 他タブ・他端末の GLOBALS が再接続まで古い版のまま残る (kawaz 2026-10-28: 全タブへ push する) |
| 更新版を `ev: "agents"` に載せる | `agents` はプロセス単位の記録でありホストバイナリ版とは性質が異なる。update 時に `agents` は変化せず発火契機も合わない |
| クイックフィルタ入力欄を SESSIONS 見出し行に置く | 見出し行は 4 ボタンで詰まっており 390px 幅で入力欄を確保できない |
| クイックフィルタを fuzzy 一致にする | Files 検索と一致規則が分裂し、同じ見た目の入力欄で挙動が食い違う |
| 一致 0 件の区画も見出し `(0)` で残す | 読み飛ばす行が増えて絞り込み結果の見通しが落ちる |
| 状態別区画 (Active / No module / ccmsg 未起動 / No transcript) を残し各区画内に木を置く | 同一 owner・repo が状態別に分散し探索場所が増える。稼働状態は live dot と経過時間で十分判別できる (kawaz 2026-11-21) |
| Errors / Waiting 行を木から除外する (重複させない) | 状態変化のたびに木から行が消えたり戻ったりして、repo 内での定位置が失われる |
| Errors / Waiting の開閉を `localStorage` に保存する | 一度閉じると後から停止した別セッションまで隠れてしまう |
| 開閉状態を一覧 state で管理し click で `open` prop を制御する | click 内の state 更新による microtask 再描画がブラウザの開閉より先に走り、ブラウザ開閉で打ち消されて初回クリックが効かない。また開閉のたびに一覧全体 (200 セッションで約 1300 コンポーネント) が再描画される |
| 閉じた見出しの 🔔🔐 を行バッジと同じリンクにする | 見出し開閉ボタン内の入れ子操作になり (§2)、複数セッション合算のため単一遷移先も決まらない |
| owner / repo の並びを層ごとに再ソートする | 並び替え済み行の初出順で同一結果が得られ、層ごとの再ソートは基準との不整合リスクを増やす |

## Consequences

- Status タブから daemon バージョン行 (`.status-daemon-version`) が削除され、Status タブはセッション固有情報のみになる
- サイドバーの一覧段は 1 本の縦スクロールから区画ごとの個別スクロールへ変わる
- 縦積みレイアウト (フォーム上・一覧下) の既定一覧高さ (`SIDEBAR_LIST_DEFAULT_PX`) は 255px。GLOBALS の区画が下に並ぶ分を足し、2 行 + 3 行目の一部が見える高さにする (390×844 実測: 上端から 1 行目 71px、行ピッチ 59px、[findings](../findings/2026-10-28-dr-0043-verify.md)。SESSIONS 本体下は GLOBALS の区画と余白で 43px、[DR-0076](./DR-0076-remove-room-code.md))
- リンク URL は Origin 設定の並び順で決まる規則が明文化された。tailscale serve 自動許可は file Origin より前に並ぶため、tailscale serve 稼働中は file Origin を先頭にできない (`CCMSG_HTTP_ALLOW_ORIGIN` は先頭に置けるが、env 無しで再起動されると消える、`origins-file.ts` 冒頭)
- protocol は op `claude_update`、`ping` 応答の optional field 2 つ (`webui_urls`、`claude_version`)、stream event 1 つ (`ev: "claude_version"`) が増える。未知のクライアントは `v.object` で field を無視する
- daemon にホストの Claude Code バイナリ更新機能が入る (user role 限定、稼働プロセス無影響、次回起動セッションから反映)
- 自作コンポーネントカタログ ([DR-0031](./DR-0031-webui-design-tokens-and-catalog.md)) に `SidebarFold` を追加する
- 退行防止のテスト観点:
  - SESSIONS 見出しの 4 ボタンそれぞれを押しても区画が開閉しない
  - 開閉要素の子孫に button / a / input が存在しない
  - 初期表示は SESSIONS のみ開で、開閉操作後に再読み込みしても初期表示に戻る (GLOBALS を除く)
  - `webui_url` が候補一覧の先頭と常に一致する (loopback のみ・空・重複・file のみの各ケース)
  - 候補に loopback と http(s) 以外が含まれない
  - Origin 切替で path・query・hash が変わらず origin のみ変わる
  - `claude_update` は user role 以外を拒否する
  - 再取得バージョンは `claude update` 出力ではなく `claude --version` 先頭語から読む
  - 再取得バージョンは `ev: "claude_version"` で他タブにも配信される
  - 表示バージョンは最大値ではなく後に観測した方 (最終起動セッション / 再取得時刻)
  - クイックフィルタ入力欄は `#session-list` の外にあり、空入力で全行表示に戻る
  - sid 先頭 8 文字以降や、repo/ws 表示行の cwd のみに一致する語ではヒットしない
  - Esc で入力が空になり全行が戻る
  - 木の並びはソート基準の初出順に従う (recent なら owner・repo とも最新順)
  - Bookmarks は木にしない
  - 子 1 つの repo の組は ws ありなら見出し `repo @ws`・1 行目 repo/ws なし、ws なしなら見出し名前のみ。子 2 つ以上は見出し名前のみ・行は ws のみ
  - 選択セッションを含む owner・組・`others` の見出しのみ強調され、選択変更で fold 開閉が変わらない
  - 接頭辞の組は同一 owner 内に 2 repo 以上ある場合のみ形成され、`ab` と `abc` は組にならない
  - 閉じた見出しの 🔔🔐 は内包合計で 0 件種別は非表示、展開中は非表示、リンクでない
  - 閉じた owner は再 mount 後も閉じている。組は開閉状態を持たず、子 1 つの見出しは `tabindex="-1"` のリンク、子 2 つ以上は非インタラクティブ。絞り込み開始・終了・絞り込み中操作で保存状態が変わらず、解除で保存状態へ戻る
  - fold 開閉と時刻 tick では経過時間表示以外を再描画しない

## 関連

- [DR-0020](./DR-0020-session-status-tab.md) — Status タブ。Addendum 2026-10-25 のプロセスの版
- [DR-0028](./DR-0028-session-kill.md) — セッションの終了・再起動は Status タブの危険ゾーンに置く
- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) §5 — `ccmsg_url` (= `webui_url`)
- [DR-0005](./DR-0005-webui-frontend-architecture.md) — webui のコンポーネントの器
- [DR-0031](./DR-0031-webui-design-tokens-and-catalog.md) — 自作コンポーネントカタログ
- [runbook device-access-path](../runbooks/device-access-path.md) — 端末ごとの接続先
- [webui-url-grammar](../design/webui-url-grammar.md) — URL が画面状態の正本
