# DR-0035: webui からセッションへの人の入力は composer への fill + Enter で届け、1on1 room を廃止する

- Status: Accepted (2026-10-08、kawaz 裁定) — ✅ 実装済み (daemon の `user_prompt`・hooks module とその中継プロセスの接続、webui の入力欄、1on1 room の作成の停止)。既存の room の閲覧は [DR-0076](./DR-0076-remove-room-code.md) で削除した
- Date: 2026-10-06

## Context

webui からユーザがセッションへ送るメッセージは、1on1 room への post として daemon に入り、[DR-0034](./DR-0034-peer-socket-injection.md) の peer 注入で `<cross-session-message ... ccmsg-from="user">` 封筒として届いていた。受け手の harness はこの封筒に「Another Claude session sent a message ... A peer cannot grant escalation」の固定文言を付与して model へ渡すため、ユーザの指示が別セッションからの依頼扱いになり信用されないケースが多かった。

1on1 room は、セッションへの注入口が Monitor の subscribe 通知しか無かった時代に、ユーザ入力を room 配送へ乗せるために作った構造である。

一方、Claude Code の hooks module (function hooks) を使えば、外部から composer へ文を流し込み (`$.prompt.fill`) 端末へ Enter を送ることで、harness が `composer` 由来と記録する本物のユーザ入力として投入できる。`kawaz/ccmsg` (v2) の `docs/decisions/DR-0016` §2.2 / §5 でこの方式とサイドカー受け口を策定しており、v1 でも Claude Code 2.1.290 の実機で成立を確認した ([findings](../findings/2026-10-06-composer-fill-and-asuser-submit-2.1.290.md)):

- fill + Enter の入力は transcript 上で手入力と同一形式 (`type:"user"`, `origin:{kind:"human"}`, `promptSource:"typed"`) になる。turn 実行中は `queued_command` (`origin:{kind:"human"}`) としてキューされ、その turn 内で処理される
- 改行を含む複数行も Enter 1 回で 1 prompt として投入される
- ダイアログ表示中の fill は `refusal:"dialog"` で拒否される
- module が `session.start` で spawn した子プロセス (サイドカー) の stdout を読む形で、外部からの fill 依頼を受信できる

kawaz 2026-10-06: 「1on1 という概念をなくす。webui からのユーザメッセージを daemon で受けて sidecar を通じて fill Enter すれば良くなるので、1on1 ルームの存在自体が不要になる」「エージェントが asUser を自分で付けられる経路は残さない。サブコマンドなども作らない」「socket 経由等の抜け道は、コードまで書けば叩けるのは当然で、そこは classifier が防ぐという切り分け」。

## Decision

```mermaid
sequenceDiagram
  participant UI as webui (FAB 入力欄)
  participant D as daemon (user_prompt)
  participant Pipe as ccmsg sidecar pipe
  participant Mod as hooks module
  participant Term as hyoui 端末 / Claude composer

  UI->>D: user_prompt (sid, text, mode?)
  Note over D: 先頭 / をバッククォート囲み (bash mode 除く)
  D->>Pipe: ev:module_request (op: prompt.send)
  Pipe->>Mod: stdin (JSONL)
  Mod->>Term: 書きかけ退避 -> $.prompt.fill
  Mod->>Term: hyoui input id key:Enter
  Term-->>Mod: prompt.submit (origin: composer) 確認
  Mod->>Term: 退避した書きかけを fill で復元
  Mod->>Pipe: sidecar_reply (accepted / not_delivered / unconfirmed)
  Pipe->>D: UDS (daemon.sock)
  D-->>UI: user_prompt 応答 (成功確認後に下書き消去)
```

### 1. 人からセッションへの入力は composer に入れる

