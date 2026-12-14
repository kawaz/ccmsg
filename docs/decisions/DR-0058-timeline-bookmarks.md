# DR-0058: TL 項目のブックマーク (☆/⭐・⭐ フィルタ)、フィルタ項目クリックによる TL 移動 (`seek=true`)、ユーザ発言フィルタ (👤)

- Status: Accepted (2026-11-20、kawaz の依頼を元に統括が決定、細部はワーカーが §10 に起草) — ✅ 実装済み (protocol の `bookmarks.ts` (`bookmark_set` / `bookmark_rows` / `ev:"bookmarks"`)、`Paths.bookmarks`、`TimelineFilter` の `bookmark`、daemon の `bookmarks.ts` と `server.ts` の 2 つの op、webui の `StackedLabels` / `StarMark`、SESSIONS の並べ替えのボタン、`timeline/bookmark.tsx` の `BookmarkStar` / `MergedItem`、`ItemRawToggle` の ☆⭐、`listed-bookmarks.ts`、`useBookmarkRows`、`TOOLBAR_BADGE_KINDS`、Timeline の `itemBodies` / `jumpTo`、app.css の `.star-mark` / `.tl-item-star` / `.tl-lines[data-filter="bookmark"]`、§11 の 👤 (`TimelineFilter` の `prompt`、protocol の `prompt-rows.ts` (`prompt_rows`)、daemon の `prompt-rows.ts`、webui の `usePromptRows`・`listedPrompts`・`.tl-lines[data-filter="prompt"]`、2026-11-21)、§3 のユーザの発言の「↑前 | 次↓」(`timeline/PromptSteps.tsx`、`ItemRawToggle` の `promptSteps`、Timeline の発言の並び、`usePromptRows` の `outsideWindow`、`toolbar-offset.ts` の `scroll-margin-top`、app.css の `.tl-item-prompt-steps`、2026-11-22))
- Date: 2026-11-20

## Context

kawaz の依頼 (2026-11-20) の要点:

- TL の項目をブックマークし、`say` / `permit` と同様に daemon がセッションごとの uuid 配列として永続化する
- uuid を持つ項目に ☆ / ⭐ を出してトグルし、uuid の無い項目にも ☆ を出すが押下無効にする。☆ と ⭐ のサイズはフォント差でレイアウトが揺れないように揃える
- jsonl トグルを項目右上へ戻し、全項目で右上に「jsonl ⭐」を並べる (右詰めユーザ発言のみ吹き出し右上の外側: 下端 = 吹き出し上端、右端 = 吹き出し右端)。☆ は jsonl と同じ hover 表示規則、⭐ は常時表示
- TL ヘッダに 🔔 🔐 ⭐ を並べ、⭐ は件数に関わらず常に ⭐ + 1 件以上で赤数字を表示し幅を変えない
- ヘッダの ⭐ で `say` / `permit` と同じ仕組みのフィルタを掛け、フィルタ中の項目クリックで「TL に移動」(未読込なら過去分を自動読込) を全フィルタ共通化する (許可依頼の個別「TL に移動」ボタンは廃止)

## Decision

```mermaid
flowchart LR
  TB["TL ヘッダバッジ (🔔 🔐 ⭐ 👤)"] -->|"replace遷移 (?filter=...)"| FL["CSS フィルタ表示 + 窓外行の時刻合流"]
  FL -->|"notification_list / bookmark_rows / prompt_rows"| M["本文 8lh 抑制 (収まらない項目は data-clamped)"]
  M -->|"収まらない項目クリック"| EX["その場で全文展開 (data-expanded / 移動しない)"]
  M -->|"収まる or 展開済み項目クリック"| JP["?seek=true で /timeline/<uuid> へ replace遷移"]
  JP -->|"窓内"| L["ツールバー直下へ着地 (smooth / 必要なら fold 展開)"]
  JP -->|"窓外"| LO["loadOlderUntil で1ページずつ読込 → 着地"]
```

