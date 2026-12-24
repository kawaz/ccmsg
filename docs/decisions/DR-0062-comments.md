# DR-0062: TL メッセージと Files にコメントを付け、daemon 経由でエージェントへ送り、`comment_reply` でスレッド返信する

- Status: Accepted (2026-11-22、kawaz「どの件もそのまま進めて」) — ✅ 実装済み (「実装の段階分け」の段階 1〜6 の全部: 段階 1 はコメントの保存・送信・💬 のフィルタと P27 (FAB の直送も送信の列に並べる)、段階 2 は `comment_reply`、段階 3 は TL と Files の範囲選択とハイライト、段階 4 は FAB のキューとコメントの添付、段階 5 はコメントの btw と既存の `<sid>.btw.jsonl` の写し (P25)、段階 6 は解決済みのスレッドの吹き出しの畳み (P36、P37))。未決の U3・U7・U8 は統括の推しのとおり仮に実装した (U3 は P20、U7 は直送の添付の番号を下書きごとに 1 から数える、U8 はキューの下書きに effort を持たせない)。U5 (💬 の字の重なり) と U11 (エージェントによる解決) は未決のままで、実装は 💬 の字を変えず、`comment_reply` に解決の印を持たない。「測ること」は 1〜3 を測定済み。4 は module のテストのみで、実物の fork では未測定。5 は仕様を context に持つ統括のセッションでのみ観測し、何も知らないセッションと範囲選択等の組み合わせは未測定
- Decision は kawaz と統括の議論 (2026-11-22) および設計監査で決まった事項で構成する。統括が議論で提示し異論が無かったものは「統括案、kawaz の異論なし」、主素材に無い統括判断は「統括の推し」(P 番号)、kawaz の判断待ちは「未決」(U 番号)、計測項目は「測ること」、kawaz の裁定は末尾の「裁定」に整理している
- Date: 2026-11-22

## Context

TL のエージェント応答や Files のソースを読みながら、コードレビューのように「この箇所について」の指摘・質問をその場所に紐づけて付けたい。従来の入力口は FAB の 1 欄のみで、対象箇所を文章で書き添える必要があり、気づいた順に 1 件ずつ送るとエージェントの作業を細切れに中断させてしまう。そこで、メッセージや Files のソース・md プレビューにコメントを付け、daemon に溜めて (または即時に) エージェントへ送り、エージェントがコメントごとに返信できる仕組みを導入する。

### 既存の前提