- **新 op `user_prompt` (`user` role 限定)**: webui からの入力は room post ではなく、セッション宛ての `user_prompt` で daemon へ渡す
- **module 内での fill + Enter**: daemon は対象セッションの hooks module へ `prompt.send` (§3) を送る。module は composer の書きかけを退避して fill し、成功したら**自セッションの端末と検証済みの hyoui 端末 (§3)** へ `$.process.run(["hyoui", "input", <id>, "key:Enter"])` を送り、`prompt.submit` 直後に書きかけを fill し直す (kawaz 2026-10-08)。daemon は端末解決も Enter 送出も行わない。fill〜Enter が module 内で閉じるため往復遅延がなく、ユーザ打鍵が混ざる窓も極めて短い (2.1.291 実測で fill〜`classic.UserPromptSubmit` が 55ms、[findings](../findings/2026-10-06-composer-fill-and-asuser-submit-2.1.290.md) §9)
- **応答と期限**: module は成否・理由を daemon へ返し (§3)、daemon が webui へ応答する。daemon の応答待ち上限は 12 秒とし、超過時は未確認 (`unconfirmed`) を返す (§5)
- **先頭 `/` のエスケープ**: 先頭が `/` の文は slash コマンドではなく通常プロンプトとして投入する (kawaz 2026-11-22)。webui が前後空白を trim し、daemon が文頭 (空白の後) の `/` と直後の ASCII 語文字 (`^\/\w*`、0 文字可) をバッククォートで囲んで `prompt.send` へ渡す (`quoteLeadingSlash`、protocol の `landed-prompts.ts`。例: `/rename red` → `` `/rename` red ``、`/ 1文字の…` → `` `/` 1文字の… ``、`/設計の話` → `` `/`設計の話 ``、`/foo/bar.ts` → `` `/foo`/bar.ts ``)
  - Claude Code の composer は先頭空白除去後に `/` で始まる文を slash コマンドとして解釈し、未知コマンドはエラーになって model に届かない (`$.prompt.submit` も `/` 始まりを拒否、2.1.330、[findings](../findings/2026-11-22-fab-leading-slash.md))。バッククォート囲みにより通常プロンプトとして届き、transcript にもそのまま残る
  - エスケープは daemon の `userPrompt` (ユーザプロンプトの唯一の入口) で行い、送り手が保持する送信記録は原文のまま、照合 (§5) は双方を囲んだ形で比較する。bash mode (§3 の `mode: "bash"`) はシェル行のため囲まない
