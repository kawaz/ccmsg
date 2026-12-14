# DR-0065: 入力欄に貼り付けられた HTML を markdown に変換して挿入する

- Status: Accepted (kawaz 2026-11-25) — ✅ 実装済み
- Date: 2026-11-25

## Context

Web ページからコピーしたリンク付きテキストを入力欄へ貼り付けると、ブラウザ既定では `text/plain` のみが挿入されリンク情報が失われる。入力欄の `paste` イベントで `text/html` を読み取り markdown に変換すれば、`[label](url)` 形式で貼り付けられる。kawaz の指示 (2026-11-25):

> そうしたいです。リストとかテーブルもいける？ ちなみに ⌘+Shift+v だと text/plain にするとかもちゃんとやってほしい。

設計判断のための実測 (クリップボード構造・undo・ライブラリ比較・bundle サイズ) は [findings 2026-11-25](../findings/2026-11-25-paste-html-clipboard.md) を参照。

## Decision

### 1. 対象の入力欄と変換をスキップする条件

メッセージ本文を書く textarea への貼り付けを対象とする:

- FAB の入力欄 (`SessionInputComposer` の main・comment・agent の各タブの欄)
- Status タブの新規セッション起動時の初回 prompt、再起動・fork フォームの prompt (`StatusSessionForms`)
- `SessionCreator` の PROMPT

以下の貼り付けでは変換を行わず、ブラウザ標準の貼り付け動作に任せる:

- **ファイルを含む貼り付け**: 従来どおり添付処理 ([DR-0015](./DR-0015-composer-attachments.md) §2.5) が引き受け、併存する `text/html` は使わない
- **`text/html` が無い貼り付け**: ⌘⇧V (スタイルを合わせて貼り付け) では `paste` イベント時点で `text/html` が除外されて届く (Playwright の Chromium / WebKit および実機の Chrome 159 で実測)。形式の有無は操作ごとに決まり、同じクリップボード内容でも ⌘V なら `text/html` が届くため、修飾キーではなく `text/html` の有無で判定する
- **読み取り専用の間** (送信応答待ちの間)
- **markdown 変換の意味がある要素を含まない HTML** (§2)

### 2. 変換トリガの判定

次のいずれかの要素を 1 つ以上含む HTML のみ変換を開始する:

- `http(s)`・`mailto` のリンク (`a[href]`)
- `http(s)`・`mailto` の画像 (`img[src]`)
- リスト (`ul` / `ol`)
- 表 (`table`)
- 見出し (`h1`〜`h6`)
- 引用 (`blockquote`)
- `pre` / `code`
- 水平線 (`hr`)

段落・改行・太字・斜体・打ち消し線・装飾用 `span` / `div` のみで構成された HTML は変換しない。エディタやターミナルからコピーしたテキストの字下げ・改行・空白・タブを 1 文字も変えないためである:

- macOS の Chrome は、クリップボードに RTF のみある場合 (Terminal 等) に Cocoa の HTML 変換で `text/html` を生成する。この HTML は 1 行ごとの `<p>` と太字 `<b>` で構成される
- VS Code のコピーは空行に `<br>` を含む

代償として、太字のみの断片は従来どおり `text/plain` として貼り付けられる。判定は `DOMParser` で文書外の DOM ツリーを作って行う (§5)。変換有無を `paste` イベント内で同期判定してブラウザ既定の貼り付けを止める必要があるため、判定コードのみ初期 bundle に含める。

### 3. 挿入方式

`paste` イベント内でブラウザ既定の貼り付けを止め、イベント終了後に読めなくなる `text/html` と `text/plain` を同期的に取得しておく。その後、変換モジュールを動的 import で読み込み、`document.execCommand("insertText")` で貼り付け時の選択位置へ挿入 (選択範囲があれば置換) する。

- `execCommand("insertText")` を使う理由は、textarea の undo 履歴を維持したままテキストを挿入できる手段がこれ以外に無いため。`await` を挟んでも ⌘Z / ⌘⇧Z がブラウザ標準の貼り付けと同じく動作する (`value` 書き換えや `setRangeText` では ⌘Z で戻らないことを Chromium / WebKit で実測)
- 挿入に伴い `input` イベントが発火するため、入力欄の `onInput` (下書き保存等) も従来どおり動く
- 挿入直前に選択範囲を同じ範囲へ再設定する。直前の手入力に続けて `insertText` すると手入力と 1 つの編集単位にまとまってしまう (⌘Z で直前入力まで消える: Chromium は最後の 1 文字、WebKit は連続入力全体) が、選択範囲を再設定することで別編集単位に分離され、ブラウザ標準の貼り付けと挙動が一致する (Chromium / WebKit で実測)
- モジュール読み込み待ちの間にフォーカスが外れても、元の入力欄へフォーカスを戻して挿入する。待ちの間に内容が変わっていなければ貼り付け時の選択位置へ、変わっていれば現在の選択位置へ挿入する
- 読み込みや変換に失敗した場合は貼り付け内容が失われないよう、`text/plain` を同じ方式で挿入する