### 1. 目的

TL 上で後から戻りたい項目に印を付け、どの端末・タブからでも 🔔 / 🔐 と統一されたフィルタ・ジャンプ操作で戻れるようにする。

増やしたくないもの:

- 印の別正本 (daemon が永続化し `ev:"bookmarks"` で全タブへ配信、DR-0050 §1 と同方針)
- フィルタ専用の別描画経路 (窓外項目も窓内と同じ描画部品を使う)
- フィルタ種別ごとの個別移動 UI (`say` / `permit` / `bookmark` / `prompt` で単一のクリック移動規則に統一)

### 2. ブックマーク対象・TL 位置・`seek=true`

- **対象**: TL の URL 位置 (`/s/<sid>/timeline/<uuid>`) になり得る uuid 付き行すべて (`ItemRawToggle` が `data-timeline-uuid` を持つ境界行および fold 内部行の両方、kawaz 2026-11-20)。URL 文法 ([webui-url-grammar](../design/webui-url-grammar.md)) は既存のレコード uuid 規則のまま変更しない
- **fold 内部行への着地**: 対象行が閉じた fold 内にある場合は囲む fold を開き (`openFoldsAt`、画面内検索と同経路)、さらに行内最外側の `<details>` (tool 中身・thinking 等) も開いて着地する。選択中の fold 行は境界吹き出しと同色の枠で示す。`useFoldOpen` の購読は同 commit の着地を取りこぼさないよう layout effect で張る
- **fold 内部行のクリック**: 境界項目と同じく、非フィルタ時は位置選択・解除、フィルタ時は移動 (§6) を行う (`TimelinePositionContext` で集約し memo 行の再描画を最小化)
- **項目のクリックから除くもの**: 項目の中のリンク・ボタン・入力欄・summary の上の click と、文字を選び終えた click (選択範囲が残っている) は、位置の選択・解除にもフィルタ中の移動・全文展開にも数えない。判定は `click-kind.ts` の `clickKind` で、入力パネルを外側の click で閉じる判定・サイドバーのセッションの行・markdown の見出しの開閉・コードのコピーボタンと同じ 1 つの一覧と判定を使う
- **`seek=true` クエリ** (kawaz 2026-11-20): 対象 uuid が現在窓に無い時、行が入るまで過去分を 1 ページずつ読み込み (`loadOlderUntil`) 着地させるオプション (値は `true` のみ、`head` には付けない)。`seek=true` 無し時は誤入力 uuid での全件走査を防ぐため従来どおり `head` へ戻す。フィルタ項目クリック (§6) や「↑前 | 次↓」(§3) の遷移 URL には `seek=true` を付与し、リロードや別窓でも同じ行へ着地できる。先頭まで見つからなければ末尾へ戻し `tl-say-error` に未発見メッセージを出す (読んだ過去分は窓に残る)。通常の選択・解除遷移では `seek` を引き継がない
- **押下無効の ☆**: uuid を持たない項目 (`broken` 行、worker `say`、窓外合流の `say`/`permit`) および agent TL の全項目 (位置は持つがブックマークは持たせない、[DR-0073](./DR-0073-agent-timeline-links-and-scroll.md) §8。`title` は「エージェントの TL の項目はブックマークできない」) では ☆ を `disabled` (hover 時 `opacity: 0.35`、タッチ 0.25、通常カーソル、`title` で理由明示) とする
- **⭐ フィルタでの fold 内ブックマーク**: fold が隠れているため、窓外ブックマークと同様に `listed-bookmarks.ts` (`bookmarkedFoldRows`) が `LineView` の `bare` 形式で直接描く。daemon の `bookmark_rows` も uuid を持つ全行種別を返す

### 3. ☆ / ⭐ 部品・配置・ユーザ発言の「↑前 | 次↓」