- **返信と記録**: 本物のユーザ入力として入るため、返信は通常の応答 (TL) となり返信指示行は付けない。ユーザ入力の正本はセッションの transcript であり、daemon の room jsonl には残さない
- **webui 入力欄 (FAB パネル) の UI 仕様**:
  - **見出しのタブ (kawaz 2026-12-12)**: パネルの見出しは `main | comment | agent` のタブ (連結のタブ、`role="tablist"`) と ✕ で、宛先のセッションの名前や agent の id は出さない。main はセッションの会話に送る欄 (本 DR)、comment はコメントを書く欄 ([DR-0062](./DR-0062-comments.md) §3)、agent は表示中の subagent に送る欄 ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §6)
    - 普段は main 以外は押せない。agent は Timeline が subagent の TL を出している間だけあり、その間は押せて、既定で選ばれている (main を押すとその subagent の TL の間は main のまま、TL の agent が変わると既定に戻る)。comment は、コメントできる項目を Timeline で選んでいる間か、引用できる要素の中に選択範囲がある間に押せる (DR-0062 §3)
    - 書きかけはタブごとに別に持つ。`localStorage` に置くのは main の書きかけだけで、comment (対象ごと) と agent (agent ごと) の書きかけはページを開いている間だけメモリに持つ (`tab-drafts.ts`)
    - タブを押して欄が入れ替わっても、パネルの高さは変えない (本文欄が差を吸収する) ので、押したタブの画面内の位置は動かない。入れ替わった欄の本文欄へフォーカスを移す
    - まとめて許可の文の差し込み (DR-0040 §7) とキューの下書きの「直す」(DR-0062 §15) は main タブで開く
  - **パネルの外の click (kawaz 2026-12-12)**: パネルの外の click でパネルを閉じる (送信中は閉じない)。ただし、文字を選び終えた click (選択範囲が残っていて、押した先がリンクやボタンでない) と、このパネルを開く操作 (吹き出しの「返信」・未送信コメントの「編集」) の click では閉じない (開いたパネルの comment タブに引用を差し出す・頼まれた対象に切り替えるため、DR-0062 §3)
  - **サイズ (kawaz 2026-11-25)**: 幅は PC で `min(40rem, 100vw - 4rem)`、スマホ幅 (`app.css` の `720px` 境界内) で画面幅いっぱい (右余白なし)。本文欄の既定高さは 7rem + PC で 3 行 / スマホ幅で 1 行とし、上端つまみと右下 resize で変更可能 (`md | source` 切替は DR-0010 §15)
  - **縦余白の圧縮 (kawaz 2026-11-25)**: パネル上下 padding を `--space-5`、子要素間 gap を `--space-3` とし、左右 padding (`--space-9`) は幅によらず維持する。ボタン実サイズ (×・📎・📋、3 分割送信ボタン高さ 28px / タッチ端末 36px、DR-0062 §15) は変えない。添付ピルの内側 padding は語側 `--space-3 --space-9` / × 側 `--space-3 --space-8`、タッチ端末 (`pointer: coarse`) では両側 `--space-8 --space-11` (最低 44px 維持)
  - **タッチ端末のヒット領域拡張 (kawaz 2026-11-25)**: `pointer: coarse` では見出しの × と下段の 📎・📋 について、見た目の寸法・並びを変えず透明な疑似要素で縦横 36px (2.25rem) まで拡大する (隣接する操作要素やパネル外縁の手前で止める)
  - **キーボード操作 (kawaz 2026-11-30)**: Esc で閉じる (IME 変換中・送信中・`OverrideSelect` 展開中はパネルを閉じない)。Tab / Shift+Tab は本文欄と 3 分割送信ボタンの選択中区画の間のみを巡回し、← / → で区画を切り替える (DR-0062 §15)
  - **Terminal タブでの非表示 (kawaz 2026-11-12)**: ターミナル画面との重なりを避けるため Terminal タブでは FAB とパネルを隠す (書きかけ・添付・開閉・位置は他タブへ戻ると復元)

### 2. 1on1 room を廃止する

- `create_room` の `kind:"1on1"`、webui の 1on1 room 自動作成、1on1 向け `reply_via` 分岐 (`Reply in your normal assistant response`)、session 発 1on1 post の `reply_via_tl` 拒否を削除する
- 1on1 room は作成しない。既存の 1on1 room のログのファイルは残すが、daemon は読み書きせず閲覧の UI も持たない。過去の 1on1 のユーザの発言は、transcript の通常のプロンプトの行になっている ([DR-0076](./DR-0076-remove-room-code.md))
- 通常 room / broadcast room も廃止してセッション間通信を p2p 化する方針だが (kawaz 2026-10-06)、範囲が大きいため別 DR ([DR-0036](./DR-0036-retire-rooms-for-p2p.md)) で扱う。本 DR はユーザ入力経路と 1on1 廃止に限定する

### 3. 中継プロセスの接続と hooks module

#### 接続モデルと依頼・返事の形式

- plugin と Claude Code の接点は hooks module 1 本とする ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §1)
- module は daemon への常時接続を 1 本保持し、daemon からの依頼をその接続で受ける ([DR-0071](./DR-0071-module-pipe-connection.md))。実体は module が `$.process.open` で常駐させる子プロセス (中継プロセス `ccmsg sidecar pipe`) であり、daemon の UDS (`daemon.sock`) へ繋いで stdin / stdout を中継するのみ (状態や依頼解釈を持たないため、op を追加しても中継プロセスは不変)
- 依頼は op 名付きの JSON 1 件 (`{"v":1,"op":"<op>","id":"<id>","args":{...}}`) とし、daemon が wire push `{"ev":"module_request","sid":"<sid>","request":{...}}` で包んで送る。module は `id` を持つ依頼に対し、op `sidecar_reply` (`session` role) で同じ接続へ 1 回だけ応答を返す (`{"id","ok":true,"result":{...}}` または `{"id","ok":false,"error":{"code","message"}}`)
  - `ok: false` は途中失敗で状態不明 (`internal`)、`ok: true` は op が正常動作したことを表し、目的未達 (入力未達等) は `result` 内で示す
  - 未知の `op`・読めない `v`・不正な `args` は module がログ記録のみ行い応答しない (daemon は期限で未確認扱い、[DR-0038](./DR-0038-json-is-parsed-by-schema.md) §6)
  - 依頼を op 名で抽象化するのは、mods の `$` 経由でしか取れない情報・操作を後から daemon 側へ追加しやすくするため (kawaz 2026-10-09)