貼り付けハンドラは 1 つに集約する (`paste-html-as-markdown.ts` の `pasteHtmlAsMarkdown`)。添付対応欄では添付用の `onPaste` (`useAttachmentInput`) が添付判定の後ろで呼び、他の欄では `onPaste` に直接接続する。

### 4. 変換ルール

`htmlToMarkdown(html: string): string | null` (`html-to-markdown.ts`) は HTML 文字列を受け取り、markdown 文字列または「変換不要」(`null`) を返す純関数である。

HTML 要素と markdown 出力の対応:

| HTML | markdown |
|---|---|
| リンク | `[label](url)` |
| `ul` / `ol` (入れ子・`start` を含む) | `- ` / `1. ` |
| 表 | GFM テーブル。桁揃え用空白は詰める。セル内改行は `<br>` |
| `h1`〜`h6` | `#`〜`######` |
| `strong` / `b` | `**…**` |
| `em` / `i` | `*…*` |
| `del` / `s` | `~~…~~` |
| `code` | `` `…` `` |
| `pre` | フェンスコードブロック (言語名が取れれば付与) |
| `blockquote` | `> ` |
| `br` | `\` による強制改行 |
| `p` | 空行で区切った段落 |
| `img` | `![alt](url)` |
| `hr` | `---` |

markdown 構文として誤解釈される文字はエスケープする。細部の規則:

- 表の桁揃え空白を詰めるのは、送信先が AI であり、全角文字で桁揃え自体が崩れるため
- コードブロックの言語は `<pre><code class="language-…">`、`pre` 自身の `language-…`、親要素の GitHub `highlight-source-…` から取得する。本 webui の吹き出し内コードブロックにも `language-…` を付与して描画する (コピー時に言語が復元される)
- リスト項目は内部に段落 (`<p>`) が 2 つ以上ある場合のみ loose とし、段落 1 つの項目は tight にする (本 webui のように tight リスト項目も `<p>` で包む描画系への対応)
- 見出し行 (`th` / `thead`) の無い表 (表計算ソフトからのコピー等) は先頭行を見出し行にする (markdown テーブルは見出し行が必須で、無いと空の見出し行が生成されるため)
- リスト直下の入れ子リスト (ワープロソフトの出力形式) は直前の項目内へ移動する
- `font-weight` が通常指定の `<b>` / `<strong>` (ドキュメント編集ソフトが全体を包む `<b style="font-weight:normal">`) は太字にしない
- コード外の U+00A0 (NBSP) は通常の半角スペースに変換する (WebKit は要素境界の空白を U+00A0 としてコピーするため)
- テキストの無いリンク (アイコンのみの見出しアンカー等)、ボタン、文字の無い段落 (ブロック間の `<br>`) は出力しない
- 本 webui の markdown 描画が生成したリンク (`md-…-link` クラス) は元へ戻す。描画時に自動付与されたリンク (ファイルパス・issue・添付・コード内 URL) や相対パスリンクは webui 内遷移専用のためテキストのみ残す。画像リンク (`🖼 alt`) は画像記法へ戻す

### 5. セキュリティ

- クリップボードの HTML は表示中ドキュメントへ挿入しない (`innerHTML` 等でライブ DOM に流さない)。`DOMParser` で独立ドキュメントにパースし、`hast → mdast → 文字列` の木変換のみ行う。`DOMParser` 文書内ではスクリプトは実行されず画像取得も発生しない (E2E で検証)
- `script`・`style`・`template`・HTML コメント・イベント属性は出力から除去する
- リンクおよび画像の URL は、URL としてパース可能かつスキームが `http` / `https` / `mailto` のもののみ残す。それ以外 (`javascript:`・`data:`・相対 URL 等) はリンクテキスト (画像なら `alt`) のみ残す。相対 URL は貼り付け先で解決できないため除外する
- 出力は純粋な markdown テキストとし、HTML タグは表セル内改行の `<br>` ([DR-0010](./DR-0010-timeline-markdown-rendering.md) §3) 以外一切出力しない

### 6. ライブラリ構成と bundle サイズ

- `DOMParser` → `hast-util-from-dom` → `hast-util-to-mdast` → `mdast-util-to-markdown` で構成する。3 パッケージとも syntax-tree (unified) の MIT / ISC ライセンスで継続メンテナンスされており、webui の markdown 描画が既に依存する mdast 資産に乗る
- 変換処理 (`html-to-markdown.ts` と関連パッケージ) は初回変換時に動的 import する別 chunk に分離する。初期 bundle に載せるのは貼り付けハンドラとトリガ判定 (`pasted-html.ts`) のみ
- GFM テーブルおよび打ち消し線の `toMarkdown` は `mdast-util-gfm-table` / `-strikethrough` を使わず、`gfm-to-markdown.ts` に自前実装する (エスケープ規則は 2 拡張と同一)。これら 2 パッケージは初期画面の markdown パーサと同じモジュールを共有しており、別 chunk から `toMarkdown` 側を import すると bundler が `mdast-util-to-markdown` のハンドラ一式ごと entry へ引き上げてしまう (実測で entry が gzip +6.8KB)
- 実測 (minify、v0.404.0 ベース): entry は 864,763 → 867,565 bytes (gzip 276,085 → 277,952 bytes)。増加分はハンドラ・判定・chunk 共有モジュールの export のみ。変換 chunk は 58,137 bytes (gzip 18,867 bytes)

### 7. 試験の観点

- **純関数テスト** (`html-to-markdown.dom.test.ts`、happy-dom の `DOMParser`): 各要素の変換、入れ子、表の揃え・セル内改行・`|`。実コピーの fixture (`test/fixtures/paste-html/`) として以下を検証:
  - GitHub 描画の Chromium / WebKit コピー
  - 本 webui 吹き出しのコピー
  - 試験ページの見本 (実機 Chrome・iPhone Safari の `text/html`。iPhone の `Apple-converted-space` は半角空白 1 つに正規化)
  - Monaco エディタのコピー
  - Cocoa 変換の HTML
  - ドキュメントソフト・表計算ソフト形式のサンプル

  あわせて、変換スキップ対象 HTML・危険 URL・script が除去されることも検証する。fixture の出力が Chromium / WebKit の `DOMParser` と一致することは実測済み
- **ハンドラテスト** (`paste-html-as-markdown.dom.test.ts`):
  - カーソル挿入・選択範囲置換・読み込み待ち中にフォーカスが外れた場合
  - `text/html` 無し・判定 false・読み取り専用・先行ハンドラで処理済みの場合にブラウザ既定のまま動くこと
- **各入力欄の結線**: §1 の全欄で HTML 貼り付けが markdown 化され、plain 貼り付けはブラウザ既定のまま、ファイル付き貼り付けは添付になること
- **E2E** (`paste-html.e2e.ts`、Chromium / WebKit):
  - 吹き出しのコピーが元の markdown で貼り付けられ、⌘Z で取り消し、⌘⇧Z でやり直せること
  - 選択範囲の置換
  - エディタおよびターミナル (Cocoa 変換 HTML) のコピーが `text/plain` のまま 1 文字も変わらず入ること
  - HTML 内の script やイベントが実行されず、外部画像の取得も起きないこと
  - ⌘⇧V が `text/plain` になること (Chromium のみ。Playwright は WebKit へ ⇧⌘V 編集コマンドを送れない)

### 8. 貼り付け形式を選べるボタン (kawaz 2026-11-25)

kawaz の指示の要点: 挿入形式を選べる貼り付けボタンを添付ボタン (📎) の横に置く。押しても textarea のフォーカスを奪わない。クリップボードが空・読み取り不可なら何もしない。中身が plain なら `[ plain | markdown | quote | block | attachment(size) ]`、HTML なら `[ plain | markdown | attachment(size) ]` へ変形し、画像等のその他データならカーソル位置に `[FILE<N>]` を挿入する。選択肢バーは DOM 行のスペースを使わず、フォーム内に収まるよう元ボタンの上に重ね、変身するような短いアニメーションで広げる。エラー時は何も挿入せず何も表示しない。

#### 配置と操作可能な条件

- 対象は §1 の各入力欄。操作行の左から 📎、📋、`md | source` の順に並べる。📎 の無い欄 (Status の起動・再起動・fork prompt、`SessionCreator` の PROMPT) は左から 📋、`md | source` (並び順は [DR-0010](./DR-0010-timeline-markdown-rendering.md) §15)。`SessionCreator` は 📋 と `md | source` を 1 行 (`session-creator-compose-row`) にまとめる
- アイコンは 📋、`aria-label` と `title` は「貼り付け方を選ぶ」。スタイルは 📎 と同じ (`composer-attach-btn`)
- モバイル幅 (app.css の 720px 以下) の右下入力欄では、📎 と 📋 の左右余白を 0 にする。幅 390px で下部行 (📎・📋・`md | source`・effort・3 分割ボタン) が 1 行に収まるようにするため (kawaz 2026-11-25)
- `md | source` が `md` プレビュー中の間 (編集不可) と送信応答待ちの間は無効化する
- 押下しても textarea のフォーカス・カーソル・選択・ソフトウェアキーボードを維持する。📎・btw・後で・添付 × と同じく、textarea にフォーカスがある間は押下開始時の既定動作を抑止する (`compose-focus.ts` の `keepsFocusOf`)。選択肢バー内のボタンも同様
- コンポーネントは 1 つ (`PasteButton`) とし、各欄から `md | source` コンテキスト (`useComposeView`) と、添付対応欄では添付関数 (`useAttachmentInput` の `attachFiles`) を渡す

#### 押下時の分岐

クリック操作内で `navigator.clipboard.read()` を呼ぶ。読み取り不可 (拒否・未対応・エラー) または中身が空なら何も挿入せず何も表示しない。クリップボードの中身に応じて 3 分岐する:

1. **HTML**: `text/html` があり §2 の判定で変換対象 → `[ plain | markdown | attachment (size) ]` を展開
2. **plain**: `text/plain` があり 1 に該当しない (`text/html` 無し、またはトリガ要素無しの HTML) → `[ plain | markdown | quote | block | attachment (size) ]` を展開
3. **その他** (画像などの非テキストデータのみ): 選択肢バーを出さず、添付機能 (DR-0015 §2.4) でファイル添付してカーソル位置に `[FILE<N>]` を挿入する。ファイル名は `pasted.<MIME の subtype>` (例: `pasted.png`) とし、添付拡張子はこのファイル名から決まる

添付非対応の欄 (Status の起動・再起動・fork、`SessionCreator`) では選択肢から `attachment` を省き、3 の非テキストデータでは何も挿入・表示しない。

読み取ったクリップボード内容は選択肢バーを開いている間だけ保持し、閉じたら破棄する。

#### 選択肢バーのレイアウトとアニメーション

- 見た目は連結ボタン (`.joined-buttons`、3 分割送信ボタンや `md | source` と共通): 選択肢を隙間なく 1 枠に並べ、外側の角のみ丸め、区切りに 1px 縦線を入れる。2 段に折り返した際も外枠は全体で 1 つとし、段間の横線は引かない
- 選択肢バーは `popover="auto"` の要素で top layer に描画し、操作行のレイアウト領域は消費しない。top layer の包含ブロックは画面全体のため、操作行を anchor (`--compose-paste-row`) にして左右の端を行の左右の端に置き、最大幅を行の幅にして、フォーム内容幅の範囲に収める
- CSS anchor positioning で 📋 にアンカー配置する。横は 📋 の中央揃え (`justify-self: anchor-center`) で、はみ出す場合はブラウザが行内へ寄せる。縦は下端を 📋 の下端に揃え、上 (本文欄側) へ伸ばす。行幅を超える場合は折り返す (狭幅で 2 段)
- 展開時は 📋 のサイズ (`anchor-size()`) から展開サイズへ、幅と高さを 120ms でアニメーション展開する (`@starting-style` + `interpolate-size: allow-keywords`)。`prefers-reduced-motion: reduce` ではアニメーションしない。閉じる際は即時非表示
- 📋 と操作行は入力欄ごとに存在し同じ anchor 名を使うため、`anchor-scope` で名前スコープを 📋 と選択肢バーのラッパ内、操作行の中にそれぞれ閉じる
- 使用する CSS 機能と `popover` は Playwright の Chromium と WebKit の双方で動作確認済み

#### 閉じ方

- 選択肢バーの外側を押す・Esc・入力欄への文字入力で何も挿入せず閉じる。選択肢をクリックすると挿入して閉じる。選択肢バーは 📋 に重なるため、開いている間 📋 は押せない
- 外側を押す・Esc で閉じるのはブラウザの light dismiss (`popover="auto"`) に任せる。外側を押した判定は pointerdown と pointerup の両方が外側の時で、タッチで外側をスクロールし始めただけでは閉じない。📋 は選択肢バーの `popovertarget` (`popovertargetaction="hide"`) で、light dismiss は 📋 の押下を外側に数えない
- Esc は選択肢バーのみを閉じる。ダイアログの中では、Esc の close request は一番上の選択肢バーにだけ届く (Chromium / WebKit 実測)。入力パネルの Esc の処理は、パネルの中に展開中の `popovertarget` (`aria-expanded="true"`) がある間は何もしない
- 閉じたこと (`toggle` の `closed`) を部品の状態に写し、読んだ中身を破棄する。開く・閉じるは状態から選択肢バーの表示へ layout effect で写す (中身を描いた後に開くので、展開のアニメーションがその中身に効く)

#### 挿入テキストの生成

いずれもカーソル位置 (選択範囲があれば置換) へ §3 の `insertAtSelection` で挿入する (⌘Z / ⌘⇧Z 対応)。テキスト生成は純関数 (`paste-ways.ts` の `pastedText`) が担い、挿入位置より前の文字列 (選択時は開始位置より前) から「行途中か」を判定する (行頭は欄の先頭または改行直後)。

| 形式 | 挿入する文字列 |
|---|---|
| `plain` | `text/plain` そのまま |
| `markdown` | HTML なら §4 の変換結果、plain なら `text/plain` そのまま (markdown テキスト扱い)。行途中なら前に改行 1 つ、後ろに常に改行 1 つ |
| `quote` | `text/plain` の各行頭に `> ` (空行は `>`)。行途中なら前に改行 2 つ、行頭 (欄先頭・直前が空行も含む) なら 1 つ。後ろに改行 2 つ |
| `block` | `text/plain` を `` ```lang `` と `` ``` `` で囲む。バッククォート数は本文中の最長連続数 + 1 (最低 3 つ)。前後改行は `markdown` と同じ |
| `attachment (size)` | `text/plain` を `pasted.txt` (`text/plain`) として添付し、カーソル位置に `[FILE<N>]` を挿入する。HTML の場合も添付内容は `text/plain` |

- `quote` と `block` は `text/plain` 末尾の改行で余分な空行を作らない (`a\n` は 1 行扱い)。改行コードは `\n` と `\r\n` に対応
- `block` の言語推定 (`codeLanguageOf`) は簡易判定: 先頭 shebang (`sh` / `python` / `ts` / `js` / `ruby` / `perl`)、JSON パース成功なら `json`、`<` 始まりは `html` (`<?xml` は `xml`)、典型的な行頭パターン (`diff --git` / `@@` → `diff`、`fn ` / `let mut ` / `use std::` → `rust`、`package ` / `func ` → `go`、`def …:` / `from … import ` / クォート無しの `import …` → `python`、クォートや波括弧付き `import` / `export const` 等 / `const`・`let` 宣言 / `interface` / `type … =` → `ts`、`$ ` や典型コマンド (`git`・`jj`・`bun`・`npm`・`cd`・`ls`・`curl`・`just` 等) 始まり → `sh`)。該当無しなら言語省略
- `size` は `text/plain` の UTF-8 バイト数。1,000 未満は数字のみ (`512`)、1,000 以上は 1,000 で割って切り上げた `#,###k` (`2k`、`1,234k`)
- HTML の `markdown` 選択時は §6 の変換 chunk をその場で動的読み込みする。読み込み・変換失敗時は何も挿入しない
- `attachment` および非テキストデータの `[FILE<N>]` は 📎 と同じ添付挿入 (`useAttachmentInput`) を使う。選択範囲は置換せず開始位置に挿入し、⌘Z 対象外 (undo 維持挿入は `plain`・`markdown`・`quote`・`block` の 4 形式)
- 選択肢バーのラベルは英語のまま `plain` / `markdown` / `quote` / `block` / `attachment (size)` とする

