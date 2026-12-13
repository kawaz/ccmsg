# DR-0024: 触ったファイルセクション (セッションが transcript で触ったファイルの表示)

Status: Accepted (kawaz が仕様を直接指定)
Date: 2026-07-17
Sponsor: kawaz

## 1. 背景

セッションが Read / Write / Edit で触ったファイルを webui で閲覧したい。ただし cwd (containment root) の外を自由にブラウズさせるのではなく、**セッションが実際に触ったファイルのリスト**に限定する (kawaz 明示)。

## 2. 仕様 (kawaz の指定)

- Files ツリーの「お気に入り」「ワークスペース」に続く第 3 セクションとして **「触ったファイル」** を追加する (セクション構成と並び順は DR-0026 §4)
- 内容: そのセッションの transcript から Read / Write / Edit (+ NotebookEdit) の tool call `file_path` を抽出した重複除去済み一覧。containment root 内のファイルも含む (§3.3)
- クリックでファイルビューアに表示する (root 外の読み出しは「触ったファイルリスト」への containment に相当する認可 — §3.2。root 内は既存の `fs_read` を使う)
- **お気に入り追加対応**: 同セクションにも ★ トグルを配置する
- **セクションごとの横スクロール**: root 外のファイルはフルパスで幅が溢れるため、セクション単位の横スクロールを付ける。既存ツリー (深いディレクトリや長い名前で右側が隠れる既知問題) にも同様に適用する

## 3. 設計

### 3.1 抽出 (daemon)

- `session_status` (DR-0020) の transcript fold に相乗りし、`touched_files` として返す。tool call (`Read` / `Write` / `Edit` / `NotebookEdit` / `MultiEdit`) の `input.file_path` / `notebook_path` を抽出し、realpath 正規化 (§3.2 の `canonicalizeExternalPath`) を行う
- containment root 内のパスは **root 相対** (先頭 `/` なし。`fs_read` と Files ツリーが使う表記)、root 外のパスは **絶対パス** で返す。root 自身はツリーの頂点でありファイルではないため除外する。これにより webui の既存規約 (相対 = root 内で `fs_read`、絶対 = それ以外) がそのまま判別に使え、symlink 経由の cwd 等を webui 側で realpath し直す必要がない
- 逐次 push は `session_status` の既存基盤に相乗りできるなら乗せる (実装時判断)

### 3.2 読み出し認可 (重要)

`fs_read` の containment は root 配下限定のまま維持する。root 外ファイルの読み出しは、**「そのセッションが触ったと transcript に記録されているパス」の集合に限定**して許可する新しい認可面 (allowlist ベース) を設ける。