- daemon は同一接続からのみ返事を受け、同一 `id` は最初の 1 回のみ有効とする (返事前に `/clear`・`/resume` で同接続が新 `sid` を名乗り直していても受ける)。返事前に中継プロセスが終了した場合、module は返事を捨て別接続で再送しない
- 中継プロセスは stdin 終端 (harness 終了・module unload) または接続断 (daemon 停止) で終了する。終了時は module が指数バックオフ (250ms〜5s) で再接続し名乗り直す (`daemon.sock` 不在時・module unload 時は開かない)。中継プロセスも module も daemon を自動起動しない (人が止めた daemon を復活させないため。起動契機はセッション開始の `ccmsg sidecar begin`、[DR-0002](./DR-0002-daemon-supervision.md) §2)
- composer を持たないセッション (`-p` / SDK) では接続を開かず事実も送らない (DR-0071 §7)

#### module が受ける op 一覧

| op | args | 動作と結果 |
|---|---|---|
| `prompt.send` (通常) | `{ text }` | 書きかけ退避 → fill → 自端末へ Enter → `prompt.submit` 確認 (§5) → 書きかけ復元。結果は `accepted` / `not_delivered` (`reason` 付き) / `unconfirmed` |
| `prompt.send` (`mode: "bash"`) | `{ text, mode: "bash" }` | ユーザの bash mode (`! <command>`) として投入 (permit バブルの「! で実行」、[DR-0040](./DR-0040-permit-request-tool.md) §11、2.1.319 実測 [findings](../findings/2026-11-06-permit-bang-run.md))。詳細手順は下記 |
| `describe` | `{}` | 対応 `v` 一覧・実行可能 `ops` 一覧・plugin 版 (`package.json` 直読み) を返す (`{ v: [1], ops: [...], version? }`) |
| `session.facts` | `{}` | module が保持するセッション事実 (下記) の現在スナップショット全体を返す (daemon 再起動後に run 名乗り時に問い合わせる) |

- **`prompt.send` の `session_changed` と `unconfirmed` の境界**:
  - Enter 前にセッション id が変わり (`/clear`・`/resume`) 文を入れずに止めた場合、または入れた文を書きかけへ戻せたと確認できた場合、および id 変化後に旧 id 宛て依頼が届いた場合は未達が確定しているため `not_delivered` / `session_changed` を返す
  - Enter 後に `prompt.submit` が来ず composer からも文が消えている場合、Enter 後に id が変わった場合、fill 後に id が変わって書きかけ復元を確認できない場合は `unconfirmed` とする (未確認のまま `session_changed` を返すと daemon が別 run へ再送して二重入力になり得るため)
- **`prompt.send` (`mode: "bash"`) の詳細**:
  - 手順: 書きかけ退避 → `replace` fill で composer を空化 (bash mode 解除。ダイアログ中ならここで拒否されキー未送信) → 自端末へ `!` 送出 → hyoui の `wait:` で bash mode 遷移 (`─\n!\x{a0}`: NBSP 付き `!`) を待機 → コマンドを `append` fill (bash mode 維持) → Enter (`!` ごと fill すると通常 prompt 扱いになる)
  - 受け付け判定: bash mode では `prompt.submit` が発火しないため、Enter による `prompt.change` (`origin.kind: "clear"`) で `accepted` とし書きかけを復元する (`<bash-input>` 行はコマンド終了後に入るため使わない)
  - `!` 打鍵・切替待ち失敗時は書きかけを戻して `not_delivered` / `enter_failed`、`append` fill 拒否時は書きかけを戻してその理由を返す。単発上書き ([DR-0041](./DR-0041-request-model-effort-override.md) §4) は非対応 (`prompt.submit` 不発のため)。`!` 待ち 2 秒を加えても 12 秒期限内に収まる

