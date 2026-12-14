# webui のイベント処理の継ぎ足しの棚卸し

- Date: 2026-12-14
- 対象: `packages/webui/src/client/` (273 ファイル、約 6.7 万行) と `packages/webui/src/public/app.css` (13,628 行)。基準は `main` の v0.542.0。並行して直されている `FilterField.tsx`・サイドバー・daemon は `main` の時点のまま読んだ
- 目的: 範囲選択とコメントで起きた「不都合を 1 つ直すたびに document のリスナー・`preventDefault`・`:root` の切り替えを足し、状態が 1 回ずれると文書全体が効かなくなる」(DR-0062 §3、DR-0010 §9) と同じ型の継ぎ足しが、他の機能に残っていないかを洗い出す。コードは変えていない

## 判明した事実

### 判定ごとの件数

全件の表 (下記) の行数で数える。同じ目的・同じ判定の箇所は 1 行にまとめた (例: form の submit の `preventDefault` 7 箇所で 1 行)。

| 判定 | 行数 |
|---|---|
| 危ない | 2 |
| 置き換えられる | 4 |
| 判断できない | 5 |
| 要る | 59 |
| 計 | 70 |

### 選択とルートの状態について確かめたこと

- 文書の Selection を JS で書き換える箇所は 1 つだけで、`FileViewer.tsx:782-796` (編集の画面 = 自前の contenteditable の中に、隠す前の選択を戻す) に限られる。`addRange` / `removeAllRanges` は client に無い
- `user-select` を JS で切り替える箇所は無い (`userSelect` / `user-select` を client で検索して 0 件。`DayMarks.tsx:19` はコメント)。`app.css` の `user-select: none` はどれもドラッグの持ち手や装飾の固定の規則で、JS の状態に依らない
- `:root` (`document.documentElement`) に JS で書くのは `visible-area.ts:85-92` の custom property 3 つだけで、毎回 visual viewport から計算し直す (状態を持たない)
- document / window / visualViewport に付けるリスナーは 27 箇所 (document 14、window 9 (うち `window.navigation` 3)、visualViewport 2、matchMedia 2)。そのうち capture は 8 箇所

### 危ない・置き換えられるのうち、直す価値が大きい順

1. **スクロールの保持の手放し** (危ない): `useScrollHold.ts` は覚えた位置 (末尾・要素) を、scroller に来る `wheel` / `touchstart` / `pointerdown` / `keydown` を見るまで手放さず、中身の大きさが変わるたびに書き戻す。これら 4 つを scroller に出さないスクロール (フォーカスが body にある時のキー操作、ブラウザのページ内検索、支援技術のスクロール) は手放す合図にならず、live tail で行が伸びるたびに TL 全体が末尾へ引き戻される (推測、未検証)。同じ「ユーザが動かしたか」の判定を `useStickToBottom.ts` (`touchmove` / `mousedown`) と `FileViewer.tsx` の位置の復元 (`useScrollHold` と同じ 4 つ) が別々のイベントの組で持っている。**再現したので直した** (表の 23、24、25。`e2e/scroll-hold-release.e2e.ts`)
2. **外側を押したら閉じる** (置き換えられる 2 件 + 重なり): 同じ「外側を押したら閉じる」を 7 つの部品がそれぞれ自前で持ち、イベントの組が 4 通りある。うち `PasteButton.tsx` の貼り付け方の並びと吹き出しの ☰ メニュー (`bubbles.tsx`) は `popover="auto"` の light dismiss と Esc で置き換えられる。タッチでスクロールを始めただけで閉じる部品 (貼り付け方の並び、コードのコピーボタン) と閉じない部品 (入力パネル、☰ メニュー、TL の右のパネル) が混在している。**貼り付け方の並びは直した、☰ メニューは残した** (表の 7、6)
3. **検索結果の 1 件 (`SessionSearchPanel.tsx:80-135`)** (置き換えられる): `role="button"` の `div` の中に本物の `<button>` を 2 つ入れ、click と keydown の両方で `stopPropagation` して外側の遷移を止めている。`FileTree.tsx` と `FileSearchPanel.tsx` が既に取っている「行のリンクと操作のボタンを兄弟に並べる」形にすれば止める処理が要らない。**直した** (表の 44)
4. **クリックか選択かの判定** (重なり、1 件は判断できない): 「押した先が操作できる要素か」と「選択範囲が残っているか」を 7 箇所がそれぞれ書き、操作できる要素の一覧が 3 通りに分かれている。TL の項目の位置の選択 (`raw.tsx:183-197`) だけが選択範囲を見ず、文字を選び終えた click でも位置の選択が切り替わる。**直した** (表の 40、41。`click-kind.ts`)
5. **使われていない `autosizeTextarea`** (置き換えられる、置き換え済み): `composer-keydown.ts:48-54` は呼び出し元が無い。高さを中身に合わせるのは既に CSS の `field-sizing: content` (`app.css:2180` ほか 3 箇所) が持っている。**直した** (表の 66)

## 実用的な示唆 / ベストプラクティス

### 重なり (同じ目的を別々の部品がそれぞれ自前でやっている所)

#### 重なり 1: 外側を押したら閉じる

| 部品 | 使う所 | 見るイベント | 閉じない例外 |
|---|---|---|---|
| `useFabPopup.ts:82-142` | 入力パネル | document の click (bubble)、pointerdown (capture) で押した瞬間の内外、click (capture) でモーダルの中か、装着は `setTimeout(0)` 後 | 文字を選び終えた click、`aria-controls` がパネルを指す要素、モーダルの中 |
| `useFabPopup.ts:149-157` | 入力パネル | window の blur で `activeElement` が外の iframe か | パネルの中の iframe |
| `useDismissOnOutsidePointer.ts:44-74` | 検索の欄 (`SearchBar.tsx:174`)、☰ メニュー (`bubbles.tsx:187`) | document の pointerdown / pointerup (bubble)、8px 以上動いたら閉じない | 無し |
| `useSidePanel.ts:26-36` | TL の右のパネル | document の click (bubble) | TL の項目の並びへの click |
| `PasteButton.tsx:59-86` | 貼り付け方の並び | document の pointerdown (capture)、keydown (capture) の Esc、textarea の input | 無し |
| `CodeCopyFrame.tsx:92-100` | コードのコピーボタン | document の pointerdown (capture) | 無し |
| `bubbles.tsx:188-195` | ☰ メニュー | document の keydown (bubble) の Esc | 無し (Esc はどこで押しても閉じる) |
| `FileTree.tsx:412-424` | 新しいファイルの名前の欄 | input の blur | 無し |

