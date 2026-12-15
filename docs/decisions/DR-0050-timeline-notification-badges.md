# DR-0050: TL ヘッダの 🔔🔐 バッジから、URL クエリによる未読 say / 許可依頼フィルタを切り替える

- Status: Accepted (2026-11-08、kawaz 裁定) — ✅ 実装済み (`notification-badges.ts`、`NotificationBadges` と数を描く `<emoji-badge>` (`emoji-badge.ts`)、TL のツールバーと Sessions の行のバッジ、locator の `filter`、`.tl-lines[data-filter]` の CSS、`useFilterScroll`、§4 のフィルタの末尾の「全て既読」(`.tl-filter-read-all`、`useSayRead` の `shownUnread`、`usePermitReadAll`)、§10 の worker の say の `ev:"agent_says"` と合流、§5 の op `notification_list` と窓の外の say / 許可依頼の合流 (許可依頼は transcript の `permit` の行から描く形に揃えた、kawaz 2026-11-08)、§4 のフィルタの項目のクリックでの TL に移動 (`useTranscriptLoader` の `loadOlderUntil`、`usePositionPin` の `landOn`、Timeline の `jumpTo`、[DR-0058](./DR-0058-timeline-bookmarks.md) §6))
- Date: 2026-11-08

## Context

未読の `say` ([DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §7) と未読の許可依頼 ([DR-0040](./DR-0040-permit-request-tool.md) §4・§7) は、Sessions 一覧の 🔔 / 🔐 バッジと件数で対象セッションを特定できる。しかし該当セッションの TL を開くと、バブルが会話行の間に時刻順で点在しているため、長い TL では未読バブルを探してスクロールする手間がかかっていた。

全セッション横断の一覧 (サイドバーの Notifications 区画) は設けず、各セッションの TL 内で見つけて既読にする方針とする (kawaz 2026-11-08)。

## Decision

```mermaid
flowchart LR
  B["TL ツールバー / Sessions 行の 🔔🔐 バッジ"] -->|"遷移 (?filter=say|permit、同じ TL 上は replace)"| F["フィルタ表示 (.tl-lines[data-filter])"]
  F --> H["対象外の子要素を CSS display:none で隠す (DOM維持)"]
  F --> N["op: notification_list + ev:agent_says で窓外・worker 分を時刻合流"]
  F -->|"項目クリック"| J["フィルタ解除 + 必要なら loadOlderUntil → uuid へ着地 (smooth)"]
  F -->|"バッジ再押下 / TLに戻る"| U["フィルタ解除 + useFilterScroll で基準バブル位置を保持"]
```

### 1. 目的

未読の `say` と許可依頼をセッションの TL 内で素早く見つけて既読にできるようにする。フィルタ解除の前後で、ユーザが触っていたバブルの画面内位置を動かさない。

増やしたくないもの:

- 未読・既読の正本と配信経路 (daemon が持ち `ev:"say_unread"` / `ev:"permit_state"` で全タブへ配る。webui に別状態を持たない)
- TL の別描画経路 (フィルタ専用リストを作らない)
- URL に乗らない画面状態 (フィルタは URL を正本とする)

### 2. 未読数の源と既読操作

- 🔔 の数は store の `unreadSays` のうち当該セッション分 (Sessions 一覧の `sayUnreadBySid` と同一)。🔐 の数は store の `permitUnread` (`ev:"permit_state"` の `unread`) のうち当該セッション分 (`permitUnreadBySid`)
- 許可依頼は実質 main thread のみ (subagent の呼び出しは module が拒否する、DR-0040 §4・§9)。`say` は main と worker の合計 (§10)
- 個別既読: `say` はバブルの「既読」(DR-0027 §6.3)、許可依頼はバブルの「既読」および「許可する」(DR-0040 §7)。一括既読はフィルタ末尾の「全て既読」(§4)。バッジ押下自体は既読化しない
- 未読数・時刻・セッションは `say_unread` / `permit_state` push で揃う。読み込み窓外の `say` と許可依頼の本文は op `notification_list` で取得する (§5)

### 3. TL ヘッダのバッジ

- Timeline タブのツールバー (`tl-toolbar`) 左端に 🔔 と 🔐 をこの順で並べる (右隣にブックマーク ⭐、[DR-0058](./DR-0058-timeline-bookmarks.md) §5)。Files / Status タブや agent の TL では表示しない (§9 U1・U12)
- TL ツールバーの 🔔 / 🔐 は未読 0 / 0 でも常時表示する (既読含む全件の閲覧入口のため、§9 U16)。一方、Sessions 行は未読 1 以上の種別のみ表示する (§7)
- カウンタ表示: 未読 0 は絵文字のみ、1 以上は数字を表示し、100 以上は `99` (`+` なし、§9 U14)
- カウンタ描画には `<emoji-badge>` (`emoji-badge.ts`、kawaz 作の Web Component) を使う (`main.tsx` で 1 回登録、kawaz 2026-12-03「デモのデフォルト設定で良いです」):
  - 属性は `count`、`plus="none"`、`layout="block"` を指定し、`label` は付けない (アクセシブルネームは外側の link / `role="img"` span の `aria-label` に数を含めて付与)
  - 数の背景色は `.notif-badges` の `--badge-bg` でデモ既定の `oklch(0.588 0.21 27)` を渡す。その他は部品既定 (1.25 倍正方形の箱、1.15 倍絵文字、右下に赤角丸 + 白数字、`::after` 描画のため数の有無でレイアウト変化なし)
- バッジの link は `<emoji-badge>` のみを包み余白を持たない。間隔は置き場 class で分ける:
  - TL ツールバー (`tl-toolbar-badges`): 正方形ボックス (kawaz 2026-11-20)、間隔 `--space-8` (kawaz 2026-12-15)
  - Sessions 行 (`session-row-badges`): 数の右はみ出し分 (`0.2em`) だけ空けて後続絵文字との重なりを防ぐ
- 選択中 (URL の `filter` に一致、TL ツールバーのみ): `aria-current="true"` を付け、link 外へ縦 2px・横 4px はみ出す `::before` (`inset: -2px -4px`、`pointer-events: none`、`z-index: -1`、色 `--accent-border`) で面を塗る (kawaz 2026-11-22)。行高・箱幅・当たり判定は広げず、隣のバッジにも干渉しない
- 🔔 と 🔐 は排他 (§9 U2)。各バッジは `<a href>` とし、中クリックで別タブに開ける

```
未読 say 1・許可依頼 1        [🔔¹] [🔐¹]   ← ¹ は右下の角の赤いカウンター
🔔 を押す (say だけの TL)      [🔔¹]* [🔐¹]  ← * は選択中の色
既読を押す                     [🔔]* [🔐¹]
say がもう 1 回起きる          [🔔¹]* [🔐¹]  ← TL には say が 2 つ (新しい方が下)
🔔 を押し直す (フィルタ解除)    [🔔¹] [🔐¹]
両方を既読にする               [🔔] [🔐]      ← TL のツールバーは数字なしで残る (Sessions の行は消える)
```

### 4. フィルタの URL

Timeline のページ固有クエリ `filter` で表現する ([webui-url-grammar](../design/webui-url-grammar.md)):

| キー | 対象 path | 意味 |
|---|---|---|
| `filter` | `/s/<sid>/timeline/<position>` | `say` は say バブルのみ、`permit` は許可依頼バブルのみ表示 |

```
/s/<sid>/timeline/head?filter=say    ← say のバブルだけを末尾から見る
/s/<sid>/timeline/<uuid>?filter=say  ← say のバブルだけを出し、<uuid> の say を選択している
/s/<sid>/timeline/<uuid>             ← フィルタを外した形 (選択は残る)
```

path でなく query とした根拠:

- path は「見ている場所」、query は「見え方の引数」であり、Files の `?path=` / `?lines=` と同じ層である
- `/timeline/<segment>` の第 4 セグメントは位置 (`head` / uuid) と `agent` が使用しており、段を増やすと名前空間が衝突する
- 位置とフィルタが直交するため、query 削除のみで選択を維持したままフィルタ解除できる

規則:

- 解釈する値は `say` と `permit` のみ (DR-0058 で `bookmark` / `prompt` を追加)。未知値・空値は「フィルタなし」扱いとし、agent TL (`/timeline/agent/...`) では無視する
- 位置変更遷移 (選択・解除・末尾での head 復帰・窓外位置の head 復帰) は `timelineHref` 経由で `filter` を引き継ぐ
- 非選択バッジの href は `/s/<sid>/timeline/head?filter=<種類>` (選択を外して末尾表示、§9 U5)。選択中バッジの href は現在 path から `filter` を除いたもの (選択を維持)
- **フィルタ末尾のボタン** (kawaz 2026-11-11): `.tl-lines` 末尾に、未読がある間だけ「全て既読」(枠のみ左寄せボタン、DR-0040 §7 の「既読」と同一スタイル)、その下に横幅いっぱいの「TL に戻る」(`.tl-wide-button`、0 件表示の下にも配置、非 sticky) を置く。いずれも非フィルタ時は `hidden` で隠すだけにし、§6 計測時の DOM 同一性を保つ
- **「全て既読」の動作**: 表示中の全未読 (窓内行・§5 の窓外合流分・§10 の worker say) を一括既読化する (🔔 は `say_read`、🔐 は `granted` なしで `permit_read`)。非楽観更新で、失敗理由は `tl-say-error` に表示する
- **「TL に戻る」**: 選択中バッジと同じ URL へ replace 遷移してフィルタを解除する
- **項目クリックでの TL 移動** (§6、[DR-0058](./DR-0058-timeline-bookmarks.md) §6、kawaz 2026-11-20): フィルタ中に項目 (ボタン・リンク・入力以外) をクリックすると、該当行の位置 (`/s/<sid>/timeline/<uuid>`、`filter` なし) へ replace 遷移し表示域先頭へ着地させる。窓外項目 (§5) は行が窓に入るまで過去分を 1 ページずつ読み込み (読み込み中は行の列を `aria-busy` にしてクリック抑止、途中キャンセルなし、完了時に別画面へ移っていれば遷移しない)、worker の say (§10) は親 transcript に行が無いため何もしない。フィルタ中の本文は 5〜6 行程度に抑制され、収まらない項目のクリックは展開のみ行い移動しない (未読・既読を示す帯・最終行・足元行は抑制外)
- 同一セッション TL 内で位置・`filter`・`seek` のみ異なる遷移 (表示中の TL のバッジ・Sessions 行のバッジ・💬 のリンクなど) は、`navigate` の listener が replace で遷移させ、ブラウザの戻るでフィルタ状態が往復しないようにする (§9 U10)。同じセッションの Files / Status、サブエージェントの TL、別のセッションから押したバッジは、場所の移動として push で遷移する ([DR-0075](./DR-0075-webui-history-stacking.md))
- `/s/<sid>` の「最後に見ていた画面」復元には `filter` を保存しない (§9 U11)

### 5. フィルタ中の TL 描画

- 描画経路は変更せず、TL は通常どおり全バブル・fold group を描いたうえで `.tl-lines[data-filter]` の CSS で該当外の子を `display: none` にする。該当要素は `data-notif="say"` / `data-notif="permit"` を名乗る
- 🔔 フィルタには役割が同じ PushNotification の 🔔 バブルも含める (§9 U3)
- 対象外 (fold group、user/assistant/ccmsg/bash/API error、fork 境界、`TurnResponding`) は非表示とし、`tl-say-error`・0 件メッセージ・「全て既読」・「TL に戻る」は残す
- CSS 非表示のみのため、fold 開閉・翻訳タブ・raw 表示・ハイライトが保持され、解除時の再描画も起きない
- 該当 0 件時は `notification_list` 応答到着後に「say はありません」/「許可依頼はありません」を表示する。最上部の「過去分を上に / 下に読み込む」([DR-0009](./DR-0009-session-transcript-access.md) §3) はフィルタ中 `hidden` で隠す (全件表示済みのため不要)
- 末尾追従 (`useStickToBottom`) はフィルタ中も通常どおり機能する
- **窓外項目の合流 (§9 U8)**: フィルタ入場ごとに `notification_list { sid }` (user role) を呼び出し、`{ sid, says, permits }` を store に保持する
  - 窓内行・`ev:"agent_says"` 合流済みと重複する id を除いた残りを時刻順で合流 (`slotsByTime`) し、同一バブル部品で描く
  - 窓外項目は `data-filter-only` とし、位置選択や §6 の解除基準アンカーにはしない (フィルタ解除で消えるため)
  - 「全て既読」は窓外項目も含めて対象とする。フィルタ入場後の新規項目は live 行または `ev:"agent_says"` で届くため `notification_list` の再問い合わせはしない
  - daemon 側は初回問い合わせ時に本体と配下 agent の transcript (`<sid>/subagents/agent-*.jsonl`、`<sid>/subagents/workflows/<runId>/agent-*.jsonl`) を 1 回走査して保持し、以降は fold と push から増分追加する (DR-0045 §7、DR-0040 §4)
- フィルタ中の TL 内検索は表示中要素のみ対象となり (say / 許可依頼バブルは検索単位を持たないため一致 0 件)、解除で戻る (§9 U9)
- 窓内の許可依頼バブルは `permit` 呼び出し行の uuid を位置として持ち、say と同じ規則で選択・移動・位置保持が働く (§9 U7)

Design rationale: 該当バブルだけを別リストで描画すると、解除時に DOM が作り直されて §6 の位置保持アンカーが失われ、fold 開閉や翻訳状態もリセットされる。CSS 非表示方式なら解除前後で同一要素を維持できる。

### 6. フィルタ解除とスクロール位置

- **フィルタ解除時 (位置不変)**: 選択中バブル (URL 位置が指すバブル) の画面内位置 (`scroller` 上端からの距離) を解除前後で一致させ、そのバブルを中心に隠れていた行を展開する。選択が無い (位置が `head` または選択項目が非表示) 場合は、末尾を見ていれば末尾を維持し、そうでなければ表示域最上部のバブルを基準に保つ (§9 U6)
- **フィルタ入場・切替時**: 位置未選択なら末尾へ寄せ、`useScrollHold` が scroller 全子要素のサイズ変化に追従して末尾を保ち続ける (解除前判定の末尾 1px 許容から外れないようにするため)
- 実装: `BEFORE_NAVIGATION_EVENT` で `useFilterScroll` が基準バブルの相対 top を記録し、解除後の layout effect で差分だけ `scrollTop` を補正して `useScrollHold` の `toElement` に渡す (後続の markdown・画像伸長にも追従し、ユーザスクロールで解放)。位置不変のため `usePositionLanding` は走らせない。Safari の互換性と基準要素制御のためブラウザの `overflow-anchor` には依存しない
- **項目クリックによる解除・移動 (§4、[DR-0058](./DR-0058-timeline-bookmarks.md) §6)**: 位置維持ではなく移動先 uuid への着地 (`usePositionLanding`) を行い、バブル上端をツールバー直下へ短い smooth で寄せる (DR-0056)。フィルタ外で選択済みだった同一項目をクリックした場合も強制着地する (位置同時変更のため `useFilterScroll` は介入しない)。末尾付近で下に十分な行が無い場合は末尾で止まる

### 7. Sessions 一覧のバッジ

- Sessions 行の 🔔 / 🔐 は未読 1 以上の種別のみ表示し、0 件種別は出さない (既読化で消滅)。カウンタ形式・余白・`0.2em` 間隔は §3 と同一 (ブックマーク行も同様、選択状態は持たない、§9 U13)
- 押下時は該当種別のフィルタ付き TL (`/s/<sid>/timeline/head?filter=say` / `?filter=permit`) を開く (行本体の `/s/<sid>` リンクとは分離)
- `<a>` の入れ子を避けるため、アイコンとバージョン印を `session-lead` に出し、続いてバッジの `<a>`、その後に `repo@ws` の `session-main-link` を並べる (視覚順は不変)

### 8. テストの観点

- **バッジ**: TL ツールバーの常時表示 / Sessions 行の未読種別限定表示、`<emoji-badge>` の属性 (`layout="block"`・`plus="none"`・`label` なし)・数値変化 (0 / 1 / 99)・`--badge-bg`、間隔・正方形ボックス、選択中 `::before` のはみ出しと高さ不変 (dom test + Chromium/WebKit 実ブラウザ `e2e/emoji-badge.e2e.ts`)
- **URL**: `filter` の parse/href 往復、未知値・空値・agent パスの無視、位置遷移での維持、バッジ href の付与/解除
- **描画**: フィルタ中非表示・0 件表示・解除時の DOM 同一性、「TL に戻る」と「過去分を読み込む」ボタンの `hidden` 制御
- **全て既読**: 未読有無による表示切替、🔔 (窓外・worker 含む) / 🔐 (`granted` なし) の送信 id 集合、個別「既読」との分離
- **全件取得**: 入場時の `notification_list` 呼び出し、窓内外・worker 間の重複排除、daemon 初回走査と差分更新
- **位置と移動**: 末尾保持のミニパネル伸長追従、解除前後の `scrollTop` 補正、項目クリックの即移動 / 窓外ページング移動 / `aria-busy` / 途中離脱キャンセル / worker 無視 / 同一位置クリック着地
- **Sessions と合流**: バッジリンクと行リンクの分離、末尾 worker say の新規行到着時の要素維持

### 9. 細部の裁定

仕様 (kawaz 2026-11-08) で未定義だった細部の裁定 (2026-11-08):

| # | 論点 | 裁定 |
|---|---|---|
| U1 | バッジの配置 | TL ツールバー (`tl-toolbar`) 左端 (§3) |
| U2 | 🔔 と 🔐 の同時選択 | 排他。`filter` は単一値 (§3) |
| U3 | 🔔 フィルタへの PushNotification 含有 | 含める (§5) |
| U4 | フィルタ中に未読が 0 / 0 になった時 | 選択中バッジを維持 (§3) |
| U5 | フィルタ入場時の位置 | 選択を外して末尾から (`head?filter=…`) (§4・§6) |
| U6 | 未選択でフィルタ解除時の位置 | 末尾なら末尾、それ以外は画面最上部バブルを維持 (§6) |
| U7 | 許可依頼バブルの位置表現 | 窓内は `permit` 呼び出し行の uuid、窓外は位置なし (§5) |
| U8 | 窓外の say / 許可依頼の表示 | `notification_list` から時刻合流、過去分は読まない (kawaz 2026-11-08、§5) |
| U9 | フィルタ中の TL 内検索 | 表示中要素のみ対象 (§5) |
| U10 | フィルタ切替の履歴 | replace (戻るで往復させない、§4) |
| U11 | `/s/<sid>` 復元への `filter` 保存 | 含めない (§4) |
| U12 | agent TL のヘッダ | バッジを出さない (§3) |
| U13 | Sessions 行の表示規則 | 未読 1 以上の種別のみ、1 件から数字表示 (§7) |
| U14 | カウンタ上限表記 | 100 以上は `99` (`+` なし、kawaz 2026-12-02、§3) |
| U15 | 許可依頼の既読操作 | DR-0040 どおり「許可する」でも既読化 (§2) |
| U16 | TL ツールバーの 0 / 0 表示 | 常時表示 (未読 0 は数字なし)。Sessions 行は未読 1 以上のみ (kawaz 2026-11-08、§3・§7) |

### 10. subagent / teammate (worker) の `say`

worker の `say` も音声が鳴るため、親セッションの未読数と親 TL に合流させて呼びかけ元を判別可能にする (kawaz 2026-11-08)。

- **daemon**: module が push する `agent_id` 付き行から `say` `tool_use` を抽出し、親 sid 配下に `{ agent_id, tool_use_id, ts, text }` (`ts` は push 受信時刻) で保持する。既読は main と共通 (`say-read.json`、`say_read`)。push 分はセッション非 live 化で消え、daemon 停止中や非 live セッション分は §5 の `notification_list` 走査で補完され daemon 停止まで残る
- **protocol**: `ev:"say_unread"` に optional の `agent_id` を追加し、worker say 全件 (既読含む) を `ev:"agent_says"` (`{ says: [{ session_id, agent_id, tool_use_id, ts, text }] }`) で user role 購読者へ配信する (webui 専用変更のため protocol minor は上げない)
- **webui**: 親 TL に時刻順で合流 (`slotsByTime`) し main と同じバブル部品で描く。窓行と単一の key 付き配列に並べることで、新規行追加で前後関係が変わっても同一 DOM 要素を維持する。個別「既読」・フィルタ「全て既読」とも main と同様に機能する。worker 自身の TL では従来どおり transcript から 🔕 で描く
- **送り手ラベル**: `say` 文字の横に `🤖 <worker 名> (model/effort)` を同一行で追記する (session status の `agent_tree` を `agent_id` で参照、`agentEngineLabel` 形式、未解決時は `agent_id`)
- 🔔 件数および 🔔 フィルタ (`data-notif="say"`) は main と worker の合計とする。worker say は親 transcript に行が無いため位置選択を持たず、フィルタ解除時は §6 の未選択規則に従う
- 許可依頼は subagent 非対応のため変更なし

## Alternatives Considered

| 案 | 採らない理由 |
|---|---|
| 全セッション横断の未読一覧 (サイドバー Notifications 区画) | Sessions 行の 🔔🔐 でセッションは特定済みであり、必要なのはセッション内探索。区画と一覧状態が増えるだけ (kawaz 2026-11-08) |
| フィルタを URL でなく Timeline state (store) に持つ | リロード・戻る・URL 共有で再現できず ([webui-url-grammar](../design/webui-url-grammar.md))、Sessions バッジからのリンク導線も書けない |
| フィルタを path 段 (`/timeline/say/<position>`) にする | 位置の名前空間と衝突し、場所と見え方が混ざる (§4) |
| 該当バブルだけを別リストで描画する | 解除時に DOM 再構築が起き、位置保持アンカーや fold/翻訳状態が失われる (§5) |
| 解除時の位置維持を `overflow-anchor` に任せる | Safari 非対応かつ基準要素を制御できない (§6) |
| バッジ押下で一括既読にする | 押下時点では内容を確認していない。既読操作は各バブル上とフィルタ末尾に置くべき |

## Consequences

- フィルタ中は TL 内検索の一致が 0 件になる
- CSS 非表示方式のためフィルタ中も全 TL 行が DOM に残る (描画コストは非フィルタ時と同等)
- 許可依頼は transcript 行のため daemon 再起動を越えて残り、既読・適用状態は `permit-state.json` が保持する (DR-0040 §4)
- 初回フィルタ入場時に daemon が本体・配下 agent transcript を 1 回走査する (DR-0029 のチャンク譲り付き)。長いセッションでは応答まで 0 件表示を保留し、取得結果は daemon 停止までメモリに保持する
- `notification_list` で初回発見された停止中/非 live の worker say・許可依頼は、発見時点から 🔔 / 🔐 カウントへ反映される
- `webui-url-grammar` のページ固有クエリに `filter` が追加される

## 関連

- [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §7 — say の未読と既読の正本、Sessions の 🔔
- [DR-0040](./DR-0040-permit-request-tool.md) §4・§7 — 許可依頼の正本 (transcript の `permit` の行) と人の状態、バブル、Sessions の 🔐
- [DR-0027](./DR-0027-tl-ccmsg-canonical-lookup.md) §6.3 — 🔔 バブルと既読ボタンの規則
- [DR-0009](./DR-0009-session-transcript-access.md) — older のページング
- [webui-url-grammar](../design/webui-url-grammar.md) — URL の名前空間