#### 名乗り (`module_hello`)・`run_id`・端末検証・複数 run

- **名乗り (`module_hello`)**: 接続開始時および `/clear`・`/resume` による `sid` 変化時に送信する。項目は `sid`、`ccmsg_version`、plugin 名 (`ccmsg_plugin`、[DR-0079](./DR-0079-auto-restart-stale-sessions.md) §7)、wire 版、所在 (`ccmsg sidecar begin` の state file 由来の cwd / repo root / branch)、`run_id`、run 開始時刻、`$.env.get` の `CLAUDE_CONFIG_DIR`、検証済み `HYOUI_SESSION_ID` (無ければ省略)、`takes_requests`。daemon は接続元中継プロセスの親プロセスを `sessions/<pid>.json` と照合して受理し (DR-0071 §4)、接続が閉じたら run 離脱、確認済み pid が死んでいれば生存 run から除外する
- **`run_id`**: module 読み込み時に生成する識別子 (時刻 + 乱数、英小文字・数字 16 文字以内)。接続再確立や `/clear`・`/resume` を跨いでも 1 回の読み込み中は不変とする
- **端末検証 (hyoui 同一性確認)**: `HYOUI_SESSION_ID` は子プロセスへ継承されるため、別セッションの Bash から起動した `claude` が親の端末 id を持ち得る。module は名乗り前 (および未確定時の `prompt.send` 前) に `hyoui status <id> --format json` の `child_pid` と `/bin/sh -c 'echo $PPID'` (module の子 shell の親 = `claude` 本体、2.1.332 実測) の一致を検証し、一致した時のみ自端末として採用する ([findings](../findings/2026-11-25-prompt-send-enter-terminal-check.md)。macOS の `ps` は setuid で `sandbox-exec` 下で動かないため `ps -o pgid=` は使わない)
  - 一致・不一致・値なし・hyoui 子終了済みの結果は run 中キャッシュする (両 pid は生存中不変)。コマンド失敗・タイムアウト (各 500ms、実測最大 74ms の約 7 倍)・出力不正など一時的障害はキャッシュせず次回再検証する (再検証で一致したら返事後に名乗り直す)
  - 検証に通るのは `hyoui run [--detached] -- claude` または `exec` で置き換わるラッパー (`sandbox-exec` 等) に限られ、孫プロセスになるラッパー・login shell 内起動・tmux / ssh 越しは `no_terminal` となる
  - **検証済み端末の表示先 (kawaz 2026-12-08)**: daemon は名乗られた `HYOUI_SESSION_ID` を生存 run ごとに保持し (`SidecarRun.hyouiSessionId`)、取得元はこの名乗りのみとする (daemon がプロセスの環境変数を読む経路は持たない。継承された他セッションの id を検証なしに表示しないため)。表示先は 2 つ: webui 向けの `agents` 行 (`AgentInfo.hyoui_session_id`、run が結び付いたプロセスの行) と、人が実行する `ccmsg peers` 向けの `peers` 行 (`PeerInfo.hyoui_session_id`、端末を名乗る生存 run のうち開始が最も新しい run の値)。どちらも端末を名乗る生存 run が無いセッション (hooks module なし、名乗り前、hyoui の外で起動) では省略する。`peers` 行の値は `peersCompareKey` に含め、run の名乗り・離脱時の `ev:"peers"` で push する。エージェントの `peers` tool が読む `peer_list` には載せない (エージェントは端末 id を使う操作を持たないため)