- **allowlist の対象**: `touched_files` の**絶対パスの項目のみ** (`externalReadAllowlist`)。root 内の項目は既存の `fs_read` で開けるため allowlist に入れない (認可面を必要以上に広げない)。任意パス読み出しには絶対に広げず、symlink escape は realpath で検査する (既存 `fs-access` の流儀)
- **登録側・リクエスト側での正規化統一**: 両方で同一関数 (`canonicalizeExternalPath`) を通す。allowlist は完全一致集合であるため、片側だけ realpath すると同一ファイルの 2 通りの表記 (例: transcript の `/var/...` と realpath の `/private/var/...`) が一致せず、webui が表示したリンクが 403 になる
- **登録結果の固定 (`pinnedCanonicalizer`)**: 登録側はそのパスを最初に canonicalize した結果で固定 (pin) し、リクエスト側は毎回その時点で canonicalize する。これにより、登録後に先祖ディレクトリやファイル自身が symlink に差し替えられても、別 realpath に解決されて弾かれる (登録側まで毎回再解決すると差し替え先が allowlist に入り読めてしまう)
  - **固定の単位**: sid ごとの「transcript が名指したパス (normalize 済み) → 最初の canonical」を daemon がメモリに保持する
  - **live / 非 live の共有**: live の fold と、非 live セッション (module の run が未接続) の一回走査は同じ sid の固定値を共有する。走査のたびに allowlist を再構築する非 live セッションでも「最初に解決した先」で許可する。live 化時のキャッチアップ、非 live 化後の走査、hello で cwd / repo_root / transcript が変わった際の再走査でも固定値を使い、再 canonicalize しない
  - **追記パスの扱い**: transcript が伸びて新しいパスが現れた時は、その新パスのみ現時点で canonicalize して追加する。既存の固定パスは変更しない
  - **sid ごとの分離**: symlink 差し替え後に同じパスを名指した別セッションは実際に差し替え先を読んでいるため、そのセッションには差し替え先が触ったファイルとして扱われる
  - **保持と上限**: 固定値はセッション終了後も破棄しない (走査で応答する非 live セッションにこそ必要)。daemon の生存中、最近使った 512 セッション分まで保持する (`MAX_PINNED_SESSIONS`)。1 セッションあたり数百件・数十 KB 規模であり、過去セッションを多数表示した daemon のメモリ無制限増加を防ぐ
  - **上限落ち・再起動後**: 上限から溢れたセッションや daemon 再起動後は、次回読み取り時に canonicalize し直して固定する (live fold が再起動後のキャッチアップで再解決するのと同じ性質であり、「daemon が最初に解決した時点」より前の差し替えは防がない)
  - **同一セッションでの差し替え後再読**: 同じセッションが symlink 切替前後に同じパスを読み直した場合も、許可されるのは最初の解決先のままとなる

### 3.3 webui

- FileTree に第 3 セクション「触ったファイル」を追加する。グループ順はワークスペース節と同じ (カレントプロジェクト = cwd の folder が先頭、次に各 workspace folder、最後に `others`。DR-0026 §4)。各行は folder 内相対パス (`others` はフルパス) + ★ とし、クリックで FileViewer を開く (root 内は `fs_read`、root 外は §3.2 経由)
- **カレントプロジェクトのグループには Read 由来 (`origin: read`) を表示しない**: 自プロジェクトの読み込みは作業の大半を占め、並べると編集ファイルが埋もれるため。他グループ (workspace folder・`others`) では Read 由来も表示する
- **グループ見出しの見た目**: ワークスペース節の folder 行と同じ部品 (キャレット + フォルダアイコン + 名前) と同じインデントで描画し、中の行はその folder の子と同じ 1 段下に配置する
- **選択と reveal の分離**: 触ったファイル (とお気に入り) の行から選択した時は、ワークスペース節を動かさない
  - 行リンクに `?section=touched` (お気に入りは `?section=favorites`) を付与する。この選択では選択中ファイルの祖先の自動展開・スクロール (reveal) を行わず、選択状態も選んだセクションの行のみに付ける
  - `section` なしの選択 (ワークスペースの行・Timeline のリンク・直接 URL・検索結果) では reveal を行い、選択状態はワークスペースの行のみに付ける (同一パスが複数セクションで光ると現在位置を見失うため、ハイライトは常に 1 セクション)
- セクションごとに `overflow-x: auto` を適用する (既存セクションにも適用、スクロールバーは非表示)

## 4. Phase 分割

| Phase | スコープ |
|---|---|
| Phase 1 | daemon: 抽出 + allowlist 読み出し認可 + テスト (敵対テスト: allowlist 外 / symlink) |
| Phase 2 | webui: 触ったファイルセクション + 横スクロール + ★ |

## 4.1 Addendum: `! <cmd>` の persisted-output サイドカー (kawaz TL-Q1 = a, 2026-07-29)

30KB 超の `! <cmd>` 出力を Claude Code が退避するサイドカーファイル (transcript の隣の `<sid>/tool-results/*.txt`) のパスも allowlist に含める。抽出元は transcript の `<persisted-output>` スタブ本文の `Full output saved to:` 行とする。