#### 既存の貼り付け操作との関係

⌘V・長押し貼り付け・⌘⇧V (§1〜§3) の挙動は変更しない。貼り付けボタンは形式を明示選択したい時の追加入口である。

#### 試験の観点

- **純関数** (`paste-ways.test.ts`): 形式ごとの前後改行 (行途中 / 行頭 / 欄先頭 / 直前空行)、空行、末尾改行と CRLF、バッククォート含有テキスト、言語推定、`size` の 1,000 境界と UTF-8 バイト数
- **コンポーネント** (`paste-button.dom.test.ts`): 読み取り不可・空時の無動作、HTML / plain / 装飾のみ HTML / 画像の分岐、選択による挿入と閉鎖 (選択置換、`attachment` は `pasted.txt`)、📋 と選択肢押下時にフォーカスが動かないこと、外側クリック・Esc (外部へ漏れない)・文字入力・📋 再押下で閉じること、`md` プレビュー中の無効化、添付非対応欄
- **E2E** (`paste-button.e2e.ts`、Chromium / WebKit、幅 1280 / 390、FAB 入力欄の main タブと comment タブ): 📋 → 選択肢バー → 挿入、選択肢バーがフォーム内に収まること、⌘Z の最初の 1 段 (最初の `historyUndo` input) がブラウザ標準貼り付けと同じく貼った分だけ消して手入力を残すこと (Playwright の WebKit は 1 回の ⌘Z で複数段戻す揺れがあるため最終値でなく最初の 1 段で比較)、⌘⇧Z、選択置換、`attachment` と画像添付、Esc で選択肢バーのみ閉じること。クリップボードは許可を与えたブラウザ context 内のものを使い、OS クリップボードは変更しない
- 実測 (minify、v0.405.0 ベース): entry は 867,565 → 872,716 bytes (gzip 277,931 → 279,777 bytes)