- **`StackedLabels` (`.stacked-labels`)**: 切替候補を `display: inline-grid` の同一セル (`grid-area: 1 / 1`, `place-items: center`) に重ね、非表示候補を `visibility: hidden` にすることで JS 計測なしにサイズ揺れを完全に防ぐ (最大 6 候補、`STACKED_LABELS_MAX`)。適用箇所:
  - `StarMark` (`.star-mark`): ☆ (文字) と ⭐ (絵文字) の幅・高さ差を吸収。TL 項目とセッションブックマークボタン (`.session-bookmark-remove-btn` / `.session-search-hit-bookmark` / `.session-bookmark-toggle`、kawaz 2026-11-20) で使用。セッションブックマーク側では `fit` を付けて ⭐ を `0.7em` に縮め、正方形ボックスで高さ揺れを防ぐ
  - SESSIONS 並び替えボタン (`#peers-sort`: `prompt` / `name` / `created` / `recent`、kawaz 2026-11-20): 実測で 4 状態とも同一幅 (Chromium 49.48px / WebKit 52.80px)
- **項目の ☆⭐ (`BookmarkStar` / `.tl-item-star`)**: `ItemRawToggle` / `MergedItem` の最後の子ボタン (`aria-pressed`)。押下で `bookmark_set` を非楽観送信する (選択・移動クリックには数えない)
  - 配置: 通常項目は右上角 (`top: 0; right: 0`) に「jsonl ⭐」の組で並べる。右詰めユーザ発言 (`controlsAbove` / `.tl-item-controls-above`) のみ吹き出し右上の外側 (`bottom: 100%`) に置く (z-index なし、sticky ツールバーの下)
  - サイズ: jsonl トグルと同高の正方形 (`--tl-star-size`、中の `StarMark` は `0.7rem`)。絶対配置のため項目高さを変えない
  - 表示規則: ⭐ は常時表示、☆ は jsonl と同じ hover / focus 表示 (タッチ環境 `opacity: 0.45`、閉じた fold 項目には非表示、jsonl 展開中も維持)
- **ユーザ発言の「↑前 | 次↓」(`PromptSteps` / `.tl-item-prompt-steps`、kawaz 2026-11-22)**: セッション TL のユーザ発言のみ、吹き出し右上外側の「jsonl ⭐」左隣 (`--space-4` 空け) に連結 2 ボタン `| ↑前 | 次↓ |` (`role="group"`, 「発言の移動」) を置く (agent TL と窓外 `MergedItem` は対象外)
  - 外枠・背景・高さ・表示規則は jsonl トグルに揃え、縦罫 1 本で 2 ボタンを仕切る。jsonl トグル幅を `--tl-raw-toggle-width` (`4em`) に固定して右端位置を算出する
  - 移動対象はセッション全体の `user-prompt` 並び (窓が先頭でない場合は §11 の `prompt_rows` を補完)。最古の ↑前・最新の 次↓ (および窓外未取得時の窓先頭 ↑前) は disabled
  - 押下時は `seek=true` 付きで `landOn` 移動 (短い smooth、DR-0056。フィルタ中なら解除して移動)。ユーザ発言要素に `scroll-margin-top` (☆ 高 + `--space-2`) を設定し、着地後も上の組と「↑前 | 次↓」がツールバー下に収まり連続押下できるようにする
- 実測 (Chromium / WebKit、1280px / 390px): jsonl と ☆⭐ の有無で項目高さ完全一致、高さ 14.80px / 14.78px、右上角およびユーザ発言上端の整列を確認済み

### 4. 永続化とプロトコル

- daemon が `<stateDir>/bookmarks.json` に `{ "<sid>": ["<uuid>", ...] }` (登録順) を原子書込 (一時ファイル + rename、直列化) で保存する。読込不可時は空から開始しログ出力
- ブックマークは終了セッションへ戻る印のため、`say` / `permit` のような起動時掃除 (`pruneNotificationState`) の対象にしない
- user role 専用 op (session role 拒否、webui 専用のため `PROTOCOL_VERSION` 不変):
  - `bookmark_set { sid, uuid, on }` → `{ ok: true }` (ファイル書込後に応答、変化時のみ `ev:"bookmarks"` を全 user 購読者へ配信)
  - `bookmark_rows { sid }` → `{ ok, sid, rows: [{ uuid, lines }] }` (§5)