- **同一 `sid` の複数 run**: daemon は開始が古い順に 1 run ずつ依頼し、未達が確定した理由 (`no_composer` / `no_terminal` / `session_changed` / 接続喪失) の場合のみ次 run へ進む (期限切れ時は未確認として次へ送らない)。全 run 不可なら `no_module` を返すが、当該 `sid` を名乗っていた同一 `run_id` が現在別 `sid` を名乗っている場合は `session_changed` とする (run の `sid` 履歴は全名乗り離脱後の poll 完了まで再名乗り無ければ破棄)。旧版 module (サイドカー名乗り、`takes_requests` なし) への配送は DR-0071 §5 に従う

#### セッションの事実 (`session_facts`)

- **送る事実**: transcript に残らないか遅れて残る情報 — model (`$.session.model()`、`[1m]` 維持)、context window (`$.session.usage().context.window`)、使用量 (`context.tokens`)、本体 turn の effort (`turn.step` の `index === 0` の `effort`)、応答中状態 (`turn.start`〜`turn.complete`)、走行中 subagent 一覧 ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §6)。API error は含めず transcript から読む (DR-0039 §2。調査は [findings](../findings/2026-10-14-mods-vs-transcript-information-sources.md))
- **送信契機と方式**: `session.start`、`/clear`・`/resume` の `command.run` 後 (turn を idle 化)、`/model` の `command.run` 後、`session.measure`、本体 `turn.step` (`index === 0`) 時に、差分ではなく事実全体を `session_facts` (`session` role) で送信する (送信は直列化し途中変化は次便へ集約)。daemon は生成時刻 `at` が現在値より古ければ破棄する (再起動時は `session.facts` で補完)
- **daemon / webui での利用**: セッション忘却まで保持し、`session_status` の `context` へ重ねる (window は module のみ、model / effort は module 優先、使用量は transcript fold と module の新しい方)。応答中状態は `turn: { state: "responding" | "idle", since }` として TL 末尾の「応答中」行および `ev:"agents"` のサイドバー分類 (Active 応答中 / Active / No module。Claude Code 自身の busy は Monitor 中ずっと busy になるためダイアログ待ち `waiting` / `waitingFor` にのみ使う) に用いる

### 4. agent が人の入力を作る公式の経路は作らない

- `$.prompt.submit({ asUser: true })` は使用しない (hook / transcript / provenance gate 上で plugin 由来のままになり、ダイアログ表示中でも turn を走らせてしまうため、findings 項目 7)
- エージェントがユーザ入力として送信する CLI サブコマンド・オプションは作らない
- 依頼形式や接続プロトコルは SKILL・初回案内 ([DR-0039](./DR-0039-all-mods-and-typed-tools.md) §5)・CLI help などエージェントが日常的に読む面に記載しない (`ccmsg sidecar` の help は「hooks module がセッションのために走らせるもの」に留める)。同一 UID プロセスによる UDS 接続自体は防がず (親プロセス検証は DR-0071 §4)、不審行動は auto mode classifier が防ぐ切り分けとする

### 5. 届かなかった時は届けず、webui は確認が取れるまで文を消さない