- 入力パネルについては、DR-0035 §1 と DR-0062 §3 が「文字を選び終えた click では閉じない」「パネルを開いたまま TL の文字を選ぶ」を求めており、パネルは非モーダルのまま外側の文字選択と共存する必要がある。`popover="auto"` の light dismiss は外側で pointerdown と pointerup が揃えば閉じる (HTML 仕様の読み、実機未検証) ので、外側で文字を選び終えると閉じてしまい、この規則と両立しない。`useSidePanel` の「TL の項目の並びへの click では閉じない」も同じ理由で light dismiss に載らない
- capture の pointerdown で閉じる 2 つ (貼り付け方の並び、コピーボタン) は、タッチでスクロールを始めた瞬間に閉じる。`useDismissOnOutsidePointer.ts:19-21` のコメントが「スクロール開始でも document の pointerdown が発火するため、pointerdown 単発で閉じると外側をなぞっただけで失われる」として避けた振る舞いそのもので、部品ごとに振る舞いが揃っていない

#### 重なり 2: ユーザが自分でスクロールしたかの判定

| 部品 | 見るイベント (scroller に付ける) | 用途 |
|---|---|---|
| `useScrollHold.ts:49, 112-116` | `wheel` / `touchstart` / `pointerdown` / `keydown` | 保持を手放す |
| `useStickToBottom.ts:114-119` | `wheel` / `touchmove` / `keydown` / `mousedown` | 位置の選択に「読み手が動かした」を渡す (`onUserScrollIntent`) |
| `FileViewer.tsx:1273-1277` | `wheel` / `touchstart` / `pointerdown` / `keydown` | 戻った時の位置の当て直しをやめる |

3 つとも「プログラムのスクロールはこれらを出さない」という同じ考えで、イベントの組だけが違う。どれも scroller に来たイベントしか見ないので、同じ見落とし (上の 1.) を共有する。

#### 重なり 3: 中身が伸び縮みしても、ある物を画面の同じ所に保つ

`useScrollHold.ts` (TL の末尾・要素)、`scrollAnchor.ts` + `useFilterScroll.ts` (フィルタを外す時、過去分を上に足す時。保ち方は `useScrollHold` に渡す)、`keep-scroll.ts` (図の切り替えと描き上がり)、`FileViewer.tsx:1245-1282` (戻った時の位置)、`FileTree.tsx:1033-1050` (選んだ行)。`keep-scroll.ts` は `useScrollHold` と同じ frame で競い、保持がある間は保持が勝つと決めてある (`keep-scroll.ts:22-24`)。`FileViewer` の復元だけが `useScrollHold` を使わず、同じ形 (ResizeObserver で書き戻し、4 つのイベントで手放す) を自前で持つ。

#### 重なり 4: `<details>` の開閉で検索をやり直す

`rendered-text-search.ts:261-270` (ハイライトの範囲を取り直す、文書ごとに 1 つ、外さない) と `useInViewSearch.ts:251-258` (件数を数え直す) が、それぞれ document に capture の `toggle` を付けている。どちらも状態を持たず、開閉のたびに計算し直すだけなので壊れ方は無いが、同じ合図を 2 か所で聞いている。

#### 重なり 5: クリックか選択か、操作できる要素の上か

| 場所 | 操作できる要素の一覧 | 選択範囲を見るか |
|---|---|---|
| `useFabPopup.ts:112-116` | `a, button, input, textarea, select, summary` | 見る (要素の外の時だけ) |
| `SessionList.tsx:98-107` | `a, button, input, textarea, select, summary` | 見る |
| `bookmark.tsx:86-90` (`clickIsOnControl`、`raw.tsx:184`・`bookmark.tsx:188` が使う) | `a, button, input, textarea, select, summary` | 見ない |
| `bookmark.tsx:113-118` (`useThreadPress`) | (呼び出し側の `clickIsOnControl`) | 見る |
| `ItemFolded.tsx:150-169` | `FOLDING_CONTROLS` と呼び出し側の判定 | 見る |
| `markdown-view.tsx:435-445` (見出しの開閉) | `a[href], button` | 見る |
| `CodeCopyFrame.tsx:102-107` | `a[href]` | 見る |

どれも押した時に読むだけで状態を持たないので壊れはしないが、一覧が 3 通りあり、TL の項目の位置の選択だけ選択範囲を見ない (判断できない、表の 40)。

#### 重なり 6: 入力欄のフォーカスを手放さないボタン

入力パネルは全体に `onPointerDownCapture` / `onMouseDownCapture` (`SessionInputComposer.tsx:999-1000`、`compose-focus.ts:47-55`) を付け、textarea にフォーカスがある間のボタンの押下で既定動作を止める。パネルの中のボタン (`SendSplitButton.tsx:131`、`PasteButton.tsx:132,147`、`ComposerAttachments.tsx:95,150`) は、それとは別に自分の `onPointerDown={keepFocus}` も持つ。パネルの外でも使う部品 (`PasteButton` は `StatusSessionForms.tsx:469,693`、`SessionCreator.tsx:485`) のためで、パネルの中では二重にかかる。どちらも押した時に読むだけで状態を持たない。

### 置き換え先の対応状況 (BCD 8.1.13 で確認)

| 機能 | Chromium | Safari | 使う所 |
|---|---|---|---|
| `popover` 属性、`popovertarget` | 114 | 17 | 表の 6、7 |
| `:popover-open` | 114 | 17 | 同上 |
| anchor positioning (`anchor-name`) | 125 | 26 | 既に `app.css:5902-`、`app.css:12266-` で使用 |
| `field-sizing` | 123 | 26.2 | 既に `app.css:2180` ほかで使用 |
| `appearance` (select の `none`) | 84 | 15.4 | 表の 52 |
| `overflow-anchor` | 56 | 27 | 表の 23 |
| `scrollend` | 114 | 26.2 | 既に `useScrollHold.ts`、`TimelinePanes.tsx:93` で使用 |
| `<dialog closedby>` | 134 | 27.3 (beta) | 使えない (表の 55) |
| viewport の `interactive-widget` | 無し | 27.3 (beta) | 使えない (表の 14) |
| scroll-state のコンテナクエリ | 133 | 無し | 使えない (表の 28) |

BCD の Safari の現行は 27.2 (2026-10-26)、Chromium の現行は 159 (2026-12-08)。

### 設計意図の前提が変わった所