- push: `ev:"bookmarks" { sessions: [{ session_id, uuids }] }` (購読開始時は空でも送信、変化時に全件置換)
- `TimelineFilter` に `bookmark` を追加 (`/s/<sid>/timeline/<position>?filter=bookmark`)
- 更新は非楽観とし、失敗時は `tl-say-error` に表示して次回成功まで残す

### 5. ⭐ のフィルタ

- TL ツールバー左端 (`TOOLBAR_BADGE_KINDS`) に 🔔 🔐 ⭐ の順で並べる。⭐ は常に ⭐ 絵文字 + `<emoji-badge>` で件数表示 (赤枠・0 は数字なし・100 以上 `99`・幅不変。実測 Chromium 26.38px / WebKit 29.38px)。Sessions 行と agent TL には出さない
- 描画は `.tl-lines[data-filter="bookmark"]` で `data-bookmarked` 以外と非該当の日付帯を CSS 非表示にする (DR-0050 §4〜§6 と同一方式。「全て既読」なし、0 件時は応答到着後に「ブックマークはありません」)
- **窓外ブックマークの合流**: 入場時・当該セッションのブックマーク変化時に `bookmark_rows` を問い合わせ、窓外の該当行を時刻位置へ合流させる (`slotsByTime`、過去分は読まない)。daemon は描画に必要な付随行 (`!` コマンド出力の次行、許可依頼の `tool_result` 行) も併せて返し、webui が窓と同じパース・分類 (`listed-bookmarks.ts`) で描画する。全付随行が揃った行は daemon がキャッシュし再走査しない。窓外項目は `data-filter-only="bookmark"` で位置・jsonl なし、☆⭐ のみ持ちフィルタ内解除で即消去する
- 日付帯 (DR-0054) は `bookmark` 見え方の並びで算出する

### 6. フィルタ項目クリックによる TL 移動 (🔔 / 🔐 / ⭐ / 👤 共通)

- フィルタ中に項目 (リンク・ボタン・入力欄・summary 以外、`.tl-lines[data-filter] > .tl-item[data-activatable]` に `cursor: pointer`) をクリックすると、フィルタを解除し `/s/<sid>/timeline/<uuid>?seek=true` へ replace 遷移してツールバー直下へ短い smooth で着地する (`landOn`、DR-0056)
- 窓内項目は即移動、窓外項目は行が窓に入るまで `loadOlderUntil` で 1 ページずつ読み込んでから移動する (読込中は `aria-busy` + `cursor: progress` で再クリック抑止、途中キャンセルなし、別画面へ移っていたら中止)。worker `say` は親 transcript に行が無いため無反応
- 非フィルタ時のクリックは従来どおり位置選択・解除とする (kawaz 裁定)。フィルタ中は選択ではなく移動となり、フィルタ入場前の選択位置はバッジ解除・「TL に戻る」で維持される (DR-0050 §6)
- 許可依頼バブル末尾の個別「TL に移動」ボタン (`.permit-jump`) を削除し、「既読」と「まとめて許可」のみ残す
- **フィルタ中の本文高さ抑制 (5〜6 行、kawaz 2026-11-20)**:
  - 対象は AI 応答・ユーザ発言 (`.tl-bubble-body`)、許可依頼中身 (`.permit-content`)、say 本文 (`.say-body`)。ccmsg・`!` コマンド・API エラーは抑制しない
  - 未読/既読判別箇所 (許可依頼の帯・最終ボタン行、say の足元行) は抑制外に保つ (kawaz 2026-11-21)
  - `max-height: 8lh` + `overflow: hidden` とし、`useFilterClamp` (対象表示項目のみ `ResizeObserver` で `scrollHeight > clientHeight` 監視) が収まらない項目へ `data-clamped` を付け下 2 行をグラデーションフェードする
  - `data-clamped` 項目のクリックは展開 (`data-expanded`) のみ行い移動しない。元から収まる項目または展開済み項目のクリックで移動する (展開状態はフィルタ解除・切替でリセット)