## Alternatives Considered

- **案 A: `rehype-parse` (`parse5`) + `rehype-remark` + `remark-gfm` + `remark-stringify`**
  - 不採用理由: 出力は採用案と 1 文字も変わらず、サイズが 3 倍 (minify 317KB)。ブラウザ標準の `DOMParser` で十分
- **案 B: `turndown` + `@joplin/turndown-plugin-gfm`**
  - 不採用理由: 軽量 (minify 18KB) だが既定で `script` と `style` の中身が出力される。エスケープ過多で強制改行も行末空白になる。本家 gfm plugin はメンテ停止中であり、木構造を経ないため URL 許可リスト等を木上で綺麗に制御できない
- **案 C: HTML DOM から markdown 文字列を自前生成する**
  - 不採用理由: HTML の空白折りたたみ・暗黙段落・崩れたリストや表の正規化を再実装することになる
- **案 D: ⌘⇧V を直前 `keydown` の修飾キーで判別する**
  - 不採用理由: `paste` イベント時点で `text/html` が外れて届くため不要。メニューからの「スタイルを合わせて貼り付け」も統一的に扱える
- **案 E: 段落・改行・太字も変換トリガに含める**
  - 不採用理由: ターミナル (Cocoa 経由) やエディタのコピーで字下げ・空白が崩れる (§2)