`useScrollHold.ts:38-43`、`scrollAnchor.ts:5-8`、`useStickToBottom.ts:14` は「Safari は 27 まで scroll anchoring を持たない」を理由に `overflow-anchor` を使わない。BCD では `overflow-anchor` は Safari 27 で入り、現行は 27.2 なので、「現行版の Chromium と WebKit」に限れば両方で使える。ただし `useScrollHold.ts:40-41` は「利用者の iOS / macOS Safari の多くで効かない」とも書いており、更新していない Safari を支えるかは方針の問題で、読んだだけでは決まらない。また `scrollAnchor.ts:6-7` の「基準の要素をブラウザが選ぶので保ちたい要素が基準になるとは限らない」は Safari の対応と無関係に残る。

## 検証の詳細

### 拾い方

`packages/webui/src/client/` で次の検索を行い、出た箇所を 1 件ずつ読んだ。件数は検索に当たった行の数。

| 観点 | 検索 (rg) | 件数 |
|---|---|---|
| リスナーの登録 | `addEventListener\(` | 47 行 / 22 ファイル |
| JSX のポインタ系の prop | `on(Pointer\|Mouse\|Touch\|Wheel\|Context)\w*=` | 22 行 |
| JSX のスクロール・フォーカス・開閉の prop | `on(Scroll\|ScrollEnd\|Toggle\|Blur\|Focus\|KeyDownCapture\|…)\w*=` | 61 行 (うち `onToggle` の受け渡しの prop が大半) |
| 既定動作・伝播の停止 | `preventDefault\(\)\|stopPropagation\(\)\|stopImmediatePropagation\(\)` | 68 行 |
| pointer capture | `setPointerCapture\|releasePointerCapture\|hasPointerCapture` | 6 行 (2 ファイル) |
| Selection とフォーカス | `getSelection\(\)\|\.addRange\|removeAllRanges\|\.collapse\(\|setBaseAndExtent\|\.focus\(\|\.blur\(\|setSelectionRange\|\.select\(\)\|document\.activeElement` | 40 行 |
| 広い祖先 | `documentElement\|document\.body` | 8 行 |
| DOM の class・style・属性の直接の書き換え | `style\.setProperty\|classList\.\|setAttribute\|toggleAttribute\|dataset\.\w+ =\|\.style\.\w+ =` 等 | 33 行 |
| 待ってから何かをする | `setTimeout\(\|setInterval\(\|requestAnimationFrame\(\|queueMicrotask\(\|requestIdleCallback\(` | 39 行 |
| Observer | `new (Mutation\|Resize\|Intersection)Observer` と `new win\.(Resize\|Mutation)Observer` | 13 + 4 箇所 |
| モジュール変数 | `^(export )?(let\|var) ` | 31 行 |
| クリックか選択か | `isCollapsed\|closest\("a` | 10 行 |
| CSS | `user-select\|touch-action\|pointer-events\|:has\(` (app.css) | `:has(` 60 行、`user-select` / `touch-action` / `pointer-events` 75 行 |

読まなかった範囲:

- `onToggle` の受け渡しの prop (部品の引数名が `onToggle` なだけのもの) と、`<details onToggle={(e) => setOpen(e.currentTarget.open)}>` の 15 箇所 (要素の開閉を部品の状態に写すだけで、開閉のたびに写し直す) は 1 件ずつの表に載せていない
- `app.css` の `:has()` 60 行は、JS の状態でなく DOM の構造と属性から見た目を決める規則なので、1 行ずつは読んでいない
- `ws.ts` の WebSocket のリスナーと再接続のタイマー、`plamo-translate.ts` の待ち、`trace.ts` は UI のイベント処理でないので表では 1 行にまとめた

### 全件の表

「状態」は自前で持つ書き換え可能な値。「F」は上の重なりの番号。

#### document / window / visualViewport のリスナーと、それに付く処理