### 7. タッチ端末の扱い

タッチ環境 (`@media (hover: none)`) では jsonl トグルと同じく ☆ を `opacity: 0.45` (押下不可 ☆ は 0.25) で常時薄く出し、⭐ は常に `opacity: 1` とする。誤タップ防止のため閉じた fold 項目には出さない。

### 8. 組を上に置く項目

`controlsAbove` (吹き出し右上外側配置) を適用するのはユーザ発言 (`UserPromptBubble`、窓外ブックマーク含む) のみとし、その他全項目は項目右上角へ配置する。

### 9. テストの観点

- **protocol / daemon**: `bookmark_set`・`bookmark_rows`・`ev:"bookmarks"` の検証、登録順・原子書込・変更時のみ配信・session role 拒否・読込不可復旧・付随行キャッシュ
- **webui**: ☆⭐ 配置と `controlsAbove`・高さ一致・`disabled` 制御・⭐ フィルタの CSS 非表示と窓外合流・ヘッダ幅不変
- **クリック移動と省略**: 窓内即移動・窓外ページング・`aria-busy`・離脱キャンセル・ボタン優先・worker 無視・`.permit-jump` 不在・`8lh` 省略と 1 回目展開 / 2 回目移動・実ブラウザ (Chromium / WebKit、1280px / 390px) 実測

### 10. 細部の裁定と未決

| # | 論点 | 裁定 |
|---|---|---|
| B1 | 「uuid を持つ項目」の範囲 | 境界行・fold 内部行を含む全 uuid 付き行 (§2、kawaz 2026-11-20) |
| B2 | 窓外ブックマークの描画 | daemon が付随行ごと返し webui が窓と同処理で描画、過去分は読まない (§5) |
| B3 | 永続化先と掃除 | `<stateDir>/bookmarks.json`、非稼働セッション分も掃除しない (§4) |
| B4 | ヘッダ ⭐ 件数色 | 🔔🔐 と共通の赤 (§5) |
| B5 | フィルタ中の位置選択 | 移動に置き換え (§6) |
| B6 | worker `say` クリック | 無反応 (§6) |
| B7 | 組を上に置く項目 | ユーザ発言のみ (§8) |

未決 (kawaz 判断待ち):

- **U2**: ユーザ発言上の組 (約 15px) が項目間ギャップ (約 5px) を超え、直前項目右上のテキストと重なりうる (assistant 吹き出し側の重なりは右上角配置で解消済み)
- **U3**: transcript が消滅したセッションのブックマークの整理タイミング・手動削除 UI
- **U4**: 全セッション横断のブックマーク一覧 (現状は 🔔🔐 と同じくセッション TL 内のみ)

### 11. 👤 のフィルタ (ユーザ発言のみ)

大量の応答に埋もれた直近の自分の発言を素早く探すためのフィルタ (kawaz 2026-11-21)。