## Consequences

- 変換対象外となるもの:
  - 太字・斜体のみの断片 (§2)
  - ドキュメント編集ソフトの `span` インライン style による太字・斜体
  - タスクリストのチェックボックス (項目テキストは残る)
  - 表のセル結合
  - 入れ子の表 (テキスト化)
  - 数式 (MathML は出力しない)
- 相対 URL のリンク・画像はテキスト (または `alt`) のみになる
- iPhone の Safari には `text/html` を除外して貼る操作が無い (長押しメニューの貼り付けは textarea にも `text/html` を渡す、実測)。トリガ要素を含む HTML は常に変換される
- 未検証事項:
  - 実機 iPhone Safari で 📋 押下時の「ペーストを許可しますか？」承認後に選択肢バーが出ること、および選択肢ボタン押下時にソフトウェアキーボードが維持されること
  - macOS Safari で 📋 押下時のクリップボード読み取り確認 UI
  - macOS Safari・Firefox での「プレーンテキストとして貼り付け」(Safari 既定は ⌥⇧⌘V)
  - 他アプリからのコピー `text/html` を Safari が書き換える際の形式
  - 表計算・ドキュメント編集ソフト・ターミナルの実コピー `text/html` (OS クリップボード経由での採取が必要)

## 関連

- [DR-0010](./DR-0010-timeline-markdown-rendering.md) — markdown 描画 (`<br>` の扱い、画像の `🖼 alt` リンク描画)
- [DR-0015](./DR-0015-composer-attachments.md) — 添付の貼り付け
- [DR-0062](./DR-0062-comments.md) — 入力パネルの comment タブ
- [findings 2026-11-25](../findings/2026-11-25-paste-html-clipboard.md) — 事前実測