| # | 場所 | 目的 | 判定 | 根拠 |
|---|---|---|---|---|
| 1 | `useFabPopup.ts:82-142` | 入力パネルを外側の click で閉じる。押した瞬間に内側だったか (capture の pointerdown)、モーダルの中の click か (capture の click) を覚え、文字を選び終えた click と `aria-controls` でパネルを指す要素の click は除く | 要る (F1) | 状態は `pressedInside` と `clickInModal` の 2 つで、どちらも次の pointerdown / click で上書きされる。除外の規則は DR-0035 §1、DR-0062 §3 が求めるもので、light dismiss では満たせない (上記)。ずれた時の最悪は「外側の click で閉じない / 閉じる」で、✕ と Esc (`SessionInputComposer.tsx:1002-1012、1028-1038`) は効く |
| 2 | `useFabPopup.ts:121-133` | リスナーの装着を `setTimeout(0)` で次の task に送る。FAB の click の配送中に Preact が effect を同期で走らせると、その click を外側と見なして即閉じるため | 判断できない | コメントは「Preact が commit 途中で useEffect を同期実行するケース」とするが、どの条件で起きるかは書かれていない。開いた click のイベントを覚えて除外すれば時間待ちが要らないかは、その条件を再現して確かめれば決まる。**決着: 要る**。起きる条件は「FAB をドラッグで動かした後に FAB を押して開く」: `useFabPanelPositionLink` の layout effect がパネルの位置を state に書き、Preact がその再描画の中でこの effect を同期で実行する。装着をその場で行う形にして、ドラッグした FAB を押すとパネルが開かない (開いた直後に閉じる) ことを Chromium と WebKit で確かめ、`setTimeout(0)` に戻すと開くことも確かめた。ドラッグしていない FAB を押す既存の e2e は、どちらの形でも通った。コメントを確かめた条件に書き直し、この条件を `e2e/fab-dragged-open.e2e.ts` で固定した (装着をその場で行う形では両エンジンで落ちる) |
| 3 | `useFabPopup.ts:149-157` | cross-origin の iframe (Terminal タブ) の中の click で入力パネルを閉じる | 要る | iframe の中のイベントは親に来ない。window の blur と `activeElement` の組でしか知れない。状態を持たない |
| 4 | `useDismissOnOutsidePointer.ts:44-74` (`SearchBar.tsx:174`) | 検索の欄の外をタップしたら畳む | 要る (F1) | 状態は `downOutside` と押した座標で、pointerdown ごとに上書きされる。`:focus-within` で畳むと、macOS の Safari はボタンの click でフォーカスを移さないので、欄の中のボタンを押しただけで畳まれる (WebKit の既知の振る舞い、このリポジトリでは未検証) |
| 5 | `useSidePanel.ts:22-36` | TL の右のパネル (auto open の設定など) を外側の click で畳む | 要る (F1) | TL の項目の並びへの click は畳まない例外 (`timeline-side-panel.ts:24-33`) が light dismiss と両立しない。状態を持たない |
| 6 | `bubbles.tsx:173-195, 228-253` と `useDismissOnOutsidePointer` | 吹き出しの ☰ メニューを外側のタップと Esc で畳む | 置き換えられる (F1) | `popover="auto"` を付け、☰ を `popovertarget` にすれば、外側のタップと Esc で閉じるのをブラウザが持つ (Chromium 114 / Safari 17)。メニューの配置は既に anchor positioning (`app.css:5902-`) で、top layer に出ても使える。今の document の keydown (`bubbles.tsx:188-195`) は Esc をどこで押しても閉じる (入力パネルの Esc でも閉じる) が、popover の Esc は一番上の 1 つにだけ効く。選択位置が移ったら畳む effect (`bubbles.tsx:178-181`) は残る。**残した**: 畳む外側の判定の範囲は ☰ メニューではなく足元の行全体 (`useDismissOnOutsidePointer(footerRef, …)`) で、足元の翻訳タブや md \| source を押しても畳まない。light dismiss は popover と invoker の外を押せば閉じるので (Chromium と WebKit で、外側の兄弟のボタンの click で閉じることを確認)、この振る舞いを保てない。外側で 8px 以上動かした (文字を選んだ) 時に畳まない点も、light dismiss は外側の pointerdown と pointerup が揃えば閉じるので保てない |
| 7 | `PasteButton.tsx:56-86` | 貼り付け方の並びを、外側の pointerdown・Esc・欄への入力で閉じる。Esc は capture で受けて `preventDefault` と `stopPropagation` をし、入力パネルやダイアログの Esc に渡さない | 置き換えられる (F1) | `popover="auto"` で外側のタップと Esc で閉じるのをブラウザに任せられる (Chromium 114 / Safari 17)。配置は既に anchor positioning (`app.css:12266-12290`)。light dismiss は外側で pointerup まで揃った時に閉じるので、タッチでスクロールを始めただけでは閉じない (HTML 仕様の読み、実機未検証)。残る点: 入力パネルの Esc (`SessionInputComposer.tsx:1008-1011`) は同じ keydown で先に走ってパネルごと閉じるので、並びが開いている間は譲る必要がある。欄への入力で閉じる処理 (`:80`) は残る。今の capture の keydown は、パネルが `hidden` で並びが開いたまま (キーボードでセッションを移った時、推測) だと、文書全体の最初の Esc を 1 回飲み込む。**直した**: 並びを `popover="auto"` にし、document の capture の pointerdown・keydown と、Esc の `preventDefault`・`stopPropagation` を消した。📋 は `popovertarget` (`popovertargetaction="hide"`) で light dismiss の外側に数えない。top layer で行の中に収めるのは、操作の行を anchor にして左右の端を置くことで保った (DR-0065 の「popover を使わない」理由はこれで消え、DR を今の仕様に合わせた)。入力パネルの Esc は、パネルの中に展開中の `popovertarget` がある間は何もしない。ダイアログの中の Esc は close request が一番上の並びにだけ届く (両エンジンで確認)。人から見て変わる点は 2 つ: 閉じる時点が外側の pointerdown から pointerup になる、タッチで外側をスクロールし始めただけでは閉じない。Chromium の screenshot は画素値の差が最大 6/255 (合成の差) で、WebKit はバイト単位で一致した。外側を押した時と Esc は happy-dom に popover が無いので e2e (`paste-button.e2e.ts`) で確かめる |
| 8 | `CodeCopyFrame.tsx:80-110` | コードをタップしたらコピーボタンを出し、外を押したら消す | 要る (F1、F5) | 状態は `shown` の 1 つで、次の外側の pointerdown で消える。`:focus-within` では、コードの中をドラッグして選んだ時にもボタンが出る (今は選択が残る時は出さない、`:105-106`) ので同じにならない。capture の pointerdown なのでタッチのスクロール開始で消える (F1 の不揃い) |
| 9 | `useQuotableSelection.ts:34-47` | 選択が 100ms 落ち着いたら読み、引用できるかを出す | 要る | DR-0062 §3 の設計そのもの。読むだけで、状態は落ち着いた後の選択 1 つ |
| 10 | `FileViewer.tsx:563-576` | 編集の画面の中の最後の選択を覚える (閉じる時には文書の選択はもう押した所へ移っているため) | 要る | 状態は `lastChoiceRef` の 1 つで、選択が編集の画面の中にある時だけ上書きされる。読むだけ |
| 11 | `FileViewer.tsx:779-796` | プレビューから戻った時に、編集の画面の選択とスクロールを戻す | 要る | client で唯一の Selection の書き込み。範囲は自前の contenteditable の中に限り、ノードが中に無ければ書かない |
| 12 | `rendered-text-search.ts:261-270`、`useInViewSearch.ts:240-258` | `<details>` の開閉で検索のハイライトと件数をやり直す | 要る (F4) | 状態を持たず計算し直すだけ。同じ合図を 2 か所が聞く |
| 13 | `rendered-text-search.ts:302-306` | ハイライトした一致の文字の click を拾う | 要る | `::highlight()` にはヒット判定もイベントも無いので、`caretRangeFromPoint` で座標から調べる以外に手が無い |
| 14 | `visible-area.ts:66-111` | ソフトウェアキーボードを除いた見える範囲を `:root` の custom property に流す | 要る | 設計意図 (`:17-24`) のとおり、CSS だけで済ませる `interactive-widget` は Chromium に無く Safari は 27.3 beta (BCD)。毎回 visual viewport から計算し直し、状態は重複の書き込みを避ける前回の値だけ |
| 15 | `navigation.ts:403-410, 431-600` | Navigation API でアプリ内の遷移を受け、`preventDefault` で書き直して出し直す | 要る | `navigate` の `preventDefault` / `intercept` が標準の手段。状態 (`arrival`、`shown`、`navigations`) は遷移のたびに上書きされる |
| 16 | `useNavigationHistory.ts:7-18` | 戻る / 進むの可否 | 要る | `useSyncExternalStore` で購読するだけ |
| 17 | `navigation.ts:546`、`FileViewer.tsx:1226-1236`、`useFilterScroll.ts:82-86` | 遷移の直前に、離れる画面のスクロール位置を測る (自前の window のイベント `ccmsg:before-navigation`) | 要る | 遷移が書き直される時 (`:529-544`) は投げず、通る時だけ投げる。各部品が `navigate` を直接聞くと書き直される遷移でも測る。状態を持たない |
| 18 | `SessionInputComposer.tsx:584-607` | 別タブで書いた下書きと送信の記録を映す (`storage`) | 要る | 別タブの変化を知る標準の手段 |
| 19 | `useDraggable.ts:155-194` | 動かした FAB・パネルを、置き場の箱が縮んだら中へ寄せ直す | 要る | ResizeObserver (箱が viewport なら window の resize)。今の位置から計算し直すだけ |
| 20 | `useDraggable.ts:196-282` | FAB とパネルのドラッグ。5px 未満の移動は click、超えたらドラッグとし、直後の click を window の capture で 1 回だけ止める。止める処理は `setTimeout(0)` で外す | 要る | pointer capture は iframe の上でもイベントを逃さないために要る (`:19-24`)。状態 `dragging` はジェスチャごと。click を止める処理が残るのは次の task まで |
| 21 | `PaneSplitter.tsx:38-71` (サイドバー・ペイン・入力欄の上端のつまみ) | 区切りのドラッグ | 要る | pointer capture が標準の手段。状態は `draggingRef` の 1 つで pointerup / pointercancel で戻る。`lostpointercapture` を聞かないので、それ以外の理由で capture が外れると戻らず、ボタンを押さずに区切りの上をなぞるだけで動く (推測、起きる条件は未確認)。押したボタンを見ないので右クリックでもドラッグが始まる (`useDraggable.ts:198` は左ボタンだけ) |
| 22 | `SessionInputComposer.tsx:935-1000`、`compose-focus.ts:38-66`、`SendSplitButton.tsx:131`、`PasteButton.tsx:132,147`、`ComposerAttachments.tsx:95,150`、`FilterField.tsx:108,122,142,153`、`SessionInputCommentBox.tsx:319-321` | 入力欄の横のボタンを押してもフォーカスとキーボードを textarea に残す | 要る (F6) | ボタンの click でフォーカスを移さない CSS は無く、mousedown / pointerdown の `preventDefault` が定石。押した時に textarea にフォーカスがあるかを読むだけで状態を持たない。`e2e/paste-button.e2e.ts:121-131` がフォーカスを確かめている。パネルの中では二重にかかる |
| 23 | `useScrollHold.ts:95-262` (TL の `useStickToBottom`・位置の着地・日付の帯・Bash のリンク等 24 箇所が呼ぶ) | 決めた位置 (末尾・先頭・要素) へ動かし、中身が伸び縮みしても ResizeObserver と MutationObserver で書き戻し続ける。smooth の途中は `scroll` / `scrollend` と rAF で終わりを確かめる | 危ない (F2、F3) | 状態は `place` (保つ位置)、`flight` (smooth の行き先と動き出したか)、`settleFrame`。`place` を外すのは scroller に来た `wheel` / `touchstart` / `pointerdown` / `keydown` か、別の位置を覚えた時か、要素が外れた時だけ (`:47-49、112-114`)。フォーカスが body にある時のキー操作のスクロール、ページ内検索、支援技術によるスクロールは scroller にこれらを出さないので外れず、次に中身が伸びた時 (live tail では行が届くたび) に覚えた位置へ引き戻される。範囲は TL 全体で、直るのは scroller の上でホイール・タッチ・クリックした時 (推測、未検証)。`overflow-anchor` は Safari 27 から使え (BCD)、末尾追従の部分は CSS に任せられる可能性があるが、更新していない Safari を支えるかが決まらないと選べない (上記)。**再現したので直した**: e2e で、TL の地を押してフォーカスが body のまま PageUp で上へ動かした後に行が届くと、Chromium と WebKit の両方で末尾へ引き戻された (`e2e/scroll-hold-release.e2e.ts` は変更前に両エンジンで落ちる)。保持は、scroll の時に scroller が「保持の置いた位置」より「今置くはずの位置」から遠ざかっていれば手放す (既存の scroll リスナーで見る。足したのは置いた位置の値 1 つ)。置くはずの位置へ近づく動きは数えない: Chromium と WebKit では、伸びた後の scroll が ResizeObserver の書き直しより先に来て、その間に scroll anchoring が中身に合わせて動かした分が見える (WebKit で実測、`bottom-pill.e2e.ts` と `markdown-mermaid-prefs.e2e.ts` が「置いた位置と違えば手放す」では落ちた)。差は 2px から数える (WebKit は scrollTop を整数に丸め、誰も動かさなくても 1px ずれる)。wheel / touchstart / pointerdown / keydown は smooth の途中で止めるために残した。`overflow-anchor` に任せる形は取らなかった: このリポジトリは Safari 26 を支え (DR-0056 の `scrollend` を持たない Safari 26.1 までの代わり、DR-0054 の「scroll anchoring を持たない Safari 26」)、Safari 26 は `overflow-anchor` を持たない。試していないもの: scrollbar のドラッグ (headless の両エンジンで scrollbar の幅が 0)、ブラウザのページ内検索と支援技術 (Playwright から起こせない) |
| 24 | `useStickToBottom.ts:75-130` | 最下部付近にいるかを scroll (rAF で間引く) で測る。読み手のスクロールの意図を `wheel` / `touchmove` / `keydown` / `mousedown` で拾う | 要る (F2) | `nearBottomRef` は scroll のたびに測り直すので、ずれても次の scroll で直る。意図の拾い方は 23 と同じ見落としを持つ。**一部直した**: 読み手の操作を拾うイベントの組を保持と同じ `USER_SCROLL_EVENTS` (`wheel` / `touchstart` / `pointerdown` / `keydown`) にした (`touchmove` → `touchstart`、`mousedown` → `pointerdown`。タップでは前も互換の mousedown で数えていたので、数える場面は同じ)。フォーカスが scroller の外にある時のキー操作は、ここ (位置の選択の数え直しと日付の帯への移動の取り消し) には今も届かない |
| 25 | `FileViewer.tsx:1238-1282` | 戻る / 進むで戻った時にスクロール位置を当て、中身が伸びるたびに当て直し、`wheel` / `touchstart` / `pointerdown` / `keydown` でやめる | 危ない (F2、F3) | 23 と同じ形を `useScrollHold` を使わずに持つ。フォーカスが中に無い時のキー操作やページ内検索では当て直しをやめず、画像や埋め込みが後から伸びるたびに戻った時の位置へ引き戻される (推測、未検証)。範囲は Files の表示 1 つ。**直した**: 戻った時の位置の当て直しを自前の ResizeObserver と 4 つのイベントから `useScrollHold` の保持 (`toElement` で中身の要素と記録した値) に載せ替え、23 と同じ手放し方になった |
| 26 | `FileTree.tsx:1025-1050` | 下の欄が出て枠が縮んだ時に、選んだ行が隠れたら見える所へ動かす | 要る (F3) | 行が見えていれば何もしない。状態を持たない |
| 27 | `keep-scroll.ts` 全体、`FenceFigure.tsx:92-95`、`MermaidFigure.tsx:89-91` | 図の切り替え・描き上がりで大きさが変わる時に、押した切り替えや図の下端を画面の同じ所に留める。範囲が足りない時は一時的な余白の要素を scroller (文書の容器なら body) に足し、transition で縮めて外す | 要る (F3) | ブラウザの scroll anchoring は基準の要素を自分で選ぶので、押した切り替えを留められない (`:26-34`、Chromium と WebKit で e2e が位置を測る)。モジュール変数 `carry` / `pressed` / `lastSwitch` は次の押下・補正で上書きされる。余白の要素を Preact が描く scroller の子に足すので、Preact の差分と干渉しないかは読んだだけでは確かめていない |
| 28 | `App.tsx:319-325`、`app.css:8017-8031` | `#layout` が横にスクロールしきったかを `data-sidebar-away` に写し、左ペインのスナップの箱を有効にする | 要る | 写すのは scroll のたびで、ずれても次の scroll で直る。CSS だけで知る scroll-state のコンテナクエリは Safari に無い (BCD) |
| 29 | `TimelinePanes.tsx:93`、`FilesPanes.tsx:148` | 左ペインをスワイプで隠す (`scrollend`) | 要る | 標準のイベント (Safari 26.2 から) |
| 30 | `SidebarFold.tsx:65-78` | ページ内検索が閉じた折りたたみを開いた時に状態を合わせる (`beforematch`) | 要る | 標準のイベント。状態を合わせ直すだけ |
| 31 | `CatalogMdColors.tsx:366`、`CatalogColorSystem.tsx:117` | 色の見本で配色の切り替えを読む (`matchMedia`) | 要る | 標準 |