- **信頼モデル**: §3.1 の既存エントリと同一。transcript 自身が名指した絶対パスを 1 件だけ完全一致で許可する (ディレクトリ付与・prefix 付与なし)。読み出し認可は §3.2 の `fs_read_external` をそのまま通り、realpath 再検査も同一
- **スタブ判定**: **`<bash-stdout>` の中身全体がスタブであること** (先頭・末尾 anchor) を要求する。通常出力はそのまま `<bash-stdout>` に載るため、コマンド出力中の断片で任意パスが allowlist に入るのを防ぐ。全体がスタブになるよう自分で `echo` したユーザは、`! <cmd>` で直接読める範囲を自分に許可しただけで権限は増えない
- **webui**: 無変更。bash カードの「全文を別タブで開く」リンクは元から実在プローブで gate されているため、allowlist 化により自然に有効化される

## 4.2 Addendum: file 系 attachment と由来別グループ (kawaz)

TL が file 系 attachment (`edited_text_file` / `file`) の本文を Read カード同様にプレビューし、そのパスから Files を開けるようにするため、attachment 行が名指す絶対パスも allowlist に加える。

- **信頼モデル**: §3.1 / §4.1 と同一。transcript 自身が名指した絶対パスを 1 件、完全一致で許可する。対象 attachment type と path フィールドは**明示テーブル** (`ATTACHMENT_PATH_FIELD`) で管理する (未知 type の path らしき field を総なめすると中身を見ないまま認可面が広がるため)。テーブルに無い type は TL には表示されるが Files から開けないだけとする
- **`touched_files` の形式と `origin`**: `{ path, origin }` の配列とする。`origin` は `read` (Read と §4.1 のサイドカー) / `edit` (Write / Edit / MultiEdit / NotebookEdit) / `attachment` (file 系 attachment) で、**表示専用** (webui がカレントプロジェクトのグループから `read` を除外するために使う)。認可は `origin` を見ない
- **重複時の優先順位**: 複数の由来が同じパスを指した場合、`edit` > `read` > `attachment` の順で 1 つを採用する (編集したファイルが Read で隠れないようにし、到着順に依存させない)。allowlist を origin ごとのフィールドに分割しないのは、消費側が union を忘れて「TL に出るのに Files で 403」となる事故を防ぐため

## 4.3 Addendum: daemon が書いたファイル (DR-0081)

Timeline の dump のダイアログで daemon が書いたファイル (`session_dump_file` の dump と、`session_dump_adjust` の調整後のファイル) も、その sid の allowlist に加える。書き出し先はセッションのプロセスの `TMPDIR` か、それが分からない時はユーザーの一時ディレクトリで、root の外になりうる。

- **信頼モデル**: daemon 自身が書いて、その sid のクライアントに答えたパスを 1 件、完全一致で許可する (ディレクトリ付与・prefix 付与なし)。同じディレクトリの他のファイルは許可しない。dump は `session_dump_file` を送った sid、調整後のファイルは入力の dump の sid に付く
- **正規化**: 書いた時に `canonicalizeExternalPath` で 1 度だけ解決して固定する (§3.2 の固定と同じ。後で symlink に差し替えられたら別の realpath になり弾かれる)
- **置き場と寿命**: `SessionStatusStore.writtenFiles` (sid → 固定したパスの集合) に daemon のプロセスの間だけ持つ。`externalReadAllowlist` が `touched_files` の絶対パスと合わせて 1 つの集合にして返すので、`fs_read_external`・`fs_serve`・`fs_stat_batch` 等の外部ファイルの判定はどれも同じ集合を見る
- **`touched_files` には載せない**: セッションが触ったファイルではないため、Files ツリーの「触ったファイル」には出さない。開く入口は dump のダイアログのリンク

## 5. 関連

- kawaz (仕様全文)
- DR-0008 (`fs_list` / `fs_read` containment) — 認可の基盤
- DR-0020 (`session_status` fold) — 抽出の相乗り先
- DR-0081 (Timeline の dump のダイアログ) — §4.3 の daemon が書くファイル