- **バッジ**: TL ヘッダの 🔔 🔐 ⭐ の右隣へ 👤 を配置 (`TOOLBAR_BADGE_KINDS`)。未読概念が無いため件数は常に非表示 (`badgeCount: 0`)。閲覧頻度が低いため既存 3 バッジの位置を動かさない (kawaz 2026-11-21: 「自分の発言の興味は薄いので右で良い」)。Sessions 行と agent TL には出さない
- **URL**: `?filter=prompt` ([webui-url-grammar](../design/webui-url-grammar.md))
- **対象範囲**: `classifyBoundaryLine` が `user-prompt` と判定する右吹き出し項目 (`UserPromptBubble`、`data-notif="prompt"`) のみ。入力発言・webui `user_prompt`・画像発言・引数付きコマンド (`/clear <本文>` 等)・tool 実行中の `queued_command` (`queuedPersonPrompt`) を含み、`!` コマンド・引数なしコマンド・ccmsg 経由メッセージ・say・PushNotification・許可依頼は除外する
- **見せ方**: 🔔 / 🔐 / ⭐ と同一規則 (8lh 省略、クリック展開→`seek=true` 移動、「TL に戻る」、0 件時「ユーザの発言はありません」、「全て既読」なし、`prompt` 見え方の日付帯)
- **窓外発言の取得 (`prompt_rows`)**:
  - user role 専用 op `prompt_rows { sid, since? }` → `{ ok, sid, rows: [{ uuid, lines: [行] }] }` (`PROTOCOL_VERSION` 不変)。`since` (ISO-8601) 指定時は `timestamp >= since` に絞り込む (DR-0035 §5 の未確認送信照合用、👤 フィルタでは無指定)
  - daemon は uuid 付きで `tool_result` を含まない `type:"user"` 行と uuid 付き `queued_command` attachment 行を返し、最終的な `user-prompt` 判定は webui が窓と共通の `listedBookmarkOf` / `classifyBoundaryLine` で行う (判定ロジックの二重化を防止)
  - webui は 👤 入場ごとに取得 (`usePromptRows`) し窓外分を時刻合流 (`slotsByTime`、`data-filter-only="prompt"`) する
  - **daemon キャッシュ**: セッションごとに候補行と読込済み byte 位置をメモリ保持し、次回は追記分のみ増分読込する。transcript の path / inode 変化やファイル縮小時は先頭から読み直す。全セッション合計上限 `PROMPT_ROWS_MAX_BYTES` (32 MiB) で LRU 退避し (上限超の単一セッションはその 1 件のみ保持)、同一セッションへの並行要求は直列化して重複追加を防ぐ (daemon 停止で消去)

## Alternatives Considered

| 案 | 採らない理由 |
|---|---|
| ⭐ フィルタ入場時に全ブックマークが窓に入るまで過去分を読む | 🔔 / 🔐 の「過去分を読まない」方針 (DR-0050 §9 U8) に反し、解除後の窓も変わる |
| 窓外ブックマークを付随行なしで描く | 許可依頼や `!` コマンド出力が欠落し窓内と別表示になる |
| ☆ と ⭐ を `font-variant-emoji` 等で同サイズ揃えにする | フォント・ブラウザ差で幅が揺れる。重ね合わせ (`StackedLabels`) が確実 |
| 許可依頼の「TL に移動」ボタンを残し他フィルタにも追加する | 項目クリック統一の依頼に反し、バブルごとの配置制約も増える |

## Consequences

- 👤 フィルタ初回入場時および未キャッシュの `bookmark_rows` 要求時に daemon が transcript を先頭から走査する (DR-0029 チャンク譲り付き。`prompt_rows` は以降差分読込、合計 32 MiB LRU)
- daemon の webui 向け永続ファイルが 3 つ (`say-read.json`、`permit-state.json`、`bookmarks.json`) になる
- フィルタ中の項目クリックは位置選択ではなく移動になる
- 全項目に ☆⭐ ボタンが 1 つ増える

## 関連

- [DR-0050](./DR-0050-timeline-notification-badges.md) — 🔔🔐 のバッジとフィルタ、解除の位置合わせ、窓の外の項目の合流
- [DR-0040](./DR-0040-permit-request-tool.md) §7 — 許可依頼のバブルの最後の行
- [DR-0049](./DR-0049-webui-plamo-translation-tab.md) §8 — 吹き出しの足元の行
- [DR-0054](./DR-0054-timeline-day-bands.md) — 日付の帯の見え方ごとの決め方
- [DR-0056](./DR-0056-scroll-motion-by-cause.md) — 押した移動は短い smooth
- [webui-url-grammar](../design/webui-url-grammar.md) — `filter` の値