#### Observer・待ってから何かをする処理

| # | 場所 | 目的 | 判定 | 根拠 |
|---|---|---|---|---|
| 32 | `layout-mode.ts:39-50`、`pane-axis.ts:57-67` | CSS の @media の結果 (横スクロールするか、ペインの並びの向き) を ResizeObserver の合図で読む | 要る | 閾値を CSS の 1 か所に置き JS が結果だけ読む設計 (`layout-mode.ts:1-11`)。`matchMedia` にすると閾値が 2 か所になる |
| 33 | `useFilterClamp.ts:41-60` | フィルタの中で本文が抑えた高さに収まらないかを測る | 要る | はみ出しを知る CSS は無い。測るのはフィルタの中で見えている間だけ |
| 34 | `useSidePanel.ts:37-62` | TL の右のパネルの幅だけ TL の列を空ける | 要る | パネルの幅を測って渡す。自分を再発火させないことはコメント (`:56-57`) どおり |
| 35 | `useItemInView.ts:116-135`、`translation.ts:287-313, 359-387`、`CacheRing.tsx:79-86` | 項目が見えているか、見える近くの翻訳を近い順に始める、見えている間だけ輪を進める | 要る | IntersectionObserver と rAF でのまとめ。状態は対象ごと |
| 36 | `comment-quotes.tsx:329-392`、`FileComments.tsx:204-285` | 付けたコメントの引用の範囲を、描画が変わるたびに探し直して `::highlight()` を塗り直す | 要る | Highlight の Range は DOM が入れ替わると外れるので、MutationObserver と ResizeObserver で探し直すしかない。TL と Files でほぼ同じ形を 2 つ持つ |
| 37 | `CodeEditor.tsx:100-145` | 見えている行の色付けを rAF で少しずつ進める | 要る | 状態は予約した frame の 1 つ |
| 38 | `markdown-view.tsx:487-507`、`FileViewer.tsx:1026-1032` | 折りたたみを開いた / 行を選んだ次の frame に、その位置へ動かす | 要る | 開いた後の配置を待つ 1 frame。状態を持たない |
| 39 | `useDayJump.ts:66, 100-140` | 日付の帯へ移る時、過去分を読みながら frame ごとに探す | 要る | 押下ごとの番号で古い探索を止める |