- **module の tool**: エージェント用 ccmsg インタフェースは module が `$.tool.register` で登録する typed tool であり、handler は `next` を呼ばず `{ result }` で返し、permission 判定を通らない ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §3)。`isDeferred: true` で登録し、使い方の正本は tool description に置く (未ロード間は一覧の名前 1 行のみがコンテキストに載る)
- **ccmsg の skill**: plugin skill (`skills/ccmsg/SKILL.md`) の description は ccmsg tool 名と利用場面を 1 文で示す。本文には tool フルネームと事前規約 (封筒への返信方法、コメント行の読み方・返し方、図の書き方) を記載する。個別の使い方と field 定義の正本は各 tool の description (DR-0039 §3)
- **`-p` / SDK への tool 非登録**: module は `session.start` で `isInteractive === false` のセッションには tool を登録しない (`hooks/tools.ts` の `toolsAtStart`)。btw の fork ([DR-0060](./DR-0060-btw-mode.md)) が `claude -p` だった際も ccmsg tool は未登録だったが、fork の request の `system` / `tools` 構造は元セッションと一致し、本体で ToolSearch 済みの ccmsg tool は fork request にも載り、末尾に「The following deferred tools are no longer available …」の system 1 件が追加された ([findings 2026-11-22-dr62-btw-cache-and-prompt-concat](../findings/2026-11-22-dr62-btw-cache-and-prompt-concat.md) §1)
- **btw の fork の cache** (同 findings §1): fork に ccmsg tool が無いことは cache を切らなかった (読み込み前後とも)。cache が外れたのは model 別名 (`sonnet[1m]`) を `-p` に渡して履歴の thinking が落ちた場合のみ。2 件目以降の fork は fork 間の cache にも当たった
- **turn 実行中に連続送信したプロンプト** (同 findings §2、§3): transcript 上で連結されず 1 件 1 行で残る。行形式は送信時の状態により 3 通り: 待機中は `type:"user"` / `promptSource:"typed"`、tool 実行中は `type:"attachment"` / `attachment.type:"queued_command"` (文は `attachment.prompt`、`timestamp` はキュー投入時刻、`type:"user"` 行は出ない)、応答ストリーム中は turn 末尾に `type:"user"` / `promptSource:"queued"` (`timestamp` はキュー排出時刻)。model には同一 turn 内で別々の text block として届く。待機中は末尾空白、turn 中は両端空白がトリムされる
- **到達照合の部品**: protocol の `landed-prompts.ts` (`promptTextKey` は両端空白トリム、`pairLandedPrompts` は送信順に最古の一致行と 1 対 1 対応)、`queuedPersonPrompt` (`queued_command` の文)、daemon の `prompt_rows` の `since`。既存の FAB 未確認送信の自動解消 (DR-0035 §5) が使用中
- **ユーザ入力の経路**: webui → op `user_prompt` (user role) → daemon の `userPrompt` → サイドカー `prompt.send` → module が composer へ fill して Enter ([DR-0035](./DR-0035-user-input-via-composer-fill.md) §1、§3)。結果は `accepted` / `not_delivered` / `unconfirmed` (応答待ち上限 12 秒)。turn 中の投入は Claude Code の待ち行列に入り tool 結果後に model へ届く (同 §5)。記録の正本は transcript。DR-0035 §1 はユーザ入力に返信方法の指示行を付けない原則を定めている
- **module による transcript 行 push**: module が transcript 行を daemon へ push し、daemon は追いつき読み込みと合わせて処理する ([DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §2、§7)
- **ccmsg tool 行の表示**: `say` と許可依頼は transcript の `tool_use` 行を表示正本とし、daemon はユーザ状態のみ保持する (DR-0045 §7、[DR-0040](./DR-0040-permit-request-tool.md) §4)。結果文のパースは protocol 純関数 (`permitRequested` 等) を daemon / webui で共有する
- **btw**: webui から投げる本体会話に残さない横道質問 ([DR-0060](./DR-0060-btw-mode.md))。hooks module が fork subagent を起動して回答させ、完了時に全文を受け取り、質問時点の transcript 末尾行の後ろに `btw` バッジ付きで表示する (§12)
- **セッション単位の保存先**: `<stateDir>/sessions/`。`ccmsg sidecar begin` 実行時に mtime 30 日超のファイルを拡張子問わず削除する (ディレクトリは対象外)。全セッション 1 ファイル型 (`say-read.json` / `permit-state.json` / `bookmarks.json`) は軽量状態に限られ、本文を持つ記録はセッションごとの追記ファイルに置く (§8 Design rationale)
- **セッション購読**: webui のセッション画面は Files / Status / Timeline タブ間で `session_status_subscribe` を維持し、`ev:"session_status"` を受信する (`SessionView`)。`transcript_subscribe` は Timeline 表示中のみ。FAB は Terminal タブでは非表示 (DR-0035 §1)
- **TL ツールバーとフィルタ**: `tl-toolbar` 左端に 🔔 🔐 ⭐ 👤 🔍 が並び (`TOOLBAR_BADGE_KINDS`)、クリックで `?filter=<種類>` へ切り替わり `.tl-lines[data-filter]` の CSS で非該当項目を隠す。件数バッジは `<emoji-badge>` (赤角丸、0 非表示、100 以上は `99`、DR-0050 §3)。フィルタ中の項目クリックはその位置へジャンプする ([DR-0050](./DR-0050-timeline-notification-badges.md)、[DR-0058](./DR-0058-timeline-bookmarks.md) §5・§6・§11、[DR-0022](./DR-0022-in-view-search.md))。窓外項目は daemon から取得して時刻位置に合流させる (`slotsByTime`)
- **💬 絵文字の既存用途**: 🔍 フィルタの検索対象トグル (👤 🤖 💬) で 💬 は「ccmsg 経由のメッセージ」を示す (DR-0022)
- **項目右上グループと吹き出し足元**: 各項目右上に「jsonl ⭐」グループを置き、右寄せユーザ発言のみ吹き出し右上の外側に配置する (DR-0058 §3)。吹き出し足元は `BubbleFooter` (時刻 → 翻訳タブ → 付随ボタン、[DR-0049](./DR-0049-webui-plamo-translation-tab.md) §8)。☆ / ⭐ のように切り替わる印は `StackedLabels` で同一領域に重ねる (DR-0058 §3)
- **描画テキストへのハイライト**: TL 検索ハイライトは CSS Custom Highlight API で描画テキスト連結上の範囲を `Range` へ戻して塗る (`rendered-text-search.ts`)。Files のシンタックスハイライトも同 API ([DR-0051](./DR-0051-file-editor-syntax-highlight.md))。md 描画は mdast walker であり、各ノードが元文書の行位置を持つ ([DR-0010](./DR-0010-timeline-markdown-rendering.md))
- **FAB の添付**: `POST /attachment` で daemon 一時領域 (OS の TMPDIR 配下) に保存され ([DR-0015](./DR-0015-composer-attachments.md))、本文の `[FILE<N>]` は下書きごとに 1 始まりで採番 (`SessionInputComposer` の `beginUpload`)、送信時に `[FILE<N>:<name>](<path>)` へ展開する

## 目的

TL の項目・Files の該当箇所・会話の特定時点に付けたコメントを、どの箇所への指摘かが明確な形でエージェントへ届け、エージェントの返信を元箇所と紐づけて読めるようにする。どのデバイスで付けたコメントも送信前から同一セッション閲覧中の全 webui に同期され、送信タイミングはユーザが選択できる (即時送信 / 溜めて見直してから一括送信)。完了した話題は解決済みにして畳める。

主なユースケース:

- **裁定待ち md への回答**: エージェントが質問を並べた md (例: `docs/QUESTIONS.md`) を Files の md プレビューで開き、該当箇所を範囲選択してコメントを溜め、まとめて送信する。応答が箇所ごとの `comment_reply` に整理され、問い番号の手動転記が不要になる
- **応答内の複数質問への個別返信**: TL の応答吹き出しに並んだ問いへ 1 つずつ範囲選択して返信する

増やしたくないもの:

- **ユーザ入力の投入経路**: コメントも FAB キューも `user_prompt` と同じ composer への fill で投入し (DR-0035)、別経路を作らない
- **daemon とエージェント間の暗黙状態**: 1 コメントは単独で完結するテキストとし、daemon は「指示を付与済みか」等を覚えない。エージェントへの指示は `compact` で消えない場所へ置く
- **btw 専用の入口と記録系統**: btw はコメントの一形態 (`btw` フラグ付き) に統合し、FAB の btw もコメントとして生成する。fork 起動方式 (DR-0060 §2) のみ流用し、btw 専用の記録・保存・push を持たない
- **TL の二重描画経路**: 届いたコメントと返信は transcript 行から描画し、フィルタ専用の別 TL を構築しない
- **エージェントに不要な内部識別子**: エージェントへ渡すのは `cid` と人間が読むのと同じ手掛かり (対象メッセージ冒頭・返信先 `cid`・ファイルパスと行・選択文字列と前後文脈) のみとし、`uuid`・時刻・描画オフセットは渡さない

## Decision

```mermaid
sequenceDiagram
    participant U as "webui (TL / Files)"
    participant D as "daemon (<sid>.comments.jsonl)"
    participant M as "hooks module"
    participant A as "Claude セッション"

    U->>D: "comment_add (アンカー + 本文 / send_now or draft)"
    D->>D: "cid 発番・JSONL 追記"
    D-->>U: "ev: comment (全購読タブへ配信)"
    U->>D: "queue_send (未送信コメント一括送信)"
    D->>M: "prompt.send (JSONL コメントブロック 1行1件)"
    M->>A: "composer fill + Enter"
    M-->>D: "transcript_push (ユーザ発言行)"
    D->>D: "全キー一致照合 -> status: delivered"
    A->>M: "mcp__ccmsg-v1__comment_reply { cid, body }"
    M->>D: "op: comment_reply { cid, body, tool_use_id }"
    D->>D: "返信レコード保存 (新 cid 発番)"
    D-->>M: "新 cid + 引用テキスト"
    D-->>U: "ev: comment (スレッド描画更新)"
```

### 1. 用語

| 語 | 意味 |
|---|---|
| コメント | ユーザが書いて daemon に保存する文。各 1 つの `cid` と 1 つのアンカーを持つ |
| アンカー | コメントの紐づけ先。タイミング・メッセージ・選択範囲・ファイルの箇所・コメントの 5 種 (§2) |
| 返信 | アンカーがコメント (`cid`) の記録。ユーザ返信 (コメント)・エージェント返信 (`comment_reply`)・btw 回答があり、いずれも新しい `cid` を持つ |
| スレッド | コメントアンカーを辿って繋がるコメントと返信の連なり。先頭 (非コメントアンカー) のコメントがスレッドの根 |
| 解決済み | スレッド単位に付与する完了マーク (§6) |
| 未送信 | daemon に溜めてある未送信アイテム (コメントおよび FAB 下書き) |
| キュー | 未送信アイテムの集合 |
| 入れた / 届いた | 入れた (`sent`): composer fill が `accepted`。届いた (`delivered`): module push のユーザ行に該当コメントブロックを確認 (§11) |

### 2. アンカー

アンカーは 5 種の種別を持つ単一概念であり、すべてのコメントと返信がちょうど 1 つ持つ。

| 種類 | 紐づけ先 | 記録が保持する値 | 作成元 |
|---|---|---|---|
| タイミング | 会話のその時点 (特定メッセージや引用なし) | なし (位置は時点記録、下記 P21) | FAB の btw |
| メッセージ | TL の項目 | 項目行の `uuid`、本文冒頭 (`msg_start_with`) | バブルの「返信」ボタン、項目を選んで入力パネルの comment タブ (§3) |
| 選択範囲 | TL 項目内の引用 | 項目行の `uuid`、本文冒頭 (`msg_start_with`)、選択文字と前後文脈、描画テキスト内位置 (手掛かり) | バブルの描画テキストの範囲選択 (§3) |
| ファイルの箇所 | Files のソース・md プレビュー内の引用 | ファイルパス、`source` / `preview`、選択文字と前後文脈、コメント時点の開始行・列と終了行、開始行原文 (P20) | Files の表示の範囲選択 (§3) |
| コメント | 既存のコメント・返信 (`cid`)。内部引用も保持可 | 返信先 `cid`。範囲選択時は選択文字と前後文脈 | `comment_reply` 応答・送信済みコメントの「返信」ボタン、`comment_reply` 応答・送信済みコメント・btw 回答バブルでの範囲選択、`comment_reply`、btw 回答 |

アンカー種別ごとの表示・送信仕様:

| 種類 | TL / Files の印 | 届いたコメントの表示位置 | btw 回答の表示位置 | エージェントへの JSON ブロック |
|---|---|---|---|---|
| タイミング | なし | transcript のユーザ行 (§12) | 送信時点の transcript 末尾行の直後 | `comment` と `body` のみ |
| メッセージ | 項目に 💬 (件数付き) | transcript のユーザ行 | 送信時点の行の直後 | `on` = `msg_start_with:<冒頭>` |
| 選択範囲 | 項目に 💬、範囲ハイライトと末尾 💬 | transcript のユーザ行 | 送信時点の行の直後 | `on` = `msg_start_with:<冒頭>`、`before` / `select` / `after` |
| ファイルの箇所 | Files 該当箇所にハイライトと 💬 | transcript のユーザ行 | 送信時点の行の直後 | `on` = `file:<パスと行>`、`before` / `select` / `after` |
| コメント | 返信先バブルに 💬、範囲選択ならハイライトと 💬 | transcript のユーザ行 | 送信時点の行の直後 | `on` = `comment:<返信先 cid>` (btw 回答への初回返信は `btw:<cid>` + `btw_req` / `btw_res`、§14)、範囲選択時は `before` / `select` / `after` |

- **時点の記録** (P21): アンカーとは独立に、全レコードが「書いた時点 (`written`)」と「送った時点 (`sent`)」を、それぞれ時刻と該当時点の transcript 末尾行 (`uuid` を持ち非 sidechain) の `uuid` で保持する。タイミングアンカーの位置は送信済みなら `sent`、未送信なら `written`。btw 回答はアンカー種別によらず `sent` (fork が少なくともそこまで読んだ位置) に表示する
- **コメント可能な対象** (kawaz 2026-11-23、人のプロンプトは kawaz 2026-12-12): エージェント通常応答、人のプロンプト (通常ユーザ発言)、ccmsg メッセージ、subagent / teammate への指示 (`SendMessage`・`Agent`) とそこからの応答、`comment_reply` 応答、ファイル、`cid` を持つもの (送信済みコメント・btw 回答)。人のプロンプトは、メッセージ全体へのコメントもその中の引用へのコメントも、応答と同じ扱いにする (アンカーはメッセージ / 選択範囲、`on` は `msg_start_with:<プロンプトの冒頭>`)。`say` / `PushNotification`・許可依頼・tool 呼び出し/結果・`thinking`・`!` コマンド・API エラー行は対象外とし、範囲選択でも付けない
- **範囲選択できる表示**: 選択範囲・ファイル箇所・コメント内引用は md 描画 (原文・翻訳タブとも。Files はソースまたは md プレビュー) で作成できる。翻訳タブ上の選択文字列と前後文脈は翻訳後テキストとなり、コンテキスト原文と完全一致しない場合がある (kawaz 2026-11-23)。jsonl / raw 表示は引用できる要素 (`.quotable`、§3) にしない
- **テキスト再探索**: 選択範囲・コメント内引用もファイル箇所 (P20) と同様、「選択文字 + 前後文脈」で現在の描画テキストから再探索する (描画オフセットは翻訳・描画変更・幅変化でずれるため手掛かりにとどめる)。描画テキストはブロック境界に改行を挟んで連結し、探索時は空白・改行を無視する。探索順は「前後文脈 + 選択文字」→「選択文字単独 (1 か所一致のみ)」とし、複数一致時は元位置に最も近い箇所を採用する。該当バブルが描画済みにもかかわらず見つからない場合のみ、印を出さず 💬 フィルタに「元の場所が見つからない」を表示する (窓外項目は未描画のため判定しない)。ファイル箇所 (P20) はソースなら現在ファイル内容、プレビューなら描画テキストから探索し、複数一致時は元位置 (ソースは元行・列、プレビューは元行以降の最初の md ブロック) に近い箇所を採用。該当ファイル描画中に見つからない場合のみ「元の場所が無くなった」と表示する
- **agent の TL**: subagent / teammate の TL (DR-0025) は本 DR のコメント対象外とし、引用できる要素の印 (`.quotable`) も返信ボタンも付けない

### 3. 付け方 (webui)

コメントはセッションの入力パネル (`SessionInputComposer`、DR-0035 §1) の comment タブで書く (kawaz 2026-12-12)。コメント専用のダイアログは持たない。comment タブを開く口は、範囲選択 (FAB の 💬・comment タブの 💬)、Timeline の項目の選択、吹き出しの「返信」、未送信コメントの「編集」の 4 つ。

- **引用できる要素** (`.quotable`、kawaz 2026-12-12): 引用を選べる描画テキストの要素にマーカーの class `quotable` を付け、その要素自身が「そこの引用へのコメントが何に付くか」を属性で持つ (`quotable.ts`)
  - TL のメッセージ: `data-quote-kind="message"`、行の `data-quote-uuid`、本文冒頭の `data-quote-start`
  - コメント・`comment_reply` 応答・btw 回答: `data-quote-kind="comment"`、`data-quote-cid`
  - Files: `data-quote-kind="file"`、`data-quote-path` (コメントが名乗るパス、§4)、`data-quote-view` (`source` / `preview`)
  - 付けるのは「返信」行 (`CommentReplyRow`) を持つバブルの描画テキスト (md 描画・ccmsg の msg タブ・agent カード本文・task-notification フィールド・送信済みコメント本文・翻訳タブ描画) と、Files の読み取り表示 (ソースの行の並び、md プレビュー)。source タブ・ccmsg raw タブ・jsonl 表示・バブルヘッダ行・Files の編集モード (`TextFileEditor`) には付けない
- **範囲選択の認識** (kawaz 2026-12-12): document の `selectionchange` を聞き、選択が 100ms 変わらなくなってから読む (`useQuotableSelection`)。選択の `range.commonAncestorContainer` から `closest('.quotable')` で要素を探し、あれば引用として差し出す。選択が `.quotable` をはみ出していれば (共通の祖先が `.quotable` の外になる) 差し出さない。空白だけの選択、読まない部分 (ボタンの字、Files のプレビューの目次、Files のソースの行番号) だけの選択も差し出さない。選び方は問わない (マウスのドラッグ、Shift+矢印、スマホ・タブレットの長押しと選択ハンドル、全選択、ページによる選択)。選択を残したまま Files と Timeline のタブを行き来して戻った時は、戻った時の選択を読む
  - **待つ長さの根拠**: 選んでいる途中の `selectionchange` は 1 フレーム (約 16ms) ごとに続くので、数フレーム途切れたら選び終えたとみなせる。100ms は、離してから 💬 が出るまでが即時に感じられる上限でもある
  - **選択には触らない**: 選択 (Selection) は読むだけで、書き換えない。コメントのために document / window に登録するリスナーは `selectionchange` の 1 つだけで、`pointerdown` / `pointerup` / `pointercancel` / `scroll` は聞かず、選択を保つための `preventDefault` もしない。Timeline と Files の中の選択はブラウザの既定のまま (DR-0010 §9)
  - **差し出し方**: 引用のそばに専用のボタンは置かない。入力パネルが閉じていれば、FAB の字を `+` から 💬 に替える (同じ場所に重ねて短く入れ替える。FAB の位置と大きさは変わらない。名前は「選んだ箇所にコメントする」)。この FAB を押すと、パネルが comment タブで開き、その引用へのコメントを書く。パネルが開いていれば、comment タブが押せるようになり、右上の角に 💬 が付く (場所を取らないので、付いても消えてもタブの並びは動かない)。この comment タブを押すと、その引用へのコメントに切り替わる
  - **引用の取り方**: FAB・comment タブ・吹き出しの「返信」を押した時に、その時の選択から引用を取る (選択が 100ms 落ち着く前でも押した時の選択を取る)。タップで選択が先に解かれる端末のため、押した時に引用できる選択が無ければ、最後に読んだ選択の Range の複製を使う。何に付くか (種類と `uuid` / `cid` / パス) は `.quotable` の属性から読み、選択文字・前後文脈・位置は Range から読む (TL はそのバブルの描画テキストの中の位置、Files はファイルの内容の中の行・列、§2・P20・P26)。アンカーは選択範囲 (`comment_reply` 応答・送信済みコメント・btw 回答内はコメントアンカー、Files はファイル箇所)
  - **書いている最中の選択**: comment タブが今書いている引用を取った時の選択と同じ選択は、残っていても差し出さない (取り直すと、同じ引用への別のコメントが始まるため)。別の範囲を選び直せば差し出す
  - **パネルを開いたまま選ぶ**: 開いたパネルの外で文字を選び終えた click (選択範囲が残っていて、押した先がリンクやボタンでない) では、パネルを閉じない (DR-0035 §1)
- **項目の選択** (kawaz 2026-12-12): Timeline の項目を選んでいる (URL の位置) 間、その項目がコメントできる (「返信」を持つ) なら comment タブが押せ、押すとその項目全体へのコメントを書く (アンカーはメッセージ、`cid` を持つものはコメント)。引用が差し出されていれば引用を取る。comment タブで書いている間にもう一度押した時は、差し出された引用だけを取る (選んでいる項目へは切り替えない)。1 行が複数の項目を描く時 (複数の ccmsg メッセージの行) は最初の項目。項目を選んでいるだけでは FAB の字は `+` のまま (main タブで開く)。コメントできない項目を選んでいる間・どの項目も選んでいない間は、引用の差し出しが無ければ comment タブは押せない
- **返信ボタン** (統括案、kawaz の異論なし。対象・配置は kawaz 2026-11-23、人のプロンプトは kawaz 2026-12-12): スレッド起点にできる項目にのみ「返信」ボタンを配置する。対象は 5 種 (メイン会話のエージェント応答、人のプロンプト、`comment_reply` 応答、ccmsg メッセージ、subagent / teammate への指示 (`SendMessage`・`Agent`) と応答 (teammate メッセージ・task-notification)) に加え、本体に送信済みのコメント (`status` が `sent` / `delivered` / `unconfirmed` で非 btw、kawaz 2026-11-23。追記用途)。未送信・`sending`・btw コメント、および `!` コマンド・API エラー・`say` / `PushNotification`・許可依頼・tool 呼び出し/結果 fold 行には出さない。配置は吹き出し本文最下部に追加した 1 行の右端で、hover を待たず常時表示 (`CommentReplyRow`)。指示・応答 fold は展開内の中身最下行右端。見た目は `say` の「既読」ボタンと同じ (枠色のみ吹き出し背景に馴染ませる)。押下で入力パネルを comment タブで開き、対象バブル全体へのコメントを書く (アンカーはメッセージ、`comment_reply` 応答と送信済みコメントはコメント `on:"comment:<cid>"`)。ただし、引用できる選択がその吹き出しの中 (その「返信」行を直接の子に持つ要素の中の `.quotable`) にあれば、その引用へのコメントを書く。引用は FAB・comment タブと同じ取り方 (上の「引用の取り方」、押した時の選択、無ければ最後に読んだ選択の Range の複製) で取り、アンカーと書いている途中のハイライトも FAB の 💬 から開いた時と同じになる (「返信」は `aria-expanded="false"`、吹き出しの縁は付かない)。書いている最中の引用と同じ選択は取らない。選択が無い時、別の吹き出しの中にある時は、対象バブル全体へのコメントを書く。パネルが開いている時に押しても、パネルは開いたまま対象がそのバブルに切り替わる (前の対象の書きかけは前の対象のものとして残る)。開閉で TL の項目数・スクロール位置・押したボタンの位置は変わらない。入力パネルが無い画面 (終了したセッション) では、ボタンは出すが押せない (`title` で理由を示す)
  - **書きかけの合図** (kawaz 2026-12-02): その項目への書きかけが残っていて、comment タブが今そこに書いていない間は、閉じた FAB と同じ合図 (`--warn` 背景と同じ跳ねアニメーション、reduced-motion では静止、`title` も「書きかけの下書きがあります」) を出し、そこに書いている間や書きかけ消滅後は元に戻す
- **main タブの btw**: 入力パネルの main タブの 3 分割ボタンの `btw` (§15) 送信は、タイミングアンカーの btw コメントとして作成される (§14)
- **comment タブの欄** (`SessionInputCommentBox`): 先頭に対象表示 1 行、本文欄、添付チップ、下段に左から 📎・📋・`md | source` タブ (DR-0010 §15)、`btw・後で・送る` の 3 分割ボタンを並べる。本文欄の大きさ・上端のつまみ・フォーカス維持・Tab 巡回・Esc・✕ は入力パネルのもので、どのタブでも同じ (DR-0035 §1、§15)
  - **先頭 1 行**: 対象識別用に対象概要を表示する (メッセージ・選択範囲は `msg_start_with`、コメント返信は返信先 `cid` と冒頭、ファイル箇所は `<path>:<行>` / `<path>:<r1>-<r2>`)。範囲選択時は選択文字の引用を下の段に 3 行まで添える
  - **添付**: main タブと同一の操作・部品 (DR-0015 §2.4、§2.5): 📎 選択・貼り付け・ドロップでアップロードし、キャレット位置に `[FILE<N>]` を挿入、下部にチップ (`FILE<N>: <名前>`) を表示。チップの × で本文の `[FILE<N>]` ごと削除。ローカル番号は欄内の最大 + 1 で、セッション連番への振り直しは daemon が担う (§15)。アップロード中は保存不可。共通部品は `useAttachmentInput`・`AttachFileButton`・`ComposerAttachments` (main・comment・agent の各タブで共有)
  - **キーボード操作**: comment タブで開く・comment タブに切り替える・対象が切り替わると本文欄へフォーカスする。⌘Enter / Ctrl+Enter で 3 分割ボタンの選択中区画を実行する
  - **書いている相手の表示** (kawaz 2026-12-12): comment タブで書いている間、相手を TL / Files の上で示す。メッセージ全体へのコメントなら、その吹き出しの縁を `--accent` で囲んでゆっくり明滅させ (reduced-motion では明滅させない)、その「返信」は `aria-expanded="true"`。引用へのコメントなら、パネルへフォーカスが移ってブラウザ選択が消えても、付け済みの引用 (`ccmsg-comment`、P31) とは別の専用のハイライト (`ccmsg-comment-writing`) で範囲を塗る。色は付け済みより目立つ `--warn` の濃い地と太い下線 (書きかけの合図と同じ色。`::highlight()` はアニメーションできないので、明滅でなく色で目立たせる)。付け済みの引用と重なる所では、書いている途中の方を前に出す。塗る範囲は、押した時に選択の Range から取った引用の文字を今の描画の中で探し直したもの (再探索は §2 と同一。描画の変化で文字の節点が入れ替わっても範囲が残る)。未保存のため範囲末尾 💬 や「見つからない」カウント対象外。TL と Files で同じ。未送信コメントの編集なら、そのコメントの吹き出しに同じ縁を付ける。保存・タブを離れる・パネルを閉じる・別対象への切替で消える
  - **対象を手放す時**: main / agent タブを押す、パネルを閉じる (✕・Esc・パネルの外の click) と、comment タブは対象を手放し、閉じたパネルは次に main タブ (agent の TL なら agent タブ) で開く。書きかけは対象のものとして残る (下記)。別対象の「返信」や別の引用の 💬 を押すとそちらへ切り替わる (書きかけ本文は新対象へ持ち越さない)
  - **書きかけ保持** (kawaz 2026-11-24、置き場は kawaz 2026-12-12): 書きかけの本文とアップロード済み添付を対象ごと・セッションごとにメモリ保持し (ページリロードで消去、`localStorage` / daemon 非保存、`tab-drafts.ts`)、同対象を開き直すと続きから書ける。引用は選ぶたびに別の対象 (同じ箇所を選び直しても新しい書きかけ)。3 分割ボタンの選択は覚えない。本文・添付とも空なら破棄。保存成功で破棄、失敗時は保持。アップロード途中/失敗の添付は保持しない (対象を離れた後に完了しても足さない。本文 `[FILE<N>]` は残る)
  - **btw・後で・送る 3 分割ボタン** (kawaz 2026-11-24): main タブ下段と共通部品 (`SendSplitButton`、§15)。1 枠に左から `btw`・`後で`・`送る` が並び 1 つが選択中。未選択区画クリックで選択移動のみ、選択中区画クリック (または ⌘Enter / Ctrl+Enter) で実行。タッチ端末でも同じ場所を 2 回タップすれば `後で` や `btw` を実行できる
  - 「送る」は daemon に保存後、溜まっている未送信コメントと main タブの下書きを全件送ってから最後に本コメントを送る (§11「全部送る」、kawaz 2026-11-24)。「後で」は daemon に未送信 (`draft`) として保存、「btw」は btw コメント (§14) として保存・即時実行する (comment タブから btw の未送信は作れない)。保存 (と、「後で」以外は送信・fork への依頼) が済むとパネルを閉じる。断られた・保存できたが送れなかった・返事が無い時は、理由を出して本文を残す
  - ラベル文字 (`btw` / `後で` / `送る`) と区画幅は選択や保存中状態でも変えない。実行不可時 (本文空・保存中・添付アップロード中・同本文で保存済み) は選択中区画を無効見た目にして実行を抑止 (保存中以外は他区画への選択切替が可能)。保存中・アップロード中のラベル・title・脈打ちは main タブと同一 (§15)
  - 初期選択は対象によらず毎回「送る」(選択は覚えない、kawaz 2026-12-24)。未送信コメントの「編集」起点だけ `後で` (kawaz 2026-12-02)
  - 「送る」が選択中の間、本文欄で ⌘+Shift (Ctrl+Shift) を押している間だけ `後で` になり、⌘+Shift+Enter で「後で」を実行する (main タブと共通、§15)
- **未送信コメントの編集** (kawaz 2026-12-02): 未送信コメント吹き出しの「編集」(§13) は、既存コメントの本文と添付チップを流し込んで入力パネルを comment タブで開く (吹き出し内に別の欄を作らない)。入力パネルが無い画面では押せない
  - 初期選択は「後で」。「後で」は同 `cid` を開いた時の版で更新 (`comment_update`) して未送信のまま維持 (btw フラグは不変)。「送る」は更新後、溜めた全件の後ろに並べて `queue_send` で送信。「btw」は btw フラグを付けて更新し単体で即時実行する (編集した 1 件だけ送る口は持たない)
  - **削除ボタン**: 編集時のみ 3 分割ボタンのすぐ左に単独の赤い「削除」ボタンを置く。フォーカスを取らず (Tab 巡回外・本文欄フォーカス維持)、3 分割ボタンの区画と同じく 1 回目の押下は選択中にするだけで、選択中の押下で `comment_delete` を実行する (kawaz 2026-12-23)。選択中は 1 秒で自動的に解け、その後の押下は 1 回目に数える。選択中の見た目は赤塗り (寸法は不変) で、選択中になる時はトランジション付き、時間で戻る時は即時。支援技術へは 3 分割ボタンの区画と同じく、選択中を `aria-current="true"`、名前を未選択「削除 に切り替える」・選択中「削除」で伝える。3 分割ボタンの選択は変えない
  - **本文空での ⌘Enter / Ctrl+Enter** (Shift を足しても同じ): 本文空 (空白のみ含む、添付があっても本文文字無しなら空) でのキーボード実行は、編集時は「削除」の押下と同じ扱い (1 回目で選択中、選択中の 2 回目で削除。ボタンの押下と通しで数え、キーの押しっぱなしのリピートは数えない)、新規時は 1 回でパネルを閉じる (3 分割ボタンクリックは無動作)
  - 編集は書きかけを記憶しない (対象を手放すと編集内容を破棄して記録を元どおり維持)
- **未送信コメントのみ編集・削除可能** (統括案、kawaz の異論なし)。送信済みコメントは編集・削除しない。未送信吹き出しの添付は送信時と同じリンクで本文表示し (§13)、編集中はチップとして追加・削除できる

### 4. エージェントに渡す形 (コメントブロック)

1 コメントは単独で意味が完結する 1 行 JSON (コメントブロック) として渡す。エージェントは `uuid` も時刻も知覚できないため、対象箇所は人間と同じ手掛かり (メッセージ冒頭・返信先 `cid`・ファイルパスと行・選択文字と前後文脈) で伝える。これは AI 向けフォーマットであり、効率と論理性で設計する (裁定 2026-11-23)。スキーマと型は protocol の valibot (`CommentBlockSchema`) に置き、生成は `commentBlockText` (`JSON.stringify`)、逆パースは `parseCommentBlocks` (§12) を使う。webui も対象表示に同じ `commentBlockOf` の `on` を使う (§13)。

```
{"comment":"c7k2p","on":"msg_start_with:起動手順を終えました (role-main の必読 6 件、…","body":"状態ファイルは書き直しておいて"}
{"comment":"c7k2q","on":"msg_start_with:起動手順を終えました (role-main の必読 6 件、…","before":"未 commit の変更 (11-23 01:07、","select":"4 ファイル +109 −59","after":"): bubbles.tsx、comments.tsx","body":"これは案 B の残り？"}
{"comment":"c7k2r","on":"file:docs/QUESTIONS.md:20-22","before":"## 裁定待ち ","select":"(なし)","after":" ## 確認待ち","body":"ここに未決を並べて"}
{"comment":"c5h2w","on":"comment:c8m1t","body":"さらに続き"}
{"comment":"c2v8d","on":"btw:c9q4r","btw_req":"xx て何?","btw_res":"<答えの全文>","body":"続きの質問"}
```

キー定義 (この順で出力):

| キー | 内容 | 出力条件 |
|---|---|---|
| `comment` | `cid` (形式は §7) | 常に |
| `on` | 対象箇所 (`<種類>:<値>`、下表) | タイミングアンカー以外 |
| `btw_req` / `btw_res` | btw の質問文と回答全文 (§14) | `on` が `btw:` の時のみ (2 つ必須) |
| `before` / `select` / `after` | `select` は選択文字、`before` / `after` は前後 30 文字 (連続空白は 1 空白へ圧縮、`…` なし)。翻訳表示上の選択もあり原文と一字一句一致しない場合がある (§2) | 範囲選択ありの時のみ (3 つ必須) |
| `body` | ユーザ本文 | 常に |

`on` の種別 (対象箇所は常に 1 つ):

| 値 | 対象 | アンカー種別 |
|---|---|---|
| `msg_start_with:<冒頭>` | `cid` 無しメッセージ (エージェント通常応答・人のプロンプト・ccmsg・subagent / teammate 指示と応答、§2)。連続空白圧縮・前後トリム後、30 文字超なら 30 文字 + `…` | メッセージ・選択範囲 |
| `comment:<cid>` | `cid` ありメッセージ (`comment_reply` 応答・送信済みコメント)。コンテキスト内の `cid` で一意なため冒頭文は付けない | コメント |
| `file:<path>[:r1[-r2]]` | ファイル箇所。`path` はセッション cwd 内なら相対、外なら絶対。`r1` / `r2` は開始/終了行 (同行なら `r1` のみ)。スキーマは末尾 `:<r1>` / `:<r1>-<r2>` に対し `1 <= r1 <= r2` かつパス非空を検証し、行指定でなければパス全体として読む | ファイルの箇所 |
| `btw:<cid>` | btw 回答 (その回答の `cid`)。`btw_req` / `btw_res` を伴う (§14) | コメント (返信先が btw 回答) |

- **`on` のパース**: 先頭の `:` で種別と値に分割する (`file:` の値にも `:` が入りうるため)。スキーマで種別ごとに値を検証 (`comment:` / `btw:` は `cid` 形式、`file:` は非空) し、`{ kind, value }` として扱う
- **発言者種別は載せない**: 対象種別は `on` のプレフィックスで判別できる
- **範囲選択無しのコメントは `before` / `select` / `after` を持たない**: 全体コメントか部分引用かを構造で判別でき、`on` と選択範囲は独立に組み合わせられる
- **同一冒頭のメッセージが複数ある場合**: エージェントは最新を指すものとして解釈する (ccmsg skill 本文に明記、§5)
- **ファイル補足**: ソース/プレビューの区別と列番号はブロックへ載せない (記録には保持、§7)。md プレビューの行番号は元 md の行番号 (P26)
- **`select` の上限**: 見た目 2000 文字。超過時は先頭 900 文字 + `…(<N> 文字略)…` + 末尾 900 文字へ短縮する (短縮はブロックのみで、再探索用の記録 `text` は全文保持)
- 冒頭・選択・前後文字に含まれる markdown 記号は除去しない
- **タイミングアンカー** (FAB の btw) は `comment` と `body` のみ
- **複数コメントの一括送信**: 各ブロックを改行区切り (JSONL) で 1 つのプロンプトにまとめる (統括案、kawaz の異論なし、§11)
- **1 ブロック = 常に 1 行**: `JSON.stringify` が文字列内改行を `\n` にエスケープするため、本文や選択文字が改行を含んでも必ず 1 行に収まる
- **逆パース** (`parseCommentBlocks`): プロンプトを行分割し、各行を JSON としてスキーマ検証する。適合行 (`comment`・`body` あり、未知キーなし、有効な `on`、`btw:` と `btw_req`/`btw_res` の整合、`before`/`select`/`after` の全揃いまたは全欠如) のみをコメントとして読む (同形式を手入力すればコメントとして描画される)。`parseCommentBlocks(commentBlockText(x))` は `x` に復元される
- **返信指示行の非付与**: ブロックにもプロンプトにも「`comment_reply` で返して」等の指示行は付けない。指示は ccmsg skill と `comment_reply` の description が担う (§5)
- daemon 側は正確な内部位置 (`uuid`・描画オフセット・ファイル行/列・前後文脈) を保持する (§7) が、エージェント向けブロックには載せない
- **ユーザ入力に載る引用文の扱い**: `on` の冒頭・`before`/`select`/`after`・`btw_req`/`btw_res` にはエージェントや btw fork が書いた文が引用として載り、ユーザ入力 (composer fill) として投入される。足されるのは文脈であって権限ではない (DR-0035 §4、DR-0039 §6)。auto mode classifier が引用部をユーザ発話とみなすかは未検証

### 5. エージェントの返信: tool `comment_reply { cid, body }`

- module が登録する typed tool (DR-0039 §3、model からは `mcp__ccmsg-v1__comment_reply`)
- handler は入力を valibot 検証後、daemon の `POST /op` ([DR-0046](./DR-0046-module-op-over-http.md)) へ呼び出しの `tool_use` id を添えて op `comment_reply` (session role、§9) を送る。daemon は対象 `cid` が返信可能か検証し、返信レコードを作成して新しい `cid` を採番する
- **返信先になれるレコード**: 本体に送信済みのユーザコメント (`status` が `sent` / `delivered` / `unconfirmed`) およびエージェント自身の返信。`draft`・`deleted`・btw コメント・btw 回答 (本体コンテキスト外) は `not_found`
- **冪等性 (二重記録防止)**: 同一 `tool_use` id の `comment_reply` が再送された場合は新規作成せず既存レコードの `cid` を返す
- **成功時の返却文**: 新規採番された返信自身の `cid` と返信先の短い引用を返す (例: `c7k2p (「ここは undefined を返すのでは？」) への返信を記録した。この返信の cid は c8m1t (人がこれに返信すると "on":"comment:c8m1t" で届く)`)。結果文からの `cid` 抽出は protocol 純関数 (`commentReplyRecorded`) に置き、webui が transcript 結果行から参照する
- **失敗時の返却文** (次のアクションを明示):
  - daemon 不在 / 旧版: 他 tool と同文 (起動 / 更新を案内)
  - 返信不能な `cid`: `cid c99xx はこのセッションの本体に届いたコメントに無いので記録していない。届いたコメントの "comment" の cid を確かめて書き直す`
  - スキーマ違反: `comment_reply の入力が形に合わないので何もしていない: <理由>`
- **登録仕様**: 他 ccmsg tool と同じく `isDeferred: true`。description に使い方 (入力例・1 コメント 1 回呼び出し・返信後の本文終え方・新 `cid`・失敗時の扱い) を記載する (返信後の本文終え方は結果文では手遅れなため、skill 未読エージェントにも tool 定義で届ける、kawaz 2026-11-26)。field 説明は付けない (DR-0039「mods の tool の作り方」)
- **返し方の指示は ccmsg skill の description に置く** (裁定 2)。skill 一覧 (名前と description) は `compact` 後もコンテキストに残る前提 (「測ること」3 で確認済み) のため、daemon 側で指示済み状態を記憶しない。description 追記文:

  ```
  {"comment":"<cid>",…} の行が届いたら、コメントごとに mcp__ccmsg-v1__comment_reply { cid, body } で返し、同じ内容を応答の本文に書き直さない (この tool が無ければ本文で返す)。
  ```

  - 「同じ内容を応答の本文に書き直さない」は、`comment_reply` が応答と同じ吹き出しで描画される (§12) ため本文重複を防ぐ目的 (未記載時は毎回本文にも要約が書かれた、「測ること」3)
  - 「返信で言い切れたら、その後の応答本文は `nothing_to_reply` の 1 語のみで終える」は、`comment_reply` の description と skill の description に記載する (kawaz 2026-11-24。skill 本文には重複して書かない、kawaz 2026-12-18)。`say` と `permit` の description にも、知らせた内容を応答本文に重複して書かず、他に伝える内容が無ければこの語で終えることを記載する (kawaz 2026-12-18)。この語は「応答本文で追加伝達することが無い」を意味し、コメント返信以外でも汎用的に使う (kawaz 2026-11-26)。protocol 定数 (`NOTHING_TO_REPLY_TEXT`、`nothing-to-reply.ts`) として定義し、webui の TL は本文 1 行にこの語のみを含む応答を吹き出しにせず「N items」の fold へ入れる (§12)。英字 1 語にするのは言語・翻訳ブレを避けるため。空本文終了を採らないのは、Claude Code 2.1.330 が可視出力無し応答の直後に継続促進文 (`Your previous response had no visible output. …`) を差し込んで余分な turn を回すため (実測 2026-11-24)
  - tool フルネームと引数を書くのは、deferred 未ロード tool を ToolSearch 無しで直接呼ばせるため (DR-0039 §3)
  - 「この tool が無ければ本文で返す」は、更新前起動セッションや module 不在セッションへの配慮
  - skill 本文にはコメントブロックの読み方 (`comment` / `on` 4 種 / `btw_req` / `btw_res` / `before` / `select` / `after` / `body`) と返信規約を記載し、新 `cid` や失敗時の扱いは `comment_reply` の description に置く (DR-0039 §3)
- **コメントブロック自体には返し方指示行を付けない** (DR-0035 §1 と一貫)
- **btw の fork からの拒否**: fork は本体 tool を継承するため `comment_reply` を呼びうるが、module は btw fork (`agentId`、またはリロード後の `ccmsg btw` fork) からの呼び出しを daemon に送らず拒否し、「この横道からは使えない、回答は応答本文に書く」と返す。DR-0060 §3 の前置きでも抑止する。他 subagent / teammate からの呼び出しは P6 に従い拒否する
- **制約 (弱点)**: description は model が読んで従う前提であり、従わず本文で返した場合は通常応答として読めるがスレッドに紐づかない (「測ること」3、P33)
- webui では通常エージェント応答とほぼ同じ見た目で描画する (§12)

### 6. 解決済み

- コメントスレッド (先頭コメントと後続の返信・`comment_reply`・btw 回答の連なり) 単位で「解決済み」マーク (✔️ / ✅) を付け外しできる
- 付け外しはユーザ操作 (op `comment_resolve`、§9)。daemon がスレッド状態 (`ThreadStateSchema`、§7) を保持し全デバイスへ同期する
- **解決済みにできないスレッド**:
  - 未送信コメント (`draft`) を含むスレッド
  - 根が `draft` / `deleted` のスレッド
  - ユーザ確認後に新規レコードが追加されたスレッド (`comment_resolve` は閲覧済み最新 `cid` を送り、より新しい記録があれば拒否)
- btw 回答実行中に解決済みにしたスレッドは、回答完了時に自動で未解決へ戻す (未読回答を隠さないため)
- ボタン表示は未解決「✔️解決済み」・解決済み「✅解決済み」(kawaz 2026-11-24) で、`StackedLabels` により幅を固定。見た目は「返信」と同じ小型ボタンで、解決済み中は accent 枠、操作不能時は淡色無効表示。スレッド内どの吹き出しのボタンを押しても根コメントの `cid` (`ThreadState.root`) に適用される。配置は P14
- 💬 フィルタでは既定で解決済みスレッドを非表示にし、ヘッダの `resolved` チェックボックスで切り替えられる (§13)
- フィルタ無し TL では、解決済みスレッドの吹き出しを本文 1 行目高さに畳んで表示する。クリックで元の高さへ展開、再クリックで畳み直し、解決状態は変化しない (§12、kawaz 2026-11-26・2026-11-28)
- **新規レコード追加時の自動未解決化** (統括の判断、kawaz 2026-11-24 運用方針に基づく): 解決済みスレッドに新規レコード (未送信含むユーザコメント、`comment_reply`、btw 回答の再実行開始/完了) が付くと、daemon が自動で解決を外して `comment_thread` を配信する。💬 フィルタで「残っている = 未完了」という運用下で新着返信が見落とされるのを防ぐ
- エージェントによる解決操作の可否は未決 (U11)

### 7. 記録スキーマ

コメント・エージェント返信・btw 回答はすべて `CommentRecordSchema` (valibot、protocol 定義) で表現し、daemon 保存 (§8)・push (§10)・webui store で共有する。スレッド解決状態は `ThreadStateSchema`、応答既読は `ReadMarkSchema` で別に持つ。

**`cid`**: `c` + 英小文字・数字 4 桁の乱数 (例: `c7k2p`)。daemon は対象セッション内で衝突しないことを確認して採番する (連番にすると 30 日掃除後の再採番で会話履歴上の旧 `cid` と衝突するため)。読み込み → 採番 → 書き込みは sid ごとの記録キュー (§11) で直列化する。

`CommentRecordSchema`:

| field | 内容 |
|---|---|
| `kind` | `"comment"` (行種別) |
| `cid` | 上記 |
| `session_id` | 対象セッション ID |
| `author` | `user` (ユーザコメント) / `agent` (`comment_reply`) / `btw` (btw 回答) |
| `anchor` | アンカー (下記)。`agent` / `btw` はコメントアンカー (返信先 `cid`) |
| `body_start` | `author: "agent"` 時の本文冒頭 (`msg_start_with` と同形式)。daemon が `comment_reply.body` から生成し、窓外返信表示 (§13) と返信結果の引用 (§5) に使用 |
| `body` | 本文 (`author: "user"` および `btw` のみ)。`agent` 本文の正本は transcript の `comment_reply` 行 |
| `attachments` | 添付 `[{ n, name, path }]` (`author: "user"` のみ)。`path` は state dir 配下、`n` は FAB 下書きと共通のセッション連番 (§15) |
| `written` | 作成時点 `{ at, after_uuid? }` (P21) |
| `sent` | 送信時点 `{ at, after_uuid? }` (未送信時は無し、P21) |
| `updated_at` | 最終更新時刻。編集・送信時の楽観ロック (`seen_updated_at`、§9) に使用 |
| `btw` | btw フラグ (`author: "user"` のみ) |
| `status` | `user` (非 btw): `draft` / `sending` / `sent` / `delivered` / `unconfirmed` / `deleted`。`user` (btw): `draft` / `sending` / `sent` / `deleted`。`btw` 回答: `running` / `done` / `failed` / `canceled`。`agent`: なし |
| `send_error` | 送信失敗理由 (次回成功時に消去) |
| `row_uuid` | `delivered` 確定時の transcript ユーザ行 `uuid` |
| `tool_use_id` | `author: "agent"` 時の `comment_reply` 呼び出し `tool_use` id |
| `model` / `ended_at` / `error` / `usage` | `author: "btw"` のみ。`model` (DR-0060 §6)、`ended_at`、失敗/キャンセル文 `error`、合計 `usage` (DR-0060 §4)。`effort` は実行 level (DR-0060 §6) |
| `btw_id` | 旧 `<sid>.btw.jsonl` から移行した質問・回答のみが持つ元の btw id (P25) |

`anchor` 構造 (`kind` で判別):

- タイミング: `{ kind: "timing" }`
- メッセージ: `{ kind: "message", uuid, msg_start_with }` (`msg_start_with` 必須、ブロック `on` に使用)
- 選択範囲: `{ kind: "selection", uuid, msg_start_with, text, before, after, start?, end? }`
- ファイルの箇所: `{ kind: "file", path, view: "source" | "preview", text, before, after, line, end_line?, col?, line_text }` (`path` は cwd 内なら相対・外なら絶対、`line`/`col` は 1 始まり、`preview` は md ブロック元行で `col` 無し、`end_line` は同行なら省略、P20)
- コメント: `{ kind: "comment", cid, text?, before?, after?, start?, end? }` (範囲選択無しなら `cid` のみ)

`ThreadStateSchema`: `{ kind: "thread", session_id, root, resolved_at?, seen_cid? }` (`root` はスレッド先頭 `cid`、`resolved_at` は解決時刻、`seen_cid` は解決時の閲覧済み最新 `cid`)。

`ReadMarkSchema` ([DR-0068](./DR-0068-timeline-read-marks.md) §4): `{ kind: "read", session_id, uuid, read }` (エージェント応答の既読マーク。時刻無し)。

### 8. 永続化

- 保存先は `<stateDir>/sessions/<sid>.comments.jsonl` (コメント・返信・btw 回答・スレッド状態・応答既読 (DR-0068 §4)) および `<stateDir>/sessions/<sid>.queue.jsonl` (FAB 下書き、§15)。1 行 = 1 レコード全体とし daemon のみが追記する。読み込み時は同一キー (`kind` + `cid` / `root` / `uuid` / `id`) の後行が優先する。コメント削除は `deleted` 行追記、FAB 下書き削除は `{ kind: "draft_removed", id }` 行追記 (コンパクションは P34)
- **更新行の組み立て**: 書き込み直前の最新メモリ状態から差分 field のみ変更して行を組み立て、sid ごとの記録キュー (§11) で直列書き込みする
- 状態変化のたびに即追記し、書き込み成功後に応答返却と push を行う
- **読み込み時の未知の値**: 行が持つ未知の field は落として読む。`send_error` がこの版の知らない語の場合は行を捨てず、`send_error` 無しとして読む (下書きを失わず、理由の注記のみ無くなる)
- **書き込み失敗時の扱い**: ユーザ操作 (作成・編集・削除・送信前 `sending`・解決・既読・未確認操作) の書き込み失敗時は `state_not_writable` で拒否し、メモリも配信も変更しない。一方、セッション起因の変化 (送信結果・到達確定・turn 終了未確認・起動時 `sending` 回復) の書き込み失敗時は daemon.log に記録しつつメモリ・配信を進める
- セッションの記録を初めて必要とするタイミング (購読開始・op・行 push) でファイル全体をメモリへ読み込み、以降は追記分を反映する。読み込み時点で未到達の `sent` / `unconfirmed` があれば transcript 追いつき読み込みと即時照合する (§11)
- daemon 起動時に読み込んだ記録で `sending` が残っていれば `unconfirmed`、`running` が残っていれば `failed` (`error`: 「daemon が止まった」) へ補正して追記する
- 寿命は `<stateDir>/sessions/` の 30 日掃除に従う (`ccmsg sidecar begin`)

Design rationale: `<sid>.json` には同居させない (`ccmsg sidecar begin` が別プロセスから丸ごと上書きするため)。`bookmarks.json` のような全セッション 1 ファイル型にもしない (本文を持つコメント追加ごとに全セッション分を書き直す負荷を避けるため)。セッション別追記 JSONL なら 1 行追記・必要セッションのみ読み込みで済む。

### 9. op

各 op の読み込み〜更新区間は sid ごとの記録キュー (§11) で直列実行する。`session_id` が不正形式 (`!isSessionIdShape`) なら `bad_request`、該当セッションの transcript が見つからなければ `session_not_found` で拒否する。

**user role 専用** (session role は `bad_request` で拒否、DR-0035 §4):

- `comment_add { session_id, anchor, body, btw, attachments?, send_now }` → `{ ok: true, comment, outcome? }`。`written` は transcript 末尾から設定。`attachments` は `prompt_queue_add` (§15) と同じくアップロード領域のファイルのみ受理して state dir へ移動し、セッション連番を採番して本文 `[FILE<N>]` を書き換える (番号永続化を先行させ、記録書込失敗時は移動ファイルを戻す)。`send_now` 時は保存後に §11 の送信を実行して `outcome` を添える
  - `invalid_args`: 本文空、`anchor` 形式不正 (`msg_start_with` 欠落含む)
  - `not_found`: コメントアンカーの対象 `cid` が不在または `draft` / `deleted`
- `comment_update { session_id, cid, seen_updated_at, body?, btw?, attachments? }` → `{ ok: true, comment }` (`draft` のみ。既存添付の番号は維持し新規のみ採番、削除済み添付ファイルは消さない。版不一致は `conflict`、版一致で非 `draft` は `invalid_args`)
- `comment_delete { session_id, cid, seen_updated_at }` → `{ ok: true }` (`draft` を `deleted` へ。版不一致は `conflict`)
- `comment_resolve { session_id, cid, resolved, seen_cid }` → `{ ok: true, thread }` (スレッド内どの `cid` でも指定可。解決不能スレッドは `invalid_args`、新着ありは `conflict`、同一状態設定は無操作)
- `comment_btw_cancel { session_id, cid }` → `{ ok: true }` (稼働中 btw 回答を停止、終了済みは無操作 ok)
- `comment_btw_retry { session_id, cid }` → `{ ok: true, comment }` (最終回答が `failed` / `canceled` の btw 質問を再実行、§14)
- `queue_send { session_id, items: [{ kind: "comment", cid, seen_updated_at } | { kind: "draft", id, seen_updated_at }] }` → `{ ok: true, results: [{ kind, id, outcome, reason? }] }` (§11)。単体送信・選択送信・一括送信を単一 op で扱う。`outcome` は `sent` / `unconfirmed` / `not_delivered` (`UserPromptReasonSchema`) / `btw_started` / `btw_waiting` / `refused` (`not_sendable` + `status` / `conflict` / `attachment_missing` / `not_found`)
- `prompt_queue_add` / `prompt_queue_update` / `prompt_queue_delete` (§15)
- `unconfirmed_settle { session_id, item: { kind: "comment", cid } | { kind: "draft", id }, action: "back_to_draft" | "mark_sent", seen_updated_at }` → `{ ok: true }` (`back_to_draft` は `draft`/`queued` 戻し、`mark_sent` はコメントを `sent` (P32)・下書きを削除 (§15)。版不一致 `conflict`、非 `unconfirmed` は `invalid_args`)

新 ErrorCode として `conflict` と `state_not_writable` (§8) を追加する。

**session role 専用** (module の `POST /op`):

- `comment_reply { cid, body, tool_use_id }` → `{ ok: true, cid: <新 cid>, quote: <返信先本文冒頭> }` (セッションは接続 identity。返信不能 `cid` は `not_found`、本文空は `invalid_args`、subagent は P6)

読み取り専用 op は設けず、購読開始時の push (§10) で初期同期する。daemon.log に op ごと 1 行 (sid・cid・本文 byte 数のみ、本文非出力) を記録する。

### 10. 配信 (push)

コメント・キュー・解決の push は `transcript_subscribe` に縛らず、`session_status_subscribe` (P28) へ載せることで Files / Status / Timeline いずれのタブでも受信・FAB 件数表示できるようにする。

- `ev:"comments" { session_id, comments, threads, drafts, read_marks }`: 購読開始時に全レコード (`deleted` 除く)・スレッド状態・未到達 FAB 下書き (`queued` / `sending` / `unconfirmed`。`sent` 除外)・`read: true` 既読マーク (DR-0068 §4) を送信 (空でも送信し再接続時の古いキャッシュ破棄を保証)
- `ev:"comment" { comment }`: 記録更新ごとに 1 件配信 (webui は `cid` で置換、`deleted` は削除)。btw 回答は開始時 (`running`・空本文) と完了時 (全文) に配信
- `ev:"comment_thread" { thread }`: スレッド状態更新ごとに配信
- `ev:"read_mark" { mark }`: 応答既読更新ごとに配信 (DR-0068 §4)
- `ev:"prompt_draft" { draft }`: FAB 下書き更新ごとに配信 (`sent` は一覧から除外)
- `ev:"prompt_draft_removed" { session_id, id }`: FAB 下書き削除時に配信
- 未購読の webui には送信しない

### 11. 送信と到達照合

- **セッションごとの 2 本の直列キュー**:
  - **記録の列**: 記録の読み込み・検証・更新・採番・送信前後ステータス更新・到達確定・turn 終了未確認判定を直列実行する (`await` を挟んでも次区間を開始しない。セッション返答は待たない)
  - **送信の列**: composer への投入 (コメント送信・`send_now`・FAB 下書き送信・FAB 直送 `user_prompt` (P27)・btw 起動) を直列実行する。`user_prompt` の 12 秒タイムアウトは順番が回ってきてから計測する
  - 送信待ちの間も記録の列は独立に進むため、編集・削除・解決はブロックされない
- **送信可能な状態**: コメントは `draft`、FAB 下書きは `queued` のみ。記録の列で `sending` を書いてから送信の列へ投入する。返信コメントは受付時と送信直前の両方で返信先を確認し、返信先が `draft` 戻しや削除済みなら送信せず拒否 (`refused` / `not_found`、直前拒否時は `draft` へ戻す)。非対象状態は `not_sendable`、版不一致は `conflict` で項目ごとに返す
- 送信テキストは記録から `commentBlockText` (§4) で組み立て、`userPrompt` (composer fill + Enter、DR-0035) で投入する。送信直前に transcript 末尾から `sent` 時点を記録する
- **コメントのバッチ化**: 連続する非 btw コメント (間に FAB 下書きを挟まないもの) は渡された順で改行区切り JSONL として 1 プロンプトにまとめる (コメントと FAB 下書きは混ぜない)。送信直前に添付ファイルの存在を確認し、欠落コメントは除外して `draft` 戻し + `attachment_missing` とする。添付は `body` 内の `[FILE<n>]` を `[FILE<n>:<name>](<path>)` に展開 (`commentBlockOf` / `attachmentLinkedText`)。結果は `accepted` → `sent`、`unconfirmed` → `unconfirmed`、`not_delivered` → `draft` 戻し + `send_error` (同一プロンプト内は同結果)
- **コメント到達確定 (`delivered`)**: module push と追いつき読み込みのユーザ行 (3 形式: `promptSource: "typed"` / `"queued"`、`queued_command` の `attachment.prompt`。webui の `classifyUserMessage` と同一判定を共有) のうち、空行を除き全行がコメントブロックのみで構成される行 (`commentOnlyBlocks`) を解析し、`sent` / `unconfirmed` 記録から生成した `commentBlockOf` と全キー一致するブロックを検出したら `delivered` + `row_uuid` に更新する (`cid` 単体では確定しない)。記録初回ロード時 (§8) にも照合を実行する。照合できない `unconfirmed` には「下書きに戻す」「送った扱いにする」(P32) 操作を提供する
- **到達前の仮描画**: `sending` / `sent` / `unconfirmed` コメントは transcript 行が出るまで記録から描画する (`sent` ありは `sent` 位置、無しは `written` 位置)。`delivered` 確定時点で transcript 行描画へ自然移行する
- **btw コメント**: 本体プロンプトへ入れず、順外で 1 件ずつ fork 起動する (§14)
- **FAB 下書きの送信と到達確定**: 空行連結せず 1 件 1 プロンプトで送り (transcript で 1 件 1 行になり 1 対 1 照合可能)、添付欠落時は `attachment_missing`、`not_delivered` で後続を止める (P7)。到達照合は `pairLandedPrompts` + `promptTextKey` で行い、一致確認時にレコードを削除する (§15)
- **turn 終了時の未確認落ち**: `sent` のまま送信後最初の turn が完了 (idle) しても未照合なら `unconfirmed` へ落とす (P35)
- **途中中断**: いずれかのプロンプトが `not_delivered` になったら後続のコメント・FAB 下書きの送信を打ち切り (P7)、未送分は `draft`/`queued` 戻し + 同理由 `send_error` とする (`unconfirmed` / `refused` は後続を止めない)
- **「全部送る」の統一ルール** (kawaz 2026-11-24): 溜めた未送信 (非 btw の `draft` コメントと `queued` FAB 下書き) は種別を区別せず `stockedItems` 純関数 (`written` 昇順、同時刻はコメント優先。チェックボックス非表示分や解決済みスレッド内の未送信も含み、`unconfirmed`/`sending`/btw は除く) でまとめて送る。入口は以下の 3 か所:
  - **FAB「送る」**: 溜めた分を `queue_send` で送り、応答後に現在入力文を `user_prompt` で送る (いずれか `not_delivered` なら現在文も送らない、§15)
  - **comment タブの「送る」** (§3): `comment_add` (`send_now` なし) で保存後、溜めた分の末尾に本コメントを加えて `queue_send` する
  - **💬 フィルタ「全部送信」** (§13): 溜めた分を `queue_send` する
- **即時送信** (`comment_add` の `send_now`、btw 時、§3・§14): 対象 1 件を btw 起動へ流す

### 12. TL と Files の見せ方

- **届いたコメントバブル** (`CommentBubble`、右寄せは統括案、kawaz の異論なし): transcript のユーザ発言行が (空行を除き) コメントブロック行のみで構成される場合 (`commentOnlyBlocks`、§4・§11 と同一規則)、右寄せの専用コメントバブルとしてブロックごとに描画する (まとめて送った場合は複数バブル)。`cid` から記録を引いてアンカーへのリンクと選択文字を表示する。本文はユーザ発言と同じ markdown 描画 (単独改行維持、DR-0010 §6) と足元の `md | source` 切替 (`BodyViewTabs`、既定 `md`、選択は吹き出しごとに非永続、kawaz 2026-11-25) を持つ (`source` 表示中は範囲選択コメント対象外)。本体送信済み (`sent` / `delivered` / `unconfirmed`) のみ右下端に「返信」ボタンを置く (§3)。transcript 行出現前は記録から同じ部品で描画する (§11)。ユーザ発言行のため 👤 フィルタ・「↑前 | 次↓」・「↑最新のプロンプトへ移動↑」の対象に含まれる (`user-prompt` 判定、DR-0058 §11)
- **`comment_reply` 応答** (`CommentReplyBubble`): `comment_reply` 呼び出し行 (結果が `commentReplyRecorded` でパース可能なもの) を通常エージェント応答とほぼ同じ見た目で描画する。上部に `comment_reply` 装飾・元コメントへのジャンプ・返信先コメント概要ヘッダを添え、本文は `body` の markdown 描画、右下端に「返信」ボタン (§3)。表示正本は transcript 行 (DR-0040 §4 準拠)。TL 並びでも通常応答扱いで fold (`N items`) を区切り、結果行自体は項目化しない。本文は 🔍 検索対象
- **伝達事項の無い応答 `nothing_to_reply`** (kawaz 2026-11-24、語は 2026-11-26): メイン・subagent / teammate 問わず、text が 1 つ・前後空行除き 1 行・`nothing_to_reply` (`NOTHING_TO_REPLY_TEXT`、§5) を独立語として含む応答 (バッククォートや句点の揺れ許容。2 行以上や thinking / tool 呼び出し併存は対象外) は、吹き出しにせず `N items` fold 内の 1 項目 (`▶ 時刻 assistant: nothing_to_reply`、展開で原文表示) に収める。keep-alive 応答と同扱いで検索対象外
- **スレッド内連番** (kawaz 2026-11-24): ユーザコメントが 2 件以上あるスレッドでは、フィルタ無し TL でも各コメント・返信ヘッダ行に `1 / 3` 形式の連番を表示する (規則は §13)。分断スレッド追跡用で「↓続きへ↓」と対になる
- **「↓続きへ↓」** (kawaz 2026-11-24): `comment_reply` 応答および btw 回答の吹き出しに続き (その `cid` を返信先とする最古の送信済みユーザコメント。btw 質問含む、未送信/削除除く) があり、フィルタ無し TL 上で両者の間に fold (`N items`)・日帯・空き以外の項目が挟まる場合のみ、吹き出し内下端「返信」行の中央へ「↓続きへ↓」ボタンを表示する (CSS 文字でコピー対象外)。押下で続き行 (`commentPlaceRow`、DR-0058 §6、短い smooth) へジャンプする (逆方向はヘッダの「元のコメントへ」)。💬 フィルタでは直後に並ぶため非表示、⭐ / 🔍 フィルタ中は押下でフィルタ解除して移動する。判定は純関数 `continuationsApart` + 文脈 `continuationOf`
- **btw コメントと回答** (`BtwCommentBubble`、§14): btw 質問と回答の組を送信時点位置 (`sent.after_uuid` の項目直後、窓外/不在時は送信時刻位置。窓先頭より古ければ過去読み込みまで非表示、同位置は送信時刻順) に 1 項目で描画する。質問側はコメントバブル、回答側は `comment_reply` と同じ応答吹き出しとし、双方の先頭に目立つ `btw` バッジ (accent 角丸) を付けて本体コンテキスト外であることを明示する (全体を囲む外枠は持たない、kawaz 2026-11-24)。質問側に「返信」は置かず (§3)、回答吹き出し内に応答中/失敗/キャンセル/「もう一度聞く」/返信行を、質問と回答の間に前回試行の 1 行を、回答下に model・時間・usage を配置する。回答本文がある間は足元に `md | source` タブ (`BodyViewTabs`、`BubbleFooter` hover ツールバー) を置く (kawaz 2026-11-24)。解決ボタンは質問・回答それぞれの内下端行に置く (P14)。`failed` / `canceled` 回答の下に「もう一度聞く」(`comment_btw_retry`) を出す
- **解決済みスレッドの吹き出し折りたたみ** (kawaz 2026-11-26、2026-11-28): 解決済みスレッド (§6) の項目は、フィルタ無し TL では元の吹き出しの高さを本文 1 行目のみに縮めて表示する (消去せず 1 行で内容が分かり、クリックで読める)

  ```
  ┏ ✅解決済み ──────────────
  ┃全く同じではありません。この会話にとどいた…
  ┗────────────────────
  ```

  - **畳んだ見た目**: 元の吹き出し枠 (背景・枠線・角丸) のまま本文 1 行目だけを見せ、行末を幅に応じて `…` で省略する (2 行目以降は描画したまま隠す)。本文へ文字を足さない
  - **本文機能の維持**: 翻訳 (`ja(plamo)` 等、DR-0049)・markdown 描画・`md | source` 選択は通常どおり効いたままにする
  - **枠ラベル**: 枠上辺左寄りに「✅解決済み」の小札を `fieldset` の `legend` 風に重ねる (解決ボタン押下中と同スタイル、コピー対象外)
  - **非表示にする部位**: ヘッダ行・内部ボタン行 (「返信」・解決ボタン)・吹き出し下段行 (時刻・翻訳・`md | source`)。btw 問答は質問吹き出しを 1 行化し回答吹き出しを隠す
  - **対象項目**: 解決済みスレッド内の全項目 (届いたユーザコメント・到達前コメント・`comment_reply` 応答・btw 問答)。1 項目 1 畳みで連続項目はまとめず、一括送信コメントも吹き出し単位で畳む
  - **クリック開閉**: 畳んだ吹き出しのクリックで 1 行から元の高さへ縦に伸びて展開し、解決状態は維持 (押した 1 項目のみ展開)。開いた吹き出しの空白部 (リンク・ボタン・入力欄等の操作要素外、およびテキスト選択完了の click 外) をクリックすると縮んで畳み直す (kawaz 2026-11-28、op 送信なし)
  - **解決解除**: 展開後の解決ボタン押下または新規記録による自動解除 (§6) でスレッド全項目の畳みを解除する
  - **展開状態は非永続** (統括案、kawaz の異論なし): 画面内メモリのみ保持し、別デバイス非同期・リロードで再畳み。解決解除で忘却し、再解決時は畳んだ状態から始まる
  - **アニメーション・フィルタ**: 解決時/他デバイス push 時も逆アニメーションで縮む (P37)。💬 フィルタは `resolved` チェック制御のまま、他フィルタ (🔔 🔐 ⭐ 👤 🔍) 内でも畳まない (P36)
  - **💬 バッジ数とハイライトからの除外** (統括の判断): 解決済みスレッドのコメントは項目の 💬 件数 (P8) にも範囲ハイライト/末尾 💬 (P31) にも含めない (解決解除で復元)。💬 フィルタ既定非表示と数を揃え、場所確認は畳み展開後のヘッダから辿る
  - 実装詳細 (要素・CSS・スクロール固定・フォーカス・位置着地・検索) は P37 を参照
- **アンカー表示** (§2): メッセージ・選択範囲・コメントのアンカー対象バブル外側に常時 💬 (件数付き、P8) を出し、範囲選択コメントは再探索範囲 (§2) をハイライト + 末尾 💬 で示す (P31)
- **Files での表示**: ファイル箇所アンカーのコメントは、Files で対象ファイルを開いた際に再探索箇所をハイライト (`ccmsg-comment`) + 末尾 💬 で示す (付けた側 `source`/`preview` のみ表示。💬 はプレビューは範囲最終行右上、ソースは行右空きに重ねる。P20 / U3)
- 項目 💬 または範囲末尾 💬 のクリックで 💬 フィルタ (§13) へ遷移し、該当項目の全コメント (範囲末尾 💬 はその 1 件) を選択状態にする

### 13. 💬 フィルタ画面

- **ツールバー**: TL ツールバーに 💬 を配置 (位置は P4)。バッジ数は未送信コメント (`status: "draft"`) の件数のみ (FAB 下書きは FAB 側へ表示、§15。`<emoji-badge>` 仕様は DR-0050 §3)。agent の TL では非表示
- **URL**: `?filter=comment`
- **単一リスト表示** (kawaz 2026-11-23): 他フィルタと同じく DOM を作り直さず CSS で絞る 1 本の並びで、送信済みと未送信を同一リストに置く (届いたコメント・到達前コメント・`comment_reply` 応答・btw 問答・未送信コメント・未到達 FAB 下書き `queued`/`sending`/`unconfirmed`)
- **スレッド順の並び替え** (kawaz 2026-11-23): スレッド根は TL 位置 (P10) 順、返信 (`comment_reply`・ユーザ返信) は transcript 位置ではなく返信先の直後へ連結する (同返信先へは時刻順)。返信先不在の返信や単体項目 (FAB 下書き・btw 問答) は自身の TL 位置に単独配置する。フィルタ無し TL は transcript 順のまま
- **未送信の最下部集約** (kawaz 2026-11-24): 未送信アイテム (`data-unsent`: 未送信コメント・未送信 btw 質問・`queued` FAB 下書き) は時刻やスレッド位置によらず一覧最下部へまとめる (スレッドへの未送信返信も下に分離)。最下部内は `written` 昇順・同時刻はコメント優先 (`stockedItems` と同一順)。未送信返信もヘッダから返信先が分かり、スレッド開閉とも連動する (重複表示はしない)
  - **実装**: DOM 順は維持し、純関数 `threadPlaces` が算出した順序を `data-thread-order` / `--thread-order` に与えて CSS grid `order` で並べる。日帯・空き (DR-0054) はスレッド順と合わないため非表示
- **スレッド区切り線** (kawaz 2026-11-23・2026-11-24): スレッド間 (1 件単独も 1 スレッド扱い) および未送信ブロック手前に、TL 日帯と同じ 3px 横線 (`--day-band-line`、日付ピル無し) を引く。可視先頭項目 (`data-thread-sep`) が持ち、リスト先頭や非表示スレッド/項目には付けない。可視判定は `commentItemShown` に統一し、「コメントはありません」表示も同判定を使う
- **解決切替のロールアップ動作** (kawaz 2026-11-24): `resolved` オフ時に解決済みにしたスレッド項目 (返信・区切り線含む) は 180ms ease-out で薄くなりながら縦に縮んで消え、解除や `resolved` トグル時も同様に開閉する (他デバイス push 含む。初回描画・他チェックボックス・スレッド開閉・他フィルタ切替では動かさない。`prefers-reduced-motion` や `interpolate-size` 非対応時は即時切替)。CSS は `display: none` + `transition-behavior: allow-discrete` + `interpolate-size: allow-keywords` + `@starting-style` で DOM 再構築せず実装し、動作対象は `resolveMovesNext` 純関数で判定する
- **ユーザコメント優先表示とスレッド展開** (kawaz 2026-11-24): 既定ではユーザコメント (未送信・送信済み・btw 質問) と FAB 下書きのみ表示し、エージェント側 (`comment_reply` 応答・btw 回答等) は隠す。ユーザコメント選択で該当スレッドが開いてエージェント側がすべて現れ、別スレッド選択で前スレッドが閉じる (項目 💬 からの遷移時は該当全スレッド展開)。返信先不在のエージェント返信は常時表示。開いているスレッドの先頭 (根) コメント再クリックで全閉じに戻る (2 件目以降は選択移動のみ)。項目クリックは TL 移動ではなく選択操作とし、開閉中もクリック項目の画面位置を固定する (DR-0056)。キーボード/支援技術向けには吹き出し先頭の「💬 コメント」を開閉ボタン (`aria-expanded`、展開時は根のみボタンで 2 件目以降は通常ラベル) とする。展開スレッド内は高さ制限 (DR-0058 §6) を外して全文表示、閉じたスレッドは本文のみ高さ制限する。判定は `openThreadRoots` / `threadPressKey` + `data-comment-agent` / `data-thread-open`
- **スレッド内連番** (kawaz 2026-11-24): ユーザコメント 2 件以上のスレッドで、ユーザコメントとエージェント返信ヘッダに `1 / 3` (分母: 非削除ユーザコメント数、分子: スレッド順の番号。返信は返信先コメントの番号。未送信は最下部移動前のスレッド位置で計上) を CSS 表示 (支援技術は「3 件中 1 件目」)。純関数 `threadNumbers` で算出、フィルタ無し TL でも共通表示 (§12)
- **未送信の見せ方**: 未送信コメントは `CommentBubble`、未送信 FAB 下書きは通常ユーザ発言吹き出し (md 描画 + `md | source` タブ、添付展開後テキスト) で描画する。背景色は送信済みと同一で薄くしない (kawaz 2026-12-02「未送信メッセージは重要度の差は無い。むしろ忘れないために見やすくしても良いくらい」)。未送信は操作ボタン (「編集」vs「返信」) で見分け、未送信コメントに解決マーク (✔️) は置かない (kawaz 2026-12-02)。`data-unsent` 属性とアクセシビリティ名 (「未送信のコメント」「未送信の FAB の下書き」) のみ付与し、冗長な状態ラベルや見出しは出さない
- **吹き出し操作ボタン**: 未送信コメントは「編集」のみ (押下で入力パネルを comment タブで開く、§3、kawaz 2026-12-02)。未送信下書きは「消す」「直す」「送る」(「直す」は FAB 入力欄へ読み込み、§15)。`unconfirmed` は「下書きに戻す」「送った扱いにする」。拒否理由や `send_error` は吹き出し内に表示する
- **ヘッダ**: TL ツールバー内に `[x] sent` `[x] comment` `[x] btw` `[ ] resolved` の順でチェックボックスを並べ、端に「全部送信 (N)」を配置する (状態非永続、入るたび既定へ戻る)。FAB 下書きは `comment`/`btw` 切替に影響されず表示される。CSS 絞り込みは `data-comment-show` と `data-comment-kind` (`comment`/`btw`/`draft`)・`data-unsent`・`data-resolved` で制御 (`commentItemShown` と同期)
- **「全部送信」** (kawaz 2026-11-24): 溜めた未送信全件 (§11「全部送る」: チェックボックス非表示分も含み、未送信 btw は除外) を `queue_send` する。対象 0 件時は無効化。失敗理由はボタン下に同一理由ごとに「N 件: <理由>」(1 件時は件数省略) で集約表示する
- **「コメントした場所へ」**: 各コメントから元箇所 (TL 項目は DR-0058 §6 ジャンプ、ファイルは Files の該当表示モードで開いて短い smooth スクロール、返信先コメントは対応吹き出し行へジャンプ、kawaz 2026-11-24) へ遷移する。遷移先が無い場合はボタン非表示。再探索失敗時は「元の場所が見つからない」(TL) / 「元の場所が無くなった」(Files) を表示 (§2、P20)
- **窓外項目**: 窓外の送信済みコメント・返信は daemon 記録から時刻位置へ表示 (返信本文は `body_start`)。未送信コメント・下書きは窓より古くても一覧最下部へ常時表示する
- 項目 💬 / 範囲末尾 💬 からの遷移時は該当コメントを選択状態にする (§12)

### 14. btw フラグと btw モードの吸収

- btw フラグ付きコメントは本体コンテキストへ入れず、daemon が対象セッションの hooks module へ 1 件ずつ fork を依頼して回答させ ([DR-0060](./DR-0060-btw-mode.md) §1・§2)、結果を webui に配信して TL 上へ統合表示する。プロンプトは DR-0060 §3 の前置き + コメントブロック (§4、添付展開後)。fork は本体の model / effort で動作し、FAB で btw 選択中は effort 選択不可 (DR-0060 §6)
- 複数 btw はまとめず 1 件ずつ即座に fork を起動する (文脈混在防止、待ち行列なし、同時実行数カウントなし、DR-0060 §7)
- **未送信の btw**: main タブ・comment タブとも btw は即時実行のため未送信の新規作成口は無い (§3・§15)。`draft` の btw は fork 起動失敗や送信途中での daemon 停止により差し戻されたもののみであり、💬 フィルタの「編集」から再実行・編集・削除する (「全部送信」対象外、§13)
- **質問の状態遷移**: `draft` → `sending` (fork 依頼中) → `sent` (fork 依頼完了・`sent` 時点記録)。fork の依頼の開始で例外が起きた場合は `draft` 戻し + `send_error: "btw_start_failed"`。`sending` のまま daemon 停止した質問は次回起動時に `draft` へ戻す (自動再起動しない)
- **回答レコード**: fork 依頼時に `author: "btw"`・アンカー = 質問 `cid`・`status: "running"`・空本文で作成し、完了時に全文と終了状態 (`done` / `failed` / `canceled`) を記録する。module 不在・旧版・`/compact` 直後等は原因と次アクションを `error` に入れた `failed` になる (DR-0060 §1・§2)。「返信」と範囲選択は `done` 回答のみ有効
- **キャンセルと再実行**: `comment_btw_cancel` で `canceled` + fork 停止 (DR-0060 §5)。最終回答が `failed` / `canceled` の質問は `comment_btw_retry` で新しい回答レコードを作成して再実行できる (P30)
- **btw 回答への返信** (kawaz 2026-11-23): btw 回答に直接付けた返信のみ `on:"btw:<回答 cid>"` に `btw_req` (質問文) と `btw_res` (回答全文) を添える (§4)。本体はその btw を見ていないため全文が必要。添付するのは直接返信の 1 回のみ (1 組固定) で、以降のやり取りは通常どおり `comment:<cid>` で辿る
- **fork 内での `comment_reply` 禁止**: module が btw fork の `agentId` からの呼び出しを拒否し本文で回答させる (§5、settings の `permissions.deny` は使わない)
- btw 回答は「本体コンテキスト外」が一目で分かるよう質問・回答双方に `btw` バッジを付ける (§12、kawaz 2026-11-24)
- **btw モード (DR-0060) の統合** (裁定 1): FAB の btw 送信はタイミングアンカーの btw コメントとして扱い、添付とキャンセルも維持する:

  | btw の要素 | コメント機構側の対応 |
  |---|---|
  | 質問送信 | `comment_add` (タイミングアンカー、`btw: true`、`attachments`、`send_now`。3 分割ボタンで排他選択、2026-11-24 裁定 2) |
  | キャンセル | `comment_btw_cancel` |
  | 質問レコード | ユーザコメント (`author: "user"`) |
  | 回答レコード (`body`/`status`/`model`/`effort`/`ended_at`/`error`/`usage`) | 回答レコード (`author: "btw"`、P24) |
  | 質問時点アンカー | 質問レコードの `sent` |
  | 保存先 | `<sid>.comments.jsonl` (§8) |
  | 配信 | `ev:"comments"` / `ev:"comment"` (§10) |
  | TL 表示 | `BtwCommentBubble` (§12) |

- **既存 `<sid>.btw.jsonl` の自動移行** (P25): 初回読み込み時に旧 1 件を質問 (`author: "user"`, タイミングアンカー, `btw: true`, `status: "sent"`) と回答 (`author: "btw"`, アンカー = 質問 `cid`) の 2 レコードへ変換し、元の `btw_id` を付けて重複移行を防ぎつつ 1 回で追記する (`running` 残存分は `failed`「daemon が止まった」)。全件移行後に `<sid>.btw.jsonl` を削除する (書込失敗時は残して次回再試行、破損行はスキップし daemon.log 記録)

### 15. FAB のキュー

- FAB 送信もキューに溜められる。通常のプロンプト送信タイミングをずらすのみで、コメントブロックでは包まずアンカーも持たない (`written` / `sent` 時点のみ保持)
- 一括送信時も 1 件ずつ別プロンプトで送り (§11)、transcript 上で 1 件 1 行・1 対 1 照合を維持する
- 未送信の FAB 下書き件数は FAB 自身にバッジ表示する (TL の 💬 はコメント件数のみ)。パネル展開中で通常「送る」選択中 (下書き編集中を除く) のみ、現在文より先に送られる溜めた件数を「送る」区画の右上に同じ赤バッジで重ねる (裁定 15)
- **入力欄フォーカス維持** (kawaz 2026-11-24): 入力パネルのどのタブでも、本文入力中にパネル内ボタン (見出しのタブ・3 分割ボタンの切替/実行・📎・📋・添付チップ ×・`md | source`・✕・注記ボタン等) を押しても、本文欄のフォーカス・キャレット・ソフトウェアキーボード・スクロール位置を維持する。外れてから戻すとモバイルでキーボード開閉が起きて画面が跳ね 2 回目タップが外れるため (kawaz 2026-12-01「タップでフォーカス取らないで欲しい。キーボードがしまわれて画面が大きく動くのが 2 度目のタップが効かない原因」)、パネル根の capture で `pointerdown` / `mousedown` の既定動作を抑止する (本文欄にフォーカスがある間、パネル内のボタンの上の押下だけ。`--effort` の `select` と本文欄自身は除外。部品は `compose-focus.ts`)。キーボード (Tab → Enter / Space) や支援技術からの操作は維持し、本文欄にフォーカスが無い時は移さない。添付 × 後のキャレットは外した `[FILE<N>]` ぶん前へ置く。OS ファイルピッカーを挟む 📎 では、ピッカー閉鎖時に元フォーカスがあれば本文欄と元キャレットを復元して `[FILE<N>]` を挿入する。見出しのタブを押して欄が入れ替わった時は、入れ替わった欄の本文欄へフォーカスを移す
- **通常「送る」での溜めた分の一括先行送信** (裁定 15、kawaz 2026-11-24): 溜めた未送信 (FAB 下書きと未送信コメント、§11「全部送る」) を `written` 昇順で `queue_send` し、その応答完了後に現在入力文を `user_prompt` で送る (`queue_send` 応答待ちにより送信キューの順序逆転を防ぐ)。いずれかが `not_delivered` または `queue_send` 失敗なら現在文も送らず欄に残す (`unconfirmed`/`refused` は止めない)。agent タブ、btw /「後で」選択中、下書き編集中はまとめて送らない (1 件単独送信は「後で」後に 💬 フィルタから実行)
- **下書きレコード** (`PromptDraftRecordSchema`): `{ kind: "draft", id, session_id, written, sent?, updated_at, text, attachments: [{ n, name, path }], status: "queued" | "sending" | "sent" | "unconfirmed", send_error? }` (`id` は UUIDv4)
- **送信完了した下書きはレコードごと削除** (裁定 3):
  - `queued` → `sending` → `sent` / `unconfirmed` / `queued` (`not_delivered` + `send_error`)
  - `sent` / `unconfirmed` → transcript 照合で到達確定 (§11) したらレコード削除
  - `unconfirmed` → 「下書きに戻す」で `queued`、「送った扱いにする」で削除
  - `queued` → 「消す」(`prompt_queue_delete`) で削除
- **添付ファイル自体は削除しない** (コメント削除・送信後も同様): 送信済み本文の `[FILE<N>:<name>](<path>)` をエージェントが後から読むため、`<stateDir>/sessions/` の 30 日掃除に委ねる
- **添付ファイルの移動と検証**: 保存・キュー追加時点で daemon がアップロード領域 (`POST /attachment` の `<uuid><ext>` のみ許可、それ以外は `invalid_args`) から state dir (P29) へ移動する (OS TMPDIR 自動削除対策。移動失敗時は `not_found` でロールバック)。送信直前に存在検証し、欠落なら送らず `attachment_missing` で `queued` 維持
- **セッション共通の添付連番**: daemon がセッション単位で 1 から連番 `[FILE<n>]` を採番する (FAB 下書きとコメントで共通の 1 本の列。本文内の既存孤立 `[FILE<n>]` は飛ばし、一括置換で連鎖衝突を防ぐ。継続番号は `<sid>.queue.jsonl` 内に保存、P12)
- **op**: `prompt_queue_add` / `prompt_queue_update` / `prompt_queue_delete` (user role 専用、`queued` のみ、版不一致は `conflict`)。送信は `queue_send` (§11)、未確認処理は `unconfirmed_settle` (§9)
- **main タブ下段の 3 分割ボタン** (`SendSplitButton`、§3 共通、2026-11-24 裁定 2): 左から 📎、📋、`md | source` タブ (DR-0010 §15)、effort、`btw・後で・送る` の 3 分割ボタン (`role="group"`「送信の形」、各区画 `<button type="button">`、ラベルと幅は常時固定)
  - **選択と実行**: 既定は「送る」(非永続、P13。btw/後で受理後は「送る」へ復帰)。選択中区画はアクセント背景 + `aria-current="true"`。未選択クリックで選択移動、選択中クリックまたは ⌘Enter / Ctrl+Enter で実行
  - **⌘+Shift を押している間だけ「後で」** (kawaz 2026-12-24、main / comment タブ共通、`useSendMode.ts`): 「送る」が選択中で本文欄にフォーカスがあり、⌘ (または Ctrl) と Shift の両方が押されている間は、選択中の区画が「後で」になる。見た目・アクセシビリティ名・件数・effort の無効化は「後で」を選んだ時と同じ。どちらかのキーを離すと「送る」に戻る (選択そのものは「送る」のまま)。したがって ⌘Enter で「送る」、⌘+Shift+Enter で「後で」を使い分けられる。「btw」か「後で」が選択中、または下書き編集中 (「直す」の単体ボタン) なら ⌘+Shift で何も変わらない
    - 押しているかはキーイベントの修飾キーの値から読む。keyup が届かない離し方 (⌘+Tab 等) で「後で」が残らないよう、本文欄からフォーカスが外れた時・window の blur・ページが隠れた時は必ず「送る」に戻す。Enter で何を実行するかは、その Enter のイベント自身の修飾キーで決める
  - **アクセシビリティ名**: 選択中は実行動作 (「btw で聞く」「後で 溜める」「送る」)、未選択は切替動作 (「〜に切り替える」)。無効・注意状態は括弧追記 (「(送信中...)」「(アップロード中...)」「(もう一度送信)」、title 同期、kawaz 2026-11-24)
  - **実行不可状態**: 本文空・送信中・アップロード中は `aria-disabled` (`disabled` はフォーカス不能になり Tab/矢印操作を壊すため不使用、kawaz 2026-12-01)。送信中は全区画操作不可 + 選択中区画の脈打ちアニメーション
  - **キーボード操作** (kawaz 2026-11-30): roving tabindex (選択中区画のみ `tabIndex=0`)、← / → で選択移動 (端でループしない、kawaz 2026-12-01「左右でループするなや事故の元」)、Enter / Space で実行
  - **Tab 巡回** (kawaz 2026-11-30): 入力パネル内 (どのタブでも) の Tab / Shift+Tab は「本文欄」と「3 分割ボタンの選択中区画」の 2 点間のみを巡回する (他部品は `tabIndex=-1`、マウス・タッチ操作可、`compose-focus.ts`)
  - **タップ領域** (kawaz 2026-11-24): 高さ 28px (タッチ端末 `pointer: coarse` は 36px・幅 44px 以上)。幅 390px でも 1 行に収まる
  - 「後で」選択中は effort を無効化 (下書きは effort 非保持、U8)。「btw」はタイミングアンカーの `comment_add` になる (§14)。placeholder は常に `⌘+Enter で送信` 固定。下書き編集中は「直す」の単体ボタンになる (agent タブは「送る」の単体ボタン、DR-0039 §6)
- **下書きの編集**: 💬 フィルタの「直す」で FAB 入力欄へ読み込み (既存書きかけは退避し完了/「閉じる」で復元、kawaz 2026-11-24)、`prompt_queue_update` で更新する

### 16. 既存 DR との関係

- **[DR-0060](./DR-0060-btw-mode.md) (btw モード)**: 記録・保存・配信・FAB 入口を本 DR へ吸収し (§14、裁定 1)、fork 起動・前置き・回答受け取りは DR-0060 をそのまま使う。btw 回答への返信は `btw_req` / `btw_res` を添えた新規 btw/通常コメントで扱う
- **[DR-0039](./DR-0039-all-mods-and-typed-tools.md) §3 (typed tool)**: `comment_reply` は typed tool 規約に従い deferred 登録する。使い方の正本は tool description、コメント行の読み方・返し方は skill 本文、発火の 1 文は skill description に置く (§5、裁定 2)
- **[DR-0035](./DR-0035-user-input-via-composer-fill.md)**: 投入は `prompt.send` のまま、コメントブロックにも返信方法の指示行を付けない (§4)
- **DR-0039 §6**: 「足されるのは文脈であって権限ではない」をコメント引用部にも適用する (§4)
- **[DR-0040](./DR-0040-permit-request-tool.md) §4 / [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §7**: `comment_reply` 本文の表示正本は transcript 行とし、daemon は本文を持たずメタデータと `body_start` のみ保持する (本文を保持するのは transcript に無い btw 回答のみ)
- **[DR-0050](./DR-0050-timeline-notification-badges.md) / [DR-0058](./DR-0058-timeline-bookmarks.md) / [DR-0022](./DR-0022-in-view-search.md)**: ツールバーに 💬、`TimelineFilter` に `comment` を追加。未送信の混在表示とヘッダのチェックボックス・「全部送信」が他フィルタとの差分 (§13)。💬 絵文字の重複は U5
- **[DR-0025](./DR-0025-workflow-drilldown.md)**: agent の TL 項目へのコメントは本 DR の対象外 (§2)
- **[DR-0015](./DR-0015-composer-attachments.md)**: キュー下書き・コメントの添付を state dir へ移しセッション連番化 (§15)。直送 FAB の番号は U7
- **[DR-0061](./DR-0061-no-clear-handling.md)**: `/clear` 時の sid 切替対応は行わない

## 裁定 (kawaz 2026-11-22)

1. **DR-0060 の btw モード (FAB の btw のピル) をコメントの仕組みに吸収する** (§14)。FAB の btw は、アンカーがタイミングの btw コメントになる
2. **`comment_reply` で返せという指示は、ccmsg の skill の description に置く** (§5)。コメントのブロックが届いたら `mcp__ccmsg-v1__comment_reply` で返す旨を書く
3. **FAB のキューの下書きは、送信が済んだら「送信済み」の印で残さず、記録そのものを消す** (§15)。消すのは届いたのを確かめた時と「送った扱いにする」を押した時で、添付のファイルは消さない

## 裁定 (kawaz 2026-11-23)

1. **コメントのブロックは JSON の 1 行** (§4)。複数をまとめて送る時は行を改行で並べる (JSONL)。キーは `comment` / `on` / `btw_req` / `btw_res` / `before` / `select` / `after` / `body`
2. **指す先は `on` の 1 つのキーにまとめ、値の頭の語で種類を分ける** (§4): `msg_start_with:<冒頭 30 文字>` (cid を持たないメッセージ)、`comment:<cid>` (cid を持つもの)、`file:<path>[:r1[-r2]]`、`btw:<cid>`。アンカーがタイミングのコメントは `on` を持たない。誰の発言かは載せない
3. **cid を持つものへの返信は `comment:<cid>` だけ**で、返信先の冒頭の文字も `reply_to` のキーも付けない (cid が context にあるのでそれだけで通じる) (§4)
4. **btw の答えへの返信は `on:"btw:<cid>"` に、その btw の質問 (`btw_req`) と答えの全文 (`btw_res`) を付ける** (§14)。本体に渡す時も fork に渡す時も全文。付けるのは btw の答えに直接付けた返信の 1 回だけで、組は常に 1 つ
5. **ブロックは AI に宛てた形で、軸は効率と論理性**。人が素で読む時の見た目は判断に入れない (§4)
6. **コメントを付けられる対象は、エージェントの通常の応答・人のプロンプト・ccmsg・SendMessage・`comment_reply` の応答・ファイルと、cid を持つもの (送ったコメント、btw の答え)** (§2。人のプロンプトは 2026-12-12 の裁定 8)。say・許可依頼・tool の呼び出し・thinking は対象外で、範囲選択でも付けない。範囲選択は翻訳の表示の上でも作れ、その時の `before` / `select` / `after` は翻訳後の文字
7. **送ったコメント (cid を持つもの) の吹き出しにも「返信」を出す** (§3、§12)。コメントの追記のように使い、届く形は `on:"comment:<そのコメントの cid>"`。返信できるのは本体に送ったコメントで、未送信には出さない
8. **コメントを書く欄は TL の項目の並びに差し込まず、TL の上に浮いた入力パネルに置く** (§3。置き場は 2026-12-12 の裁定 1)。コメントする箇所を見たまま書ける。スマホでフォーカスした時に TL を送らず、キーボードに隠れない
9. **範囲選択のそばに専用のボタンは置かない** (§3。2026-12-12 の裁定 3)
10. **FAB の下の行は、チェックボックスでなく入り切りするピルのボタンにし、左から effort、btw、後で、送信のボタンの並びにする** (§15、P13)。「今すぐ送る」のチェックボックスは「後で」のピルに替え、意味の向きは逆 (入れるとキューに置く、既定は切れている)。送信のボタンの字は「送る」「後で」「btw」(下書きを直している間は「直す」)。btw と「後で」は 1 つのピルにまとめ、同時には入らず、どちらも常に押せて、入っている方をもう一度押すと両方切れる (kawaz 2026-11-23。btw・後で・送信のボタンの形は 2026-11-24 の裁定 2)
11. **💬 のフィルタの画面は、送ったものと未送信のものを同じ並びに同じ吹き出しで置く 1 本の並びにする** (§13)。未送信のものは吹き出しの緑の色味を少し変えて分け、状態を言い分ける表示・見出し・セクション・届く形の全文は出さない。ヘッダは `[x] sent` `[x] comment` `[x] btw` `[ ] resolved` のチェックボックスと「全部送信」(kawaz 2026-11-23。全部送信の対象は 2026-11-24 の裁定 1)
12. **💬 のフィルタはスレッドごとに並べ、スレッドの間に区切り線を入れる** (§13)。返信は transcript の行の位置でなく返信先の直後に続く (kawaz 2026-11-23)
13. **FAB の入力欄の placeholder は `⌘+Enter で送信` の 1 つに固定し、btw・「後で」・直している間などの状態で変えない** (§15、kawaz 2026-11-23)
14. **comment タブの下の行も main タブと同じ btw・後で・送る の並びにする** (§3)。状態は覚えず、既定は送る。comment タブから btw の未送信は作れない (§14) (kawaz 2026-11-23。btw・後で・送信のボタンの形は 2026-11-24 の裁定 2。引用へのコメントも同じ既定なのは 2026-12-24 の裁定 1)
15. **FAB の通常の送るは、「後で」で溜まっている FAB の下書きも古い順に送り、その後に今の文を送る** (§11、§15。溜めたコメントも送るのは 2026-11-24 の裁定 1)。最新だけを送ることはしない (それは「後で」で溜めてから 💬 のフィルタで個別に送る)。パネルを開いている時は送信のボタンに溜まっている数を赤い数で重ねる。btw か「後で」が入っている時は数を出さず、まとめても送らない (kawaz 2026-11-23)

## 裁定 (kawaz 2026-11-24)

1. **「後で」は溜め、「送る」は溜めたものを全部送る。コメントとプロンプトを区別しない** (§3、§11、§13、§15)。main タブの「送る」でも comment タブの「送る」でも、いま書いたものに加えて、溜まっている未送信のコメントと FAB の下書きを全部送る。溜めたものを書いた時刻の順に送り、いま書いたものを最後にする。💬 のフィルタの「全部送信」も同じものを送る。btw は入れない。未送信の吹き出し 1 つずつの「送る」はその 1 件だけを送る
2. **btw・後で・送る は 1 つの 3 分割のボタンにする** (§3、§15)。左から btw、後で、送る で、既定は送るが選ばれている。選ばれていない区画を押すと選択がそこへ移り (実行はしない)、選ばれている区画を押すとそれを実行する。⌘Enter は選ばれているものを実行する。タップの端末で後でにしたい時、後でを押した後に横の送信のボタンへ指を移さず、同じ所を 2 回押せばよい。入力パネルの main タブと comment タブの両方で同じ部品

## 裁定 (kawaz 2026-11-26)

1. **解決済みのスレッドの吹き出しは、TL では消さずに、1 行だけのメッセージの吹き出しに見える形に畳む** (§6、§12)。中身は「✅ 解決済み: <本文の冒頭>…」の 1 行で、行末で切る。本文を数行だけ残して切る形ではない。押した時だけ開いて元の吹き出しに戻る。一瞬で替えず、1 行から元の高さへ縦に伸びる。開いても解決済みの状態は変わらず、外すのは吹き出しの解決のボタン

## 裁定 (kawaz 2026-11-28)

1. **畳んだ吹き出しは、元の吹き出しの高さを 1 行に縮めただけのもの** (§12、P37)。本文の処理 (翻訳・markdown) は普段どおり効いたまま、見た目だけを縮め、2 行目以降は CSS で隠す (中身は描いたまま)。本文には字を足さず、「✅解決済み」は枠の線に重ねた小さな札で示す
2. **開いた項目の吹き出しを押すと畳み直す** (§12)。リンク・ボタン等の操作できる要素を押した時と、文字を選び終えた click は除く。状態と op は変えない
3. **人の操作で吹き出しの高さが変わる時は伸び縮みさせ、押した吹き出しの画面の中の位置を動かさない** (P37)。ボタンや下の行が隠れる・出る時も吹き出しが跳ねない

## 裁定 (kawaz 2026-12-02)

1. **未送信のコメントの吹き出しの操作は「編集」1 つにし、押すと入力パネルの comment タブをそのコメントで開く** (§3、§13)。吹き出しの中に別の編集の欄を作らない。直す・送る・消すは comment タブの中で行う
2. **編集で開いた comment タブの 3 分割のボタンは新しいコメントと同じ意味で、最初の選択は後で** (§3)。送るは溜めたもの全部の後ろにそのコメントを置いて送る
3. **編集で開いた時だけ、3 分割のボタンの左に単独の赤い「削除」を置く** (§3)。フォーカスは取らない。押し方は 2026-12-23 の裁定 2
4. **本文が空の時の ⌘Enter / Ctrl+Enter は、編集で開いたコメントなら「削除」を押すのと同じ、新しいコメントなら確かめずに閉じる** (§3)。タッチの端末では「削除」のボタンが口。「削除」の押し方は 2026-12-23 の裁定 2

## 裁定 (kawaz 2026-12-12)

1. **コメントは入力パネルの comment タブで書き、コメント専用のダイアログは持たない** (§3、DR-0035 §1)。入力パネルの見出しは main | comment | agent のタブで、普段は main 以外は押せない。agent は subagent の TL を出している間だけあり、その間は押せる。comment は、Timeline の項目を選んでいる間か、引用できる要素の中に選択範囲がある間に押せる
2. **引用できる要素にはマーカーの class (`.quotable`) を付け、範囲選択は debounce した `selectionchange` で読む** (§3)。`range.commonAncestorContainer` から `closest('.quotable')` で探し、あれば差し出す。選択が `.quotable` をはみ出していれば差し出さない
3. **引用のそばに専用の 💬 は置かず、FAB の字を 💬 に替える** (§3)。その FAB で開くと comment タブが選ばれる。パネルが開いていれば comment タブが押せるようになって 💬 が付き、押すとその引用へのコメントに切り替わる。btw で聞く時は comment タブの 3 分割のボタンで btw を選ぶ
4. **FAB か comment タブを押した時に引用の文字を取り、その要素から id と種類を取る** (§3)
5. **comment タブで書いている間、相手のメッセージか引用の箇所を目立たせる** (§3)。メッセージは縁の明滅、引用は選択の Range から取った範囲に専用の `::highlight()` (`ccmsg-comment-writing`) で目立つ色を当てる
6. **書きかけはタブごとに別に持つ** (§3、DR-0035 §1)。`localStorage` に置くのは main だけで、comment (対象ごと) と agent (agent ごと) はメモリに持つ (agent ごとのキーを `localStorage` に溜めないため)
7. **コメントを付け済みの箇所と書きかけがある箇所の見た目はそのままにする** (§3、§12): 付け済みの引用位置のハイライトと右上の小さい 💬、項目の横の 💬 と件数、「返信」の書きかけの合図
8. **人のプロンプトの吹き出しもコメントできる** (§2、§3)。メッセージ全体へのコメントも、その中の引用へのコメントも、応答の吹き出しと同じ扱い

## 裁定 (kawaz 2026-12-23)

1. **(取り下げ。最初の選択は 2026-12-24 の裁定 1)** comment タブの 3 分割のボタンの最初の選択を、引用へのコメントだけ後でにする
2. **comment タブの「削除」は、1 回押すと選択中になり、選択中にもう 1 回押すと削除する** (§3)。3 分割のボタンの区画と同じ押し方で、確認のダイアログは出さない。1 回目から 1 秒で自動的に元に戻る。本文が空の時の ⌘Enter / Ctrl+Enter も同じ数え方

## 裁定 (kawaz 2026-12-24)

1. **comment タブの 3 分割のボタンの最初の選択は、引用へのコメントでも送る** (§3)。引用へのコメントもすぐ送りたいことが多く、送ったつもりで後でになっていて送れていない事故が起きるため、対象で最初の選択を変えない (編集で開いた時の後では 2026-12-02 の裁定 2 のまま)
2. **送るが選ばれている時は、本文欄で ⌘+Shift を押している間だけ後でが選ばれた状態になり、どちらかを離すと送るに戻る** (§3、§15)。⌘Enter で送る、⌘+Shift+Enter で後でを実行する。btw か後でが選ばれている時は ⌘+Shift で変わらない

## 統括の推し (主素材に無い判断、kawaz の確認待ち)

- **P2: TL の項目のうち「返信」ボタンを持つのは、エージェントの応答・人のプロンプト・`comment_reply` の応答・ccmsg の項目・subagent / teammate への指示と応答と、本体に送ったコメント (cid を持つもの) だけ** (§3。人のプロンプトは 2026-12-12 の裁定 8)
- **P4: ツールバーの 💬 の位置は 👤 と 🔍 の間** (統括案、kawaz の異論なし)。DR-0058 §11 と同じく今の並びの位置を動かさず、数を持つバッジの並びの最後に置く (🔍 は数を持たない)
- **P6: subagent / teammate からの `comment_reply` は断る** (`permit` と同じ形、DR-0040 §9)。コメントは本体に届くもので、subagent が cid を知る経路が無い
- **P7: まとめて送る時に `not_delivered` が出たら、残り (コメントも FAB の下書きも) を送らずに未送信に残す**。順序を保ち、届かない理由 (ダイアログ中等) の間に後ろの件が先に入るのを避ける
- **P8: 項目の 💬 の印は吹き出しの外に置き、数はそのバブルをアンカー (メッセージ・選択範囲・コメント) にした人のコメント (未送信も含む。`deleted` と、解決済みのスレッドのもの (§12) を除く) の数** (置き場は kawaz 2026-11-24)。項目の右上の「jsonl ☆」の組 (関心の薄い道具、hover で出る) には入れず、関心の高いコメントの印として常に出す。左寄せの吹き出し (エージェントの応答等) はすぐ右の外側、右寄せの吹き出し (人の発言、送ったコメント) はすぐ左の外側に置き、上端を吹き出しの上端に揃える。吹き出しは「返信」の行を持つ本文の枠。左寄せの右の余白には「jsonl ☆」の組が居るので、組と重ならない所に置く: 右の外側に組の左端まで入らなければ組の下の段 (右の外側)、それも入らなければ (狭い幅で右の余白が無い) 吹き出しの右上の角の内側の組の下の段に重ねる。右寄せで左の余白が無ければ、吹き出しの上の外側の左端 (組と同じ段の反対の端) に置く。☆⭐ と同じく項目の高さに入れない。押した時の動き (§12) は置き場に依らない。置き方は CSS の anchor positioning で、anchor-scope を持たないブラウザでは組の中 (jsonl と ☆ の間) に置く
- **P9: Files の引用へのコメントも TL と同じ方式にする** (§3)。Files の読み取り表示 (ソースの行の並び、md プレビュー) を引用できる要素 (`.quotable`) にし、そこでの範囲選択を FAB の 💬 と comment タブの 💬 で差し出す。Files タブにも FAB があるので、置き場を別に持たない
- **P10: 💬 のフィルタの TL の位置**: スレッドの始まりと 1 件で立つものの並び (§13 のスレッドごとの並びの土台) は TL の位置で決める。届いたコメントのバブルと `comment_reply` の応答は transcript の行の位置に、行が出る前の送ったコメントと btw のコメントと答えは送った時点の位置 (§12) に、未送信のコメントは、アンカーがメッセージ・選択範囲ならその項目の直後、コメントなら返信先の直後、タイミングなら書いた時点の位置、ファイルの箇所なら書いた時刻の位置 (`slotsByTime`) に置く。FAB の下書きは位置を持たないので、送った時点 (未送信なら書いた時点) の位置に置く。未送信のもの (未送信のコメントと FAB の下書き) は §13 のとおり並びの一番下にまとめるので、ここで決める位置は項目の DOM の置き場にだけ効く。窓の外のものは daemon の記録から時刻の位置に合流させる (DR-0058 §5 と同じく過去分は読まない)
- **P12: FAB の下書きの添付の番号の続きは `<sid>.queue.jsonl` の中に持つ** (別のファイルを持たない)。下書きの記録は消えるので記録の最大からは導けず、番号を振るたびに `{ kind: "file_seq", next }` の行を足す (読む時は最後の行が勝つ)。P34 の書き直しでもこの行は残す
- **P13: FAB の 3 分割のボタンの選択は覚えず、component の state だけに持つ**。開き直す・セッションを切り替える・読み込み直すと送るが選ばれている (すぐ送る)。キューに置けたら btw と同じく送るに戻る
- **P14: 解決のボタン (「✔️解決済み」/「✅解決済み」) の置き場は、スレッドの各バブルの内側の下端の行の右端で、「返信」のすぐ左** (kawaz 2026-11-24: 人のコメント・btw・アシスタントの返信のどれにもあってよい。置き場は「内側の 返信 の左」): 人のコメント (届いたもの。未送信のものにも出るが、解決にできないスレッドでは押せない、§6)、btw の質問と答え、`comment_reply` の応答 (窓の外の記録から描くものも)。「返信」を持たない吹き出し (未送信・送信の順番待ちのコメント、btw の質問、終わっていない btw の答え (走っている・失敗した・取り消した)) では、同じ行の右端にボタンだけを置く。行の並びは左から「↓続きへ↓」(行の真ん中、§12)、解決のボタン、「返信」(右端) で、解決のボタンと「返信」は折り返さない組にする。行が狭く組と「↓続きへ↓」を真ん中に並べられない時は、組を右端に保ち「↓続きへ↓」が左へ寄る。押して断られた時の文は組の下の段に、行の幅いっぱいで出す。吹き出しの外の足元には置かない。hover を待たず常に見せる。💬 のフィルタの中でも同じ吹き出しの同じ行で、スレッドの頭に別の置き場は持たない。どれを押してもそのスレッドに効く
- **P20: ファイルの箇所のアンカーは「選んだ文字 + 前後の少しの文字 + コメントした時点の行」で持ち、表示の時は今の内容の中から文字で探し直す**。裁定待ちの問いの md のように、エージェントが答えた問いの節を消す・直すファイルでは、行番号だけだとすぐずれるため。探す順は「前後の文字と選んだ文字の並び」→「選んだ文字だけ (1 か所だけ当たる時)」。プレビューは描画された文字の中で探す。何か所にも当たる時は元の位置 (ソースは元の行と列、プレビューは元の行以降で最初の md の塊) に近い方。見つからなければ「元の場所が無くなった」と出し、コメントと引用は残す (スレッドは読める)
- **P21: 時点の記録 (`written` / `sent`、それぞれ時刻とその時点の transcript の最後の行の uuid) をアンカーとは別の field で全ての記録に持つ**。タイミングのアンカーは自分では値を持たず、位置は送ったものは `sent`、未送信は `written` で決める。btw の答えの位置もどのアンカーでも `sent` で決まるので、アンカーの中に時点を持つと、他の種類のアンカーにも同じ値を重ねて持つことになるため
- **P24: btw の答えの走っている状態 (`status`、`model`、`effort`、`ended_at`、`error`) は答えの記録 (`author: "btw"`) に持つ**。質問は人のコメントの記録で、答えはその返信の記録なので、DR-0060 の 1 つの記録の質問の側と答えの側を 2 つの記録に分けて持つ
- **P25: 既にある `<sid>.btw.jsonl` の記録は、daemon がそのセッションの記録を初めて読む時にコメントの記録 (質問と答えの 2 つ、cid を振る) に写し、写し終えたら `<sid>.btw.jsonl` を消す**。読める間に写さないと、FAB で聞いた btw が TL から消えるため
- **P26: md プレビューの `file` の行の範囲は、md の描画が塊の要素に持たせた元の文の行から読む** (kawaz 2026-11-23 の案)。Files の md プレビューの描画 (mdast の walker、DR-0010) は、段落・見出し・箇条書きの項目 (入れ子の項目はその項目自身の行)・表の行・引用・コードブロックの要素に、mdast の節点の `position.start.line` / `position.end.line` を `data-md-line` / `data-md-end-line` で持たせる。コードブロックはコードの始まりの行 (`data-md-code-line`。囲みのフェンスがあればその次の行) も持ち、行ごとに描かれたコードの中では 1 行の単位まで決まる。選択の始まりを含む最も内側の塊の始まりの行を `line` (r1)、終わりを含む最も内側の塊の終わりの行を `end_line` (r2、r1 と同じなら持たない) にし、ブロックは `file:<path>:r1-r2`。行の範囲は塊の粗さで、正確な箇所は `before` / `select` / `after` が持つ (インラインの節点には位置を持たせない)。コメントした時点の行で、送る時に探し直さない。表示の時の探し直しは文字で行い、行は同じ文字が何か所にもある時に元の行に近い方を取る手掛かりに使う。行を持たせるのは Files のプレビューだけで (MarkdownView の `sourceLines`)、TL の吹き出しの md には付けない (TL は使わず、属性を持てない部品 (囲みの図・コード) を包む箱が文書の頭と末尾の余白の決まり (`.md > :first-child` 等) から外れるため)
- **P27: キューを通さない FAB の送信 (`user_prompt`) も、同じ sid ごとの列に並べる**。module の `prompt.send` は 1 つずつ処理されるので、列の外から入ると、列の中の送信の 12 秒の期限を同じ理由で食う
- **P28: コメント・キュー・解決の push は `session_status_subscribe` (Files / Status / Timeline のタブの間に張られている) に載せる**。専用の subscribe を増やさず、FAB を出すタブの組と購読の張られるタブの組が同じなので、どのタブでも FAB の数が出る。transcript の無いセッション (`SessionView` が status を購読しない) ではコメントを付ける項目も無い
- **P29: 添付の置き場は `<stateDir>/sessions/<sid>.att-<uuid><ext>` の平らなファイル**。`<stateDir>/sessions/` の掃除 (30 日) がディレクトリを消さないので、ディレクトリを作らずに同じ掃除に乗せる。送った後もエージェントが読むので、送っても消さない。webui が送った本文の添付 (送ったコメントの吹き出し、届いた FAB の下書きの人の行) を画像・リンクで出せるよう、daemon はその名前の形のファイルだけを `GET /attachment/<sid>.att-<uuid><ext>` で配り、webui はパスの末尾がその形のリンクをその URL に写す (DR-0015 §2.6、§2.7。名前の形は protocol の `isKeptAttachmentName` 1 つ)
- **P30: もう一度聞く時は、質問の送った時点 (`sent`) を聞き直した時点に書き換え、新しい答えの記録 (新しい cid) を作る**。前の失敗・取り消しの答えの記録は残し、`BtwCommentBubble` は最後の答えを出して、前の試みは理由の 1 行で畳む。fork は聞き直した時点までの会話を読むので、位置もそこに移す
- **P31: 範囲のハイライトは CSS Custom Highlight で塗り (検索のハイライトと同じ仕組み、名前は付け済みの引用が `ccmsg-comment`、comment タブで書いている途中の引用が `ccmsg-comment-writing`、§3)、範囲の後ろの 💬 は本文の DOM に差し込まず、範囲の最後の矩形の右上の角に重ねて置く** (描画された文字・検索・選択を変えない)。付け済みの引用のハイライトは accent の色の地と下線で、地は light / dark のどちらでも、応答・送ったコメント・btw の答えの吹き出しの地の上で見て分かる濃さにする (kawaz 2026-11-24)。下線があるので、検索の原色の地と重なっても見分けが付く。重ねる層なので字を押しのけられず、続く字を隠さないよう、上付きの印の大きさで行間に置く (印の下端を行の上端に、左端を範囲の右端に揃える)。押せる当たりは見た目より広い透明の箱。💬 は吹き出しの本文の箱 (「返信」の行の親) の中に置く絶対配置の層にあり、文字を持たず aria-label だけを持つ。箱の大きさの変化と描画の変化 (翻訳の切り替え、遅れて描かれる図) で探し直して置き直す。探し直せなければ印を出さない
- **P32: コメントの「送った扱いにする」は記録を `sent` (入れた) にする**。`delivered` にはせず、行が見つかれば後から `delivered` になる。行が出るまでは記録から描く (§11)。FAB の下書きの「送った扱いにする」は裁定 3 のとおり記録を消す
- **P35: 送ったコメントと FAB の下書きが `sent` のまま、そのセッションの turn が終わって idle になった時 (送った後の最初の turn の終わり) にまだ届いたと照合できていなければ、`unconfirmed` に落とす**。turn の終わりは module の事実の `turn` が responding から idle に変わったこと (DR-0035 §3) で知る。落ちた下書きは `ev:"comments"` の drafts に入って人の目に出、そこからは今の `unconfirmed` の操作 (下書きに戻す / 送った扱い、`unconfirmed_settle`) で片付ける。時間 (タイマー) では落とさない。届いていればその turn の中で transcript の行が出ているはずで、turn が終わっても無ければ、連結や文の書き換えで照合できなかったか、届いていない。daemon が既に知っている turn の終わりを使えば、待つ時間の根拠を持たずに済む。「送った後の最初の turn」は送った後に始まった最初の turn で、turn の途中で送ったもの (その行は turn の終わりに出る) はその turn の終わりでは落とさず、次の turn の終わりで落とす。落とすのはその 1 回だけで、それより前に始まった turn の後に送ったものに限る (人が「送った扱いにする」で `sent` に戻したものは、以後の turn の終わりでは落とさない)。前の turn がいつ始まったかは daemon のメモリにだけ持ち、daemon の起動の後に最初に終わる turn は、それより前に送った全てにとって最初の turn として扱う
- **P34: `<sid>.queue.jsonl` は、daemon がそのセッションのキューを初めて読んだ時に、消えた下書き (`draft_removed` の付いたもの) の行と古い版の行を捨てて書き直す (compaction)**。今ある下書きの最新の行と最後の `file_seq` の行だけを一時ファイルに書いて rename で置き換える。読み戻しはそのセッションの最初の op より前に 1 回だけ走り、終わるまでそのセッションの op は始まらないので、書き直しの間に追記は入らない。下書きは送るたびに消えて行が溜まる一方なので、読み戻しの時に縮めないとファイルが膨らみ続ける。書き直しは読み戻しの時だけにし、追記の途中では行わない (書き込みの経路を 1 つに保つ)
- **P33: 「コメントを送った時に `comment_reply` で返すか」を測る項目に足し、実装の段階 2 の終わりに測る** (「測ること」3)。裁定 2 は model が skill の description に従う前提に立ち、外れると返信がスレッドに結ばれない (§5 の弱点) ので、前提を観測で確かめる。段階 2 に置くのは、測るのに `comment_reply` と skill の文が要り、先に測るには使い捨ての plugin を別に作ることになるため。段階 1 は返信が本文でも使えるので、段階 2 の結果を待たずに進められる
- **P36: 解決済みのスレッドの吹き出しを 1 行に畳むのはフィルタの無い TL だけで、どのフィルタの中でも畳まない** (§12)。フィルタ (🔔 🔐 ⭐ 👤 🔍 💬) は該当する項目を並べて探して読む見え方で、本文を 8lh に抑える決まり (DR-0058 §6) を既に持つ。1 行に畳むと、探しに来た項目の中身を読むのに 1 つずつ開くことになる。💬 のフィルタは解決済みを `resolved` のチェックで出し入れするので、出した時に畳んであると出した意味が無い。フィルタの出入りで畳んだ形と吹き出しが替わって項目の高さが変わる分は、フィルタの解除の位置合わせ (基準のバブルの距離を外す前と後で測って合わせる、DR-0050 §6) が今のまま吸収する
- **P37: 畳みの作り** (§12 の「解決済みのスレッドの吹き出しの畳み」):
  - **項目はそのまま**: 畳んでも項目の包み (`.tl-item`) の中身は開いた時と同じで、項目の種類・TL の並び・fold (「N items」) の切れ目・項目の位置 (`data-timeline-uuid`)・項目の右上の「jsonl ☆」の組・項目の 💬 の印は変わらない。TL の描画の経路を増やさず、解決の付け外しで前後の fold を作り直さない。畳んだかは包みの印 (`data-folded`) だけで、見え方は CSS が決める
  - **見た目**: 枠 (吹き出しの地と縁を持つ要素) の高さを、本文の 1 行の高さと余白と上下の縁にする。本文を持つ箱は自分で 1 行に切り (`-webkit-line-clamp: 1`)、行末を `…` にする。頭の行・中のボタンの行は出さず、枠の下の行と btw の答えの吹き出しは高さを 0 にする。枠の上辺の左寄りに、ラベルの札 (`::before`、字は CSS のもので代替の文字を空にする) を枠の線に重ねて乗せる。札の形は解決・既読のボタンの押されている時と同じ部品で、新しい色を足さない
  - **要素と名前**: 開くためのボタン (`<button type="button">`、`aria-expanded="false"`、名前はラベルの字「✅解決済み」) を、畳んでいる間だけ包みに置く。見た目は持たず (visually-hidden)、キーボードと支援技術が開くためのもの。フォーカスが来ている間は枠の外側に線を引く。ポインタは畳んだ吹き出しのどこを押しても開く
  - **開閉の持ち方**: fold の開閉と同じ store (`FoldOpenStore`、`useFoldOpen`) に、項目のキー (cid) で持つ (既定は閉じ)。吹き出しは畳んでいても描く (本文を描かずに軽くする作りは持たない)。TL の自動展開の設定を変えた時は、fold と同じく開いた状態が既定 (閉じ) に戻る
  - **動き**: 開く時も、解決済みにして縮む時も、開いた項目を押して畳み直す時も、枠の高さを、1 行の高さと元の高さの間で続けて伸び縮みさせ、枠の下の行と btw の答えの高さを 0 と元の高さの間で伸び縮みさせる。開く時は中身 (頭の行、2 行目以降、中のボタンの行) を始めに出して 1 行の高さから伸ばし、縮む時は中身を開いたままにして元の高さから縮め、縮み終わってから 1 行の形とラベルに替える (枠の中の切り替えを動きの時間だけ遅らせる。中身を先に替えると、`auto` を新しい中身で測るので縮み始めが跳ねる)。枠は薄くならず、高さが 0 にならず、途中で別の箱に替わって見えたりしない。§13 の「解決の付け外しの動き」は項目が消える動きなので、そこから使うのは高さを `auto` との間で補間する作り方 (`interpolate-size`) と時間 (180ms ease-out) だけ。動きを減らす設定 (`prefers-reduced-motion: reduce`) と補間の無いブラウザでは一瞬で替える。フィルタの出入りで畳んだ形と開いた形が替わる時は動かさない
  - **スクロール**: 項目は上端を基準に下へ伸び縮みする。人の操作 (畳んだ吹き出しを押す、開いた吹き出しを押して畳む、吹き出しの中の解決・既読のボタン) で高さが変わる時は、押した項目の、TL の見えている所 (toolbar の下) の上端からの距離を保つ (`useScrollHold` の要素の保持。上の項目が同時に縮んでも、押した項目と、その上のものの画面の中の位置は跳ねない)。押した項目の上端が見えている所より上にある時 (長い吹き出しを真ん中で押した時) は、縮むにつれて下端を押した点に留め、上端が見えている所の上端に来たらそこで止める (畳んだ 1 行が画面の外へ飛ばない)。保持はユーザが次に自分でスクロールした時に手放す。末尾を保っている間に開いても末尾へ寄せ直さない
  - **フォーカス**: 開くと開くボタンが無くなるので、フォーカスを開いた項目の包みに移す (包みはプログラムからだけフォーカスを受ける)。続く Tab は、どの項目とも同じ DOM の順で項目の中の最初の操作へ進む (項目の右上の組の jsonl のトグルが吹き出しより前にあるので、まずそこへ進み、次に吹き出しの中の操作へ進む)。畳んでいる間の吹き出しの中のボタンの行と下の行は出さないので、Tab にも出ない
  - **位置**: 畳んだ吹き出しを押して開くクリックと、開いた項目の吹き出しを押して畳み直すクリックは開閉の操作で、位置の選択・解除に数えない (DR-0058 §3)。位置への着地 (外からその位置へ来た時、フィルタの項目のクリック、「↓続きへ↓」「元のコメントへ」「コメントした場所へ」) の先が畳まれた項目なら、開いてから着地する (fold の中の行への着地が fold を開くのと同じ、DR-0058 §2)
  - **検索と範囲のハイライト**: 畳んだ項目の本文は描かれているので、検索の対象のまま、ハイライトも開いた時と同じ所に塗る (1 行目より後の分は隠れていて見えない)。🔍 のフィルタの中では畳まないので、一致した項目は吹き出しで並ぶ
  - **元の吹き出しの中のもの**: 「↓続きへ↓」と「返信」と解決のボタンは元の吹き出しの中のボタンの行にあるので、畳んでいる間は出ない

## 未決 (kawaz の判断を待つ)

- **U3: Files のコメントの位置がファイルの変更でずれた時の扱い**。統括の推しは P20。段階 3 は推しのとおり仮に P20 で入れた
- **U5: 💬 の字が DR-0022 の検索対象のトグル 💬 (ccmsg 経由のメッセージ) と重なる**。🔍 のフィルタの画面とツールバーで同じ字が別の意味になる。どちらかの字を変えるか、そのままにするか
- **U7: キューを通さない FAB の送信の添付の番号**。§15 はキューの下書きだけをセッションの番号にする。直送の下書きが今のまま下書きごとに 1 から数えると、キューの下書きと同じ番号の `[FILE<n>]` が同じ会話に並ぶ。直送もセッションの番号にするか。段階 4 は統括の推しで仮に「直送は今のまま (下書きごとに 1 から)」で入れた
- **U8: キューに置いた FAB の下書きの effort**。今の FAB の ⏱️ / 📌🏛️ の選択 ([DR-0041](./DR-0041-request-model-effort-override.md) §6.3) を下書きに持たせるか。統括の推しは「持たせない」(送る時点のセッションの通しで走る。キューは送る時機をずらすもので、選んだ時と送る時で通しが変わりうるため)。段階 4 は推しのとおり仮に「持たせない」で入れた
- **U11: エージェントが解決にできるか** (`comment_reply` に解決の印を付けられるようにするか)。統括の推しは「しない」(解決は読んだ人が決める)

## 測ること

1 と 2 は受理の前に測った ([findings 2026-11-22-dr62-btw-cache-and-prompt-concat](../findings/2026-11-22-dr62-btw-cache-and-prompt-concat.md))。3 は実装の段階 2 の終わりに測り、§5 に反映した (P33)。4 は module の試験で確かめ、実物の fork では測っていない。5 は実環境で観測した (範囲は項目 5 に書いた)。

1. **対話のセッションからの btw の fork で cache が当たるか** (測った): 別プロセスの fork (`claude -p --resume --fork-session`) では、fork に ccmsg の tool が無いことは cache を切らなかった (tool の読み込みの前後とも)。module が起こす fork の subagent は本体が最後に送った request の prefix を全部読む ([findings 2026-11-23-btw-via-agent-fork](../findings/2026-11-23-btw-via-agent-fork.md) §2、DR-0060 Context)。長い Opus のセッションでの cache は daemon.log の `comment_btw_end` の token 数と `comment_btw_cache_miss` の warn で見る (DR-0060 §4)
2. **turn の実行中に続けて送ったプロンプトが連結されて届くか** (測った): 連結されず 1 件 1 行で、行の形は 3 通り。model には同じ turn に並んで届く。§11・§13・§15 に反映した
3. **対話のセッションでコメントを送った時に `comment_reply` で返すか** (測った、[findings 2026-11-22-dr62-comment-reply-measure](../findings/2026-11-22-dr62-comment-reply-measure.md)): ccmsg の tool が未ロードのセッション (opus) で、コメント 1 つ・3 つを 1 つのプロンプト (エージェントの返信への返信を含む)・compact の後の 1 つの全部に、コメントごとに `comment_reply` を 1 回ずつ呼んだ。skill の本文は読まれず、description の 1 文だけで呼んだ。compact の後も skill の一覧にその 1 文が載っていた。呼んだ後に毎回、同じ内容の要約を応答の本文にも書いたので、description の 1 文に「同じ内容を応答の本文に書き直さない」を足した (§5)
4. **btw の fork が `comment_reply` を呼んだ時に何が起きるか**: fork は本体の tool を継ぐので呼べる。module が btw の fork の agentId からの呼び出しを daemon に送らずに断り、答えを本文に書く旨の文を返す (§5)。断ること・daemon に何も送らないことは module の試験で確かめた。実物の fork がどれくらい呼ぶか、断られた後に本文で答えるかは測っていない
5. **ブロックが JSON の 1 行 (§4) の時に、3 と同じく `comment_reply` で返すか**。3 を測った時のブロックは XML 調のタグと属性の形で、skill の description の 1 文の合図もそれに合わせていた。今の形のブロックと description の 1 文で、3 と同じ組 (コメント 1 つ、3 つを 1 つのプロンプト、compact の後) を測り直す (実環境で観測した、[findings 2026-11-23-dr62-comment-json-in-real-use](../findings/2026-11-23-dr62-comment-json-in-real-use.md)): 仕様を context に持つ統括のセッションで、3 件まとめたメッセージ全体へのコメントと、エージェントの返信への返信が、1 件 1 行の JSON で届き (改行を含む本文も 1 行)、4 件の全部に `comment_reply` が 1 回ずつ呼ばれて返信の吹き出しとして描かれた。何も知らないセッションでの測定と、範囲選択・`file:`・送ったコメントへの返信・compact の後・長い本文・tool の実行中に送った場合の組み合わせは、測っていない

## 実装の段階分け

1. **コメントの保存と送信と 💬 のフィルタ**: `CommentRecordSchema` / `ThreadStateSchema` (アンカーはメッセージとコメント)、`<sid>.comments.jsonl`、sid ごとの列、`comment_add` / `comment_update` / `comment_delete` / `comment_resolve` / `queue_send` (コメントだけ)、届いたの確定、`ev:"comments"` / `ev:"comment"` / `ev:"comment_thread"` (`session_status_subscribe` に載せる)、`commentBlockText` / `parseCommentBlocks`、バブルの「返信」ボタン、入力パネルの comment タブ (`SessionInputCommentBox`) と送る・溜めるの選び方、`CommentBubble` (記録からの描画を含む)、項目の 💬 の印、ツールバーの 💬、`?filter=comment` の並びとヘッダ (§13)
2. **`comment_reply`**: tool の登録 (deferred)、ccmsg の skill の description の 1 文と本文の節、op `comment_reply`、`commentReplyRecorded`、`CommentReplyBubble`、返信の返信。終わりに「測ること」3 を測る
3. **範囲選択とハイライト**: 引用できる要素 (`.quotable`) と範囲選択の認識 (`useQuotableSelection`)、アンカーの選択範囲・ファイルの箇所・コメントの中の引用、文字での探し直し、ハイライトと範囲の後ろの 💬、`select` の上限、Files のソースと md プレビューのコメント (アンカーがファイルの箇所、`file:` の行の範囲の検査)。済み (U3 は P20 で仮に入れた)
4. **FAB のキュー**: `PromptDraftRecordSchema`、`<sid>.queue.jsonl` と読み戻しの時の書き直し、`prompt_queue_*`、`queue_send` / `unconfirmed_settle` の下書き、添付の移し替えと番号の振り直し、届いたの確定と turn の終わりの未確認、FAB の「後で」のピルと数、💬 のフィルタの下書きの吹き出し (1 件ずつの送信・直す・消す・未確認の操作) と全部送信、直す時の FAB の入力欄への読み込み
5. **btw のフラグと btw モードの吸収**: §14 (コメントの btw ともう一度聞く、FAB の btw の付け替え、既存の記録の写し)
6. **解決済みのスレッドの吹き出しの畳み**: §12 の畳んだ吹き出しと開閉 (P36、P37)、解決済みのスレッドのコメントを項目の 💬 の数と範囲のハイライトから外すこと。解決済みのスレッドの吹き出しを薄くする今の見せ方を、これに替える

各段階はその前の段階だけに依る。1 だけでも、バブル全体へのコメントを溜めて送る機能として使える。

## 実装の時に確かめること

- `tool.call` の handler で呼び出しの tool_use の id が取れるか (§5 の二重の記録を防ぐのに使う)。取れなければ、daemon が module の push した `comment_reply` の行の tool_use の id と入力で記録を結ぶ形に替える

## Alternatives Considered

| 案 | 採らない理由 |
|---|---|
| コメントの対象を uuid で渡す | エージェントは uuid も時刻も知覚できない。人が読むのと同じ手掛かり (冒頭の文字と選んだ文字) なら、compact の後も文だけで指す所が分かる |
| コメントを XML 調のタグ (`<comment cid="…">`) と属性で渡す | 属性の値と入れ子の本文にエスケープの規則が要り、読み取りが正規表現になる。JSON の 1 行なら書きと読みが `JSON.stringify` / `JSON.parse` とスキーマで済み、1 件が常に 1 行に収まる (裁定 2026-11-23) |
| ブロックに誰の発言か・項目の種類 (応答・ユーザの発言・tool の呼び出し等) を載せる | 指す先の見つけ方 (冒頭の文字・cid・ファイル・btw) が分かれば足り、項目の種類を言い分ける必要が無い (裁定 2026-11-23) |
| 指す先を種類ごとに別のキー (`msg_start_with` / `file` / `reply_to`) で持つ | 指す先は常に 1 つで、別のキーにするとキーの組み合わせ (2 つ持つ・どれも持たない) を別に検査することになる。`on` の 1 つにまとめ、値の頭の語で種類を分ける (裁定 2026-11-23) |
| cid を持つものへの返信に、返信先の冒頭の文字も付ける | cid が context に入っているのでそれだけで通じる (裁定 2026-11-23) |
| btw の答えへの返信で、btw の問答の段を辿って全部渡す | btw は質問 1 つに答え 1 つで、返信は直接付けたものの 1 組で足りる。以降は cid で辿れる (裁定 2026-11-23) |
| メッセージを指す文と選択範囲を 1 つの欄 (引用) で兼ねる | メッセージの中の範囲選択で、どのメッセージかとどの部分かを両方言えない。`on` と `before` / `select` / `after` を独立に持つ (裁定 2026-11-23) |
| daemon が「このセッションに返信の指示を付けたか」を覚え、初回のコメントにだけ指示を付ける | compact で指示が消え、daemon の印とエージェントの context が食い違う。覚える状態も増える |
| `comment_reply` だけ deferred にせず登録し、tool の説明文に返し方を書く | 説明文と input schema が毎 request (subagent の request も) の context に載る。(裁定 2) |
| コメントのブロックに返し方の一言を毎回付ける | DR-0035 §1 (返信方法の指示行を付けない) と当たる。指示は daemon の版で届き tool は module の版なので、tool を持たないセッションにも指示が届き、btw の fork にも届く。未ロードの tool を呼ばせるにはフルネームと引数が要り、ブロックが長くなる (裁定 2) |
| DR-0039 §5 の案内 (compact の後に足し直される) に返し方を 1 行足す | 案内は skill への誘導に留める規約 (DR-0039 §5) から外れる (裁定 2) |
| btw のフラグの付いたコメントをまとめて 1 つの btw で聞く | btw 同士の文脈が混ざる |
| FAB の下書きをまとめて送る時に空行で連結して 1 つのプロンプトにする | 短いプロンプトが連結されて別の意味になる。1 件ずつ送れば transcript の人の行と 1 対 1 で照合でき、model には同じ turn に並んで届く |
| コメントを webui の localStorage に溜める | 別のデバイスで見えず、送る前のコメントを他のデバイスから送れない |
| 保存を全セッション 1 ファイル (`bookmarks.json` と同じ形) にする | コメントは本文を持ち、1 件ごとに全セッション分を書き直すことになる (§8 の Design rationale) |
| 返信を `send` (ccmsg の別セッション宛ての送信) や普通の応答の本文で返させる | どのコメントへの返信かが構造で分からず、webui でコメントと結べない。返信にも cid を振れない |
| btw の中の `comment_reply` を settings の `permissions.deny` で止める | fork は本体の権限を継ぐので、本体の側でも止まる。module が btw の fork からの呼び出しだけを断る (§5) |
| cid をセッションごとの連番にする | ファイルが掃除で消えた後に振り直した番号が、会話に残る古い cid と重なる |
| エージェントの返信の本文も daemon の記録に持つ | transcript の行と二重の正本になる (DR-0040 §4 の「中身を貯めない」) |
| コメントの push を `transcript_subscribe` に載せる | TL を表示していない間 (Files / Status) に届かず、FAB の数も出ない |
| 返信のアンカーをタイミングにし、返信先は別の field で持つ | 返信の中の範囲選択 (返信先のバブルの中の引用) を表せない。アンカーの種類にコメントを足せば、結び付く先が 1 つの field で済む |
| FAB の btw を DR-0060 の btw のまま残し、コメントの btw と並べる | btw の入口・記録・保存・push が 2 組になり、FAB で聞いた btw には返信 (スレッド) が付けられない (裁定 1) |
| TL の位置 (タイミング) と指す先 (メッセージ・引用・ファイル) を 2 つの概念に分ける | 全てのコメントが 1 つの結び付く先を持つ形の方が、記録と表示の分け方が 1 つの表で済む (kawaz 2026-11-22: タイミングもアンカーの 1 つの種類) |
| 選択範囲・ファイルの箇所を位置 (描画された文字の中の位置、行番号) だけで持つ | 翻訳・描画の変更・ファイルの書き換えですぐずれる (§2、P20) |
| 解決済みのスレッドの吹き出しを TL から消す (何も出さない) | 何がそこにあったかが分からなくなり、読み返す口と解決を外す口が 💬 のフィルタだけになる (kawaz 2026-11-26: 消えるというより 1 行が並ぶ) |
| 解決済みのスレッドの吹き出しを、薄くして出したままにする | 済んだ問答が TL の場所を取り続け、まだ済んでいない返信を探す邪魔になる |
| 解決済みのスレッドの吹き出しを、本文を数行だけ残して切る (フィルタの中の 8lh の抑えと同じ形) | 済んだ項目が数行ずつ場所を取り続ける。要るのは何がそこにあったかの手掛かりだけで、1 行で足りる (kawaz 2026-11-26) |
| 畳んだ項目を前後の fold (「N items」) の中に入れる | 項目が TL の境界でなくなって fold の切れ目が変わり、解決の付け外しのたびに前後の fold が作り直されて、開いた状態が消える。`nothing_to_reply` の応答 (transcript だけで決まる) と違い、人の印で並びが変わる |
| 続く畳んだ項目を 1 行にまとめる (「解決済み 3 件」) | 何がそこにあったかが読めず、1 つだけ開くのに 2 段の操作になる |

## Consequences

- protocol: `CommentRecordSchema` (アンカーの 5 つの種類、時点の記録、届いたの確定、btw の答えの状態)、`ThreadStateSchema`、`PromptDraftRecordSchema`、op `comment_add` / `comment_update` / `comment_delete` / `comment_resolve` / `comment_btw_cancel` / `comment_btw_retry` / `queue_send` / `prompt_queue_add` / `prompt_queue_update` / `prompt_queue_delete` / `unconfirmed_settle` / `comment_reply`、ErrorCode `conflict` / `state_not_writable`、`ev:"comments"` / `ev:"comment"` / `ev:"comment_thread"` / `ev:"prompt_draft"` / `ev:"prompt_draft_removed"`、`<sid>.queue.jsonl` の行の種類 (`draft` / `draft_removed` / `file_seq`)、`CommentBlockSchema` / `commentBlockText` / `parseCommentBlocks` / `commentReplyRecorded`、`TimelineFilter` の `comment`
- module: tool `comment_reply` の登録 (deferred) と handler。tool の一覧が変わるので、走っているセッションには再起動まで届かない (DR-0039 Consequences の hot reload と同じ)。その間に届いたコメントには、skill の「tool が無ければ本文で返す」で本文の返信になる
- skill: ccmsg の skill の description に返し方の 1 文を足し、本文にコメントのブロックの読み方と `comment_reply` の使い方の節を足す
- daemon: `<stateDir>/sessions/<sid>.comments.jsonl` と `<sid>.queue.jsonl` と添付のファイル、sid ごとの列、送信の組み立てと `userPrompt` での送信、push された人の行での届いたの確定、コメントの btw の fork の頼み方 (DR-0060)、返信の記録、解決の状態、`<sid>.btw.jsonl` の写しと削除
- webui: 引用できる要素 (`.quotable`) と範囲選択の認識、入力パネルの comment タブ (`SessionInputCommentBox`)、バブルの「返信」ボタン、`CommentBubble`、`CommentReplyBubble`、コメントの記録で描く `BtwCommentBubble`、項目の 💬 の印、範囲のハイライトと探し直し、Files の箇所のハイライトと探し直し、ツールバーの 💬、💬 のフィルタの並びとヘッダ (チェックボックスと全部送信)、解決の印、解決済みのスレッドの吹き出しの畳み、未確認の操作、FAB のキューとその数、FAB の btw の付け替え
- 未送信のコメントとキューの下書きと添付は、最後の書き込みから 30 日で消える (§8)
- daemon に溜めるのは人が置いたもので、届かなかった直送を daemon が預かる形 ([DR-0036](./DR-0036-retire-rooms-for-p2p.md) §3) ではない
- 「持たない」ことを壊す変更を止める試験の観点:
  - user role 以外のコメントの op は断り、何も保存しない
  - コメントの送信は `prompt.send` 以外の経路でセッションに入らない
  - 同じセッションへの送信は 1 本の列で順に走り、`draft` / `queued` でない項目と見ていた版の違う項目は送らずに項目ごとに断る
  - まとめて送ったコメントは 1 つのプロンプトにブロックの行を改行で並べて (JSONL) 入り、FAB の下書きは 1 件ずつ別のプロンプトで入る。`queue_send` は渡された順に送り、続いて並ぶコメントだけを 1 つのプロンプトにする。どのプロンプトでも入らなければ後ろの項目は送らずに未送信に戻る
  - `parseCommentBlocks(commentBlockText(x))` が `x` に戻る (本文や選んだ文字に改行・`"`・`\`・`</comment>`・JSON に見える文字列を含むものも)。1 つのブロックは改行を含まない
  - コメントでない JSON の行 (キーが足りない・多い、cid の形でない、`on` の種類が無い・知らない、`btw:` の `on` と `btw_req` / `btw_res` が揃わない) と壊れた JSON の行はコメントとして読まない。人の行の本文にコメントでない行が混ざれば、その行はコメントのバブルで描かない
  - 範囲選択の無いコメントのブロックは `before` / `select` / `after` を持たない。アンカーがタイミングのコメントのブロックは `comment` と `body` だけ。cid を持つものへの返信のブロックは `on` = `comment:<cid>` で、返信先の冒頭の文字を持たない。btw の答えへの返信のブロックは btw の質問と答えの全文を持つ
  - コメントのブロックとそれを並べたプロンプトに、返し方の指示行が入らない
  - 送ったコメントは、push された人の行の本文がブロックの行だけでできていて、送ったのと全部のキーで同じブロックが見えたら `delivered` になり (cid が同じで本文や `on` の違う行、ブロックの行に普通の文が混ざった行では `delivered` にならない)、行が出るまでは記録から描かれる (💬 のフィルタからも TL からも消えない)
  - btw のフラグの付いたコメントは本体のプロンプトに入らず、1 件ずつ btw になり、どれもすぐ fork を頼む (空きを待たない)。FAB の btw も同じ記録 (アンカーがタイミングの btw コメント) になり、添付を保つ
  - エージェントに送る文に uuid・時刻・描画の位置が入らない。`select` は 2000 文字を超えない
  - `comment_reply` は本体に届いていない cid (未送信・btw・削除) を断り、記録した返信に新しい cid を振ってその cid と返信先の引用を結果の文で返す。同じ tool_use の id では 2 つ目の記録を作らない
  - `send_now` の無いコメントは `comment_add` ではどのセッションにも何も送らない
  - 未送信を持つスレッドと、見ていた後に記録が足されたスレッドは解決にできない。解決の付け外しはエージェントに何も送らない。💬 のフィルタは既定で解決済みのスレッドを出さない
  - 解決済みのスレッドの項目は、フィルタの無い TL で、元の吹き出しのまま枠の高さが本文の 1 行分に縮み (本文の箱は 1 行、本文の字は書いたまま、頭の行・中のボタンの行・足元の行は場所を取らない)、枠の上辺に「✅解決済み」の札が乗り、どのフィルタの中でも畳まない。押すとその 1 項目だけが開き、開いた吹き出しの何もない所を押すと畳み直し、どちらも `comment_resolve` も他の op も送らない。リンク・ボタンを押した時と文字を選び終えた click では開閉しない。開閉の間、押した項目の画面の中の上端は動かない。畳みの前後で TL の項目の数・位置 (`data-timeline-uuid`)・fold の切れ目は変わらない。解決を外すか、新しい記録で解決が外れると、スレッドの項目は全部畳まなくなり、付け直すと開いていた項目も畳んだ形になる。畳んだ項目の位置へ来ると、開いて着地する。解決済みのスレッドのコメントは項目の 💬 の数に入らず、範囲のハイライトも出ず、解決を外すと戻る
  - 💬 のフィルタは未送信のコメントと FAB の下書きを、送ったものと同じ並びに同じ吹き出しで出し、未送信の印を付ける。並びはスレッドごとで、返信 (返信の返信を含む) は返信先の直後に続き、未送信のもの (スレッドへの未送信の返信を含む) は時刻やスレッドに関係なく一番下に書いた時刻の順でまとまり、スレッドの間と未送信のかたまりの手前にだけ線が立ち、隠れたスレッドの線は残らない。フィルタの無い TL は transcript の順のまま。ヘッダのチェックボックスの既定は `sent` / `comment` / `btw` が入り `resolved` が切れていて、`sent` を外すと未送信だけが、`comment` / `btw` を外すとその種類が隠れ、FAB の下書きはその 2 つに依らない。「全部送信」・main タブの「送る」・comment タブの「送る」は、溜めた未送信のコメントと FAB の下書きの全部を書いた時刻の順に送り (隠れている未送信も送る)、comment タブと main タブではいま書いたものを最後にする。送るものが無ければ「全部送信」は押せない
  - Files / Status / Timeline のどのタブを見ていても `ev:"comment"` が届き、別の接続 (別のデバイス) にも届く。購読の始まりに `ev:"comments"` で保存された記録が届く
  - 選択範囲・ファイルの箇所のアンカーは、位置がずれても選んだ文字で同じ箇所に出る。選んだ文字が消えたら「元の場所が無くなった」になり、コメントは残る。同じ文字が何か所にもある時は前後の文字で、前後も同じなら元の行に近い方に出る
  - Files のソースで選んだ時のアンカーは、cwd の中なら cwd からの相対・外なら絶対のパス、`source`、選んだ文字と前後の文字、始まりの行と列、終わりの行 (同じ行なら持たない)、始まりの行の文。md プレビューで選んだ時は `preview` で、行は選択の始まりと終わりを含む最も内側の md の塊の元の行 (入れ子の項目はその項目自身、表は行、行ごとに描かれたコードはその 1 行)、列は持たない。TL の吹き出しの md は元の行を持たない。行番号だけの選択と編集のモードではボタンを出さない
  - `file:` の値の末尾の行は 1 から数え、r1 <= r2 (`file:a.md:0`、`file:a.md:5-3` はコメントのブロックとして読まない)。`comment_add` はファイルの箇所のアンカーを受けて保存する
  - daemon は `sessions/` のうち `<sid>.att-<uuid><ext>` の形の名前のファイルだけを配り、`sessions/` の他のファイル・形に合わない名前・外を指す名前は配らない。webui はその形の添付のパスを配る URL に写し、送ったコメントと届いた FAB の下書きの添付の画像を出す
  - キューの下書きの `[FILE<n>]` はセッションの中で重ならず、直した時に既にある添付の番号は変わらない。下書きの記録が消えて書き直された後も番号は戻らない。添付が無くなった下書きは送らずに残る
  - 送ったコメントと下書きが照合できないまま送った後の最初の turn が終わったら `unconfirmed` に落ち、下書きは ev の drafts に出る
  - 送った下書きは、届いた人の行を見るまで `sent` / `unconfirmed` で残り、見たら記録が消える。添付のファイルは記録が消えても残る。`ev:"comments"` の drafts に `sent` の下書きは入らない
  - btw の記録の写しは、途中で止まって読み直しても二重にならない

## 関連

- [DR-0060](./DR-0060-btw-mode.md) — btw の fork の起こし方・前置き・答えの受け取り方
- [DR-0061](./DR-0061-no-clear-handling.md) — `/clear` の扱いを設計の責務にしない
- [DR-0039](./DR-0039-all-mods-and-typed-tools.md) §3、§5、§6 — typed tool の規約、compact の後の案内、足されるのは文脈であって権限ではない
- [DR-0035](./DR-0035-user-input-via-composer-fill.md) — 人の入力を composer への fill で入れる
- [DR-0045](./DR-0045-say-speaks-in-tool-shown-from-transcript.md) §2、§7 — module が push する行、tool の行を表示の正本にする
- [DR-0040](./DR-0040-permit-request-tool.md) §4 — daemon は人の状態を持ち、依頼の中身を貯めない
- [DR-0050](./DR-0050-timeline-notification-badges.md) / [DR-0058](./DR-0058-timeline-bookmarks.md) / [DR-0022](./DR-0022-in-view-search.md) — TL のツールバーとフィルタ
- [DR-0025](./DR-0025-workflow-drilldown.md) — agent の TL
- [DR-0056](./DR-0056-scroll-motion-by-cause.md) — 高さが変わった時の位置の保ち方、操作が起点の移動
- [DR-0049](./DR-0049-webui-plamo-translation-tab.md) §8 — 吹き出しの足元の行
- [DR-0010](./DR-0010-timeline-markdown-rendering.md) — md の描画 (mdast の位置)
- [DR-0015](./DR-0015-composer-attachments.md) — FAB の添付
- [DR-0046](./DR-0046-module-op-over-http.md) — module の `POST /op`
