# DR-0075: webui のブラウザの履歴の積み方 (既定は push、同じ Timeline の中の変化と自動の正規化は replace、サイドバーのパネルの開閉は URL に載せない、Files の編集は URL を分けて push)

- Status: Accepted (2026-12-08、kawaz 裁定 NAV-Q0〜Q4 と追加の裁定) — ✅ 実装済み (`packages/webui/src/client/navigation.ts` の `navigate` の listener (`isSameTimeline`、表示中の URL への遷移、`/s/<sid>` への戻る / 進む)・`currentEntryIsNewArrival`・`currentEntryId`・`backOrReplace`、`sidebar-panel.ts`、Files の編集の `?edit=true` (`locator.ts`、`FileViewer.tsx`)、呼び出し元は §「実装」の表)
- Date: 2026-12-08

「Decision」は kawaz の裁定 (NAV-Q0 の原文とその訂正、NAV-Q1〜Q4 の選択、追加の裁定の原文) をそのまま記載したもの。「統括の解釈」は、裁定を実装の方針に置き換えるために統括が決めた点。「裁定から決まらなかった点の扱い」は、裁定の文言と統括の解釈のいずれからも決められなかった点について、実装時に採用した扱い。

## Context

調査は [findings 2026-12-03-navigation-history-audit](../findings/2026-12-03-navigation-history-audit.md) (全遷移箇所の棚卸し #1〜#38 と実ブラウザの観測)。

- 積み方を決める箇所が 2 層あった: 呼び出し元が `pushNavigation` / `replaceNavigation` を選ぶ層と、`navigation.ts` の `navigate` の listener が URL の形から「同じセッションのタブの切替」「同じ Timeline のフィルタの切替」とみなした push を取り消し、replace で再発行する層 (findings の「`navigate` の横取り」4: `isSameSessionTabChange`・`isTimelineFilterChange`)
- 後者が原因で次の不具合が起きていた
  - R1: Timeline の Read / Write / Edit のパス・添付・本文のパス・コメント箇所のリンク、Files / Status から押したバッジまでタブの切替とみなされて replace になり、Timeline に「戻る」で戻れない
  - R2: タブの切替の replace が、直前に push したファイルのエントリを上書きする
- listener と無関係の不具合が 2 つあった
  - R3: 戻る / 進む (traverse) で到達したエントリを、自動の復元 (path なしの Files で最後のファイルを復元する) が replace で書き換え、同じ URL のエントリが 2 つ続く
  - R4: 存在しない対象の取り消しを traverse にも適用し、「戻る」が無反応になる
- タブの切替を replace とした 2026-07-26 の URL 設計の裁定は、同じ文書で「戻る / 進む」の用途に Timeline と Files の往復を挙げており、矛盾していた (NAV-Q1 の前提)
- サイドバーのパネル (新規セッション・Session Search) の開閉は `sb.panel` として URL に載り、開閉のたびに履歴を書き換えていた

## Decision

### 1. 方針 (NAV-Q0、kawaz 2026-12-08)

> 基本履歴を積む。
>
> replaceするのは不要なケースが出てくるたびに足していくで。
> - TLのスクロール位置やフィルタクエリ等の変化はreplace履歴を積む必要ない。
> - Filesの単一ファイルでのpreview/code/edit/スクロールとかはreplace
> - Filesのdir/file選択はreplace
> - サイドバーの出る出ないっとかのスイッチは覚える必要ない(もともとURL関係しないか?)
>
> とりあえずこれくらい。

訂正 (kawaz 2026-12-08、上の「Filesのdir/file選択はreplace」について):

> pushの間違い。

### 2. セッションのタブ (Timeline / Files / Status) の切替 (NAV-Q1)

a: `push` (戻るで前のタブに戻れる)。

### 3. サブエージェントの Timeline の見出しの「呼び出し元に戻る」 (NAV-Q2)

b: 現行のまま `push`。

### 4. サイドバーのパネル (新規・検索) の開閉 (NAV-Q3 と追加の裁定)

NAV-Q3 の選択は b (開閉とも `replace`、履歴に積まない)。

追加の裁定 (kawaz 2026-12-08、NAV-Q0 の「サイドバーの出る出ないっとかのスイッチは覚える必要ない」の補足):

> そもそもこれにURLをつける意味がわからんのだが、stateの違いとかlocalStorageの変化とか程度であってURLいらんだろってこと。

検索の語や検索結果の状態について (kawaz 2026-12-08):

> これは開閉の話とは関係ないだろ。

### 5. 使用量 (`/usage`) の期間と日数の切替 (NAV-Q4)

b: 現行のまま両方 `push`。

### 6. Files の編集 (追加の裁定、kawaz 2026-12-08)

> コードとプレビューも同じ。URLいらんだろっていう。edit は分けてpushするで良いかもしれん。

> そもそも1文字でも編集したら枠のいろがかわるとかすりゃいいんじゃねーの？

## 統括の解釈 (2026-12-08)

1. **既定は push**: 場所の移動は push とし、`<a href>` は既定の遷移のまま push で入る。`/usage` のタブ (#16) も NAV-Q1 に揃えて push。Files 内でのファイルの選択 (NAV-Q0 の訂正。ツリーのファイル #2、新規ファイルの作成後 #3、Files 内の検索結果・「もしかして」・Markdown プレビュー内のファイルのリンク #35)、別のタブ・別の画面から Files のファイルを開くリンク (#25〜#28)、Files / Status からフィルタ付きの Timeline へ移動するバッジ (#30) は場所の移動のため push
2. **同じ Timeline の中の変化は replace (1 か所で適用する規則)**: NAV-Q0 の「TLのスクロール位置やフィルタクエリ等の変化」は、操作の種類ではなく「遷移の前後が同じ Timeline (同じ sid の、同じエージェントの Timeline。セッション自身の Timeline も 1 つの Timeline) で、位置・`filter`・`seek` のみが異なる」ことで定義する。この規則は遷移の前後の URL のみで定義され、操作の種類の推測を含まないため、`navigate` の listener で `<a>` の既定の遷移とプログラムからの遷移の両方に適用する (リンクごとに配線すると、配線していないリンク (フィルタ中の Timeline のタブ、エージェント一覧の main、表示中のセッション自身の検索結果) で push になる)
   - 撤去した書き換え (横取り 4) との違い: 撤去した `isSameSessionTabChange` は「同じセッションの中でタブが変わる遷移」を replace にしたため、Timeline から Files へのリンクまで巻き込んだ (R1)。この規則は、タブが変わる遷移・別のセッション・サブエージェントの Timeline との間の移動・Files / Status からの移動を対象にしない
   - 移動先が表示中の URL と同一の場合は、遷移を発生させない (履歴を積まず、読み込み直さない)。押した操作の URL 以外の処理 (コメントの選択など) はそのまま実行する
3. **その他の replace**: Files の単一のファイル内のプレビューとコードの切替とスクロールは URL に載らない (編集は 7)。自動の正規化・復元 (ファイルのパスの正規化 #4、path なしの Files の復元 #5、Timeline の位置の `head` への復帰 #7、`/s/<sid>` の直接のオープンの復元 #21) は replace。検索結果からの resume (#14) は NAV-Q3 に揃えて replace
4. **自動の復元・正規化は新規の到達時のみ**: push / replace で新規に到達したエントリでのみ実行する。traverse とリロードで到達したエントリは書き換えない (リロードは、到達時に書き換え済みのエントリを再度読むのみであるため)。到達の種類はエントリ (key) 単位で記録し、replace はエントリの到達の種類を引き継ぐ (戻る / 進むで到達したエントリの URL をパネルの開閉や位置の選択で書き換えても、戻る / 進むで到達したエントリのまま)。到達の種類は `locator/changed` と同じ経路で store に届き、復元・正規化はそれに依存して動く。文書の最初の読み込みは `navigation.activation` の種類で判定する (リロードと文書をまたぐ「戻る」では書き換えない。`/s/<sid>` も移動先へ書き換えず、そのセッションの Timeline を表示する)。非同期の処理 (`seek=true` の読み込みなど) の完了後に URL を変更する場合は、完了の時点で開始時と同じエントリを表示中であることを確認する。`seek=true` の位置が見つからず URL を残した場合は、同じ位置での読み込みと末尾への移動を繰り返さない
5. **R3・R4 は不具合として修正する**: 4 で R3 を修正する。存在しない対象の取り消しは traverse に適用せず、エントリに着地して「見つからない」を表示する (R4)。`/s/<sid>` に戻る / 進むで着地した状態では、現在地の判定は URL ではなく表示中の画面 (そのセッションの Timeline) で行い、そこから別のセッションへ移る時は最後に見ていた画面の記録を上書きしない
5. **R3・R4 は不具合として修正する**: 4 で R3 を修正する。存在しない対象の取り消しは traverse に適用せず、エントリに着地して「見つからない」を表示する (R4)
6. **サイドバーのパネル**: 4 の追加の裁定は NAV-Q3 を置き換え、適用の範囲はパネルの開閉の状態 (どのパネルが開いているか) のみとする。検索の語や検索結果の状態は対象にしない。開閉の状態は store が持ち、サイドバーの表示 / 非表示・ペインの開閉と同じく、ウィンドウごとの状態として sessionStorage に記録する。開いても履歴にエントリを追加しない。検索の語・起動フォームの初期値 (`sb.search`・`sb.<field>`) は URL での保持・履歴の積み方・listener の持ち越しを変更しない。開閉と `sb.*` は次の 2 つの規則で結び付ける
   - **パネルを閉じる時** (トグル・×・別のパネルへの切替): そのパネルに属する `sb.*` (検索のパネルなら `sb.search`、起動のパネルなら起動フォームの各項目) を、現在のエントリの URL から replace で削除する。エントリは追加しない。閉じたパネルの値が URL に残って次の遷移に持ち越されることと、「+ 新規」で開き直した起動フォームが前の fork 元を引き継ぐことを防ぐ。「+ 新規」のトグルで起動のパネルを開く時も、URL に残っている起動フォームの項目を同じく削除し、空のフォームで開く。検索のパネルは、URL に `sb.search` があればその語で開く
   - **持ち越し**: リンクの遷移で持ち越すのは、開いているパネルに属する `sb.*` のみとする。パネルが閉じている時は持ち越さない
   - **`sb.*` の付いた URL に新規に到達した時** (文書の最初の読み込みと、push / replace での到達): パネルが閉じていれば、その値が属するパネルを開く (起動フォームの項目があれば起動のパネル、`sb.search` があれば検索のパネル)。開いているパネルと異なるパネルの値のみを持つ URL に到達した場合 (resume、直接の表示) は、その値のパネルに切り替える (この場合のみ)。`sb.*` 付きの URL を直接開いた場合と、resume の遷移で、対応するパネルが表示される。listener が持ち越しのために出し直した遷移と、パネルを閉じる時の削除の遷移では、パネルを開閉しない。戻る / 進む・リロードで `sb.*` 付きのエントリに着地した場合は、パネルの開閉の状態を変更しない (閉じていれば閉じたまま。値は URL にあり、開いた時に使用される)
7. **Files の編集 (6)**: コードとプレビューの切替は URL に載せない (変更しない)。編集の画面は固有の URL (`?path=` に `edit=true` を加える。ページ固有 query の `seek=true` と同じ形) を持ち、編集の開始は push とする。編集の URL を直接開いた場合・リロードした場合は編集の画面で開き、編集できないファイル (先頭のみ読めたもの、バイナリ、画像として表示するもの) は閲覧として表示する。編集中かどうかの正本は URL とし、未保存の内容は DR-0051 §9 の下書きが保持する
   - 保存・キャンセルで編集を終えた時は、直前の履歴のエントリが同じファイルの閲覧であれば `navigation.back()`、そうでなければ (編集の URL を直接開いた場合など) 閲覧の URL に replace する。保存の応答を待つ間に別の場所へ移っていた場合は、保存の完了と下書きの削除のみ行い、編集を終える遷移はしない
   - 下書きは最初の変更で作る。読んだ本文は編集の画面の初期値としてのみ使い、変更の無い編集は下書きを持たない (保存・キャンセルの後に下書きが作り直されることはない)
   - 未保存の下書きがあるファイルを閲覧で表示している間は、「編集」のボタンを未保存の表示と同じ `--warn` の系統で示し、title に記載する。編集の URL は `/s/<sid>` の復元先として保存しない (復元先は閲覧の URL)
   - 「戻る」で編集の画面を離れる時は確認を表示しない。未保存の内容は下書きに残り、「進む」または編集の再開 (閲覧の「編集」) で復元される
   - 未保存の変更がある間 (下書きの本文が保存済みの本文と異なる間) は、編集の画面の枠の色を未保存の合図 (`--warn`、`.composer-fab-draft` の系統) に変え、跳ねる動きは付けない。保存するか元の中身に戻すと元に戻る
8. **変更しないもの**: `sb.*` の持ち越し (横取り 1、パネルを開いている間のみ)、`/s/<sid>` の復元 (横取り 3)、room の遷移 (#37。room の機能は別の作業で削除する)

## 裁定から決まらなかった点の扱い (実装時の判断、2026-12-08)

| 対象 | 採用した扱い | 理由 |
|---|---|---|
| Files のディレクトリの開閉、プレビューとコードの切替、スクロール | 履歴に関係しない (変更なし) | URL に載らない (ディレクトリの開閉は store、プレビューとコードの切替は localStorage、スクロールは entry ごとの記録) |
| Timeline の項目の 💬 (コメントの数) と引用箇所の 💬 の印 | 同じ Timeline の中では replace (2 の規則) | 棚卸しに無かったリンク。押すとコメントのフィルタに切り替わる |
| Sessions の行の 🔔🔐 のバッジ | 表示中のセッション自身の Timeline の上では replace、それ以外 (同じセッションの Files / Status、サブエージェントの Timeline、別のセッション) では push | 2 の規則 |
| サブエージェントの Timeline から押したフィルタのリンク | push | 別の Timeline (セッション自身の Timeline) への移動 |
| Terminal のタブ | push | NAV-Q1 のタブと同じ `<a>` |
| 別タブで開く外部リンク (添付・外部サービスなど) | 対象外 | 別のタブで開き、この画面の履歴を変更しない |
| 末尾への到達による Timeline の位置の `head` への復帰 (#7 の前半) | traverse で到達したエントリでも replace | 読み手のスクロールで起きる位置の変化であり、自動の正規化ではない |
| 読み込んだ範囲に無い Timeline の位置 (#7 の後半、`seek` で見つからなかった場合を含む) | 新規の到達時のみ `head` に replace。traverse・リロードで到達したエントリでは URL を残し、表示は末尾へ移動し、その位置へは後から着地させない。`seek` で見つからなかった旨の 1 行は、URL を残した場合も表示する | 自動の正規化のため。後から過去分を読んで行が範囲に入った時に読み手を引き戻さない |
| 存在するセッションの `/s/<sid>` に戻る / 進むで着地した場合の表示 | URL を書き換えず、そのセッションの Timeline (`head`) を表示する | URL を書き換えずに表示できる最も単純な形。`/s/<sid>` のエントリは、直接開いて「見つからない」になった場合などに残る |
| 表示中の URL への遷移で「見つからない」を表示している場合 | 「見つからない」を閉じる | その URL への到達が「見つからない」を閉じる既存の動作を保つ |
| ファイルのパスの正規化 (#4) を実行する条件 | URL がそのセッションの Files を指している間のみ | Files の部品は別のタブ・別のセッションの裏で表示されたまま残り、後から届く値 (daemon の HOME、セッションのフォルダ) で正規の表記が決まると、表示中の別の画面の URL を書き換えていた |
| traverse での到達の判定 | `currententrychange` の `navigationType` をエントリの key と組で記録する (最初のエントリは `navigation.activation`)。replace は key を保つため、記録を変えない。記録の無いエントリは新規の到達として扱う | 戻る / 進むで到達したエントリの URL を書き換えても (パネルを閉じる、位置を選ぶ)、そのエントリに自動の復元・正規化を実行しないため |
| 開いているパネルの記録 | sessionStorage の `ccmsg.sidebarPanel` | サイドバーの表示 / 非表示と同じ「窓ごとの状態」 |
| 編集の未保存の合図を色以外でも示す方法 | 見出しに「未保存」と表示する | 色のみに依存しないため。保存のボタンは未保存の有無によらず押せる (既存のまま) |
| 編集の枠の描き方 | 内側の影 (`box-shadow: inset`) で 2px の枠を描く | 枠の有無で編集の画面の大きさを変えない |
| 編集の URL に `?lines=`・`?from=` を引き継ぐか | 引き継がない (`path` と `section` のみ)。終了時の閲覧の URL も同じ | 行範囲は閲覧の画面の選択で、編集の画面には無い |

## 実装

| 対象 | 積み方 | 実装 |
|---|---|---|
| listener | 同じ Timeline の中の push を replace で再発行する。表示中の URL への遷移を取り消す。存在しない対象への traverse と、`/s/<sid>` への traverse を着地させる。パネルを開いている間のみ `sb.*` を持ち越す | `navigation.ts` の `setupNavigation`、`isSameTimeline` |
| 到達の記録 | エントリ単位 | `navigation.ts` の `currentEntryIsNewArrival`・`currentEntryId` |
| Timeline の位置 | replace (traverse・リロードで到達したエントリの、範囲に無い位置は書き換えない) | `usePositionPin.ts` の `selectPosition`・`landOn`・`onScrollMeasured`・`usePositionLanding`、`Timeline.tsx` の `jumpTo` と見つからなかった旨の表示 |
| 自動の復元・正規化 | 新規の到達時のみ replace | `SessionView.tsx` (Files の復元)、`FilesPanes.tsx` (パスの正規化)、`navigation.ts` (`/s/<sid>`) |
| サイドバーのパネル | 開閉は URL に載せない。閉じる時はそのパネルの `sb.*` を replace で削除する。`sb.*` 付きの URL への新規の到達でそのパネルを開く | `navigation.ts` の `switchSidebarPanel` (`Sidebar.tsx`) と `setupNavigation` の `apply`、`sidebar-panel.ts` の `setSidebarPanel` |
| `sb.*` (検索の語・起動フォームの初期値) | replace | `SessionSearchPanel.tsx` の `runSearch`・`resumeResult`、`sidebar-url.ts` |
| Files の編集 | 開始は push、終了は back または replace | `locator.ts` の `edit`、`store.ts` の `selectedEdit`、`FileViewer.tsx` (`draftFromRead`、`isFileSeen`、`TextFileEditor` の `savedText` と `data-unsaved`)、`navigation.ts` の `backOrReplace`、`app.css` の `.file-editor[data-unsaved]` |
| TL の「プロセスは停止済み」の「再起動」 | push。開く dialog は URL に載せず遷移の `info` の `dialog` で渡し、新規の到達でだけ store に届く ([DR-0080](./DR-0080-timeline-process-ended-notice.md) §3) | `navigation.ts` の `openStatusDialog` と `setupNavigation` の `apply`、`store.ts` の `arrivalDialog` |
| タブ・Files 内のファイルの選択・その他のリンク | push (`<a href>` の既定、`pushNavigation`) | `Tabs.tsx`、`FileTree.tsx`、`FileSearchPanel.tsx`、`FileViewer.tsx`、`timeline/tools.tsx`、`FileComments.tsx` など |

## Consequences

- 新しく追加するリンク・ボタンは既定で push になる。同じ Timeline の中の変化は、呼び出し元によらず replace になる
- タブを往復した分だけ履歴が伸び、別のセッションへ「戻る」で戻るまでの押す回数が増える (NAV-Q1 の帰結)
- Files 内でファイルを移動した後の「戻る」は直前のファイルに戻る
- 同じ entry の URL を replace で書き換える経路 (path なしの Files の復元、パスの正規化) があるため、Files のスクロール位置の記録 (`viewer-scroll-store.ts`) は path の一致を確認する
- traverse・リロードで到達した path なしの Files のエントリは、ファイルを選んでいない Files として表示される
- Files の編集は履歴の 1 エントリになる。保存・キャンセルで閲覧へ戻った後も編集のエントリは「進む」の側に残り、「進む」で編集のエントリに入ると、そのファイルの編集の画面を (下書きが無ければ読んだ本文で) 開く。「戻る」で編集を離れても未保存の内容は残り (リロードでは消える)、閲覧に戻ったファイルは「編集」で続きから編集できる
- パネルの開閉は戻る / 進むで変わらない。`sb.*` の無い URL を開いた時は、パネルはそのウィンドウで最後に開いていた状態で表示される
- パネルを閉じると、URL に入っていたその中身 (検索の語・起動フォームの初期値) は消える

## テスト

- `packages/webui/e2e/navigation-history.e2e.ts` (Chromium / WebKit): 主要な操作の列 (findings の「主要操作列」に相当) の URL・index・エントリの数・`navigate` の種別と、最初まで「戻る」・最後まで「進む」(途中で path なしの Files のエントリにも戻る)。パネルの開閉で履歴が変わらないこと。Timeline の Read のリンクから Files へ移動して「戻る」。path なしの Files のエントリへの「戻る」とリロード (R3)。バッジ・フィルタ中の項目のクリック・末尾への到達・フィルタ中の Timeline のタブ・「TL に戻る」が replace になること
- `packages/webui/test/navigation-history.dom.test.ts`: listener の push と replace の判定 (タブ・Files・フィルタ付きの Timeline へのリンク・`/usage`、同じ Timeline の中の各経路、表示中の URL)、パネルの開閉と `sb.*` の持ち越し、閉じる時の `sb.*` の削除 (「+ 新規」で開き直した起動フォームが空で始まること)、`sb.*` 付きの URL への新規の到達 (直接の表示・リンク・resume) でパネルが開き、戻る / 進む・リロードでは開閉が変わらないこと、到達の記録 (traverse の直後の操作、リロード)、`/s/<sid>` への traverse (R4)
- `packages/webui/test/files-path-canonical.dom.test.ts`: パスの正規化 (新規の到達時の replace、traverse・リロード時の不実行、Files 以外を表示中の不実行)
- `packages/webui/test/timeline-bookmarks.dom.test.ts`: 範囲に無い位置への traverse・リロード (URL を残す)、`seek` で見つからなかった旨の表示
- `packages/webui/test/file-edit-drafts.dom.test.ts` と E2E の「a file's 編集」: 編集の開始の push、保存・キャンセルでの終了 (back と replace)、編集の URL の直接の表示、先頭のみ読めたファイルの編集の URL、「戻る」「進む」と「編集」の再開での下書きの復元、枠と「未保存」の変化 (変更・元の内容に戻す・保存)

## 関連

- [webui-url-grammar](../design/webui-url-grammar.md) の「履歴の積み方」と「`sb.*` の規則」
- [DR-0050](./DR-0050-timeline-notification-badges.md) §4・§9 U10 (フィルタの切替は replace)
- [DR-0058](./DR-0058-timeline-bookmarks.md) §2・§6、[DR-0022](./DR-0022-in-view-search.md)、[DR-0073](./DR-0073-agent-timeline-links-and-scroll.md) §2 (位置の選択と着地は replace)
- [DR-0021](./DR-0021-session-search.md) (検索結果から Timeline へ移動してもパネルを維持する)
- [DR-0043](./DR-0043-sidebar-folds-and-globals.md) (サイドバー)
- [DR-0051](./DR-0051-file-editor-syntax-highlight.md) §9 (未保存の編集の保持。プレビューのリンクで別のファイルへ移動し、「戻る」で編集中のファイルに戻る)