#### クリックか選択か、伝播の停止

| # | 場所 | 目的 | 判定 | 根拠 |
|---|---|---|---|---|
| 40 | `raw.tsx:183-197`、`bookmark.tsx:186-204`、`bookmark.tsx:84-90` | TL の項目の click で位置を選ぶ (フィルタの中では移る) | 判断できない (F5) | 他の 6 箇所 (重なり 5) は選択範囲が残る click を除くが、ここは除かない。文字を選び終えた click でも位置の選択が切り替わり (選んでいた項目なら外れる)、DR-0062 §3 の「項目を選んでいる間は comment タブが押せる」にも響く。意図かどうかは DR-0058 / DR-0062 / DR-0068 に記述が無く、kawaz の裁定か、その振る舞いを決めた記録で決まる。**直した** (統括の判断で他の 6 箇所に揃えた): 文字を選び終えた click は位置の選択・フィルタ中の移動・全文展開・スレッドの開閉に数えない。DR-0058 / DR-0062 / DR-0068 にこれと異なる定めは無かった。`e2e/comment-select.e2e.ts` の「a drag choosing text in an item leaves the position as it was」が変更前に両エンジンで落ち、変更後に通ることを確かめた |
| 41 | `markdown-view.tsx:435-445`、`SessionList.tsx:98-107`、`bookmark.tsx:113-118`、`ItemFolded.tsx:150-169` | 見出しの開閉、セッションの行の遷移、スレッドの開閉、畳んだ吹き出しの開閉を、文字を選び終えた click では行わない | 要る (F5) | 押した時に読むだけで状態を持たない。一覧が 3 通りに分かれている。**直した**: 7 箇所の判定を `click-kind.ts` の `clickKind` (`control` / `choice` / `area`) 1 つに寄せ、操作できる要素の一覧を `a[href], button, input, textarea, select, summary` の 1 つにした。数えるのは click を聞いている要素の中の操作できる要素だけ (`CodeCopyFrame` がリンクに課していた条件)。見出しの開閉とコードのコピーボタンは入力欄・select・summary も除くようになるが、どちらの中にもそれらは描かれない。`href` の無い `<a>` は操作できる要素に数えない (HTML の定義どおり) |
| 42 | `CodeCopyFrame.tsx:43-45`、`agents.tsx:48`、`useJsonStringCopy.tsx:143-146` | ボタン・リンクの click を祖先へ伝えない | 判断できない (F5) | 祖先の TL の項目は `clickIsOnControl` で `a`・`button` を既に除き、`useJsonStringCopy` のホストの onClick もボタンの中なら何もしない (`:114-116`)。TL の外 (見出しの開閉 `markdown-view.tsx:442` も `a[href], button` を除く) で使われる祖先の組を全部調べれば、外せるかが決まる。**決着: 要る**。祖先の組に、findings が見ていなかった document の click (入力パネルを外側の click で閉じる `useFabPopup`) がある。入力パネルを開いたまま TL のコードのコピーボタンを押すと、今はパネルが開いたまま残り、`stopPropagation` を外すとパネルが閉じることを Chromium と WebKit で確かめた。`agents.tsx` と `useJsonStringCopy.tsx` のボタンも同じ document の click に届く位置にあり、同じ理由で残した (この 2 つは e2e では確かめていない)。TL の項目・見出しの開閉・コードの枠の click は、表の 41 の `clickKind` でボタンとリンクの click を除くので、これらの止める処理には頼っていない |
| 43 | `BubbleFooter.tsx:62-65`、`bubbles.tsx:134, 257` | 吹き出しの足元の行・☰ メニュー・dump のダイアログの中の余白の click を、TL の項目の位置の選択に伝えない | 要る (F5) | ボタンでない余白への click は `clickIsOnControl` で除けない。ダイアログは top layer に出ても DOM は項目の中なので click は伝わる |
| 44 | `SessionSearchPanel.tsx:80-135` | 検索結果の 1 件の `role="button"` の `div` の中に、ブックマークと resume の `<button>` を入れ、click と keydown (Enter / Space) の両方で `stopPropagation` する | 置き換えられる (F5) | 行き先を本物の `<a href>` (または `<button>`) にし、2 つのボタンをその兄弟に並べれば、伝播を止める処理と `role="button"` の keydown の自作 (`:85-90`) が要らない。`FileTree.tsx:92-102`、`FileSearchPanel.tsx:66-84` が既にこの形で、ボタンの入れ子は不正な HTML で click の対象も競合すると書いている。**直した**: ブックマークと resume のボタンを行の兄弟 (`.session-search-hit-actions`) に移し、`stopPropagation` 4 つ (click 2、keydown 2) を消した。ボタンは CSS の grid と subgrid で 1 行目の右端に重ね、Chromium と WebKit で行の screenshot が変更前とバイト単位で一致した。ボタンの間の隙間の click は下の行に通す (`pointer-events`)。行そのものは `div[role="button"]` と Enter / Space の keydown のまま残した: `<button>` にすると行の上のドラッグで文字が選べなくなり、`<a href>` にするとドラッグがリンクのドラッグになり Space で開かなくなる (両エンジンで確認) |
| 45 | `FileTree.tsx:116-119, 266-268, 478-482` | 行の横のボタン (★、＋、削除) の click を伝えない | 判断できない | ボタンは行のリンク・ボタンの兄弟で、`FileTree.tsx` と `FileSearchPanel.tsx` の中に祖先の click の処理は無い。コメント (`:97-98`) は「念のため」と書く。より上の祖先に委譲の click の処理が無いことを確かめれば外せる。**決着: 要る**。入力パネルは Files のタブでも出ており、その document の click (`useFabPopup`) が行のボタンの click を聞く。入力パネルを開いたまま Files のツリーの ★ を押すと、今はパネルが開いたまま残り、`stopPropagation` を外すとパネルが閉じることを Chromium と WebKit で確かめた。＋ と 削除 は同じ位置にあるので同じ理由で残した (e2e では確かめていない) |