- **フォールバック禁止**: fill 不能時 (ダイアログ中、検証済み hyoui 端末なし、headless、module 未読込) は低信頼経路へフォールバックせず、理由を webui へ返す
- **確認まで下書き保持**: webui は送信成功の確認が取れるまで、送信文を textarea と `localStorage` から削除しない (kawaz 2026-10-06)
- **成功の定義**: composer 由来の `prompt.submit` (`origin.kind: "composer"`) で fill 文と一致し `next` が `drop` 以外で終わった時点を成功 (`accepted`) とする (bash mode は §3 の `prompt.change` `clear` 時点)。`prompt.submit` は tool 実行中や応答 stream 中の Enter でも即座に発火する (`next` は 9〜15ms で resolve、DR-0039 前提確認) ため、busy 中でも Enter 直後に確定応答を返せる。一致判定には `samePrompt` を用いる
- **未確認 (`unconfirmed`) の表示と自動消去**:
  - 期限内に成否が返らない場合、webui は「未確認」と表示して送信文を残す (二重再送の判断材料とする)
  - 未確認送信と一致するユーザ発言行が transcript に現れた時点で、webui が自動的に未確認記録を消去する (下書きが送信文のままなら下書きも消去。「届いていたので消す」ボタンは手動逃げ道として残す、kawaz 2026-11-22)
  - 照合ルール: 両端空白除去 + 先頭 `/` バッククォート囲みで一致 (`promptTextKey` / `sameLandedText`、protocol の `landed-prompts.ts`。添付リンク `[FILE1:x.txt](/tmp/…)` もそのまま一致。Claude Code 2.1.330 実測 [findings](../findings/2026-11-22-dr62-btw-cache-and-prompt-concat.md))。`type:"user"` 行と `type:"attachment"` / `queued_command` (`origin.kind:"human"`, `queuedPersonPrompt`) の両方を対象とし、1 行 = 1 送信で古い送信から順に対応付ける (`pairLandedPrompts`)
  - 取得契機と時計合わせ: 入力欄は TL 外 (Files / Status) にも出るため窓の行に依存せず、`peers` の `last_user_input_at` が比較時刻以降になった時点で op `prompt_rows` (`since`) を呼んで照合する。端末時計のずれを防ぐため、daemon は `unconfirmed` 応答に受信時刻 (`received_at`) を付与し、webui はそれを比較時刻に使う (応答喪失時のみ端末送信時刻で代替)
- **事前状態通知 (`input_readiness`)**: 送信前から到達不能が判明している理由 (module なし、hyoui 端末なし、id 変化、終了済み) は daemon が `input_readiness` として `peers` と `session_status` に載せ、run 名乗り・離脱時に push する。webui は入力欄を無効化せず近くに原因と対処を表示する (送信失敗時と同一文言)。Terminal タブも同じ判定を使い、`no_terminal` / `ended` では黒い iframe の代わりに同じ語彙で原因と対処を表示する

## Alternatives Considered

- **案 A: 1on1 room を残し、room 配送内でユーザ msg のみ fill + Enter に切り替える**: 不採用。composer 投入できるなら room を経由する意味がなく、transcript と room jsonl の二重記録と突き合わせ負債が残る
- **案 B: `$.prompt.submit({ text, asUser: true })` で投入する**: 不採用。§4 のとおり harness 上でユーザ入力にならず、ダイアログ中でも turn が走ってしまう
- **案 C: module 依頼に daemon 専用の秘密 token を付ける**: 不採用。同一 UID のエージェントは `hyoui input` で任意端末へ打鍵できるため完全な境界にならず、公式経路を作らず抜け道は classifier に委ねる方針 (§4) とする

## Consequences

- **webui**: `OneOnOneComposer` をセッション宛て入力欄へ改め、`user_prompt` 送信・未達/未確認表示・確認までの下書き保持 (§5) を実装する
- **daemon**: `user_prompt` op・module 依頼送出・`sidecar_reply` 受信を持ち、1on1 room 作成・配送・`reply_via` 1on1 分岐を削除する
- **plugin**: hooks module と中継プロセス (`ccmsg sidecar pipe`、DR-0071) を導入する。function hooks 無効環境では §1 の経路は使えない (§5 の理由を返す)
- 封筒前提の読み取り (`ccmsg-direct-transcript.ts`、`session-user-input.ts`、`session-dump.ts`、`transcript-model.ts`) は直送の封筒のみを読む ([DR-0076](./DR-0076-remove-room-code.md))
- fill〜Enter 間のユーザ打鍵混入リスクは、module 内で即座に Enter 送出することで数十 ms まで短縮する (§1)

## 関連

- [DR-0034](./DR-0034-peer-socket-injection.md) — peer 注入 (セッション発の msg は引き続きこの経路)
- [findings 2026-10-06 composer fill と asUser submit](../findings/2026-10-06-composer-fill-and-asuser-submit-2.1.290.md) — 実機検証
- [findings 2026-11-22 頭が / の文](../findings/2026-11-22-fab-leading-slash.md) — composer が slash コマンドとして読む条件と先頭バッククォートの挙動
- `kawaz/ccmsg` の `docs/decisions/DR-0016` — v2 の同方式 (§2.2 人の入力、§5 サイドカー)