#### その他の `preventDefault`・フォーカス・選択の書き込み

| # | 場所 | 目的 | 判定 | 根拠 |
|---|---|---|---|---|
| 46 | `StatusSessionForms.tsx:418, 656`、`actions.tsx:168`、`UserscriptGlobals.tsx:211`、`SessionCreator.tsx:338`、`SessionSearchPanel.tsx:248`、`FileViewer.tsx:648` | form の submit をページ遷移させない | 要る | 標準 |
| 47 | `StatusSessionForms.tsx:436, 664`、`SessionInputCommentBox.tsx:284`、`SessionInputComposer.tsx:1010, 1105`、`SessionInputAgentBox.tsx:95`、`ProjectAutoMode.tsx:579, 584`、`SessionCreator.tsx:119, 363`、`StatusPanel.tsx:387, 394`、`FileTree.tsx:400, 405`、`FileViewer.tsx:686, 689`、`SecretHandoff.tsx:274`、`CodeEditor.tsx:165`、`SendSplitButton.tsx:93`、`compose-focus.ts:91`、`FilterField.tsx:95, 98`、`SessionSearchPanel.tsx:87` | 欄の上の ⌘Enter・Enter・Esc・Tab・矢印 | 要る | その要素の keydown だけ。状態を持たない |
| 48 | `markdown-view.tsx:960, 2162, 2416`、`tools.tsx:164`、`ComposerAttachments.tsx:77` | リンクの click をアプリ内の動作 (画像の lightbox、目次、対の command / result へ移る) にする | 要る | `href` を残したまま動作を替える定石 |
| 49 | `ModalDialog.tsx:68-71` | Esc での閉じ方を閉じられる時だけにし、閉じるアニメーションを待つ | 要る | `cancel` の `preventDefault` が標準の手段 |
| 50 | `paste-html-as-markdown.ts:16`、`useAttachmentInput.ts:212, 227`、`SecretHandoff.tsx:299` | 貼り付け・ドロップを添付や markdown にする | 要る | 標準 |
| 51 | `SecretHandoff.tsx:244-258` | シークレットの欄の貼り付けを他の貼り付けの処理に渡さず、値を欄に入れずにキーボードを下げる | 要る | 欄の paste だけ。値を DOM に残さないための意図がある |
| 52 | `RequestOverridePicker.tsx:44-55, 88-170` | 静止時は点線下線の文字を出し、押したら `<select>` に差し替えて `focus` と `showPicker()` をする。選んだ・Esc の時だけ文字にフォーカスを戻す (`refocus` の ref) | 判断できない | DR-0041 (`:96`) は見た目 (select を隠した点線下線の文字) を求めている。`<select>` を `appearance: none` (Chromium 84 / Safari 15.4) と `field-sizing: content` (Chromium 123 / Safari 26.2) で点線下線の文字の見た目にできれば、差し替え・`showPicker`・`refocus` が要らない。その見た目で DR-0041 の求めを満たせるかを、Chromium と WebKit で描いて確かめれば決まる。**決着: 要る (残した)**。`appearance: none` と `field-sizing: content` の `<select>` を今の点線下線の文字と並べて描くと、WebKit では大きさも見た目も同じになり、Chromium では見た目は同じだが箱の高さが 23px から 17px に変わった。ただ DR-0041 §6 と判断の 19 は「静止時は select を描かず、押した時だけ select にする」を kawaz の裁定として定めており、静止時から select を描く形はこの定めを変えることになるので、置き換えなかった。置き換えるなら、まず DR-0041 の判断 19 を見直す裁定が要る |
| 53 | `paste-html-as-markdown.ts:22-24, 36`、`useAttachmentInput.ts:78-97`、`compose-focus.ts:103, 116-136`、`SessionInputComposer.tsx:632-684`、`StatusSessionForms.tsx:98-99`、`ProjectAutoMode.tsx:559-560`、`PasteButton.tsx:167`、`FileTree.tsx:396`、`ComposePreview.tsx:37`、`SendSplitButton.tsx:96`、`FilterField.tsx:76`、`ImageLightbox.tsx:59`、`ItemFolded.tsx:147`、`useDayJump.ts:116`、`FileViewer.tsx:589` | 自分の欄・ボタン・項目へのフォーカスとキャレットの位置 | 要る | 書く先は自分の要素だけで、文書の選択や他の部品のフォーカスに触らない |
| 54 | `FileTree.tsx:412-424` | 新しいファイルの名前の欄を、フォーカスが外れたら取り消す | 要る (F1) | 欄の blur だけ。状態を持たない |
| 55 | `ImageLightbox.tsx:18-30, 52-70` | どこからでも画像の lightbox を開く (モジュール変数の開く関数)、dialog のどこを押しても閉じる | 要る | `closedby="any"` は背景の click だけで閉じ、Safari は 27.3 beta (BCD) なので代わりにならない。開く関数は unmount の時に無条件で null にする (`:27-29`) ので、Host が 2 つ mount されて片方が外れると開けなくなる。Host は `App` に 1 つなので今は起きない |
| 56 | `UsageChart.tsx:130-131` | 棒の上にある間、下の行に値を出す | 要る | 値の文字を出すので JS が要る。mouseleave で戻る |

#### タイマー・モジュール変数・CSS

| # | 場所 | 目的 | 判定 | 根拠 |
|---|---|---|---|---|
| 57 | `useSecondTick.ts:11`、`useNow.ts:10`、`useSharedNow.ts:19`、`useCacheRing.ts:36`、`CacheRing.tsx:77`、`translation.ts:220`、`UsageStats.tsx:257`、`UsageView.tsx:411` | 経過時間の時計と定期の読み直し | 要る | 時刻で変わる表示と定期の取得。購読者がいる間だけ |
| 58 | `CwdTree.tsx:131`、`FileSearchPanel.tsx:142`、`useQuotableSelection.ts:39` | 入力・選択が落ち着くのを待つ (debounce) | 要る | 待つ長さの根拠は DR-0062 §3 ほか |
| 59 | `useJsonStringCopy.tsx:128`、`CopyButton.tsx:33`、`RequestOverridePicker.tsx:189`、`SecretHandoff.tsx:192`、`StatusPanel.tsx:300`、`TurnResponding.tsx:91`、`emoji-badge.ts:185-192` | 知らせ・印を一定時間で消す、幅のアニメーションの後片付け | 要る | 表示とタイマーを同じ effect で持ち、消える時に外す |
| 60 | `rendered-text-search.ts:145-152, 245-259`、`filepath-existence-cache.ts:86`、`comment-quotes.tsx:210-235`、`useAttachmentInput.ts:91-97` | 同じ task の中の変更を microtask で 1 回にまとめる | 要る | まとめるための旗は実行の頭で戻す |
| 61 | `useScrollHold.ts:221`、`useStickToBottom.ts:100-108`、`keep-scroll.ts:165` | 1 frame に 1 回にまとめる・描く前に直す | 要る | 23、24、27 の一部 |
| 62 | `math-render.tsx:25-26`、`math-typeset.ts:88`、`translate.ts:125, 231, 243, 297`、`highlight.ts:161`、`mermaid-render.ts:48, 75, 92`、`mermaid-prefs.ts:40`、`raw-view-mode.ts:81`、`plamo-translate.ts:66, 122`、`trace.ts:142`、`request-generation.ts:22`、`session-input-store.ts:230, 431`、`comment-quotes.tsx:489`、`filepath-existence-cache.ts:42-43`、`main.tsx:49, 72`、`translation.ts:360` | 読み込みの使い回し、番号、設定の 1 か所の値、購読の前回の値 | 要る | UI の広い範囲の効き方を決める状態ではない |
| 63 | `keep-scroll.ts:99, 148, 150`、`navigation.ts:403`、`ImageLightbox.tsx:18` | 操作に関わるモジュール変数 | 要る | 27、15、55 で扱った |
| 64 | `ws.ts:114, 1383-1395`、`plamo-translate.ts:117` | WebSocket の接続と再接続の待ち、翻訳の再試行の待ち | 要る | UI のイベント処理でない |
| 65 | `useJsonStringCopy.tsx:1-15, 99-130` | JSON の文字列のトークンに、1 つのコピーボタンを mouseover / click の委譲で重ねる | 要る | トークンごとに要素を作らないための設計意図 (`:6-15`) がある。状態はボタンの位置 1 つで、外へ出たら消える |
| 66 | `composer-keydown.ts:39-54` (`autosizeTextarea`) | textarea の高さを中身に合わせる | 置き換えられる (置き換え済み) | 呼び出し元が無い (`autosizeTextarea\(` の検索は定義の 1 行だけ)。高さを中身に合わせるのは `app.css:2180, 9594, 9831, 10119` の `field-sizing: content` が持つ。**直した**: `autosizeTextarea` と、それだけが使う `COMPOSER_*` の定数、どの要素にも付かない `.composer` 系の CSS (`.composer`、`.composer-mention`、`.composer textarea`、`.composer-actions`、`.composer button[type="submit"]`) を消した |
| 67 | `SessionInputFrame.tsx:54-89`、`textarea-top-resize.ts:15-22` | 入力欄の上端のつまみで高さを変える | 要る | 高さはブラウザの組み込みの resize と同じ inline style に書く (設計意図 `textarea-top-resize.ts:11-14`) |
| 68 | `app.css:886-887, 3435-3436, 8126-8130, 8207-8213, 8229-8238, 8247-8251, 12197, 12227-12240` | ドラッグの持ち手の `touch-action: none` と `user-select: none`、中の textarea・読む箱だけ `text` に戻す | 要る | 固定の CSS で、JS の状態で切り替えない |
| 69 | `app.css:4535-4576, 5736-5746, 10267-10321` ほか `pointer-events` の 21 行 (コメント含む) | 見えない間のボタンや重なる表示を押せなくする | 要る | 固定の CSS と疑似クラス (`:hover`、`:focus-visible`) と、部品の class (`.revealed` 等) で決まる |
| 70 | `app.css` の `:has()` 60 行 | DOM の構造と属性から見た目を決める | 要る | JS の状態を持たない (1 行ずつは読んでいない、上記) |
